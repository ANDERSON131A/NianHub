// health.test.js — 健康狀態(部署計畫書 DEP-6):唯讀的狀態摘要(kernel.status())、插件經 ctx.provideStatus 公開的部分、
// 無頭宿主必要項的就緒與離線、狀態檔與 IPC status、慢端點的有界測試、模擬落盤失敗
import './_no-net-loopback.js';   // 離線守衛(只放行迴圈)
import './_env.js';              // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createKernel } from '../src/core/Kernel.js';
import FileTopicStore from '../src/core/context/TopicStore.js';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import { PLUGIN_API_VERSION, PLUGIN_CAPABILITIES } from '../src/core/plugins/PluginContext.js';
import { createStatusWriter, STATUS_HEARTBEAT_MS } from '../examples/headless/status-file.mjs';
import { fakeStdMsg, FakeEndpoint, logSink, waitFor } from './_helpers.js';
import { REPO, HOST_ENTRY, workspace, startHost, stopHost, statusHost, say, contentsOnDisk } from './_headless-harness.mjs';

const T = { timeout: 60000 };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mkdtemp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
// 核心讀的環境:不帶測試行程自己的 UP70_*(資料隔離用的那些對這裡的內核沒有意義),再疊上測試給的
const envWith = extra => { const env = { ...process.env }; for (const k of Object.keys(env)) if (/^UP70_|^AGENT_/.test(k)) delete env[k]; return Object.assign(env, extra); };
const NODE = /\s/.test(process.execPath) ? 'node' : process.execPath;      // 傳輸設定的參數以空白分隔
const ECHO = path.join(REPO, 'workers', 'echo.mjs').replace(/\\/g, '/');
const FLAKY = path.join(REPO, 'examples', 'workers', 'flaky.mjs').replace(/\\/g, '/');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const item = (status, id) => status.endpoints.items.find(e => e.id === id);

// 一顆掛著「沒有第一方插件以外東西」的內核:空的使用者插件目錄、收得下日誌的 sink
async function withKernel(options, body) {
    const sink = logSink();
    const plugDir = mkdtemp('up70-test-health-plugins-');
    const dataDir = mkdtemp('up70-test-health-data-');
    const kernel = createKernel({ dataDir, pluginsDir: plugDir, logger: sink.logger, ...options });
    try {
        await kernel.start();
        return await body(kernel, sink);
    } finally {
        await kernel.stop('test').catch(() => {});
        await sleep(50);
        fs.rmSync(plugDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

test('kernel.status():階段、計數與識別碼;沒有訊息內容、作者、頻道名,也沒有錯誤訊息', T, async () => {
    const plugDir = mkdtemp('up70-test-health-plugins-');
    const dataDir = mkdtemp('up70-test-health-data-');
    const kernel = createKernel({ dataDir, pluginsDir: plugDir, logLevel: 'silent' });
    try {
        assert.equal(kernel.status().phase, 'created');
        await kernel.start();
        const s0 = kernel.status();
        assert.equal(s0.phase, 'running');
        assert.deepEqual(Object.keys(s0).sort(), ['components', 'endpoints', 'gates', 'guards', 'persist', 'phase', 'plugins', 'uptimeMs', 'versions']);
        assert.ok(s0.plugins.loaded.includes('commands') && s0.plugins.loaded.includes('transport'), '第一方插件在清單上');
        assert.equal(s0.plugins.failed, 0);
        assert.equal(s0.persist.lastOkAt, null);
        assert.equal(s0.persist.duplicateAppends, 0, '因 id 已存在而略過的寫入:一開始是 0');
        assert.equal(typeof s0.uptimeMs, 'number');

        // 慢端點(派發要等一下)與會拋錯的端點:摘要裡看得到佇列深度與錯誤的「數量」,看不到內容
        kernel.hub.register(new FakeEndpoint({ id: 't:slow', kind: 'probe', delay: 60 }));
        kernel.hub.register(new FakeEndpoint({ id: 't:boom', kind: 'probe', transform: async () => { throw new Error('秘密的錯誤文字-XYZ'); } }));
        const pending = kernel.gateway.forward(fakeStdMsg({ content: '唯一的內容-ABC', who: '作者甲', tag: '顯示名稱-乙', channel: 'ch-alpha', channelName: '頻道名-丙' }));
        const inFlight = await waitFor(() => item(kernel.status(), 't:slow')?.pending >= 1, 2000, 1);
        assert.ok(inFlight, '派發進行中,慢端點的佇列深度至少是 1');
        assert.equal(kernel.status().persist.dirty, 1, '歸檔之後、防抖落盤之前,頻道是髒的');
        await pending;
        await waitFor(() => kernel.status().endpoints.errors === 1 && item(kernel.status(), 't:slow').pending === 0, 3000);
        const s1 = kernel.status();
        assert.equal(s1.endpoints.registered, 2);
        assert.equal(s1.endpoints.delivered, 1, '只有慢端點那一次成功;拋錯的那一次算錯誤');
        assert.equal(s1.endpoints.errors, 1);
        assert.deepEqual(item(s1, 't:boom'), { id: 't:boom', kind: 'probe', pending: 0 });
        await waitFor(() => kernel.status().persist.dirty === 0, 2000);
        const s2 = kernel.status();
        assert.equal(s2.persist.channels, 1);
        assert.equal(typeof s2.persist.lastOkAt, 'number');
        assert.equal(s2.gates.registered, 1);
        assert.equal(s2.gates.asked, 1);
        const json = JSON.stringify(kernel.status());
        for (const secret of ['唯一的內容-ABC', '作者甲', '顯示名稱-乙', 'ch-alpha', '頻道名-丙', '秘密的錯誤文字-XYZ']) {
            assert.ok(!json.includes(secret), `狀態摘要不該含「${secret}」`);
        }

        // 關機:階段跟著走
        const stopping = kernel.stop('test');
        assert.equal(kernel.status().phase, 'stopping');
        await stopping;
        assert.equal(kernel.status().phase, 'stopped');
        assert.equal(kernel.status().uptimeMs, 0);
    } finally {
        await kernel.stop('cleanup').catch(() => {});
        fs.rmSync(plugDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('ctx.provideStatus(API 1.7):插件公開的狀態進到 components;不是普通物件、太大、拋錯都只留一個標記;卸載後就不在', T, async () => {
    assert.equal(PLUGIN_API_VERSION, '1.10');
    assert.equal(PLUGIN_CAPABILITIES.status, 'provideStatus');
    const plugDir = mkdtemp('up70-test-health-plugins-');
    fs.writeFileSync(path.join(plugDir, 'a_ok.mjs'), `
        export default { id: 'ok', ancp: '1.0', capabilities: ['status'],
            setup(ctx) { let n = 0; ctx.provideStatus(() => ({ calls: ++n, links: 2 })); } };
    `);
    fs.writeFileSync(path.join(plugDir, 'b_array.mjs'), `
        export default { id: 'arr', ancp: '1.0', setup(ctx) { ctx.provideStatus(() => [1, 2]); } };
    `);
    fs.writeFileSync(path.join(plugDir, 'c_throw.mjs'), `
        export default { id: 'boom', ancp: '1.0', setup(ctx) { ctx.provideStatus(() => { throw new Error('取不到'); }); } };
    `);
    fs.writeFileSync(path.join(plugDir, 'd_big.mjs'), `
        export default { id: 'big', ancp: '1.0', setup(ctx) { ctx.provideStatus(() => ({ blob: 'x'.repeat(20000) })); } };
    `);
    fs.writeFileSync(path.join(plugDir, 'e_twice.mjs'), `
        export default { id: 'twice', ancp: '1.0', setup(ctx) { ctx.provideStatus(() => ({ v: 1 })); ctx.provideStatus(() => ({ v: 2 })); } };
    `);
    fs.writeFileSync(path.join(plugDir, 'f_notfn.mjs'), `
        export default { id: 'notfn', ancp: '1.0', setup(ctx) { ctx.provideStatus('不是函式'); } };
    `);
    const dataDir = mkdtemp('up70-test-health-data-');
    const sink = logSink();
    const kernel = createKernel({ dataDir, pluginsDir: plugDir, logger: sink.logger });
    try {
        await kernel.start();
        assert.equal(kernel.status().plugins.failed, 1, '登記的不是函式:setup 拋錯,那一支載入失敗,其餘照常');
        assert.ok(sink.lines.some(l => l.includes('setup 拋錯') && l.includes('provideStatus: 必須提供函式')), '錯誤說明原因');
        assert.ok(!sink.lines.some(l => l.includes('宣告了未知的能力')), 'status 是能力詞彙裡的名稱');
        const { components } = kernel.status();
        assert.deepEqual(components.arr, { invalid: true });
        assert.deepEqual(components.boom, { unavailable: true });
        assert.deepEqual(components.big, { oversized: true });
        assert.deepEqual(components.twice, { v: 2 }, '後登記的取代先前的');
        assert.equal(components.ok.links, 2);
        assert.equal(kernel.status().components.ok.calls, components.ok.calls + 1, '每次取摘要都重新呼叫');
        assert.deepEqual(Object.keys(kernel.status().components).sort(), ['arr', 'big', 'boom', 'ok', 'transport', 'twice'], '助手沒有公開狀態,所以不在其中');

        await kernel.plugins.unloadAll();
        assert.deepEqual(kernel.status().components, {}, '卸載之後就不在');
        assert.deepEqual(kernel.plugins.statusProviders(), []);
    } finally {
        await kernel.stop('cleanup').catch(() => {});
        fs.rmSync(plugDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('傳輸插件公開連結的現況:待命、乾跑、上線(對端的服務、心跳的來回時間)、斷線後的重連次數', T, async () => {
    await withKernel({ config: envWith({}) }, async kernel => {
        assert.deepEqual(kernel.status().components.transport, { mode: 'standby', links: [] });
    });
    await withKernel({ config: envWith({ UP70_DRY_RUN: '1' }) }, async kernel => {
        assert.deepEqual(kernel.status().components.transport, { mode: 'dry-run', links: [] });
    });
    await withKernel({ config: envWith({ UP70_TRANSPORT_WORKERS: `echo=${NODE} ${ECHO}`, UP70_TRANSPORT_HEARTBEAT_MS: '200' }) }, async kernel => {
        const [link] = await waitFor(() => kernel.status().components.transport.links[0]?.state === 'online' ? kernel.status().components.transport.links : null, 8000);
        assert.deepEqual(link, { name: 'stdio:echo', state: 'online', restarts: 0, reason: null, serviceId: 'echo', closes: 0, rttMs: link.rttMs, maxRttMs: link.maxRttMs });
        await waitFor(() => kernel.status().components.transport.links[0].rttMs !== null, 3000);
        const measured = kernel.status().components.transport.links[0];
        assert.ok(Number.isInteger(measured.rttMs) && measured.rttMs >= 0 && measured.maxRttMs >= measured.rttMs);
        assert.ok(!JSON.stringify(kernel.status().components).includes('token'), '摘要裡沒有密鑰');
    });
    await withKernel({ config: envWith({ UP70_TRANSPORT_WORKERS: `flaky=${NODE} ${FLAKY} --exit-on drop` }) }, async kernel => {
        await waitFor(() => kernel.status().endpoints.items.some(e => e.id === 'transport:flaky/flaky'), 8000);
        await kernel.gateway.forward(fakeStdMsg({ content: 'drop', channel: 'ch1' }));
        const [link] = await waitFor(() => { const [l] = kernel.status().components.transport.links; return l.closes >= 1 && l.restarts >= 1 && l.state === 'online' && kernel.status().endpoints.items.some(e => e.id === 'transport:flaky/flaky') ? [l] : null; }, 8000);
        assert.equal(link.closes, 1);
        assert.equal(link.restarts, 1);
        assert.equal(kernel.status().endpoints.errors, 1, '派送中斷線的那一次記成一次錯誤');
    });
});

test('無頭宿主:必要項延遲註冊 → 「必要項已就緒」;必要的端點離線 → 「必要項離線」;狀態檔與 IPC status 跟著變', T, async t => {
    const work = workspace('health-ready');
    t.after(() => work.remove());
    const statusFile = path.join(work.root, 'status.json');
    const port = await freePort();
    const host = await startHost({
        dataDir: work.dataDir, pluginsDir: work.pluginsDir,
        args: ['--require-plugin', 'commands', '--require-plugin', 'transport', '--require-endpoint', 'transport:echo/echo', '--status-file', statusFile],
        env: { UP70_TRANSPORT_CONNECT: `tcp://127.0.0.1:${port}`, UP70_TRANSPORT_TOKEN: 't', UP70_TRANSPORT_HEARTBEAT_MS: '200' }
    });
    let worker = null;
    t.after(() => { if (worker && worker.exitCode === null && worker.signalCode === null) worker.kill(); });
    try {
        await sleep(700);                                     // 對端還沒起來:行程在、接入已就緒、必要的端點還沒註冊
        assert.ok(!host.stderr().includes('必要項'), '還沒就緒,也還沒印過離線');
        assert.equal(JSON.parse(fs.readFileSync(statusFile, 'utf8')).ready, false);
        assert.deepEqual(JSON.parse(fs.readFileSync(statusFile, 'utf8')).missing, { plugins: [], endpoints: ['transport:echo/echo'] });
        const before = await statusHost(host);
        assert.equal(before.phase, 'running');
        assert.equal(before.components.transport.links[0].serviceId, null);
        assert.equal(item(before, 'transport:echo/echo'), undefined);

        worker = spawn(process.execPath, [path.join(REPO, 'workers', 'echo.mjs'), '--listen', `tcp://127.0.0.1:${port}`, '--token', 't'], { cwd: REPO, stdio: 'ignore' });
        await new Promise((resolve, reject) => {
            const t0 = Date.now();
            const poll = () => {
                if (/必要項已就緒 \| 插件: commands, transport \| 端點: transport:echo\/echo/.test(host.stderr())) return resolve();
                if (host.child.exitCode !== null) return reject(new Error('宿主提早結束'));
                if (Date.now() - t0 > 15000) return reject(new Error('等不到「必要項已就緒」'));
                setTimeout(poll, 30);
            };
            poll();
        });
        // ↑ 對端是在宿主啟動之後才起來的:就緒的那一行在「列通道已就緒」之後
        assert.ok(host.stderr().indexOf('列通道已就緒') < host.stderr().indexOf('必要項已就緒'));
        assert.ok(!host.stderr().includes('必要項離線'), '曾經就緒之前不印離線');
        // 就緒的判定是條件等待;預算放寬到 8 秒 —— 整套餐件同時跑、worker 要走真實的 TCP 交握,曾有一次超過 3 秒
        await waitFor(() => { try { return JSON.parse(fs.readFileSync(statusFile, 'utf8')).ready === true; } catch { return false; } }, 8000);
        const file = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
        assert.deepEqual(file.required, { plugins: ['commands', 'transport'], endpoints: ['transport:echo/echo'] });
        assert.deepEqual(file.missing, { plugins: [], endpoints: [] });
        assert.equal(typeof file.updatedAt, 'number');
        assert.deepEqual(await say(host.port, ['#general alice:必要項就緒之後'], { wait: 800 }), ['[general] echo: echo: 必要項就緒之後']);
        const online = await statusHost(host);
        assert.equal(item(online, 'transport:echo/echo').kind, 'echo');
        assert.equal(online.components.transport.links[0].state, 'online');
        assert.equal(online.gates.registered, 1);

        worker.kill();                                        // 必要的端點離線
        await new Promise((resolve, reject) => {
            const t0 = Date.now();
            const poll = () => {
                if (/必要項離線 \| 插件: \(無\) \| 端點: transport:echo\/echo/.test(host.stderr())) return resolve();
                if (host.child.exitCode !== null) return reject(new Error('宿主提早結束'));
                if (Date.now() - t0 > 5000) return reject(new Error('等不到「必要項離線」'));
                setTimeout(poll, 30);
            };
            poll();
        });
        await waitFor(() => JSON.parse(fs.readFileSync(statusFile, 'utf8')).ready === false, 3000);
        assert.deepEqual(JSON.parse(fs.readFileSync(statusFile, 'utf8')).missing.endpoints, ['transport:echo/echo']);

        const stopped = await stopHost(host);
        assert.equal(stopped.code, 0);
        const final = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
        assert.equal(final.phase, 'stopped', '狀態檔留下最後的樣子');
        assert.equal(final.ready, false);
    } catch (error) {
        await stopHost(host).catch(() => {});
        throw error;
    }
    host.cleanup();
});

test('無頭宿主 --ready-timeout:必要項在時限內沒有就緒 → 關機、結束碼 1、日誌說明缺的是什麼', T, async t => {
    const work = workspace('health-timeout');
    t.after(() => work.remove());
    const host = await startHost({
        dataDir: work.dataDir, pluginsDir: work.pluginsDir,
        args: ['--require-endpoint', 'transport:echo/echo', '--require-endpoint', 'nope/na', '--require-plugin', 'nosuchplugin', '--ready-timeout', '1200'],
        env: { UP70_TRANSPORT_CONNECT: `tcp://127.0.0.1:${await freePort()}`, UP70_TRANSPORT_TOKEN: 't', UP70_TRANSPORT_RESTART_MAX: '1' }
    });
    // 有上限的等待:宿主不結束時(例如逾時沒有作用)測試要轉紅並收掉宿主,不能吊著
    let watchdog = null;
    const exited = await Promise.race([host.exited, new Promise(resolve => { watchdog = setTimeout(() => resolve(null), 15000); })]);
    clearTimeout(watchdog);
    if (exited === null) {
        await stopHost(host).catch(() => {});
        host.cleanup();
        assert.fail('宿主在 15 秒內沒有因為 ready-timeout 結束');
    }
    host.cleanup();
    assert.equal(exited.code, 1);
    const log = host.stderr();
    assert.ok(log.includes('必要項在 1200 毫秒內沒有就緒 | 插件: nosuchplugin | 端點: transport:echo/echo, nope/na'), log.split('\n').filter(l => l.includes('必要項')).join(' / '));
    assert.ok(!log.includes('必要項已就緒'));
    assert.ok(log.includes('收到 ready-timeout,關閉中…'), '走同一條關機流程(落盤、卸載插件)');
});

test('監督程式:標準輸入打 status,宿主把狀態摘要以一行 JSON 印到 stderr', T, async t => {
    const work = workspace('health-supervisor');
    t.after(() => work.remove());
    const child = spawn(process.execPath, [path.join(REPO, 'examples', 'headless', 'supervise.mjs'), '--port', '0', '--require-plugin', 'commands'], {
        cwd: work.root,
        env: envWith({ UP70_DATA_DIR: work.dataDir, UP70_PLUGINS_DIR: work.pluginsDir, UP70_PLUGINS_D_DIR: path.join(REPO, 'plugins.d') }),
        stdio: ['pipe', 'inherit', 'pipe']
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    let err = '';
    child.stderr.on('data', d => { err += d; });
    const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
    await waitFor(() => /必要項已就緒/.test(err), 15000);
    child.stdin.write('status\n');
    const [, json] = await waitFor(() => /狀態摘要 \| (\{[^\n]*\})\r?\n/.exec(err) ?? null, 5000);
    const summary = JSON.parse(json);
    assert.equal(summary.phase, 'running');
    assert.deepEqual(summary.plugins.loaded, ['agent', 'commands', 'transport']);
    assert.deepEqual(summary.components.transport, { mode: 'standby', links: [] });
    child.stdin.write('stop\n');
    assert.equal(await exited, 0);
});

test('慢端點的有界測試:積壓看得到、輸入停止後排空、其他端點不受影響;佇列有上限時略過並計數', T, async () => {
    const N = 120;
    const run = async (kernel, sample) => {
        const max = { slow: 0, fast: 0 };
        const shape = kernel.status().endpoints;
        assert.equal(shape?.registered, 2, '摘要裡看得到兩個端點');
        assert.deepEqual(shape.items.map(e => e.id), ['t:slow', 't:fast']);
        // 定時器裡的取樣不能拋出例外(拋出會讓整個測試行程異常結束):出錯就記下來、停止取樣,交給下面的斷言
        let samplingError = null;
        const timer = setInterval(() => {
            try {
                const s = kernel.status();
                max.slow = Math.max(max.slow, item(s, 't:slow').pending);
                max.fast = Math.max(max.fast, item(s, 't:fast').pending);
                if (sample) sample(s);
            } catch (error) {
                samplingError = error;
                clearInterval(timer);
            }
        }, 4);
        const startedAt = Date.now();
        await Promise.all(Array.from({ length: N }, (_, i) => kernel.gateway.forward(fakeStdMsg({ content: `負載 ${i}`, channel: 'load' }))));
        const inputDoneAt = Date.now();
        const drained = await waitFor(() => kernel.status().endpoints.pending === 0, 15000);
        clearInterval(timer);
        assert.ifError(samplingError);
        assert.ok(drained, '輸入停止之後 15 秒內排空');
        return { ...max, drainedInMs: Date.now() - inputDoneAt, inputMs: inputDoneAt - startedAt, final: kernel.status().endpoints };
    };
    // (1) 佇列沒有上限(預設):慢端點的積壓一路堆到輸入停止,然後在 1.5 秒左右排完;快的端點始終幾乎不排隊
    await withKernel({ config: envWith({}) }, async kernel => {
        kernel.hub.register(new FakeEndpoint({ id: 't:slow', kind: 'probe', delay: 10 }));
        kernel.hub.register(new FakeEndpoint({ id: 't:fast', kind: 'probe' }));
        const r = await run(kernel);
        assert.ok(r.slow >= 20, `慢端點的積壓應該看得到(最大 ${r.slow})`);
        assert.ok(r.fast <= 4, `快的端點不該跟著積壓(最大 ${r.fast})`);
        assert.equal(r.final.delivered, N * 2, '兩個端點各收到全部');
        assert.equal(r.final.dropped + r.final.timedOut + r.final.errors, 0, '沒有略過、逾時與錯誤');
        assert.equal(r.final.registered, 2);
    });
    // (2) 佇列上限 20:超額的派發被略過並計數 —— 這是部署端的決定,預設不打開
    await withKernel({ config: envWith({ UP70_MAX_QUEUE_DEPTH: '20' }) }, async kernel => {
        kernel.hub.register(new FakeEndpoint({ id: 't:slow', kind: 'probe', delay: 10 }));
        kernel.hub.register(new FakeEndpoint({ id: 't:fast', kind: 'probe' }));
        const r = await run(kernel);
        assert.ok(r.slow <= 20, `佇列深度不超過上限(最大 ${r.slow})`);
        assert.ok(r.final.dropped > 0, '超額的派發被略過');
        assert.equal(r.final.errors, r.final.dropped, '每一次略過各記一次錯誤');
        assert.equal(r.final.delivered + r.final.dropped, N * 2);
    });
});

test('模擬落盤失敗(測試儲存層):告警、退避重試成功、重新讀回;重試用盡時如實計數,恢復後由下一則訊息或關機的落盤補上', T, async () => {
    const settings = { UP70_PERSIST_DELAY_MS: '20', UP70_PERSIST_RETRY_BASE_MS: '10', UP70_PERSIST_RETRY_MAX: '2' };
    // 依序丟出指定錯誤的儲存層:失敗滿 errors.length 次之後恢復為真的寫入;forever 時一直失敗,直到 recover()
    const flakyStore = (dataDir, errors, { forever = false } = {}) => {
        const real = new FileTopicStore({ dataDir });
        const state = { failed: 0, broken: true };
        return {
            real, recover: () => { state.broken = false; },
            load: channelId => real.load(channelId),
            channels: () => real.channels(),
            save: async (channelId, topics, ts) => {
                if (state.broken && (forever || state.failed < errors.length)) throw errors[Math.min(state.failed++, errors.length - 1)];
                return real.save(channelId, topics, ts);
            }
        };
    };
    const onDisk = async dataDir => (await ContextBoxFile.loadTopics('disk', { dataDir })).topics.flatMap(t => t.msgs.map(m => m.content));
    const ENOSPC = () => Object.assign(new Error('模擬的寫入失敗'), { code: 'ENOSPC' });
    // (1) 前兩次失敗(磁碟滿、再一個沒有代碼的類型錯誤)、第三次成功:告警兩行、計數 2、類別是最近一次失敗的,資料在磁碟上讀得到
    {
        const plugDir = mkdtemp('up70-test-health-plugins-');
        const dataDir = mkdtemp('up70-test-health-data-');
        const sink = logSink();
        const noCode = Object.assign(new TypeError('訊息裡有不能進摘要的文字-XYZ'), { code: '一句不像代碼的長文字-XYZ' });
        const store = flakyStore(dataDir, [ENOSPC(), noCode]);
        const kernel = createKernel({ dataDir, pluginsDir: plugDir, logger: sink.logger, store, config: envWith(settings) });
        try {
            await kernel.start();
            await kernel.gateway.forward(fakeStdMsg({ content: '要留下來的一句', channel: 'disk' }));
            assert.equal(kernel.status().persist.dirty, 1);
            await waitFor(() => { const p = kernel.status().persist; return p.dirty === 0 && p.failures === 2 && p.retrying === 0; }, 3000);
            const p = kernel.status().persist;
            assert.deepEqual([p.exhausted, p.lastErrorCode, typeof p.lastOkAt], [0, 'TypeError', 'number'], '類別只留形狀像識別字的:代碼 → 類型名稱');
            // 日誌那一行的尾端(既有行為):有 code 就是 code,沒有就是訊息本身
            assert.deepEqual(sink.lines.filter(l => l.includes('落盤失敗')).map(l => l.replace(/^\S+ \S+ /, '')), [
                '[ERROR] [kernel:gateway:demuxer] 頻道 disk 落盤失敗(第 1 次,將退避重試): ENOSPC',
                '[ERROR] [kernel:gateway:demuxer] 頻道 disk 落盤失敗(第 2 次,將退避重試): 一句不像代碼的長文字-XYZ'
            ]);
            assert.ok(!JSON.stringify(kernel.status()).includes('XYZ'), '錯誤的訊息與不像代碼的 code 都不進摘要');
            assert.deepEqual(await onDisk(dataDir), ['要留下來的一句'], '重新讀回');
        } finally {
            await kernel.stop('cleanup').catch(() => {});
            fs.rmSync(plugDir, { recursive: true, force: true });
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    }
    // (2) 一直失敗到重試用盡:dirty 維持 1、retrying 歸 0(沒有排定中的重試了)、exhausted 1;用盡之後每一次觸發只試一次;
    //     儲存層恢復之後,下一則訊息的落盤把兩則一起寫出去
    {
        const plugDir = mkdtemp('up70-test-health-plugins-');
        const dataDir = mkdtemp('up70-test-health-data-');
        const sink = logSink();
        const store = flakyStore(dataDir, [ENOSPC()], { forever: true });
        const kernel = createKernel({ dataDir, pluginsDir: plugDir, logger: sink.logger, store, config: envWith(settings) });
        try {
            await kernel.start();
            await kernel.gateway.forward(fakeStdMsg({ content: '重試用盡也要留下來', channel: 'disk' }));
            await waitFor(() => kernel.status().persist.exhausted === 1, 3000);
            const p = kernel.status().persist;
            assert.deepEqual([p.dirty, p.retrying, p.failures, p.exhausted, p.lastOkAt, p.lastErrorCode], [1, 0, 3, 1, null, 'ENOSPC']);
            assert.ok(sink.lines.some(l => l.includes('落盤失敗(第 3 次,已達重試上限): ENOSPC')), '告警說明已達重試上限');
            assert.deepEqual(await onDisk(dataDir), [], '還沒寫成功,磁碟上沒有');
            await sleep(150);                                        // 用盡之後核心不會自己再試
            assert.equal(kernel.status().persist.failures, 3);
            await kernel.gateway.forward(fakeStdMsg({ content: '用盡之後的第二則', channel: 'disk' }));
            await waitFor(() => kernel.status().persist.exhausted === 2, 3000);
            const q = kernel.status().persist;
            assert.deepEqual([q.dirty, q.retrying, q.failures], [1, 0, 4], '只試一次、不再退避');
            assert.ok(sink.lines.some(l => l.includes('落盤失敗(第 4 次,已達重試上限): ENOSPC')));
            store.recover();
            await kernel.gateway.forward(fakeStdMsg({ content: '恢復之後的第三則', channel: 'disk' }));
            await waitFor(() => kernel.status().persist.dirty === 0, 3000);
            const r = kernel.status().persist;
            assert.deepEqual([r.retrying, r.failures, r.exhausted, typeof r.lastOkAt, r.lastErrorCode], [0, 4, 2, 'number', 'ENOSPC'], '計數是累計的,不歸零');
            assert.deepEqual(await onDisk(dataDir), ['重試用盡也要留下來', '用盡之後的第二則', '恢復之後的第三則'], '三則都在');
        } finally {
            await kernel.stop('cleanup').catch(() => {});
            fs.rmSync(plugDir, { recursive: true, force: true });
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    }
    // (3) 用盡之後沒有新的訊息:恢復之後,關機時的落盤把它寫出去 —— 重新啟動讀得到
    {
        const plugDir = mkdtemp('up70-test-health-plugins-');
        const dataDir = mkdtemp('up70-test-health-data-');
        const sink = logSink();
        const store = flakyStore(dataDir, [ENOSPC()], { forever: true });
        const kernel = createKernel({ dataDir, pluginsDir: plugDir, logger: sink.logger, store, config: envWith(settings) });
        try {
            await kernel.start();
            await kernel.gateway.forward(fakeStdMsg({ content: '關機時補上', channel: 'disk' }));
            await waitFor(() => kernel.status().persist.exhausted === 1, 3000);
            store.recover();
            await kernel.stop('simulated-recovery');
            assert.equal(kernel.status().persist.dirty, 0);
            assert.equal(typeof kernel.status().persist.lastOkAt, 'number');
            assert.deepEqual(await onDisk(dataDir), ['關機時補上'], '恢復後關機的落盤補上');
        } finally {
            await kernel.stop('cleanup').catch(() => {});
            fs.rmSync(plugDir, { recursive: true, force: true });
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    }
    // (4) 關機時還是寫不進去:kernel.stop() 拒絕,階段停在 stopping —— 摘要裡看得到沒能落盤的頻道數
    {
        const plugDir = mkdtemp('up70-test-health-plugins-');
        const dataDir = mkdtemp('up70-test-health-data-');
        const sink = logSink();
        const kernel = createKernel({ dataDir, pluginsDir: plugDir, logger: sink.logger, store: flakyStore(dataDir, [ENOSPC()], { forever: true }), config: envWith(settings) });
        try {
            await kernel.start();
            await kernel.gateway.forward(fakeStdMsg({ content: '關機時寫不進去', channel: 'disk' }));
            await assert.rejects(kernel.stop('simulated-disk-full'));
            const s = kernel.status();
            assert.deepEqual([s.phase, s.persist.dirty, s.persist.lastErrorCode], ['stopping', 1, 'ENOSPC']);
            assert.ok(s.persist.failures >= 1);
        } finally {
            await kernel.stop('cleanup').catch(() => {});
            fs.rmSync(plugDir, { recursive: true, force: true });
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    }
});

test('無頭宿主:關機時的落盤失敗 → 結束碼 1、日誌「關機收尾失敗」、狀態檔留下 stopping 與沒能落盤的頻道數', T, async t => {
    const work = workspace('health-shutdown-fail');
    t.after(() => work.remove());
    const statusFile = path.join(work.root, 'status.json');
    const host = await startHost({ dataDir: work.dataDir, pluginsDir: work.pluginsDir, args: ['--status-file', statusFile] });
    try {
        await say(host.port, ['#general alice:第一則'], { wait: 600 });
        const file = path.join(work.dataDir, 'general.cbox');
        await waitFor(() => fs.existsSync(file), 5000);
        fs.rmSync(file);
        fs.mkdirSync(file);                                       // 目標換成一個非空目錄:之後每一次原子寫入的 rename 都失敗
        fs.writeFileSync(path.join(file, 'occupied'), 'x');
        await say(host.port, ['#general alice:第二則'], { wait: 200 });
    } catch (error) {
        await stopHost(host).catch(() => {});
        host.cleanup();
        throw error;
    }
    const stopped = await stopHost(host);
    host.cleanup();
    assert.equal(stopped.code, 1);
    assert.match(host.stderr(), /關機收尾失敗\(/);
    const final = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    assert.equal(final.phase, 'stopping', '沒有走到 stopped');
    assert.equal(final.ready, null, '沒有宣告必要項:就緒與否不成立');
    assert.ok(final.persist.dirty >= 1, '狀態檔說明了有頻道沒能落盤');
    assert.ok(final.persist.failures >= 1);
    assert.ok(/^[A-Z][A-Z0-9_]+$/.test(final.persist.lastErrorCode), final.persist.lastErrorCode);
});

test('沒有宣告必要項時 --ready-timeout 不作用:宿主照常運行,狀態檔的 ready 是 null', T, async t => {
    const work = workspace('health-untracked');
    t.after(() => work.remove());
    const statusFile = path.join(work.root, 'status.json');
    const host = await startHost({ dataDir: work.dataDir, pluginsDir: work.pluginsDir, args: ['--ready-timeout', '800', '--status-file', statusFile] });
    try {
        await sleep(1500);
        assert.equal((await statusHost(host)).phase, 'running');
        const file = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
        assert.equal(file.ready, null);
        assert.deepEqual(file.required, { plugins: [], endpoints: [] });
        assert.ok(!host.stderr().includes('必要項'), '沒有宣告必要項就沒有這幾種行');
    } finally {
        await stopHost(host).catch(() => {});
        host.cleanup();
    }
});

test('狀態檔:內容變動時立刻寫、只有運行時間在前進時不寫、每 5 秒心跳寫一次、關機時一定寫;寫入失敗只記一行代碼', T, async t => {
    const work = workspace('health-status-file');
    t.after(() => work.remove());
    const file = path.join(work.root, 'status.json');
    let clock = 1_000_000;
    const lines = [];
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    const writer = createStatusWriter({ file, now: () => clock, log: line => lines.push(line) });
    const record = (uptime, extra = {}) => ({ phase: 'running', uptimeMs: uptime, ready: true, required: { plugins: ['a'], endpoints: [] }, missing: { plugins: [], endpoints: [] }, ...extra });

    assert.equal(writer.write(record(10)), true, '第一次一定寫');
    assert.equal(read().updatedAt, clock);
    assert.equal(writer.write(record(310)), false, '只有運行時間前進:不寫');
    clock += 4000;
    assert.equal(writer.write(record(4310)), false, '還沒到心跳的間隔:不寫');
    assert.equal(read().uptimeMs, 10, '檔案裡的還是上一次的內容');
    clock += STATUS_HEARTBEAT_MS - 4000 + 1;
    assert.equal(writer.write(record(9311)), true, '心跳:寫一次,updatedAt 前進');
    assert.equal(read().updatedAt, clock);
    assert.equal(writer.write(record(9312, { ready: false, missing: { plugins: ['a'], endpoints: [] } })), true, '內容變動:立刻寫');
    assert.equal(read().ready, false);
    assert.equal(writer.write(record(9313, { ready: false, missing: { plugins: ['a'], endpoints: [] } })), false, '同樣的內容、剛寫過:不寫');
    clock += 1;
    assert.equal(writer.write(record(9314), { final: true }), true, '關機時一定寫');
    assert.equal(read().uptimeMs, 9314);
    assert.deepEqual(lines, []);
    assert.ok(!fs.existsSync(`${file}.${process.pid}.tmp`), '暫存檔不留');
    // 寫不進去(上層目錄不存在):只記一行錯誤的代碼,不拋出
    const failing = createStatusWriter({ file: path.join(work.root, 'no-such-dir', 'status.json'), log: line => lines.push(line) });
    assert.equal(failing.write(record(1)), false);
    assert.deepEqual(lines, ['狀態檔寫入失敗(ENOENT)']);
});

test('閘門的計數:peek 丟出例外或逾時都放行並各記一次;摘要裡只有次數,沒有錯誤訊息', T, async () => {
    const plugDir = mkdtemp('up70-test-health-plugins-');
    const dataDir = mkdtemp('up70-test-health-data-');
    const kernel = createKernel({ dataDir, pluginsDir: plugDir, logLevel: 'silent', gatePeekTimeoutMs: 40 });
    try {
        await kernel.start();
        kernel.gates.register({ id: 'g:boom', peek: async () => { throw new Error('閘門的錯誤文字-XYZ'); } });
        kernel.gates.register({ id: 'g:slow', peek: async () => { await sleep(300); return false; } });
        const before = kernel.status().gates;
        assert.equal(before.registered, 3);
        await kernel.gateway.forward(fakeStdMsg({ content: '一句普通的話', channel: 'gates' }));
        await waitFor(() => kernel.status().gates.errors === 2, 3000);
        const g = kernel.status().gates;
        assert.deepEqual([g.asked - before.asked, g.claimed - before.claimed, g.timedOut - before.timedOut, g.replayAskFaults], [3, 0, 1, 0], '訊息照常放行(沒有被認領);詢問是「閘門 × 訊息」的次數,例外與逾時各一次');
        assert.ok(!JSON.stringify(kernel.status()).includes('XYZ'), '錯誤訊息不進摘要');
        await waitFor(() => kernel.status().persist.dirty === 0, 3000);            // 放行之後歸檔、落盤
    } finally {
        await kernel.stop('cleanup').catch(() => {});
        fs.rmSync(plugDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
