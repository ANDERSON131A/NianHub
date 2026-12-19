// transport-drill.test.js — 跨進程端點的隔離演練(tools/transport-drill.mjs)釘子:整套跑過、報表的形狀與結束碼、
// 演練目錄自己收掉(--keep 才留著)、報表不含訊息內容,以及用法錯誤不留下任何東西
import './_no-net-loopback.js';   // 離線守衛(只放行迴圈)
import './_env.js';              // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T = { timeout: 120000 };
const PREFIX = 'up70-test-drill-transport-';
const drillDirs = () => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith(PREFIX));
const cleanEnv = () => { const env = { ...process.env }; for (const key of Object.keys(env)) if (/^UP70_|^AGENT_/.test(key)) delete env[key]; return env; };
const run = args => spawnSync(process.execPath, [path.join(REPO, 'tools', 'transport-drill.mjs'), ...args], { cwd: REPO, env: cleanEnv(), encoding: 'utf8', timeout: 110000 });
const hasPython = spawnSync('python', ['-X', 'utf8', '-I', '-c', ''], { stdio: 'ignore' }).status === 0;

test('跨進程端點的隔離演練:待命 → stdio → TCP → 斷線 → 逾時 → 重連上限 → 設定錯 → 關機重啟,全部通過並收掉演練目錄', T, () => {
    const dirsBefore = drillDirs();
    const r = run([]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) assert.match(r.stdout, new RegExp(`^\\[${n}\\] `, 'm'), `報表要有第 ${n} 幕`);
    // 37 項:Python 那一幕 3 項;找不到 python 時那一幕改成略過 1 項
    assert.match(r.stdout, hasPython ? /^演練通過 ✓\(37 項\)$/m : /^演練通過 ✓\(36 項,略過 1 項\)$/m);
    assert.doesNotMatch(r.stdout, /\n  FAIL/, r.stdout);
    // 三種結果各自的行都在:派送中斷線記一次失敗、回執逾時也記一次(記成失敗、實際上做了)
    assert.match(r.stdout, /^  PASS  核心端記一次失敗:.*"失敗紀錄":1\}$/m);
    assert.match(r.stdout, /^  PASS  回應已經寫進話題,核心端仍記了一次逾時.*"逾時紀錄":1\}$/m);
    assert.match(r.stdout, /^  PASS  之後的訊息照常往返;每次逾時各記一行\(待對帳 2 筆\).*"逾時紀錄":2\}$/m);
    // 報表只有計數與識別碼:合成對話裡的字、worker 寫回的行都不會出現在報表裡
    // (端點的識別碼 transport:flaky/flaky 本來就會出現在檢查的名稱裡,所以 flaky 以整句回應的形狀當樣本)
    for (const word of ['第一句', '第二句', '第三句', '第四句', '第五句', '第六句', '第八句', '第九句', 'drop', '蝸牛', '再一句', '更早', '你好', 'echo: ', 'flaky: flaky: ']) {
        assert.ok(!r.stdout.includes(word) && !r.stderr.includes(word), `報表不該含「${word}」`);
    }
    assert.deepEqual(drillDirs().filter(name => !dirsBefore.includes(name)), [], '演練目錄要自己收掉');
});

test('--only <場次> 只跑指定的幾幕;--keep:演練目錄留著,報表的最後一行的前一行寫出它的位置', T, t => {
    const r = run(['--only', '1', '--keep']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const lines = r.stdout.trimEnd().split('\n');
    assert.match(lines.at(-1), /^演練通過 ✓\(2 項\)$/);
    assert.deepEqual(lines.filter(l => /^\[\d\] /.test(l)), ['[1] 沒有設定傳輸:傳輸層待命']);
    const kept = /^演練目錄保留:(.+)$/.exec(lines.at(-2))?.[1];
    assert.ok(kept, '要有「演練目錄保留:」那一行');
    t.after(() => fs.rmSync(kept, { recursive: true, force: true }));
    assert.ok(path.basename(kept).startsWith(PREFIX), `演練目錄的名稱不對:${path.basename(kept)}`);
    assert.deepEqual(fs.readdirSync(kept).sort(), ['data-1', 'plugins']);
    // 第 9 幕接回第 2 幕的資料目錄:只跑第 9 幕時如實略過
    const alone = run(['--only', '9']);
    assert.equal(alone.status, 0, alone.stdout + alone.stderr);
    assert.match(alone.stdout, /^  SKIP  這一幕需要第 2 幕的資料  — 沒有跑第 2 幕$/m);
    assert.match(alone.stdout, /^演練通過 ✓\(0 項,略過 1 項\)$/m);
});

test('用法錯誤 → 結束碼 2、說明原因;--help → 結束碼 0', () => {
    const dirsBefore = drillDirs();
    const bogus = run(['--bogus']);
    assert.equal(bogus.status, 2);
    assert.match(bogus.stderr, /無法辨識的選項:--bogus/);
    for (const args of [['--only'], ['--only', ''], ['--only', '0'], ['--only', '10'], ['--only', '5,x']]) {
        const bad = run(args);
        assert.equal(bad.status, 2, args.join(' '));
        assert.match(bad.stderr, /--only 要是 1 到 9 的場次編號/);
    }
    const help = run(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /用法:\n  node tools\/transport-drill\.mjs/);
    assert.deepEqual(drillDirs(), dirsBefore, '用法錯誤不該留下演練目錄');
});
