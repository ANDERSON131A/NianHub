// core-mutate.test.js — 變異檢查工具:兩張表的每一項都還改得到、變異體語法合法(乾跑,不改工作區);
// 引擎的判定、還原與中斷後的復原(在系統暫存的樣本上驗證)
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { MUTATIONS as CORE } from '../tools/core-mutate.mjs';
import { MUTATIONS as AGENT } from '../tools/agent-mutate.mjs';
import { REPO_ROOT, checkMutant, parseArgs, runMutations, targetCount } from '../tools/mutate-lib.mjs';

const ENV = { ...process.env };
delete ENV.NODE_TEST_CONTEXT;                       // 自己就在 node --test 之下
const TABLES = { 'tools/core-mutate.mjs': CORE, 'tools/agent-mutate.mjs': AGENT };

// 一次檢查 8 個(各是一個 node --check 子行程)
async function pool(items, worker, size = 8) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
        for (let i; (i = next++) < items.length;) out[i] = await worker(items[i], i);
    }));
    return out;
}

for (const [name, table] of Object.entries(TABLES)) {
    test(`${name}:每一項都改得到(目標字串恰好一次)、變異體語法合法、指定了存在的測試檔、編號不重複`, async () => {
        assert.ok(table.length > 0);
        assert.equal(new Set(table.map(m => m.id)).size, table.length);
        for (const m of table) {
            assert.ok(m.new !== m.old, `${m.id}:new 必須不同於 old`);
            assert.ok(m.tests?.length > 0, `${m.id}:要指定測試檔`);
            for (const t of m.tests) assert.ok(fs.existsSync(path.resolve(REPO_ROOT, t)), `${m.id}:測試檔不存在 ${t}`);
        }
        assert.deepEqual(table.map(m => targetCount(m, REPO_ROOT)), table.map(() => 1));
        const leftovers = () => fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('up70-mutate-'));
        const before = leftovers();
        const problems = await pool(table, async m => [m.id, await checkMutant(m, REPO_ROOT)]);
        assert.deepEqual(problems.filter(([, problem]) => problem !== null), []);
        assert.deepEqual(leftovers(), before);      // 乾跑不改工作區,副本自己也收掉
    });
}

test('指令:乾跑只確認改得到(結束碼 0);編號沒有符合的項目 → 2', () => {
    for (const [tool, key, count] of [['core-mutate.mjs', 'G01', 1], ['core-mutate.mjs', 'S', 16], ['agent-mutate.mjs', 'M03', 1]]) {
        const run = spawnSync(process.execPath, [path.join(REPO_ROOT, 'tools', tool), '--dry-run', key], { env: ENV, encoding: 'utf8', timeout: 60000 });
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, new RegExp(`合計:${count} 項都改得到 · 0 項有問題`));
    }
    const none = spawnSync(process.execPath, [path.join(REPO_ROOT, 'tools', 'core-mutate.mjs'), 'X99'], { env: ENV, encoding: 'utf8', timeout: 60000 });
    assert.equal(none.status, 2);
    assert.match(none.stdout, /沒有編號開頭符合的項目:X99/);
    assert.deepEqual(parseArgs(['--dry-run', 'G03', 'S', '--x']), { dryRun: true, only: ['G03', 'S'] });
});

test('引擎:killed / SURVIVED / 如預期存活 / INVALID 都判定得出,來源檔逐位元組還原、備份不留下;中斷留下的備份先復原', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-mutlib-'));
    const ORIGINAL = 'export const double = n => n * 2;\n';
    const MUTATED = 'export const double = n => n * 3;\n';
    const write = (name, body) => fs.writeFileSync(path.join(dir, name), body);
    try {
        write('package.json', '{"type":"module"}\n');
        write('mod.js', ORIGINAL);
        write('fail.js', "import assert from 'node:assert/strict'; import { double } from './mod.js'; assert.equal(double(2), 4);\n");
        write('pass.js', "import assert from 'node:assert/strict'; import { double } from './mod.js'; assert.equal(typeof double, 'function');\n");
        // 模擬「別的測試檔同時在跑」:這個測試進行中,多出兩個 up70-test-* 目錄 —— 一個在樣本目錄裡(清理的根),
        // 一個直接在系統暫存底下(別的測試檔的);路徑記在 decoy.txt(一行一個)
        write('decoy-root.txt', `${dir}\n`);
        write('busy.js', [
            "import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';",
            "import { double } from './mod.js'; assert.equal(typeof double, 'function');",
            "const here = ref => new URL(ref, import.meta.url);",
            "const root = fs.readFileSync(here('./decoy-root.txt'), 'utf8').trim();",
            "const make = (base, prefix) => { const d = fs.mkdtempSync(path.join(base, prefix)); fs.writeFileSync(path.join(d, 'live'), 'x'); return d; };",
            "fs.writeFileSync(here('./decoy.txt'), [make(root, 'up70-test-decoy-'), make(os.tmpdir(), 'up70-test-decoy-')].join('\\n'));"
        ].join('\n') + '\n');
        const K = (id, extra) => ({ id, file: 'mod.js', old: 'n * 2', new: 'n * 3', ...extra });
        const lines = [];
        const log = line => lines.push(line);

        const dry = await runMutations([K('A'), K('B', { old: 'NOT THERE' }), K('C', { new: 'n * ' })], { root: dir, dryRun: true, log });
        assert.deepEqual(dry, { killed: 0, survived: 0, invalid: 2, unrestored: 0, checked: 1, total: 3 });
        assert.match(lines[1], /^INVALID\(要改的字串出現 0 次\)\s+B$/);
        assert.match(lines[2], /^INVALID\(變異體語法不合法\(/);
        assert.equal(fs.readFileSync(path.join(dir, 'mod.js'), 'utf8'), ORIGINAL);

        lines.length = 0;
        const real = await runMutations([
            K('A', { tests: ['fail.js'] }),
            K('B', { tests: ['pass.js'] }),
            K('C', { tests: ['pass.js'], expect: 'survive' }),
            K('D', { tests: ['pass.js', 'fail.js'] })
        ], { root: dir, log });
        assert.deepEqual(real, { killed: 2, survived: 2, invalid: 0, unrestored: 0, checked: 0, total: 4 });
        assert.match(lines[0], /^killed\(fail=1\)\s+A$/);
        assert.equal(lines[1], 'SURVIVED(測試仍綠)                     B');
        assert.match(lines[2], /^survived\(如預期:兩道保險\)\s+C$/);
        assert.match(lines[3], /^killed\(fail=1\)\s+D$/);
        assert.equal(fs.readFileSync(path.join(dir, 'mod.js'), 'utf8'), ORIGINAL);
        assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith('.mut-backup')), []);

        // 暫存清理:經函式庫呼叫(預設)不清;指令列工具打開了才清,而且只清 sweepDir 之下的 ——
        // 直接在系統暫存底下、別的測試檔的目錄不動(整套測試平行跑的時候,那就是別人正在用的目錄)
        const decoys = () => fs.readFileSync(path.join(dir, 'decoy.txt'), 'utf8').split('\n').map(p => path.join(p, 'live'));
        const drop = live => fs.rmSync(path.dirname(live), { recursive: true, force: true });
        await runMutations([K('E', { tests: ['busy.js'] })], { root: dir, log: () => {} });
        assert.deepEqual(decoys().map(p => fs.existsSync(p)), [true, true], '預設不碰這一輪新出現的 up70-test-*');
        for (const live of decoys()) drop(live);
        await runMutations([K('F', { tests: ['busy.js'] })], { root: dir, log: () => {}, sweepPrefixes: ['up70-test-'], sweepDir: dir });
        assert.deepEqual(decoys().map(p => fs.existsSync(p)), [false, true], '打開清理:sweepDir 之下的被清掉,系統暫存底下的不動');
        drop(decoys()[1]);
        assert.equal(fs.existsSync(dir), true, '呼叫端自己的目錄(開始前就在)不動');

        // 上一次被強制中止:備份是原檔、工作區是變異體 → 下一次執行同一項時先復原
        write('mod.js', MUTATED);
        write('mod.js.mut-backup', ORIGINAL);
        lines.length = 0;
        const recovered = await runMutations([K('A', { tests: ['fail.js'] })], { root: dir, log });
        assert.deepEqual(recovered, { killed: 1, survived: 0, invalid: 0, unrestored: 0, checked: 0, total: 1 });
        assert.match(lines[0], /^⚠ 發現上次中斷留下的備份,已先還原 mod\.js$/);
        assert.equal(fs.readFileSync(path.join(dir, 'mod.js'), 'utf8'), ORIGINAL);
        assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith('.mut-backup')), []);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
