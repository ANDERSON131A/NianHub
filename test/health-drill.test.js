// health-drill.test.js — 健康狀態的隔離演練(tools/health-drill.mjs)釘子:整套跑過、報表的形狀與結束碼、
// 演練的暫存目錄自己收掉、報表不含訊息內容,以及用法錯誤不留下任何東西
import './_no-net.js';        // 離線守衛(這一支援演練不開任何連線)
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T = { timeout: 120000 };
const PREFIX = 'up70-test-health-drill-';
const drillDirs = () => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith(PREFIX));
const cleanEnv = () => { const env = { ...process.env }; for (const key of Object.keys(env)) if (/^UP70_|^AGENT_/.test(key)) delete env[key]; return env; };
const run = args => spawnSync(process.execPath, [path.join(REPO, 'tools', 'health-drill.mjs'), ...args], { cwd: REPO, env: cleanEnv(), encoding: 'utf8', timeout: 110000 });

test('健康狀態的隔離演練:基準 → 慢端點積壓 → 佇列上限 → 卡住的端點與逾時 → 熔斷 → 落盤失敗,全部通過並收掉暫存目錄', T, () => {
    const dirsBefore = drillDirs();
    const r = run(['--scale', '0.2']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    for (const n of [1, 2, 3, 4, 5, 6]) assert.match(r.stdout, new RegExp(`^\\[${n}\\] `, 'm'), `報表要有第 ${n} 幕`);
    assert.match(r.stdout, /^  PASS  快的端點幾乎不積壓、沒有失敗、全部送達  — \{"訊息":200,/m);
    assert.match(r.stdout, /^  PASS  積壓看得到.*"失敗":0\}$/m);
    assert.match(r.stdout, /^  PASS  積壓不超過上限 100  — \{"最大積壓":\d+\}$/m);
    assert.match(r.stdout, /^  PASS  超額的派發被略過並計數.*"略過":\d+,"送達":\d+,"逾時":0\}$/m);
    assert.match(r.stdout, /^  PASS  每一次都記成逾時\(6 次\),錯誤數也是 6;快的端點照常送達 6 則  — \{"逾時":6,"錯誤":6,"送達":6\}$/m);
    assert.match(r.stdout, /^  PASS  逾時不保證取消:背景的工作照樣做完\(6 次\)  — \{"做完":6\}$/m);
    assert.match(r.stdout, /^  PASS  熔斷跳開 1 次.*\{"熔斷":1,"略過批次":\d+\}$/m);
    assert.match(r.stdout, /^  PASS  失敗 3 次之後寫成功.*— \{"告警":3,"失敗":3,"類別":"ENOSPC","待寫入":0,"讀回":1\}$/m);
    assert.match(r.stdout, /^  PASS  一直失敗到重試用盡\(第 4 次\).*— \{"失敗":4,"用盡":1,"待寫入":1,"重試中":0\}$/m);
    assert.match(r.stdout, /^  PASS  恢復之後,下一則訊息的落盤把兩則一起寫出去,重新讀回.*— \{"讀回":2\}$/m);
    assert.doesNotMatch(r.stdout, /\n  FAIL/, r.stdout);
    assert.match(r.stdout, /^演練通過 ✓\(10 項\)$/m);
    assert.equal((r.stdout.match(/^  INFO  /gm) ?? []).length, 2, '兩行參考用的數字(記憶體峰值、熔斷前的回覆)');
    // 報表只有計數、時間與識別字:合成訊息的字不出現,告警的日誌行也不照錄(頻道與文字留在手冊)
    assert.ok(!r.stdout.includes('合成負載 ') && !r.stdout.includes('回覆 a') && !r.stdout.includes('頻道 load') && !r.stderr.includes('合成負載 '), '報表不該含訊息內容');
    assert.deepEqual(drillDirs().filter(name => !dirsBefore.includes(name)), [], '演練的暫存目錄要自己收掉');
});

test('用法錯誤 → 結束碼 2、說明原因;--help → 結束碼 0', () => {
    const dirsBefore = drillDirs();
    const bogus = run(['--bogus']);
    assert.equal(bogus.status, 2);
    assert.match(bogus.stderr, /無法辨識的選項:--bogus/);
    for (const args of [['--scale'], ['--scale', '0'], ['--scale', '11'], ['--scale', 'x']]) {
        const bad = run(args);
        assert.equal(bad.status, 2, args.join(' '));
        assert.match(bad.stderr, /--scale 要是 0\.1 到 10 之間的數字/);
    }
    const help = run(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /用法:\n  node tools\/health-drill\.mjs/);
    assert.deepEqual(drillDirs(), dirsBefore, '用法錯誤不該留下暫存目錄');
});
