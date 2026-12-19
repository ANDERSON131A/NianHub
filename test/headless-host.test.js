// headless-host.test.js — 無頭宿主(examples/headless/host.mjs):背景服務範例的保證
// 子進程實跑:沒有終端機、標準輸入關著也不關機;走列通道收訊;停機走 kernel.stop(),最後一則一定落盤;
// 重啟讀回;刻意缺少第一方插件時,「內核在跑,但指令不可用」從日誌看得出來。
// 隔離:資料目錄、使用者插件目錄、工作目錄都在暫存;只載 repo 的第一方目錄(駕駛員 _headless-harness.mjs 負責)。
import './_no-net-loopback.js';   // 離線守衛(只放行迴圈)
import './_env.js';               // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOST_ENTRY, REPO, startHost, stopHost, say, workspace, contentsOnDisk } from './_headless-harness.mjs';

const SAY_ENTRY = fileURLToPath(new URL('../examples/headless/say.mjs', import.meta.url));
const T = { timeout: 30000 };

// 一個工作區 + 一個宿主;收尾時宿主若還活著就收掉,再清掉暫存
async function setup(t, options = {}) {
    const work = workspace('host');
    let host = null;
    t.after(async () => {
        if (host) {
            if (host.child.exitCode === null && host.child.signalCode === null) {
                host.child.kill();
                await host.exited;
            }
            host.cleanup();
        }
        work.remove();
    });
    host = await startHost({ dataDir: work.dataDir, pluginsDir: work.pluginsDir, ...options });
    return { work, host };
}

// 開一條只聽不說的連線,收集收到的行(readline 在連上之後才接:它會把串流的錯誤轉發到介面自己身上)
function listener(port) {
    const lines = [];
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const connected = new Promise((resolve, reject) => { socket.once('connect', resolve); socket.on('error', reject); });
    connected.then(() => {
        readline.createInterface({ input: socket, crlfDelay: Infinity, terminal: false })
            .on('line', line => lines.push(line))
            .on('error', () => {});
    });
    return { lines, connected, close: () => new Promise(resolve => { socket.on('close', resolve); socket.end(); }) };
}

const until = async (done, timeout = 5000) => {
    const t0 = Date.now();
    while (!done()) {
        if (Date.now() - t0 > timeout) throw new Error('等不到預期的狀態');
        await new Promise(resolve => setTimeout(resolve, 20));
    }
};

// 一個沒有人在聽的埠:先綁再放掉
const freePort = () => new Promise(resolve => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
    });
});

test('列通道:!ping 得到回覆;一般訊息沒有回覆、靜默歸檔;頻道與身分寫在行裡', T, async t => {
    const repoData = path.join(REPO, 'tempjson');
    const snapshot = () => (fs.existsSync(repoData) ? fs.readdirSync(repoData).sort().join('|') : '');
    const before = snapshot();
    const { work, host } = await setup(t);

    assert.match(host.stderr(), /列通道已就緒 \| 位址: tcp:\/\/127\.0\.0\.1:\d+/, '就緒的判準出現在 stderr');
    assert.deepEqual(await say(host.port, ['!ping']), ['[general] ancraftbot: 🏓 Pong!']);
    assert.deepEqual(await say(host.port, ['#tech alice:想在陽台種薄荷'], { wait: 200 }), [], '對話訊息靜默歸檔,沒有回覆');

    const stopped = await stopHost(host);
    assert.equal(stopped.code, 0);
    assert.deepEqual(await contentsOnDisk('tech', work.dataDir), ['想在陽台種薄荷']);
    assert.equal(snapshot(), before, 'repo 真實的資料目錄沒有變動');
    assert.equal(host.stdout(), '', '對話內容不寫 stdout');
});

test('stdin 結束不關機:關著標準輸入、送完 EOF,宿主還在、照樣收訊', T, async t => {
    const { host } = await setup(t);

    host.child.stdin.end();
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(host.child.exitCode, null, '標準輸入結束之後行程還在');
    assert.deepEqual(await say(host.port, ['!ping']), ['[general] ancraftbot: 🏓 Pong!']);

    assert.equal((await stopHost(host)).code, 0);
});

test('停機走 kernel.stop():日誌說明原因、結束碼 0,還沒等到防抖的最後一則也在磁碟上', T, async t => {
    const { work, host } = await setup(t);

    await say(host.port, ['想在陽台種薄荷'], { wait: 50 });      // 不等落盤的防抖(預設 300 毫秒)就停機
    const stopped = await stopHost(host);

    assert.equal(stopped.code, 0);
    assert.match(host.stderr(), /收到 ipc:stop,關閉中…/);
    assert.deepEqual(await contentsOnDisk('general', work.dataDir), ['想在陽台種薄荷']);
});

test('重啟後讀回:舊內容在、新內容接得上,頻道直接從容器檔載入(沒有冷啟動)', T, async t => {
    const work = workspace('restart');
    const started = [];
    t.after(async () => {
        for (const host of started) {
            if (host.child.exitCode === null && host.child.signalCode === null) {
                host.child.kill();
                await host.exited;
            }
            host.cleanup();
        }
        work.remove();
    });
    const launch = async () => { const host = await startHost({ dataDir: work.dataDir, pluginsDir: work.pluginsDir }); started.push(host); return host; };

    const first = await launch();
    await say(first.port, ['想在陽台種薄荷'], { wait: 100 });
    assert.match(first.stderr(), /頻道 general 冷啟動:歷史重建 0 則 → 0 個話題/, '第一次:沒有容器檔,向接入層要歷史');
    assert.equal((await stopHost(first)).code, 0);

    const second = await launch();
    await say(second.port, ['薄荷需要多少陽光'], { wait: 100 });
    assert.doesNotMatch(second.stderr(), /冷啟動/, '容器檔在,就不向接入層要歷史');
    assert.equal((await stopHost(second)).code, 0);

    assert.deepEqual(await contentsOnDisk('general', work.dataDir), ['想在陽台種薄荷', '薄荷需要多少陽光']);
});

test('列通道的規矩:/quit 只結束那一條連線;所有連線看到同一份輸出;/join 與 /pin 不支援', T, async t => {
    const { host } = await setup(t);

    const quit = net.createConnection({ host: '127.0.0.1', port: host.port });
    const closed = new Promise(resolve => quit.on('close', resolve));
    await new Promise(resolve => quit.on('connect', resolve));
    quit.write('/quit\n');
    await closed;
    assert.equal(host.child.exitCode, null, '服務還在');

    const other = listener(host.port);
    await other.connected;
    assert.deepEqual(await say(host.port, ['!ping']), ['[general] ancraftbot: 🏓 Pong!']);
    await until(() => other.lines.length >= 1);
    assert.deepEqual(other.lines, ['[general] ancraftbot: 🏓 Pong!'], '旁邊的連線也看得到');
    await other.close();

    assert.deepEqual(await say(host.port, ['/pin'], { wait: 200 }), ['[headless] 這裡不支援 /join 與 /pin:頻道請寫在開頭(#頻道 使用者:內容)']);
});

test('刻意缺少第一方插件:內核在跑、!ping 沒有回應、日誌說 0 個插件;一般訊息照常歸檔', T, async t => {
    const empty = workspace('nofirst');            // 借它那個空目錄充當「沒有第一方插件」
    t.after(() => empty.remove());
    const { work, host } = await setup(t, { firstPartyDir: empty.pluginsDir });

    assert.match(host.stderr(), /已載入 0 個插件:\(無 — 純結構化模式\)/);
    assert.deepEqual(await say(host.port, ['!ping'], { wait: 300 }), []);
    await say(host.port, ['這是一般對話'], { wait: 100 });
    assert.equal((await stopHost(host)).code, 0);
    // 沒有閘門認領,「指令」也只是普通訊息:沒有回應,而且照樣歸檔 —— 這就是「內核在跑,但指令不可用」
    assert.deepEqual(await contentsOnDisk('general', work.dataDir), ['!ping', '這是一般對話']);
});

test('設錯的環境變數:啟動前擋下、結束碼 1,逐項指出變數與規則、不含值', T, async t => {
    const work = workspace('bad-setting');
    t.after(() => work.remove());
    await assert.rejects(
        startHost({ dataDir: work.dataDir, pluginsDir: work.pluginsDir, env: { UP70_JOIN_THRESHOLD: 'not-a-number', UP70_BREAKER_LIMIT: '0' } }),
        error => {
            assert.equal(error.exit.code, 1);
            assert.match(error.stderr, /設定錯誤:UP70_JOIN_THRESHOLD 必須是 0 到 1 之間的數字/);
            assert.match(error.stderr, /設定錯誤:UP70_BREAKER_LIMIT 必須是 1 以上的整數/);
            assert.doesNotMatch(error.stderr, /not-a-number/);
            return true;
        }
    );
    assert.equal(fs.existsSync(path.join(work.dataDir, 'general.cbox')), false, '沒有寫出任何資料');
});

test('埠被占用:結束碼 1,日誌說 EADDRINUSE;先啟動的宿主不受影響', T, async t => {
    const { host } = await setup(t);
    const other = workspace('busy');
    t.after(() => other.remove());

    await assert.rejects(
        startHost({ dataDir: other.dataDir, pluginsDir: other.pluginsDir, port: host.port }),
        error => error.exit.code === 1 && /啟動失敗\(EADDRINUSE\)/.test(error.stderr)
    );
    assert.equal(host.child.exitCode, null, '先啟動的宿主還在');
    assert.deepEqual(await say(host.port, ['!ping']), ['[general] ancraftbot: 🏓 Pong!']);
});

test('IPC 頻道斷開同樣關機(監督程式不見了,宿主跟著收)', T, async t => {
    const { host } = await setup(t);

    host.child.disconnect();
    const stopped = await host.exited;

    assert.equal(stopped.code, 0);
    assert.match(host.stderr(), /收到 ipc:disconnect,關閉中…/);
});

test('SIGTERM:正常關機、結束碼 0,停機前最後一則落盤', {
    timeout: 30000,
    skip: process.platform === 'win32' ? 'Windows 的 kill 不經過 SIGTERM 的處理常式' : false
}, async t => {
    const { work, host } = await setup(t);

    await say(host.port, ['停機前最後一則'], { wait: 50 });
    host.child.kill('SIGTERM');
    const stopped = await host.exited;

    assert.equal(stopped.code, 0);
    assert.match(host.stderr(), /收到 SIGTERM,關閉中…/);
    assert.deepEqual(await contentsOnDisk('general', work.dataDir), ['停機前最後一則']);
});

test('用戶端 say.mjs:回覆印在 stdout;靜默歸檔的訊息沒有回覆、結束碼 0', T, async t => {
    const { host } = await setup(t);

    const pong = spawnSync(process.execPath, [SAY_ENTRY, '--port', String(host.port), '--wait', '200', '!ping'], { encoding: 'utf8' });
    assert.equal(pong.status, 0, pong.stderr);
    assert.equal(pong.stdout, '[general] ancraftbot: 🏓 Pong!\n');

    const quiet = spawnSync(process.execPath, [SAY_ENTRY, '--port', String(host.port), '--wait', '100', '一般訊息'], { encoding: 'utf8' });
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.equal(quiet.stdout, '');
});

test('say.mjs 連不上(沒有宿主在聽):結束碼 1', T, async () => {
    const port = await freePort();
    const out = spawnSync(process.execPath, [SAY_ENTRY, '--port', String(port), '!ping'], { encoding: 'utf8' });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /連不上或已中斷 127\.0\.0\.1:\d+\(ECONNREFUSED\)/);
});

test('say.mjs 與 host.mjs 的用法錯誤:結束碼 2', T, async () => {
    const noLines = spawnSync(process.execPath, [SAY_ENTRY], { encoding: 'utf8' });
    assert.equal(noLines.status, 2);
    assert.match(noLines.stderr, /用法:/);

    const work = workspace('usage');
    try {
        const badPort = spawnSync(process.execPath, [HOST_ENTRY, '--port', 'abc'], { encoding: 'utf8', cwd: work.root });
        assert.equal(badPort.status, 2);
        assert.match(badPort.stderr, /用法:/);
    } finally {
        work.remove();
    }
});
