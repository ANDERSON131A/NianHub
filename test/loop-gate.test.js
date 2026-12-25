// loop-gate.test.js — 回歸門檻(tools/loop-gate.mjs):引數與合計行的解析,以及以樣本專案實際執行 ——
// 分層、前面失敗後面略過、沒有編譯器時型別檢查記成略過、變異檢查的判定與工作區比對、逾時連同行程樹結束
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findSh, mutationVerdict, parseArgs, parseMutationSummary, parseTestSummary } from '../tools/loop-gate.mjs';

const SCRIPT = fileURLToPath(new URL('../tools/loop-gate.mjs', import.meta.url));
const FAKE_TOOLS = ['gen-docs', 'types-check', 'agent-mutate', 'core-mutate'];

// 樣本專案:門檻是真正的腳本(複製進去,它的根目錄就跟著落在樣本裡),其餘的腳本以小道具代替
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-loop-gate-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const tools = path.join(dir, 'tools');
    fs.mkdirSync(tools);
    fs.mkdirSync(path.join(dir, 'test'));
    fs.copyFileSync(SCRIPT, path.join(tools, 'loop-gate.mjs'));
    const grandchild = "require('node:fs').writeFileSync(process.env.GATE_PID_FILE, String(process.pid)); setInterval(() => {}, 1000)";
    for (const name of FAKE_TOOLS) {
        fs.writeFileSync(path.join(tools, `${name}.mjs`), `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const name = ${JSON.stringify(name)};
const mode = process.env.GATE_FIXTURE ?? '';
const lines = { 'gen-docs': '[docs] 文件同步', 'types-check': '型別檢查:0 個診斷', 'agent-mutate': '合計:26 殺死 · 1 存活 · 0 無效', 'core-mutate': '合計:75 殺死 · 0 存活 · 0 無效' };
const exits = { 'gen-docs': 0, 'types-check': 0, 'agent-mutate': 0, 'core-mutate': 0 };
if (mode === 'hang') {
    // 抱住繼承輸出管的孫行程:只結束直接的子行程,門檻會一直等下去
    spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'inherit', 'inherit'] });
} else {
    if (mode === 'survive' && name === 'agent-mutate') lines[name] = '合計:20 殺死 · 7 存活 · 0 無效';
    if (mode === 'invalid' && name === 'agent-mutate') { lines[name] = '合計:26 殺死 · 0 存活 · 1 無效'; exits[name] = 2; }
    if (mode === 'no-ts' && name === 'types-check') exits[name] = 2;
    if (mode === 'dirty' && name === 'agent-mutate') fs.writeFileSync(new URL('./stray.txt', import.meta.url), '變異體沒有還原');
    console.log(lines[name]);
    process.exit(mode === 'fail' ? 1 : exits[name]);
}
`);
    }
    // 模組名稱以字串接出來:約定檢查讀的是原始文字,這裡不能出現從 node:test 拿 test 的字面
    const importTest = `import { test } from ${JSON.stringify('node:test')};`;
    for (const [file, label] of [['agent-config.test.js', '助手設定'], ['zz-other.test.js', '其他']]) {
        fs.writeFileSync(path.join(dir, 'test', file), `${importTest}\ntest('${label}', () => { if (process.env.GATE_FIXTURE === 'fail') throw new Error('fixture'); });\n`);
    }
    fs.writeFileSync(path.join(dir, 'test.sh'), '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(path.join(dir, '.gitignore'), '.logs/\n');
    const git = args => {
        const run = spawnSync('git', ['-c', 'user.name=gate', '-c', 'user.email=gate@example.invalid', ...args], { cwd: dir, encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        return run.stdout.trim();
    };
    git(['init', '--quiet']);
    git(['add', '.']);
    git(['commit', '--quiet', '--allow-empty', '-m', 'init']);
    return { dir, commit: git(['rev-parse', 'HEAD']) };
}

// 子行程不帶 NODE_TEST_CONTEXT:自己就在 node --test 之下時,巢狀執行器的輸出會變成子行程的規格
function run(dir, args, env = {}) {
    const childEnv = { ...process.env, ...env };
    delete childEnv.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, [path.join(dir, 'tools', 'loop-gate.mjs'), ...args], { cwd: dir, encoding: 'utf8', env: childEnv, timeout: 60_000 });
    return { ...run, result: run.stdout.trim() ? JSON.parse(run.stdout) : null };
}

test('引數:預設 strong;逾時、typescript.js 的路徑與存活上限可指定;認不得的引數與不合理的值都報錯', () => {
    assert.deepEqual(parseArgs([]), { tier: 'strong', stepTimeout: 0, typescript: null, allowSurvived: null });
    assert.deepEqual(parseArgs(['--tier', 'release', '--step-timeout', '5000', '--typescript', 'C:/ts/typescript.js', '--allow-survived', '3']),
        { tier: 'release', stepTimeout: 5000, typescript: 'C:/ts/typescript.js', allowSurvived: 3 });
    assert.throws(() => parseArgs(['--tier', 'bogus']), /--tier 必須是 quick\|strong\|release/);
    assert.throws(() => parseArgs(['--step-timeout', '-1']), /--step-timeout 必須是非負整數/);
    assert.throws(() => parseArgs(['--allow-survived', 'x']), /--allow-survived 必須是非負整數/);
    assert.throws(() => parseArgs(['--typescript']), /--typescript 後面要接/);
    assert.throws(() => parseArgs(['--wat']), /無法辨識的引數 --wat/);
});

test('合計行的解析:node:test 的兩種輸出都認,巢狀執行器先印的那組不採;變異檢查的合計行', () => {
    assert.deepEqual(parseTestSummary('ℹ tests 2\nℹ pass 2\n'), { tests: 2, pass: 2, fail: null, cancelled: null, skipped: null, todo: null });
    assert.deepEqual(parseTestSummary('# tests 3\n# pass 2\n# fail 1\n# skipped 1\n'),
        { tests: 3, pass: 2, fail: 1, cancelled: null, skipped: 1, todo: null });
    assert.equal(parseTestSummary('ℹ tests 2\nℹ tests 12\n').tests, 12);
    assert.deepEqual(parseMutationSummary('\n合計:26 殺死 · 1 存活 · 0 無效\n'), { killed: 26, survived: 1, invalid: 0 });
    assert.equal(parseMutationSummary('沒有合計行'), null);
});

test('變異檢查的判定:無效的變異體與超出上限的存活都算失敗', () => {
    assert.equal(mutationVerdict({ mutations: { killed: 26, survived: 1, invalid: 0 } }, 1), null);
    assert.match(mutationVerdict({ mutations: { killed: 25, survived: 2, invalid: 0 } }, 1), /存活的變異體 2 項,超過上限 1/);
    assert.match(mutationVerdict({ mutations: { killed: 26, survived: 0, invalid: 1 } }, 1), /有 1 項變異無效/);
    assert.match(mutationVerdict({ mutations: null }, 1), /認不出變異檢查的合計行/);
});

test('strong:單元、文件、型別、agent 變異、diff 照序執行;stdout 只有一行 JSON', (t) => {
    const { dir, commit } = fixture(t);
    const r = run(dir, ['--tier', 'strong']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim().split('\n').length, 1, 'stdout 必須只有一行 JSON');
    assert.equal(r.result.ok, true);
    assert.equal(r.result.failed, null);
    assert.equal(r.result.commit, commit);
    assert.deepEqual(Object.keys(r.result).sort(), ['commit', 'dirty', 'failed', 'ms', 'node', 'ok', 'repo', 'schema', 'steps', 'tests', 'tier', 'tool', 'untracked'],
        '結果的欄位是給別的程式讀的介面,不帶內部欄位');
    assert.deepEqual({ dirty: r.result.dirty, untracked: r.result.untracked }, { dirty: 0, untracked: [] });
    assert.deepEqual(r.result.steps.map(step => [step.id, step.ok]), [
        ['unit', true], ['docs', true], ['types', true], ['agent-mutate', true], ['diff', true]
    ]);
    assert.equal(r.result.tests.tests, 2);
    assert.deepEqual(r.result.steps[3].mutations, { killed: 26, survived: 1, invalid: 0 });
    for (const step of r.result.steps) assert.ok(step.log === null || fs.existsSync(path.join(dir, step.log)), `${step.id} 的輸出要留存`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.logs', 'loop-gate', 'last.json'), 'utf8')).ok, true);
});

test('quick:只跑文件同步與助手插件的測試檔', (t) => {
    const { dir } = fixture(t);
    const r = run(dir, ['--tier', 'quick']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.result.steps.map(step => step.id), ['docs', 'agent-tests']);
    assert.equal(r.result.tests.tests, 1, '只跑 agent-* 的測試檔');
});

test('前面失敗就停:後面的步驟記成略過、不執行', (t) => {
    const { dir } = fixture(t);
    const r = run(dir, [], { GATE_FIXTURE: 'fail' });
    assert.equal(r.status, 1);
    assert.equal(r.result.failed, 'unit');
    assert.deepEqual(r.result.steps.map(step => [step.id, step.ok, step.skipped ?? false]), [
        ['unit', false, false], ['docs', false, true], ['types', false, true], ['agent-mutate', false, true], ['diff', false, true]
    ]);
    assert.equal(fs.existsSync(path.join(dir, '.logs', 'loop-gate', 'docs.log')), false, '略過的步驟不留紀錄');
});

test('這台機器沒有 typescript.js:型別檢查記成略過,不算失敗', (t) => {
    const { dir } = fixture(t);
    const r = run(dir, ['--tier', 'strong'], { GATE_FIXTURE: 'no-ts' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.result.steps[2], { id: 'types', ok: true, skipped: true, reason: '沒有 typescript.js', exitCode: 2, timedOut: false, ms: r.result.steps[2].ms, log: '.logs/loop-gate/types.log' });
});

test('變異檢查:存活的變異體超過上限即失敗;--allow-survived 可以放寬', (t) => {
    const { dir } = fixture(t);
    const strict = run(dir, ['--tier', 'strong'], { GATE_FIXTURE: 'survive' });
    assert.equal(strict.status, 1);
    assert.equal(strict.result.failed, 'agent-mutate');
    assert.match(strict.result.steps[3].error, /存活的變異體 7 項,超過上限 1/);
    const lenient = run(dir, ['--tier', 'strong', '--allow-survived', '7'], { GATE_FIXTURE: 'survive' });
    assert.equal(lenient.status, 0, lenient.stderr);
});

test('變異檢查:無效的變異體,以及檢查之後工作區被弄髒,都算失敗', (t) => {
    const { dir } = fixture(t);
    const invalid = run(dir, ['--tier', 'strong'], { GATE_FIXTURE: 'invalid' });
    assert.equal(invalid.result.failed, 'agent-mutate');
    assert.deepEqual(invalid.result.steps[3].mutations, { killed: 26, survived: 0, invalid: 1 });

    const other = fixture(t);
    const dirty = run(other.dir, ['--tier', 'strong'], { GATE_FIXTURE: 'dirty' });
    assert.equal(dirty.status, 1);
    assert.equal(dirty.result.failed, 'agent-mutate');
    assert.equal(dirty.result.steps[3].worktreeChanged, true);
});

test('逾時:卡住的步驟連同抱住輸出管的孫行程一起結束,整個門檻照樣收尾', (t) => {
    const { dir } = fixture(t);
    const pidFile = path.join(dir, 'grandchild.pid');
    const started = Date.now();
    const r = run(dir, ['--tier', 'quick', '--step-timeout', '1500'], { GATE_FIXTURE: 'hang', GATE_PID_FILE: pidFile });
    assert.ok(Date.now() - started < 20_000, '逾時之後門檻要結束,不跟著吊住');
    assert.equal(r.status, 1);
    assert.equal(r.result.steps[0].timedOut, true);
    assert.equal(r.result.failed, 'docs');
    assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0), '孫行程也要一併結束');
});

test('release:多了 core 變異與 test.sh', (t) => {
    if (!findSh()) return t.skip('這個環境沒有 sh');
    const { dir } = fixture(t);
    const r = run(dir, ['--tier', 'release']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.result.steps.map(step => step.id), ['unit', 'docs', 'types', 'agent-mutate', 'core-mutate', 'testsh', 'diff']);
});

test('無法辨識的引數以結束碼 2 結束,stdout 不輸出', (t) => {
    const { dir } = fixture(t);
    for (const args of [['--tier', 'bogus'], ['--wat']]) {
        const r = run(dir, args);
        assert.equal(r.status, 2, args.join(' '));
        assert.equal(r.stdout, '');
        assert.match(r.stderr, /用法:node tools\/loop-gate\.mjs/);
    }
});
