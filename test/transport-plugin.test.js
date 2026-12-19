// transport-plugin.test.js — 第一方傳輸插件:連線監督與遠端端點的代理
// 以記憶體雙工流代替子進程與 socket:transport.start() 每次給核心端一條新的雙工流,
// 另一端是一個服務端的 AncpSession(假對端)。內核、插件 ctx 與協議都是真的
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Duplex, PassThrough } from 'node:stream';

import { createKernel } from '../src/core/Kernel.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { PluginContext } from '../src/core/plugins/PluginContext.js';
import PlatformEndpoint from '../src/core/endpoints/PlatformEndpoint.js';
import { AncpSession, FRAME, AERR } from '../src/core/transport/index.js';
import { createTransportPlugin, parseConfig, parseWorkers, DEFAULTS } from '../plugins.d/transport.mjs';
import { EntryDedupe, TransportLink } from '../plugins.d/transport/proxy.js';
import { Supervisor, RESTART_BASE_MS, RESTART_MAX_MS, DEFAULT_RESTART_MAX } from '../plugins.d/transport/supervisor.js';
import { fakeStdMsg, waitFor } from './_helpers.js';

const T0 = 1700000000000;
const humanEntry = (content, { id = 'rm-1', platform = 'remote', channelId = 'room', timestamp = T0 } = {}) => ({
    id, authorId: 'alice', content, timestamp, replyToId: null, origin: { platform, channelId }
});

// 交叉雙工對:a 寫入的位元組由 b 讀到,反之亦然
function crossedPair() {
    const up = new PassThrough(), down = new PassThrough();
    return [Duplex.from({ writable: up, readable: down }), Duplex.from({ writable: down, readable: up })];
}

// 記憶體版的對端服務:每次 start() 給核心端一條新的雙工流,另一端是一個服務端的 AncpSession
function makeRemote({ serviceId = 'echo', instanceId = 'remote-1' } = {}) {
    const remote = { sessions: [], dlvr: [], mode: 'ack', extra: null, onOnline: null, onFrame: null };
    remote.transport = {
        label: `fake:${serviceId}`, starts: 0, stops: 0, failNext: 0,
        async start() {
            this.starts++;
            if (this.failNext > 0) {
                this.failNext--;
                throw new Error('對端拒絕連線');
            }
            const [core, peer] = crossedPair();
            const svc = new AncpSession({ stream: peer, role: 'service', serviceId, instanceId, heartbeatMs: 0, ackTimeoutMs: 2000 });
            svc.on('frame', frame => { Promise.resolve(remote.onFrame?.(frame, svc)).catch(error => { remote.onFrameError = error; }); });
            remote.sessions.push(svc);
            svc.open({ initiate: false }).then(info => remote.onOnline?.(svc, info)).catch(() => { /* 連線已結束 */ });
            return core;
        },
        async stop() {
            this.stops++;
            for (const svc of remote.sessions) if (!svc.closed) await svc.close('DONE');
        }
    };
    Object.defineProperty(remote, 'current', { get: () => remote.sessions.at(-1) });
    return remote;
}

// 標準的 echo 服務:上線即註冊端點;DLVR → 為人類訊息寫回一則(APND)→ ACKN。
// mode:'ack' | 'nack'(以 INTERNAL 回報)| 'silent'(不回應)
function echoService(remote, { endpointId = 'main', register = true } = {}) {
    remote.onOnline = svc => { if (register) return svc.notify(FRAME.REGP, { endpointId, kind: 'echo' }); };
    remote.onFrame = async (frame, svc) => {
        if (frame.type !== FRAME.DLVR) return;
        remote.dlvr.push({ frame, svc });
        if (remote.extra) await remote.extra(frame, svc);
        if (remote.mode === 'silent') return;
        if (remote.mode === 'nack') return svc.nack(frame.json.correlationId, AERR.INTERNAL, '儲存區滿了');
        return svc.ack(frame.json.correlationId);
    };
    return remote;
}

// 以真實的核心 + 傳輸插件的 ctx 開機;loadTransport 以記憶體傳輸代替
async function withPlugin({ env = {}, remote = makeRemote(), onError = null, supervisorOptions = {}, loadTransport = null } = {}, fn) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-tplug-data-'));
    const kernel = createKernel({ store: new MemoryTopicStore(), dataDir, logLevel: 'silent', pluginsDirs: [], onEndpointError: onError });
    const logs = [];                                    // 插件經 ctx.log 寫出的日誌 [level, line]
    const loaded = [];                                  // loadTransport 的呼叫紀錄
    const plugin = createTransportPlugin({
        loadTransport: loadTransport ?? (async (kind, spec, options) => { loaded.push({ kind, spec, token: options.token }); return remote.transport; }),
        supervisorOptions
    });
    const ctx = new PluginContext({
        pluginId: plugin.id, hub: kernel.hub, demuxer: kernel.demuxer, userService: kernel.userService,
        log: (line, level = 'log') => logs.push([level, line]), config: env, gates: kernel.gates, gateway: kernel.gateway
    });
    try {
        await plugin.setup(ctx);
        return await fn({ kernel, ctx, plugin, logs, loaded, remote });
    } finally {
        await plugin.teardown().catch(() => { /* 尚未啟動 */ });
        await kernel.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

// 等管線與端點序列鏈都靜止
async function settle(kernel) {
    await kernel.gateway.whenIdle();
    await kernel.hub.drain();
}

// 本地的「回應者」端點:對人類訊息寫回一則帶著同一個 origin 的回覆(作者自動標記為本端點)
function installResponder(kernel) {
    const ctx = new PluginContext({ pluginId: 'responder', hub: kernel.hub, demuxer: kernel.demuxer, log: () => {} });
    let n = 0;
    ctx.registerEndpoint({
        id: 'main',
        deliver: (channelId, topicId, entries) => {
            for (const entry of entries) {
                if (entry.authorEndpoint !== undefined) continue;
                ctx.appendTopicEntry(channelId, topicId, {
                    id: `bot-${++n}`, authorId: 'responder', content: `re: ${entry.content}`, timestamp: entry.timestamp + 1,
                    replyToId: entry.id, origin: entry.origin
                });
            }
        }
    });
    return ctx;
}

// ── 設定解析 ──────────────────────────────────────────────
test('parseConfig:workers、連線、HTTP 的解析與預設值', () => {
    assert.deepEqual(DEFAULTS, { heartbeatMs: 10000, ackTimeoutMs: 30000, restartMax: 5, httpHost: '127.0.0.1', httpPort: 7080 });
    const empty = parseConfig({});
    assert.deepEqual(empty, { links: [], token: '', heartbeatMs: 10000, ackTimeoutMs: 30000, restartMax: 5 });

    const config = parseConfig({
        UP70_TRANSPORT_WORKERS: 'echo=node workers/echo.mjs;  py=python workers/echo.py --fast;',
        UP70_TRANSPORT_LISTEN: ' tcp://0 ',
        UP70_TRANSPORT_CONNECT: 'pipe:up70',
        UP70_TRANSPORT_HTTP: 'Client',
        UP70_TRANSPORT_HTTP_URL: 'http://127.0.0.1:9090',
        UP70_TRANSPORT_TOKEN: 's3cret',
        UP70_TRANSPORT_HEARTBEAT_MS: '0',
        UP70_TRANSPORT_ACK_TIMEOUT_MS: '5000',
        UP70_TRANSPORT_RESTART_MAX: '9'
    });
    assert.deepEqual(config.links.map(l => [l.name, l.kind, l.network]), [
        ['stdio:echo', 'stdio', false], ['stdio:py', 'stdio', false],
        ['connect:pipe:up70', 'net', true], ['listen:tcp://0', 'net', true], ['http:client', 'http', true]
    ]);
    assert.deepEqual(config.links[0].spec, { name: 'echo', command: 'node', args: ['workers/echo.mjs'] });
    assert.deepEqual(config.links[1].spec, { name: 'py', command: 'python', args: ['workers/echo.py', '--fast'] });
    assert.deepEqual(config.links[2].spec, { name: 'connect', connect: 'pipe:up70' });
    assert.deepEqual(config.links[3].spec, { name: 'listen', listen: 'tcp://0' });
    assert.deepEqual(config.links[4].spec, { name: 'http', mode: 'client', url: 'http://127.0.0.1:9090', host: '127.0.0.1', port: 7080 });
    assert.deepEqual([config.token, config.heartbeatMs, config.ackTimeoutMs, config.restartMax], ['s3cret', 0, 5000, 9]);

    // HTTP server 的 host / port 可設定
    const server = parseConfig({ UP70_TRANSPORT_HTTP: 'server', UP70_TRANSPORT_HTTP_HOST: '0.0.0.0', UP70_TRANSPORT_HTTP_PORT: '8080' });
    assert.deepEqual(server.links[0].spec, { name: 'http', mode: 'server', url: undefined, host: '0.0.0.0', port: 8080 });
});

test('parseConfig:不合格的設定以明確的訊息拒絕', () => {
    const bad = [
        [{ UP70_TRANSPORT_WORKERS: 'echo' }, /名稱=指令 參數…/],
        [{ UP70_TRANSPORT_WORKERS: '=node x.mjs' }, /名稱=指令 參數…/],
        [{ UP70_TRANSPORT_WORKERS: 'echo=' }, /名稱=指令 參數…/],
        [{ UP70_TRANSPORT_WORKERS: 'a/b=node x' }, /名稱=指令 參數…/],
        [{ UP70_TRANSPORT_WORKERS: 'a=node x;a=python y' }, /名稱重複/],
        [{ UP70_TRANSPORT_HTTP: 'proxy' }, /server 或 client/],
        [{ UP70_TRANSPORT_HTTP: 'client' }, /HTTP_URL/],
        [{ UP70_TRANSPORT_HEARTBEAT_MS: '-1' }, /非負整數/],
        [{ UP70_TRANSPORT_ACK_TIMEOUT_MS: '0' }, /正整數/],
        [{ UP70_TRANSPORT_RESTART_MAX: '1.5' }, /非負整數/],
        [{ UP70_TRANSPORT_HTTP: 'server', UP70_TRANSPORT_HTTP_PORT: 'abc' }, /正整數/]
    ];
    for (const [env, pattern] of bad) assert.throws(() => parseConfig(env), pattern, JSON.stringify(env));
    assert.deepEqual(parseWorkers(''), []);
    assert.deepEqual(parseWorkers(';;'), []);
    assert.deepEqual(parseWorkers(undefined), []);
});

// ── 待命、乾跑、信任邊界 ──────────────────────────────────
test('未設定 = 待命:不載入任何傳輸、零端點、零計時器', async () => {
    await withPlugin({}, async ({ kernel, ctx, loaded, logs }) => {
        assert.deepEqual(loaded, []);
        assert.deepEqual(ctx.registeredEndpointIds, []);
        assert.deepEqual(kernel.hub.list(), []);
        assert.ok(logs.some(([, line]) => line.includes('傳輸層待命')));
        await new Promise(r => setTimeout(r, 60));
        assert.deepEqual(kernel.hub.list(), []);
        assert.equal(ctx.registeredEndpointIds.length, 0);
    });
});

test('乾跑(UP70_DRY_RUN=1):傳輸層完全不啟動 —— 連設定都不解析', async () => {
    const remote = makeRemote();
    await withPlugin({ env: { UP70_DRY_RUN: '1', UP70_TRANSPORT_WORKERS: '格式不正確的設定', UP70_TRANSPORT_CONNECT: 'tcp://127.0.0.1:7070' }, remote }, async ({ loaded, logs, ctx }) => {
        assert.deepEqual(loaded, []);
        assert.equal(remote.transport.starts, 0);
        assert.deepEqual(ctx.registeredEndpointIds, []);
        assert.ok(logs.some(([, line]) => line.includes('乾跑模式')));
    });
});

test('網路傳輸必須設定 token:未設定即拒絕啟動並說明原因(stdio 子進程不受此限)', async () => {
    for (const env of [
        { UP70_TRANSPORT_CONNECT: 'tcp://127.0.0.1:7070' },
        { UP70_TRANSPORT_LISTEN: 'tcp://7070' },
        { UP70_TRANSPORT_HTTP: 'server' },
        { UP70_TRANSPORT_WORKERS: 'echo=node x.mjs', UP70_TRANSPORT_CONNECT: 'tcp://127.0.0.1:7070' }
    ]) {
        const remote = makeRemote();
        await assert.rejects(withPlugin({ env, remote }, async () => { assert.fail('不應該啟動'); }), /UP70_TRANSPORT_TOKEN/, JSON.stringify(env));
        assert.equal(remote.transport.starts, 0);
    }
});

test('stdio 子進程受信任:不需要 token;網路連結拿到 token、stdio 連結沒有', async () => {
    await withPlugin({
        env: { UP70_TRANSPORT_WORKERS: 'echo=node workers/echo.mjs', UP70_TRANSPORT_CONNECT: 'tcp://127.0.0.1:7070', UP70_TRANSPORT_TOKEN: 's3cret' }
    }, async ({ loaded }) => {
        assert.deepEqual(loaded.map(l => [l.kind, l.token]), [['stdio', null], ['net', 's3cret']]);
    });
});

test('傳輸建立中途失敗:已建立的傳輸一律停掉,再回報設定錯誤', async () => {
    const stopped = [];
    const remote = makeRemote();
    await assert.rejects(withPlugin({
        env: { UP70_TRANSPORT_WORKERS: 'a=node a.mjs;b=node b.mjs' },
        loadTransport: async kind => {
            if (kind === 'stdio' && stopped.length === 0) {
                stopped.push('a');
                return { label: 'stdio:a', start: async () => { throw new Error('不會被呼叫'); }, stop: async () => { stopped.push('a-stopped'); } };
            }
            throw new Error('傳輸模組載入失敗');
        }
    }, async () => { assert.fail('不應該啟動'); }), /傳輸模組載入失敗/);
    assert.deepEqual(stopped, ['a', 'a-stopped']);
    assert.equal(remote.transport.starts, 0);
});

// ── 註冊 → 派發 → ACK → 回寫 ──────────────────────────────
test('遠端端點:註冊 → 派發(DLVR)→ 回寫(APND)→ ACKN;回寫的 entry 以代理端點為作者,不會送回給它', async () => {
    const remote = echoService(makeRemote());
    await withPlugin({ env: { UP70_TRANSPORT_WORKERS: 'echo=node workers/echo.mjs' }, remote }, async ({ kernel, loaded }) => {
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/main'));
        assert.deepEqual(loaded, [{ kind: 'stdio', spec: { name: 'echo', command: 'node', args: ['workers/echo.mjs'] }, token: null }]);
        const proxy = kernel.hub.endpoints.get('transport:echo/main');
        assert.deepEqual([proxy.kind, proxy.activities, proxy.direct], ['echo', false, false]);

        // 標準 echo:為人類訊息寫回一則
        remote.extra = async (frame, svc) => {
            const humans = frame.entries.filter(e => e.authorEndpoint === undefined && e.kind === undefined);
            if (frame.json.topicId !== null && humans.length > 0) {
                await svc.notify(FRAME.APND, { endpointId: 'main', channelId: frame.json.channelId, topicId: frame.json.topicId }, {
                    entries: humans.map(e => ({ id: `echo:${e.id}`, authorId: 'echo', content: `echo: ${e.content}`, timestamp: e.timestamp + 1, replyToId: e.id, origin: e.origin ?? null }))
                });
            }
        };

        await kernel.gateway.forward(fakeStdMsg({ content: '你好', channel: 'room', id: 'm-1' }));
        await settle(kernel);
        await waitFor(() => remote.dlvr.length === 1);

        assert.equal(remote.dlvr.length, 1, '遠端只收到人類訊息這一則 —— 它自己寫回的 entry 被遞迴防護擋下');
        const { frame } = remote.dlvr[0];
        assert.deepEqual([frame.json.endpointId, frame.json.channelId, frame.entries.length], ['main', 'room', 1]);
        assert.equal(frame.entries[0].content, '你好');

        const topicId = frame.json.topicId;
        const entries = kernel.demuxer.getTopicContext('room', topicId);
        assert.deepEqual(entries.map(e => [e.content, e.authorEndpoint]), [['你好', undefined], ['echo: 你好', 'transport:echo/main']]);
        assert.deepEqual([entries[1].replyToId, entries[1].timestamp], ['m-1', entries[0].timestamp + 1]);
        assert.equal(kernel.hub.errors.length, 0);
    });
});

test('ACKN 帶錯誤 / 期限內沒有 ACKN:派發以失敗結案並觸發 onError', async () => {
    const errors = [];
    const remote = echoService(makeRemote());
    await withPlugin({ env: { UP70_TRANSPORT_WORKERS: 'echo=node x.mjs', UP70_TRANSPORT_ACK_TIMEOUT_MS: '80' }, remote, onError: e => errors.push(e) }, async ({ kernel }) => {
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/main'));

        remote.mode = 'nack';
        await kernel.gateway.forward(fakeStdMsg({ content: '第一則', channel: 'room' }));
        await waitFor(() => errors.length === 1);
        assert.equal(errors[0].endpointId, 'transport:echo/main');
        assert.match(errors[0].message, /INTERNAL/);
        assert.match(errors[0].message, /儲存區滿了/);

        remote.mode = 'silent';
        await kernel.gateway.forward(fakeStdMsg({ content: '第二則', channel: 'room' }));
        await waitFor(() => errors.length === 2);
        assert.match(errors[0].message, /INTERNAL/);
        assert.match(errors[1].message, /\[TIMEOUT\]/);
        await settle(kernel);
        assert.equal(kernel.hub.errors.length, 2);
    });
});

test('斷線:代理端點立即自 hub 摘除,在途的派發結案;重連後由對端重新註冊,新連線照常運作', async () => {
    const errors = [];
    const remote = echoService(makeRemote());
    await withPlugin({ env: { UP70_TRANSPORT_WORKERS: 'echo=node x.mjs', UP70_TRANSPORT_ACK_TIMEOUT_MS: '5000' }, remote, onError: e => errors.push(e) }, async ({ kernel }) => {
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/main'));
        const first = remote.current;

        // 在途的派發:對端不回應,然後斷線
        remote.mode = 'silent';
        await kernel.gateway.forward(fakeStdMsg({ content: '在途的訊息', channel: 'room' }));
        await waitFor(() => remote.dlvr.length === 1);
        await first.close('CRASH');
        await waitFor(() => errors.length === 1);
        assert.equal(errors[0].endpointId, 'transport:echo/main');
        assert.match(errors[0].message, /\[TIMEOUT\]/);
        assert.match(errors[0].message, /CRASH/);
        assert.equal(kernel.hub.endpoints.has('transport:echo/main'), false, '代理端點已摘除');

        // 退避後重連:對端重新註冊
        remote.mode = 'ack';
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/main'), 3000);
        assert.notEqual(remote.current, first);
        assert.equal(first.closed, true);
        assert.equal(remote.transport.starts, 2);

        remote.mode = 'silent';
        await kernel.gateway.forward(fakeStdMsg({ content: '重連之後', channel: 'room' }));
        await waitFor(() => remote.dlvr.length === 2);
        assert.equal(remote.dlvr[1].svc, remote.current, '新的派發走新的連線');
        await remote.current.ack(remote.dlvr[1].frame.json.correlationId);
        await settle(kernel);
        assert.equal(kernel.hub.errors.length, 1);
    });
});

test('UNRG:對端註銷端點 → 代理端點自 hub 摘除;REGP 重複註冊以最新宣告為準', async () => {
    const remote = makeRemote();
    await withPlugin({ env: { UP70_TRANSPORT_WORKERS: 'echo=node x.mjs' }, remote }, async ({ kernel }) => {
        remote.onOnline = svc => svc.notify(FRAME.REGP, { endpointId: 'main', kind: 'echo' });
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/main'));
        await remote.current.notify(FRAME.REGP, { endpointId: 'aux', kind: 'tool', activities: true });
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/aux'));
        assert.equal(kernel.hub.endpoints.get('transport:echo/aux').activities, true);

        await remote.current.notify(FRAME.UNRG, { endpointId: 'aux' });
        await waitFor(() => !kernel.hub.endpoints.has('transport:echo/aux'));
        assert.equal(kernel.hub.endpoints.has('transport:echo/main'), true);

        // 重複註冊同一個端點:改了訂閱設定
        await remote.current.notify(FRAME.REGP, { endpointId: 'main', kind: 'echo', activities: true });
        await waitFor(() => kernel.hub.endpoints.get('transport:echo/main')?.activities === true);
        assert.equal(kernel.hub.endpoints.size, 1);
        // endpointId 含 '/' 會與完整 id 的格式衝突:略過並記錄
        await remote.current.notify(FRAME.REGP, { endpointId: 'a/b' });
        await settle(kernel);
        assert.equal(kernel.hub.endpoints.has('transport:echo/a/b'), false);
    });
});

test('APND 去重:同一則 entry 重送(含重連之後)只寫入一次', async () => {
    const remote = makeRemote();
    let round = 0;
    await withPlugin({ env: { UP70_TRANSPORT_WORKERS: 'echo=node x.mjs' }, remote }, async ({ kernel }) => {
        remote.onOnline = svc => svc.notify(FRAME.REGP, { endpointId: 'main', kind: 'echo' });
        remote.onFrame = async (frame, svc) => {
            if (frame.type !== FRAME.DLVR) return;
            round++;
            const apnd = { endpointId: 'main', channelId: frame.json.channelId, topicId: frame.json.topicId };
            const entry = { id: 'echo:fixed', authorId: 'echo', content: `第 ${round} 輪`, timestamp: T0, replyToId: null, origin: null };
            await svc.notify(FRAME.APND, apnd, { entries: [entry, { ...entry, id: null, content: `第 ${round} 輪(沒有 id,一律寫入)` }] });
            await svc.notify(FRAME.APND, apnd, { entries: [{ ...entry, content: '同一個 id 的重送' }] });
            await svc.ack(frame.json.correlationId);
        };
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/main'));

        await kernel.gateway.forward(fakeStdMsg({ content: '觸發一', channel: 'room', id: 'm-1' }));
        await settle(kernel);
        const topicId = kernel.demuxer.listTopics('room')[0].topicId;
        const contents = () => kernel.demuxer.getTopicContext('room', topicId).map(e => e.content);
        await waitFor(() => contents().length === 3);
        assert.deepEqual(contents(), ['觸發一', '第 1 輪', '第 1 輪(沒有 id,一律寫入)']);

        // 重連之後再送同一個 id:去重記憶跟著連結走,不跟著連線走
        await remote.current.close('RESTART');
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/main'), 3000);
        await remote.current.notify(FRAME.APND, { endpointId: 'main', channelId: 'room', topicId }, { entries: [{ id: 'echo:fixed', authorId: 'echo', content: '重連後的重送', timestamp: T0, replyToId: null, origin: null }] });
        await new Promise(r => setTimeout(r, 40));
        assert.deepEqual(contents(), ['觸發一', '第 1 輪', '第 1 輪(沒有 id,一律寫入)']);
        // 指向未註冊端點的 APND、不存在的話題:略過並記錄
        await remote.current.notify(FRAME.APND, { endpointId: 'ghost', channelId: 'room', topicId }, { entries: [{ id: 'g1', authorId: 'x', content: '幽靈', timestamp: T0, replyToId: null, origin: null }] });
        await remote.current.notify(FRAME.APND, { endpointId: 'main', channelId: 'room', topicId: 't999' }, { entries: [{ id: 'g2', authorId: 'x', content: '不存在的話題', timestamp: T0, replyToId: null, origin: null }] });
        await settle(kernel);
        assert.equal(contents().length, 3);
    });
});

test('連線持續失敗:退避重連到上限後停下並記錄', async () => {
    const remote = makeRemote({ serviceId: 'dead' });
    remote.transport.failNext = Infinity;
    await withPlugin({ env: { UP70_TRANSPORT_WORKERS: 'dead=node missing.mjs', UP70_TRANSPORT_RESTART_MAX: '2' }, remote, supervisorOptions: { restartBaseMs: 5 } }, async ({ logs }) => {
        await waitFor(() => remote.transport.starts === 3);            // 首次 + 2 次重連
        await new Promise(r => setTimeout(r, 30));
        assert.equal(remote.transport.starts, 3);
        assert.ok(logs.some(([, line]) => line.includes('重連已達上限 2 次')), JSON.stringify(logs));
        assert.ok(logs.some(([, line]) => line.includes('連線失敗') && line.includes('對端拒絕連線')));
    });
});

// ── 遠端平台 ──────────────────────────────────────────────
test('遠端平台:INGT → ctx.forward(走完整管線,受閘門管轄);閘門的直接回覆以 DLVR{ topicId: null } 送回該平台', async () => {
    const remote = makeRemote();
    await withPlugin({ env: { UP70_TRANSPORT_WORKERS: 'adapter=node adapter.mjs' }, remote }, async ({ kernel, ctx, logs }) => {
        remote.onOnline = svc => svc.notify(FRAME.REGP, { endpointId: 'adapter', kind: 'platform', direct: true, platform: 'remote' });
        remote.onFrame = (frame, svc) => { if (frame.type === FRAME.DLVR) remote.dlvr.push({ frame, svc }); };    // 只記錄,由測試自行回執
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/adapter'));
        const adapter = kernel.hub.endpoints.get('transport:echo/adapter');
        assert.deepEqual([adapter.kind, adapter.direct], ['platform', true]);

        const gateCtx = new PluginContext({ pluginId: 'gate', hub: kernel.hub, demuxer: kernel.demuxer, log: () => {}, gates: kernel.gates });
        gateCtx.registerGate({ peek: m => m.content.startsWith('!'), handle: m => gateCtx.reply(m, `收到:${m.content}`) });
        const svc = remote.current;

        // 遠端平台的使用者說話:歸檔、派發,身分與平台都對(幀是非同步抵達的:等歸檔完成)
        await svc.notify(FRAME.INGT, { author: { id: 'u1', tag: '愛麗絲', permissions: ['MANAGE'], roles: ['mod'] } }, { entries: [humanEntry('遠端來的問候')] });
        await waitFor(() => kernel.demuxer.listTopics('room').length === 1);
        await settle(kernel);
        assert.deepEqual(kernel.demuxer.getTopicContext('room', kernel.demuxer.listTopics('room')[0].topicId).map(e => [e.content, e.authorId, e.origin]),
            [['遠端來的問候', 'u1', { platform: 'remote', channelId: 'room' }]]);
        assert.equal(kernel.userService.getUserData().users.u1?.tag, '愛麗絲');
        assert.equal(remote.dlvr.length, 0, '人類訊息平台自己已經顯示過,不送回給遠端平台');

        // 指令:被閘門認領、不歸檔,即時回覆送到遠端平台
        await svc.notify(FRAME.INGT, { author: { id: 'u1' } }, { entries: [humanEntry('!ping', { id: 'rm-2' })] });
        await waitFor(() => remote.dlvr.length === 1);
        const direct = remote.dlvr[0].frame;
        assert.deepEqual([direct.type, direct.json.endpointId, direct.json.topicId, direct.entries[0].content, direct.entries[0].replyToId],
            [FRAME.DLVR, 'adapter', null, '收到:!ping', 'rm-2']);
        await svc.ack(direct.json.correlationId);
        await settle(kernel);
        assert.equal(kernel.demuxer.listTopics('room').length, 1, '指令不歸檔');

        // 缺少 origin 的 INGT:略過並記錄
        await svc.notify(FRAME.INGT, {}, { entries: [{ id: 'x1', authorId: 'u1', content: '沒有來源', timestamp: T0, replyToId: null, origin: null }] });
        await waitFor(() => logs.some(([, line]) => line.includes('INGT 缺少 origin')));
        await settle(kernel);
        assert.equal(kernel.demuxer.listTopics('room')[0].msgCount, 1);

        // 同一則訊息重送:demuxer 以 id 去重(以它後面那則「缺少 origin」已被處理為據,確認重送也已消化)
        await svc.notify(FRAME.INGT, {}, { entries: [humanEntry('遠端來的問候')] });
        await svc.notify(FRAME.INGT, {}, { entries: [{ id: 'x2', authorId: 'u1', content: '沒有來源', timestamp: T0, replyToId: null, origin: null }] });
        await waitFor(() => logs.filter(([, line]) => line.includes('INGT 缺少 origin')).length === 2);
        assert.equal(kernel.demuxer.listTopics('room')[0].msgCount, 1);
        assert.equal(kernel.gates.claimedCount, 1);
    });
});

test('遠端平台的話題派發:只收到「別的端點寫進話題、且屬於自己平台」的 entry;RPLY → ctx.reply', async () => {
    const remote = makeRemote();
    await withPlugin({ env: { UP70_TRANSPORT_WORKERS: 'adapter=node adapter.mjs' }, remote }, async ({ kernel }) => {
        remote.onOnline = svc => svc.notify(FRAME.REGP, { endpointId: 'adapter', kind: 'platform', direct: true, platform: 'remote' });
        remote.onFrame = (frame, svc) => { if (frame.type === FRAME.DLVR) remote.dlvr.push({ frame, svc }); };    // 只記錄,由測試自行回執
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/adapter'));
        const sent = [];
        kernel.hub.register(new PlatformEndpoint('mock', async (entry, channelId, info) => { sent.push([entry.content, info.topicId]) }));
        installResponder(kernel);
        const svc = remote.current;
        const ackAll = async () => { for (const { frame } of remote.dlvr) await svc.ack(frame.json.correlationId); };

        // 本地平台(mock)的訊息:回應者的回覆屬於 mock → 送到本地平台端點,遠端平台收不到
        await kernel.gateway.forward(fakeStdMsg({ content: '本地訊息', channel: 'room', platform: 'mock', id: 'l-1' }));
        await settle(kernel);
        assert.equal(sent.length, 1);
        assert.equal(sent[0][0], 're: 本地訊息');
        assert.equal(typeof sent[0][1], 'string');                        // 話題派發:topicId 為字串
        assert.equal(remote.dlvr.length, 0);

        // 遠端平台的訊息:回應者的回覆屬於 remote → 只送給遠端平台(不含人類訊息本身)
        await svc.notify(FRAME.INGT, { author: { id: 'u1' } }, { entries: [humanEntry('遠端訊息', { id: 'r-1' })] });
        await waitFor(() => remote.dlvr.length === 1);
        const topic = remote.dlvr[0].frame;
        assert.deepEqual([topic.json.endpointId, topic.entries.map(e => [e.content, e.authorEndpoint])], ['adapter', [['re: 遠端訊息', 'responder:main']]]);
        assert.equal(typeof topic.json.topicId, 'string');
        assert.equal(sent.length, 1, 'mock 的平台端點不認領 remote 的回覆');
        await ackAll();
        await settle(kernel);

        // 遠端服務的直接回覆:不進話題,送到認領該平台的端點(此例就是遠端平台自己)
        await svc.notify(FRAME.RPLY, { platform: 'remote', channelId: 'room', replyToId: 'r-1' }, { entries: [{ id: 'rp-1', authorId: 'echo', content: '遠端服務的回覆', timestamp: T0, replyToId: 'r-1', origin: { platform: 'remote', channelId: 'room' } }] });
        await waitFor(() => remote.dlvr.length === 2);
        const rply = remote.dlvr[1].frame;
        assert.deepEqual([rply.json.topicId, rply.entries[0].content, rply.entries[0].replyToId], [null, '遠端服務的回覆', 'r-1']);
        assert.equal(kernel.userService.getUserData().users.u1?.count, 1, '直接回覆不計統計');
        await ackAll();
        await settle(kernel);
        assert.equal(kernel.hub.errors.length, 0);
    });
});

// ── 查詢 ──────────────────────────────────────────────────
test('對端的查詢(QURY → QRES):listTopics / getTopicContext / serializeTopic 與失敗', async () => {
    // 標準的 echo 服務:上線即註冊端點 main,而且會回 ACKN —— 不回的話,剛才那一則的派發會等到回執期限(30 秒)才結案
    const remote = echoService(makeRemote());
    await withPlugin({ env: { UP70_TRANSPORT_WORKERS: 'echo=node x.mjs' }, remote }, async ({ kernel, ctx }) => {
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/main'));
        await kernel.gateway.forward(fakeStdMsg({ content: '清單裡的話題', channel: 'room', id: 'm-1' }));
        await settle(kernel);
        const svc = remote.current;
        const topicId = kernel.demuxer.listTopics('room')[0].topicId;

        const list = await svc.request(FRAME.QURY, { correlationId: 'q-1', op: 'listTopics', channelId: 'room' });
        assert.deepEqual(list.json, { correlationId: 'q-1', topics: kernel.demuxer.listTopics('room') });
        const context = await svc.request(FRAME.QURY, { correlationId: 'q-2', op: 'getTopicContext', channelId: 'room', topicId, limit: 5 });
        assert.deepEqual(context.json, { correlationId: 'q-2', entries: kernel.demuxer.getTopicContext('room', topicId, 5) });
        const bytes = await svc.request(FRAME.QURY, { correlationId: 'q-3', op: 'serializeTopic', channelId: 'room', topicId });
        assert.deepEqual(bytes.json, { correlationId: 'q-3' });
        assert.equal(bytes.topics.length, 1);
        assert.ok(bytes.topics[0].equals(ctx.serializeTopic('room', topicId)));

        await assert.rejects(svc.request(FRAME.QURY, { correlationId: 'q-4', op: 'serializeTopic', channelId: 'room', topicId: 't999' }),
            e => e.code === AERR.INTERNAL && e.message.includes('話題不存在'));
        assert.deepEqual((await svc.request(FRAME.QURY, { correlationId: 'q-5', op: 'listTopics', channelId: 'unknown' })).json, { correlationId: 'q-5', topics: [] });
    });
});

// ── 關機 ──────────────────────────────────────────────────
test('startAll 之後立刻 stopAll(交握還在進行):每一條連結都收得了尾', async () => {
    const remote = makeRemote();
    await withPlugin({ env: { UP70_TRANSPORT_WORKERS: 'a=node a.mjs;b=node b.mjs;c=python c.py' }, remote }, async ({ plugin, kernel }) => {
        assert.equal(remote.transport.starts, 3);
        await plugin.teardown();                              // 交握尚未完成就關機
        assert.equal(remote.transport.stops, 3);
        assert.deepEqual(kernel.hub.list(), []);
    });
});

test('teardown:通知在線的對端、停掉傳輸、摘除所有代理端點', async () => {
    const remote = echoService(makeRemote());
    await withPlugin({ env: { UP70_TRANSPORT_WORKERS: 'echo=node x.mjs' }, remote }, async ({ plugin, kernel }) => {
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/main'));
        const closes = [];
        remote.current.on('close', info => closes.push(info));
        await plugin.teardown();
        await waitFor(() => closes.length === 1);
        assert.deepEqual([closes[0].reason, closes[0].remote], ['DONE', true]);
        assert.equal(remote.transport.stops, 1);
        assert.deepEqual(kernel.hub.list(), []);
        await plugin.teardown();                               // 重複呼叫為無操作
        assert.equal(remote.transport.stops, 1);
    });
});

// ── 連線監督者(單元)────────────────────────────────────────
const manualSession = (link, stream) => new AncpSession({ stream, heartbeatMs: 0, ackTimeoutMs: 500 });

test('Supervisor:啟動不等連線;上線與斷線回呼;stopAll 讓等待中的 start() 收尾', async () => {
    const transport = { label: 'manual:x', starts: 0, stops: 0, pending: [] };
    transport.start = () => { transport.starts++; return new Promise((resolve, reject) => transport.pending.push({ resolve, reject })); };
    transport.stop = async () => { transport.stops++; for (const p of transport.pending.splice(0)) p.reject(new Error('transport 已停止')); };
    const events = [];
    const sup = new Supervisor({
        links: [{ name: 'x', transport, onOpen: (s, peer) => events.push(['open', peer.serviceId]), onClose: info => events.push(['close', info.reason]) }],
        makeSession: manualSession, sleep: async () => {}
    });
    const loops = sup.startAll();
    assert.equal(transport.starts, 1);
    assert.equal(sup.status()[0].state, 'connecting');

    // 連線成立
    const [core, peer] = crossedPair();
    const svc = new AncpSession({ stream: peer, role: 'service', serviceId: 'svc', heartbeatMs: 0 });
    svc.open({ initiate: false }).catch(() => {});
    transport.pending[0].resolve(core);
    await waitFor(() => sup.status()[0].state === 'online');
    assert.deepEqual(events, [['open', 'svc']]);
    assert.equal(sup.status()[0].serviceId, 'svc');

    await svc.close('BYE');
    await waitFor(() => events.length === 2 && transport.starts === 2);
    assert.deepEqual(events[1], ['close', 'BYE']);
    assert.equal(sup.status()[0].state, 'connecting');

    await sup.stopAll();                                       // 第二次 start() 還在等
    await Promise.all(loops);
    assert.equal(transport.stops, 1);
    assert.equal(sup.status()[0].state, 'stopped');
    assert.deepEqual(events.map(e => e[0]), ['open', 'close']);
});

test('Supervisor:退避中的連結被 stopAll 叫醒 —— 關機不必等退避時間走完(最長 10 秒)', async () => {
    const transport = { label: 'manual:down', starts: 0, async start() { transport.starts++; throw new Error('起不來'); }, async stop() {} };
    const slept = [];
    const sup = new Supervisor({
        links: [{ name: 'down', transport }], makeSession: manualSession, warn: () => {}, restartMax: 5,
        sleep: ms => { slept.push(ms); return new Promise(() => {}); }      // 永遠等不到計時器叫醒
    });
    const loops = sup.startAll();
    await waitFor(() => slept.length === 1 && sup.status()[0].state === 'backoff');
    const began = Date.now();
    await sup.stopAll();
    await Promise.all(loops);
    assert.deepEqual(slept, [200], '第一次退避 200 毫秒');
    assert.ok(Date.now() - began < 1000, `stopAll 立刻叫醒,不等退避(實測 ${Date.now() - began} 毫秒)`);
    assert.equal(sup.status()[0].state, 'stopped');
    assert.equal(transport.starts, 1, '叫醒之後直接結束,不再重試');
});

test('Supervisor:交握被拒也視為一次失敗;重連到上限後停下', async () => {
    const warns = [];
    const transport = { label: 'manual:bad', starts: 0, stops: 0, async start() { transport.starts++; throw new Error('起不來'); }, async stop() { transport.stops++; } };
    const sup = new Supervisor({ links: [{ name: 'bad', transport }], makeSession: manualSession, warn: m => warns.push(m), restartMax: 2, sleep: async () => {} });
    await Promise.all(sup.startAll());
    assert.equal(transport.starts, 3);                          // 首次 + 2 次重連
    assert.equal(sup.status()[0].state, 'down');
    assert.equal(sup.status()[0].restarts, 3);
    assert.match(warns.at(-1), /重連已達上限 2 次/);
    assert.equal(warns.filter(w => w.includes('連線失敗')).length, 3);

    // 交握被拒(版本不符):連線階段已自行關閉,監督者記一次失敗並重連
    const transport2 = { label: 'manual:v', starts: 0, async start() {
        transport2.starts++;
        const [core, peer] = crossedPair();
        new AncpSession({ stream: peer, role: 'service', serviceId: 'old', ancp: '2.0', heartbeatMs: 0 }).open({ initiate: false }).catch(() => {});
        return core;
    }, async stop() {} };
    const closes = [];
    const sup2 = new Supervisor({ links: [{ name: 'v', transport: transport2, onClose: info => closes.push(info.reason) }], makeSession: manualSession, warn: () => {}, restartMax: 0, sleep: async () => {} });
    await Promise.all(sup2.startAll());
    assert.equal(transport2.starts, 1);
    assert.deepEqual(closes, [AERR.INCOMPAT]);
    assert.equal(sup2.status()[0].state, 'down');
    assert.equal(sup2.status()[0].reason, AERR.INCOMPAT);
});

test('Supervisor:退避為指數成長且有上限;連線曾穩定存活則重連額度重新計算', async () => {
    assert.equal(RESTART_BASE_MS, 200);
    assert.equal(RESTART_MAX_MS, 10000);
    assert.equal(DEFAULT_RESTART_MAX, 5);
    const sup = new Supervisor({ links: [], makeSession: manualSession });
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(n => sup.backoffMs(n)), [200, 400, 800, 1600, 3200, 6400, 10000, 10000]);
    assert.throws(() => new Supervisor({ links: [], makeSession: manualSession, restartMax: -1 }), RangeError);
    assert.throws(() => new Supervisor({ links: [{ name: 'x', transport: {} }], makeSession: manualSession }), TypeError);

    // 每條連線一上線就被關閉(模擬對端關閉):flap() 回傳一個會自動反覆連線的 transport
    const flap = () => ({
        label: 'manual:flap', stops: 0, starts: 0,
        async start() {
            this.starts++;
            const [core, peer] = crossedPair();
            new AncpSession({ stream: peer, role: 'service', serviceId: 'flap', heartbeatMs: 0 }).open({ initiate: false }).catch(() => {});
            return core;
        },
        async stop() { this.stops++; }
    });
    const runUntil = async (sup, done) => {
        // 每次上線後立刻關閉(模擬對端關閉);計時器一定會被清掉,斷言失敗也不留懸浮的 interval
        const tick = setInterval(() => {
            const link = sup.links[0];
            if (link.state === 'online') link.session.close('FLAP').catch(() => { /* 已關閉 */ });
        }, 5);
        try {
            await done();
        } finally {
            clearInterval(tick);
            await sup.stopAll();
        }
    };

    // 連線曾穩定存活(restartResetMs 0 = 一上線就算穩定):每次斷線後額度重新計算,重連上限 2 也救得回來
    const stable = flap();
    const closes = [];
    const supStable = new Supervisor({ links: [{ name: 'flap', transport: stable, onClose: info => closes.push(info.reason) }], makeSession: manualSession, restartMax: 2, restartResetMs: 0, sleep: async () => {} });
    const loopsStable = supStable.startAll();
    await runUntil(supStable, async () => { await waitFor(() => closes.length >= 5); });
    await Promise.all(loopsStable);
    assert.ok(stable.starts >= 6, `首次 + 至少 5 次重連(實際 ${stable.starts} 次)`);
    assert.equal(supStable.status()[0].state, 'stopped');
    assert.equal(supStable.status()[0].state === 'down', false);

    // 從未穩定存活(restartResetMs 遠大於測試期間):首次 + 2 次重連之後停下
    const flapping = flap();
    const warns = [];
    const supFlap = new Supervisor({ links: [{ name: 'flap', transport: flapping }], makeSession: manualSession, restartMax: 2, restartResetMs: 1e9, sleep: async () => {}, warn: m => warns.push(m) });
    const loopsFlap = supFlap.startAll();
    await runUntil(supFlap, async () => { await waitFor(() => supFlap.status()[0].state === 'down'); });
    await Promise.all(loopsFlap);
    assert.equal(flapping.starts, 3, '首次 + 2 次重連');
    assert.equal(supFlap.status()[0].state, 'down');
    assert.match(warns.at(-1), /重連已達上限 2 次/);
});

// ── 去重快取 ──────────────────────────────────────────────
test('EntryDedupe:每端點各自的 LRU,容量上限,最近使用優先保留', () => {
    const dedupe = new EntryDedupe({ capacity: 2 });
    assert.deepEqual([dedupe.first('a', '1'), dedupe.first('a', '2'), dedupe.first('a', '1'), dedupe.first('a', '3')],
        [true, true, false, true], '「1」因最近使用而保留,「2」被擠出');
    assert.equal(dedupe.first('a', '2'), true, '被擠出後再出現視為首次');
    assert.equal(dedupe.first('a', '3'), false, '「3」仍在');
    assert.equal(dedupe.first('a', '1'), true, '「1」在「2」回來時被擠出');
    assert.equal(dedupe.first('b', '1'), true, '不同端點各自計算');
    assert.equal(new EntryDedupe().capacity, 4096);
});

test('TransportLink 的 APND 寫回:在 deliver 之外收到時(子進程與 socket 都是這樣),entry 仍以代理端點為作者', () => {
    // 記憶體雙工流會讓 APND 沿著 DLVR 的非同步情境回到本地,appendTopicEntry 的自動標記因此也擋得住;
    // 真實的傳輸裡 APND 是另一個事件迴圈來的,代理端點自己的標記才是唯一的那一道
    const written = [];
    const ctx = {
        pluginId: 'transport',
        transport: { FRAME },
        registerEndpoint: () => 'ok',
        unregisterEndpoint: async () => true,
        appendTopicEntry: (channelId, topicId, entry) => { written.push([channelId, topicId, entry]); return true; }
    };
    const warnings = [];
    const link = new TransportLink({ ctx, name: 'link', dedupe: new EntryDedupe(), warn: line => warnings.push(line) });
    link.online({ role: 'service', serviceId: 'svc', instanceId: 'i-1', ancp: '1.0', heartbeatMs: 0 });
    link._onFrame({ type: FRAME.REGP, json: { endpointId: 'main' } });
    link._onFrame({ type: FRAME.APND, json: { endpointId: 'main', channelId: 'room', topicId: 't-1' }, entries: [humanEntry('遠端寫回')] });
    assert.deepEqual(written.map(([c, t, e]) => [c, t, e.content, e.authorEndpoint]), [['room', 't-1', '遠端寫回', 'transport:svc/main']]);
    // 同一則重送:略過;指向未註冊端點:記警告、不寫入
    link._onFrame({ type: FRAME.APND, json: { endpointId: 'main', channelId: 'room', topicId: 't-1' }, entries: [humanEntry('遠端寫回')] });
    link._onFrame({ type: FRAME.APND, json: { endpointId: 'ghost', channelId: 'room', topicId: 't-1' }, entries: [humanEntry('x', { id: 'rm-2' })] });
    assert.equal(written.length, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /未註冊的端點/);
});

// ── 部署邊界 ──────────────────────────────────────────────
test('第一方插件目錄自給自足:不以相對路徑引用核心原始檔(部署時 plugins.d/ 與 dist/ 分開帶走)', () => {
    const root = path.resolve(import.meta.dirname, '..', 'plugins.d');
    const offenders = [];
    const walk = dir => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) { walk(p); continue; }
            if (!/\.(js|mjs)$/.test(e.name)) continue;
            const text = fs.readFileSync(p, 'utf8');
            for (const m of text.matchAll(/(?:\bfrom\b|\bimport\b\s*\(\s*)\s*['"]([^'"]+)['"]/g)) {
                const spec = m[1];
                if (!spec.startsWith('.')) continue;                    // 內建模組(node:…)或套件
                const target = path.resolve(path.dirname(p), spec);
                if (!target.startsWith(root + path.sep)) offenders.push(`${path.relative(root, p)} → ${spec}`);
            }
        }
    };
    walk(root);
    assert.deepEqual(offenders, [], '第一方插件只能經 ctx.transport 取得協議,不得以相對路徑 import 核心原始檔');
});
