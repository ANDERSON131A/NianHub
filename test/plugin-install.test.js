// plugin-install.test.js — 插件的安裝、整批熱重載、停用、移除與失敗隔離(部署計畫書 DEP-4 的驗收釘子)
// 以 examples/plugins 的兩支範例,在無頭宿主上走一遍:一則輸入只收到一次預期回應;重載兩次仍只回一次;
// 停用之後閘門與端點消失、一般訊息照常歸檔;一支插件載入失敗時定位得出是哪一支,其餘照常;
// setup 中途失敗不留半套(已註冊的閘門回滾);監督程式把標準輸入的 reload / stop 轉成 IPC 訊息。
// 隔離同 headless-host.test.js:資料、插件目錄、工作目錄都在暫存。
import './_no-net-loopback.js';   // 離線守衛(只放行迴圈)
import './_env.js';               // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REPO, startHost, stopHost, say, reloadHost, workspace, contentsOnDisk } from './_headless-harness.mjs';

const EXAMPLES = path.join(REPO, 'examples', 'plugins');
const SUPERVISOR_ENTRY = path.join(REPO, 'examples', 'headless', 'supervise.mjs');
const T = { timeout: 30000 };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const install = (work, ...names) => { for (const name of names) fs.copyFileSync(path.join(EXAMPLES, name), path.join(work.pluginsDir, name)); }
const write = (work, name, body) => fs.writeFileSync(path.join(work.pluginsDir, name), `${body}\n`);
const PONG = '[general] ancraftbot: 🏓 Pong!';
const ASKED = '[general] ancraftbot: 你問的是:現在幾點';
const sorted = values => [...values].sort();
// 「插件重載完成」那一行(去掉結尾的毫秒數)正好是 text
const reloadLine = (since, text) => since.some(l => l.replace(/\(\d+ 毫秒\)$/, '') === `[INFO] [kernel] 插件重載完成:${text}`);

// 一個工作區(prepare 先放插件)+ 一個宿主;收尾時宿主若還活著就收掉,再清掉暫存
async function setup(t, prepare = () => {}) {
    const work = workspace('plugin-install');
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
    prepare(work);
    host = await startHost({ dataDir: work.dataDir, pluginsDir: work.pluginsDir });
    return { work, host };
}

// 以監督程式拉起宿主(隔離同治具);收尾時若還活著,以標準輸入的 stop 收掉 —— 經 IPC,Windows 上也收得乾淨
function startSupervisor(work, t) {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^UP70_|^AGENT_/.test(key)) delete env[key];
    const child = spawn(process.execPath, [SUPERVISOR_ENTRY, '--port', '0'], {
        cwd: work.root,
        env: { ...env, UP70_DATA_DIR: work.dataDir, UP70_PLUGINS_DIR: work.pluginsDir, UP70_PLUGINS_D_DIR: path.join(REPO, 'plugins.d') },
        stdio: ['pipe', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) { child.stdin.write('stop\n'); await Promise.race([exited, sleep(5000)]); }
        work.remove();
    });
    const text = () => stderr;
    return {
        child, exited, text,
        async until(pattern) {
            const t0 = Date.now();
            while (!pattern.test(text())) {
                if (child.exitCode !== null || child.signalCode !== null) throw Object.assign(new Error('監督程式提早結束'), { stderr: text() });
                if (Date.now() - t0 > 20000) throw new Error(`等不到 ${pattern}`);
                await sleep(20);
            }
            return pattern.exec(text());
        }
    };
}

test('安裝範例:載入清單多出兩支;一則輸入只收到一次預期回應;一般訊息不回', T, async t => {
    const { host } = await setup(t, work => install(work, 'hello.mjs', 'ask.mjs'));
    const log = host.stderr();
    assert.match(log, /\[PluginLoader\] 已載入 ask\(ancp 1\.0,0 個端點,1 個閘門\)/);
    assert.match(log, /\[PluginLoader\] 已載入 hello\(ancp 1\.0,1 個端點\)/);
    assert.match(log, /已載入 5 個插件:agent, commands, transport, ask, hello/);
    assert.deepEqual(await say(host.port, ['?現在幾點']), [ASKED]);
    assert.deepEqual(await say(host.port, ['#general alice:哈囉大家']), ['[general] hello: 哈囉,alice!']);
    assert.deepEqual(await say(host.port, ['想在陽台種薄荷']), []);
    assert.deepEqual(await say(host.port, ['!ping']), [PONG]);
    assert.equal((await stopHost(host)).code, 0);
});

test('整批熱重載兩次:每次都重新載入五支、端點與閘門沒有重複登記,回應仍然只有一次', T, async t => {
    const { host } = await setup(t, work => install(work, 'hello.mjs', 'ask.mjs'));
    for (const round of [1, 2]) {
        const reloaded = await reloadHost(host);
        const lines = reloaded.since.join(' | ');
        assert.equal(reloaded.ok, true, `第 ${round} 次:${lines}`);
        assert.ok(reloaded.since.includes('[INFO] [kernel] 收到 ipc:reload,重載插件…'), lines);
        assert.ok(reloadLine(reloaded.since, '5 個插件:agent, commands, transport, ask, hello'), lines);
        // 每一支都剛好重新載入一次;重複登記會在這裡變成第二行「已載入」或一行錯誤
        assert.equal(reloaded.since.filter(l => /\[PluginLoader\] 已載入 hello\(/.test(l)).length, 1, lines);
        assert.equal(reloaded.since.filter(l => /\[PluginLoader\] 已載入 ask\(/.test(l)).length, 1, lines);
        assert.equal(reloaded.since.filter(l => /\[ERROR\]/.test(l)).length, 0, lines);
        assert.deepEqual(await say(host.port, ['?現在幾點']), [ASKED]);
        assert.deepEqual(await say(host.port, ['#general bob:哈囉']), ['[general] hello: 哈囉,bob!']);
        assert.deepEqual(await say(host.port, ['!ping']), [PONG]);
    }
    assert.equal((await stopHost(host)).code, 0);
});

test('停用(改副檔名)後重載:閘門與端點消失,原本會被攔下的訊息改為一般對話歸檔', T, async t => {
    const { work, host } = await setup(t, work => install(work, 'hello.mjs', 'ask.mjs'));
    assert.deepEqual(await say(host.port, ['想在陽台種薄荷']), []);        // 先讓頻道載入(閘門還在時冷啟動)
    assert.deepEqual(await say(host.port, ['?現在幾點']), [ASKED]);
    for (const name of ['hello.mjs', 'ask.mjs']) fs.renameSync(path.join(work.pluginsDir, name), path.join(work.pluginsDir, `${name}.disabled`));
    const reloaded = await reloadHost(host);
    assert.ok(reloadLine(reloaded.since, '3 個插件:agent, commands, transport'), reloaded.since.join(' | '));
    assert.deepEqual(await say(host.port, ['?現在幾點']), []);
    assert.deepEqual(await say(host.port, ['#general carol:哈囉']), []);
    assert.equal((await stopHost(host)).code, 0);
    // 閘門不在了:「?」開頭的訊息進了話題;端點不在了:說「哈囉」沒有回覆;被閘門認領過的那一則不在話題裡
    assert.deepEqual(sorted(await contentsOnDisk('general', work.dataDir)), ['?現在幾點', '哈囉', '想在陽台種薄荷']);
});

test('停用閘門之後,還沒載入的頻道才冷啟動:接入層歷史裡原本被它攔下的訊息與回覆會被重建進話題', T, async t => {
    // 重播以閘門的 peek 判斷「哪些舊內容不進話題」—— 閘門已經不在,就沒有人認領它們(其後的歸檔觸發冷啟動)
    const { work, host } = await setup(t, work => install(work, 'hello.mjs', 'ask.mjs'));
    assert.deepEqual(await say(host.port, ['?現在幾點']), [ASKED]);        // 被認領:頻道此時還沒載入
    for (const name of ['hello.mjs', 'ask.mjs']) fs.renameSync(path.join(work.pluginsDir, name), path.join(work.pluginsDir, `${name}.disabled`));
    await reloadHost(host);
    assert.deepEqual(await say(host.port, ['?現在幾點']), []);
    assert.equal((await stopHost(host)).code, 0);
    assert.deepEqual(sorted(await contentsOnDisk('general', work.dataDir)), ['?現在幾點', '?現在幾點', '你問的是:現在幾點']);
});

test('移除:刪掉檔案再重載,與停用相同', T, async t => {
    const { work, host } = await setup(t, work => install(work, 'hello.mjs', 'ask.mjs'));
    assert.deepEqual(await say(host.port, ['想在陽台種薄荷']), []);
    for (const name of ['hello.mjs', 'ask.mjs']) fs.rmSync(path.join(work.pluginsDir, name));
    const reloaded = await reloadHost(host);
    assert.ok(reloadLine(reloaded.since, '3 個插件:agent, commands, transport'), reloaded.since.join(' | '));
    assert.deepEqual(await say(host.port, ['?現在幾點']), []);
    assert.deepEqual(await say(host.port, ['#general carol:哈囉']), []);
    assert.equal((await stopHost(host)).code, 0);
    assert.deepEqual(sorted(await contentsOnDisk('general', work.dataDir)), ['?現在幾點', '哈囉', '想在陽台種薄荷']);
});

test('一支插件載入失敗:日誌指出是哪一個檔案、原因;其餘插件(含範例)照常;setup 中途失敗不留半套', T, async t => {
    const { work, host } = await setup(t, work => {
        install(work, 'hello.mjs');
        write(work, 'broken.mjs', 'export default { id: "broken", ancp: "1.0", async setup() { throw new Error("boom"); } };');
        // 註冊了一個「什麼都認領」的閘門之後才拋錯:回滾若失敗,頻道會被它整個攔下
        write(work, 'half.mjs', 'export default { id: "half", ancp: "1.0", async setup(ctx) { ctx.registerGate({ peek: () => true, handle() {} }); throw new Error("half way"); } };');
    });
    const log = host.stderr();
    assert.match(log, /\[ERROR\] \[kernel\] \[PluginLoader\] 載入失敗 broken\.mjs: setup 拋錯: boom/);
    assert.match(log, /\[ERROR\] \[kernel\] \[PluginLoader\] 載入失敗 half\.mjs: setup 拋錯: half way/);
    assert.match(log, /已載入 4 個插件:agent, commands, transport, hello/);
    assert.deepEqual(await say(host.port, ['!ping']), [PONG]);
    assert.deepEqual(await say(host.port, ['#general alice:哈囉']), ['[general] hello: 哈囉,alice!']);
    assert.deepEqual(await say(host.port, ['想在陽台種薄荷']), []);
    assert.equal((await stopHost(host)).code, 0);
    assert.deepEqual(sorted(await contentsOnDisk('general', work.dataDir)), ['哈囉', '哈囉,alice!', '想在陽台種薄荷']);
});

test('id 與第一方插件相同:使用者插件報錯、不覆蓋;指令照常', T, async t => {
    const { work, host } = await setup(t, work => {
        write(work, 'dup.mjs', 'export default { id: "commands", ancp: "1.0", async setup(ctx) { ctx.registerGate({ peek: () => true, handle() {} }); } };');
    });
    const log = host.stderr();
    assert.match(log, /\[ERROR\] \[kernel\] \[PluginLoader\] 載入失敗 dup\.mjs: 插件 id 重複 "commands"/);
    assert.match(log, /已載入 3 個插件:agent, commands, transport/);
    assert.deepEqual(await say(host.port, ['!ping']), [PONG]);
    assert.deepEqual(await say(host.port, ['想在陽台種薄荷']), []);
    assert.equal((await stopHost(host)).code, 0);
    assert.deepEqual(await contentsOnDisk('general', work.dataDir), ['想在陽台種薄荷']);
});

test('監督程式 supervise.mjs:標準輸入打 reload 就熱重載(回應仍只有一次)、打 stop 就關機(結束碼 0)', T, async t => {
    const work = workspace('plugin-supervise');
    install(work, 'hello.mjs', 'ask.mjs');
    const sup = startSupervisor(work, t);
    const port = Number((await sup.until(/列通道已就緒 \| 位址: tcp:\/\/127\.0\.0\.1:(\d+)/))[1]);
    await sup.until(/已載入 5 個插件:agent, commands, transport, ask, hello\r?\n/);
    sup.child.stdin.write('reload\n');
    await sup.until(/插件重載完成:5 個插件:agent, commands, transport, ask, hello\(\d+ 毫秒\)\r?\n/);
    assert.deepEqual(await say(port, ['?現在幾點']), [ASKED]);
    assert.deepEqual(await say(port, ['#general dave:哈囉']), ['[general] hello: 哈囉,dave!']);
    sup.child.stdin.write('stop\n');
    assert.equal((await sup.exited).code, 0);
    assert.match(sup.text(), /收到 ipc:stop,關閉中…/);
});
