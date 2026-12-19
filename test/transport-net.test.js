// transport-net.test.js — 網路傳輸(plugins.d/transport/net.js)單測:契約把關、位址格式、
// connect + listen 對接(兩個 AncpSession)、token 不符、斷線重連、排隊上限、stop()/start() 生命週期
// 另以子進程證明離線守衛 _no-net-loopback 的兩面:迴圈以外的連線必紅,迴圈連線照常放行
import './_no-net-loopback.js';   // 離線守衛(只放行迴圈)
import './_env.js';               // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { AncpSession, FRAME, AERR, ProtocolError, encodeFrame, decodeFrame } from '../src/core/transport/index.js';
import { StreamBoxFramer } from '../src/core/box/StreamBoxFramer.js';
import { createNetTransport } from '../plugins.d/transport/net.js';
import { assertStream, assertTransport } from '../plugins.d/transport/contract.js';
import { GUARD_MESSAGE } from './_no-net-loopback.js';
import { waitFor } from './_helpers.js';

const TOKEN = 'net-test-token';
const T0 = 1700000000000;
const quiet = () => {};
const logger = { debug: quiet, info: quiet, warn: quiet, error: quiet };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isCode = code => e => e instanceof ProtocolError && e.code === code;
const msg = { id: 'm-1', authorId: 'alice', content: '你好', timestamp: T0, replyToId: null, origin: { platform: 'mock', channelId: 'ch1' } };
const dlvr = correlationId => ({ correlationId, endpointId: 'echo', channelId: 'ch1', topicId: 't1' });

// 等監聽就緒:位址從「宣告值」(埠 0)變成系統指派的實際埠
async function waitListening(transport) {
    await waitFor(() => typeof transport.address === 'string' && !transport.address.endsWith(':0'), 3000);
    return transport.address;
}

// 在一組 transport 上建立並交握兩個 AncpSession(核心端 connect、服務端 listen 各一條)
async function attachSessions(listener, dialer, { token = TOKEN } = {}) {
    const [serverStream, clientStream] = await Promise.all([listener.start(), dialer.start()]);
    assertStream(serverStream, 'listen');
    assertStream(clientStream, 'connect');
    const service = new AncpSession({ stream: serverStream, role: 'service', serviceId: 'echo', instanceId: 'svc-1', heartbeatMs: 0, token });
    const kernel = new AncpSession({ stream: clientStream, heartbeatMs: 0, token });
    const sframes = [], kframes = [];
    service.on('frame', f => sframes.push(f));
    kernel.on('frame', f => kframes.push(f));
    const [kp] = await Promise.all([kernel.open(), service.open({ initiate: false })]);
    return { serverStream, clientStream, service, kernel, sframes, kframes, peerHelo: kp };
}

async function linkUp({ listen = 'tcp://0', token = TOKEN } = {}) {
    const listener = createNetTransport({ listen }, { logger, token });
    const pending = listener.start();
    const address = await waitListening(listener);
    const dialer = createNetTransport({ connect: address }, { logger, token });
    const link = await (async () => {
        const [serverStream, clientStream] = await Promise.all([pending, dialer.start()]);
        const service = new AncpSession({ stream: serverStream, role: 'service', serviceId: 'echo', instanceId: 'svc-1', heartbeatMs: 0, token });
        const kernel = new AncpSession({ stream: clientStream, heartbeatMs: 0, token });
        const sframes = [], kframes = [];
        service.on('frame', f => sframes.push(f));
        kernel.on('frame', f => kframes.push(f));
        const [kp] = await Promise.all([kernel.open(), service.open({ initiate: false })]);
        return { serverStream, clientStream, service, kernel, sframes, kframes, peerHelo: kp };
    })();
    return { listener, dialer, address, ...link };
}

async function shutdownSessions(link) {
    await link.kernel.close('DONE').catch(() => {});
    await link.service.close('DONE').catch(() => {});
}

async function teardown(link) {
    await shutdownSessions(link);
    await link.dialer.stop();
    await link.listener.stop();
}

// 一輪 DLVR → ACKN 往返(以 correlationId 定位,可重入多輪)
async function roundtrip(link, correlationId) {
    const p = link.kernel.request(FRAME.DLVR, dlvr(correlationId), { entries: [msg] });
    await waitFor(() => link.sframes.some(f => f.type === FRAME.DLVR && f.json.correlationId === correlationId));
    await link.service.ack(correlationId);
    const reply = await p;
    assert.equal(reply.type, FRAME.ACKN);
}

// 本機管道(connect)在對端尚未監聽時會失敗:以重試吸收與監聽建立的競態
async function dialWithRetry(dialer, tries = 30) {
    let last;
    for (let i = 0; i < tries; i++) {
        try { return await dialer.start(); } catch (e) { last = e; await sleep(50); }
    }
    throw last;
}

// ── factory 把關 ──────────────────────────────────────────
test('factory 把關:token 必填、listen / connect 恰好一個、位址必須能解析', () => {
    const opts = { logger, token: TOKEN };
    // token 缺省或空字串
    assert.throws(() => createNetTransport({ connect: 'tcp://127.0.0.1:7070' }, { logger }),
        e => e instanceof Error && e.message === '網路傳輸必須設定 token(UP70_TRANSPORT_TOKEN)');
    assert.throws(() => createNetTransport({ listen: 'tcp://0' }, { logger, token: '' }), /必須設定 token/);
    // listen 與 connect 同時給、或都沒給
    assert.throws(() => createNetTransport({ listen: 'tcp://0', connect: 'tcp://127.0.0.1:7070' }, opts), /恰好一個/);
    assert.throws(() => createNetTransport({}, opts), /恰好一個/);
    // 位址格式無法解析(訊息列出可接受的格式)
    for (const bad of ['ftp://127.0.0.1:7070', 'tcp://127.0.0.1:七十', 'tcp://127.0.0.1:99999', 'tcp://', 'pipe:', 'relative/path.sock']) {
        assert.throws(() => createNetTransport({ connect: bad }, opts), e => e instanceof Error && e.message.includes('可接受的位址格式'), bad);
    }
    // port 0 只屬於 listen
    assert.throws(() => createNetTransport({ connect: 'tcp://0' }, opts), /connect 模式的埠必須為 1–65535/);
    // spec 本身不是物件
    assert.throws(() => createNetTransport('tcp://127.0.0.1:7070', opts), TypeError);
    // unix:// 之後必須是絕對路徑
    assert.throws(() => createNetTransport({ connect: 'unix://relative/sock' }, opts), /絕對路徑/);
});

test('label 與 address:宣告值即 label;listen 的埠 0 在監聽後反映系統指派的實際埠', async () => {
    const dialer = createNetTransport({ connect: 'tcp://7070' }, { logger, token: TOKEN });      // host 省略 → 127.0.0.1
    assert.equal(dialer.label, 'tcp://127.0.0.1:7070');
    assert.equal(dialer.address, 'tcp://127.0.0.1:7070');
    const dialer2 = createNetTransport({ name: 'echo', connect: 'tcp://127.0.0.1:7070' }, { logger, token: TOKEN });
    assert.equal(dialer2.label, 'tcp://127.0.0.1:7070');
    assert.equal(dialer2.address, 'tcp://127.0.0.1:7070');

    const listener = createNetTransport({ listen: 'tcp://0' }, { logger, token: TOKEN });
    assert.equal(listener.label, 'tcp://127.0.0.1:0(listen)');
    assert.equal(listener.address, 'tcp://127.0.0.1:0');
    const pending = listener.start();                     // 先不 await:監聽建立的位址應該先更新
    const actual = await waitListening(listener);
    assert.match(actual, /^tcp:\/\/127\.0\.0\.1:\d{2,5}$/);
    assert.equal(listener.address, actual);
    // start() 在等「下一條連線」:撥一條裸連線讓它交出
    const client = net.connect(Number(actual.split(':').pop()), '127.0.0.1');
    await new Promise(r => client.once('connect', r));
    const socket = await pending;
    assertStream(socket, listener.label);
    client.destroy();
    socket.destroy();
    await listener.stop();
});

test('平台限制:Windows 不收 Unix domain socket、POSIX 不收 Named Pipe(建立期即拒並說明)', () => {
    const opts = { logger, token: TOKEN };
    if (process.platform === 'win32') {
        assert.throws(() => createNetTransport({ connect: 'unix:///tmp/up70.sock' }, opts), /Windows.*不支援 Unix domain socket/);
        assert.throws(() => createNetTransport({ connect: '/tmp/up70.sock' }, opts), /不支援 Unix domain socket/);
        const pipe = createNetTransport({ connect: 'pipe:up70-test' }, opts);                 // pipe:<名稱>
        assert.equal(pipe.address, 'pipe:\\\\.\\pipe\\up70-test');
        const pipeFull = createNetTransport({ listen: 'pipe:\\\\.\\pipe\\up70-test' }, opts);  // 完整形式
        assert.equal(pipeFull.label, 'pipe:\\\\.\\pipe\\up70-test(listen)');
    } else {
        assert.throws(() => createNetTransport({ connect: 'pipe:up70-test' }, opts), /不支援 Windows Named Pipe/);
        assert.throws(() => createNetTransport({ listen: 'pipe:\\\\.\\pipe\\x' }, opts), /不支援 Windows Named Pipe/);
        const unix = createNetTransport({ connect: '/tmp/up70.sock' }, opts);                 // 裸路徑 = Unix socket
        assert.equal(unix.address, 'unix:///tmp/up70.sock');
        const unixFull = createNetTransport({ listen: 'unix:///tmp/up70.sock' }, opts);
        assert.equal(unixFull.label, 'unix:///tmp/up70.sock(listen)');
    }
});

test('產物通過契約檢核:assertTransport;對接後的串流通過 assertStream', async () => {
    const listener = createNetTransport({ listen: 'tcp://0' }, { logger, token: TOKEN });
    const dialer = createNetTransport({ connect: 'tcp://127.0.0.1:1' }, { logger, token: TOKEN });
    assert.equal(assertTransport(listener), listener);
    assert.equal(assertTransport(dialer), dialer);
    await dialer.stop();
    const pending = listener.start();
    await waitListening(listener);
    const client = net.connect(Number(listener.address.split(':').pop()), '127.0.0.1');
    await new Promise(r => client.once('connect', r));
    const serverStream = await pending;
    assert.equal(assertStream(serverStream, listener.label), serverStream);
    client.destroy();
    serverStream.destroy();
    await listener.stop();
});

// ── 對接 ──────────────────────────────────────────────────
test('connect + listen 對接:交握完成、DLVR → ACKN 往返、上行幀送達核心', async () => {
    const link = await linkUp();
    try {
        assert.equal(link.peerHelo.serviceId, 'echo');        // 核心端拿到對端的 HELO
        assert.equal(link.kernel.peer.role, 'service');
        assert.equal(link.service.peer.role, 'kernel');
        // 下行:核心派發 DLVR,服務端以 frame 事件收到,ack 後核心端取得回執
        const p = link.kernel.request(FRAME.DLVR, dlvr('c-1'), { entries: [msg] });
        await waitFor(() => link.sframes.length === 1);
        assert.equal(link.sframes[0].type, FRAME.DLVR);
        assert.deepEqual(link.sframes[0].json, dlvr('c-1'));
        assert.deepEqual(link.sframes[0].entries, [msg]);
        await link.service.ack('c-1');
        assert.equal((await p).type, FRAME.ACKN);
        // 上行:服務端送 INGT,核心端以 frame 事件收到
        await link.service.notify(FRAME.INGT, {}, { entries: [msg] });
        await waitFor(() => link.kframes.length === 1);
        assert.equal(link.kframes[0].type, FRAME.INGT);
        assert.deepEqual(link.kframes[0].entries, [msg]);
        assert.equal(link.kernel.closed, false);
        // 半關閉(§8.4 第 7 點):兩端的 socket 都不因收到 FIN 而連帶結束寫入側
        assert.equal(link.clientStream.allowHalfOpen, true, 'connect 模式的 socket 須 allowHalfOpen');
        assert.equal(link.serverStream.allowHalfOpen, true, 'listen 模式的 socket 須 allowHalfOpen');
    } finally {
        await teardown(link);
    }
});

// ── 半關閉(§8.4 第 7 點)──────────────────────────────────
// 對端送出查詢後立刻關閉自己的寫入側(FIN),而且把回覆延到「同一批輸入的 end 之後」才產生 ——
// 這正是連線階段延後一個巡迴才結案的理由。socket 若在收到 FIN 的瞬間連帶結束寫入側
// (allowHalfOpen 的預設行為),這個回應就寫不出去。connect 與 listen 兩種模式各驗一次
test('半關閉:對端送出查詢後立刻 FIN,核心端的回應在 FIN 之後仍送達對端,連線才以 CLOSED 結案', async () => {
    for (const mode of ['connect', 'listen']) {
        const received = [];
        const framer = new StreamBoxFramer();
        const cleanup = [];
        // 手寫對端:收到核心端的 HELO → 回 HELO、送 QURY、關閉自己的寫入側;之後仍讀得到回應
        const hookPeer = socket => {
            socket.on('error', () => {});
            socket.on('data', chunk => {
                for (const raw of framer.push(chunk)) {
                    const frame = decodeFrame(raw);
                    received.push(frame);
                    if (frame.type !== FRAME.HELO) continue;
                    socket.write(encodeFrame(FRAME.HELO, {
                        role: 'service', serviceId: 'echo', ancp: '1.0', instanceId: 'peer-1', token: TOKEN, heartbeatMs: 0
                    }));
                    socket.write(encodeFrame(FRAME.QURY, { correlationId: 'q-1', op: 'listTopics', channelId: 'ch1' }));
                    socket.end();
                }
            });
        };
        try {
            const kernelStream = await (async () => {
                if (mode === 'connect') {
                    const server = net.createServer({ allowHalfOpen: true }, hookPeer);
                    await new Promise(r => server.listen(0, '127.0.0.1', r));
                    cleanup.push(() => new Promise(r => server.close(r)));
                    const dialer = createNetTransport({ connect: `tcp://127.0.0.1:${server.address().port}` }, { logger, token: TOKEN });
                    cleanup.push(() => dialer.stop());
                    return dialer.start();
                }
                const listener = createNetTransport({ listen: 'tcp://0' }, { logger, token: TOKEN });
                cleanup.push(() => listener.stop());
                const pending = listener.start();
                const address = await waitListening(listener);
                const client = net.connect({ allowHalfOpen: true, host: '127.0.0.1', port: Number(address.split(':').pop()) });
                await new Promise(r => client.once('connect', r));
                hookPeer(client);
                return pending;
            })();
            const kernelCloses = [];
            const kernel = new AncpSession({
                stream: kernelStream, heartbeatMs: 0, token: TOKEN,
                // 回覆延到本輪的 end 之後才產生(連線階段同樣延後一個巡迴才結案)
                onQuery: json => new Promise(resolve => setImmediate(() => resolve({ json: { correlationId: json.correlationId, topics: [] } })))
            });
            kernel.on('close', e => kernelCloses.push(e));
            await kernel.open();
            await waitFor(() => kernelCloses.length === 1, 5000);
            assert.equal(kernelCloses[0].reason, 'CLOSED', `${mode}:回應送出後連線以 CLOSED 結案`);
            const qres = received.find(f => f.type === FRAME.QRES);
            assert.ok(qres, `${mode}:對端在 FIN 之後仍應收到 QRES(實際收到:${received.map(f => f.type).join(', ') || '無'})`);
            assert.equal(qres.json.correlationId, 'q-1');
            assert.equal(qres.json.topics.length, 0);
        } finally {
            for (const undo of cleanup.reverse()) await undo();
        }
    }
});

test('token 不符:服務端收到 SHUT{reason: UNAUTHORIZED},核心端以 UNAUTHORIZED 結案', async () => {
    const listener = createNetTransport({ listen: 'tcp://0' }, { logger, token: 'correct-horse' });
    const pending = listener.start();
    const address = await waitListening(listener);
    const dialer = createNetTransport({ connect: address }, { logger, token: 'wrong-battery' });
    const [serverStream, clientStream] = await Promise.all([pending, dialer.start()]);
    const serviceCloses = [];
    const service = new AncpSession({ stream: serverStream, role: 'service', serviceId: 'echo', heartbeatMs: 0, token: 'correct-horse' });
    service.on('close', e => serviceCloses.push(e));
    const kernel = new AncpSession({ stream: clientStream, heartbeatMs: 0, token: 'wrong-battery' });
    const serviceOpen = service.open({ initiate: false }).catch(() => {});
    await assert.rejects(kernel.open(), isCode(AERR.UNAUTHORIZED));
    await waitFor(() => serviceCloses.length === 1);
    assert.deepEqual(serviceCloses[0], { reason: AERR.UNAUTHORIZED, error: null, remote: true });
    await serviceOpen;
    await dialer.stop();
    await listener.stop();
});

test('連線中斷後重連:server 端沿用同一個 transport,重新交握與往返成功', async () => {
    const link = await linkUp();
    try {
        await roundtrip(link, 'c-1');
        // 第一條連線收掉(核心端主動關閉)
        await shutdownSessions(link);
        await waitFor(() => link.service.closed);
        // 監督者重連:同一組 transport 再 start() 一輪
        const second = await attachSessions(link.listener, link.dialer);
        assert.notEqual(second.clientStream, link.clientStream);
        assert.notEqual(second.serverStream, link.serverStream);
        assert.equal(second.peerHelo.serviceId, 'echo');
        const p = second.kernel.request(FRAME.DLVR, dlvr('c-2'), { entries: [msg] });
        await waitFor(() => second.sframes.some(f => f.json?.correlationId === 'c-2'));
        await second.service.ack('c-2');
        assert.equal((await p).type, FRAME.ACKN);
        await shutdownSessions(second);
    } finally {
        await teardown(link);
    }
});

// ── 監聽模式的排隊 ─────────────────────────────────────────
test('listen 排隊:第 1 條交給在等的 start(),2–5 排隊且 FIFO,第 6 條直接關閉', async () => {
    const listener = createNetTransport({ listen: 'tcp://0' }, { logger, token: TOKEN });
    const first = listener.start();                       // 唯一的等待者
    const address = await waitListening(listener);
    const port = Number(address.split(':').pop());
    const clients = [];
    for (let i = 0; i < 6; i++) {
        const c = net.connect(port, '127.0.0.1');
        clients.push(c);
    }
    await Promise.all(clients.map(c => new Promise(r => c.once('connect', r))));
    await sleep(250);                                     // 讓 server 端 accept 完所有連線(迴圈上很快就緒)
    const server1 = await first;
    assertStream(server1, listener.label);
    const queued = await Promise.all([listener.start(), listener.start(), listener.start(), listener.start()]);
    // FIFO:server 端看到的 remotePort 與 client 端建立順序一致
    const servedPorts = [server1, ...queued].map(s => s.remotePort);
    const clientPorts = clients.map(c => c.localPort);
    assert.deepEqual(servedPorts, clientPorts.slice(0, 5));
    // 第 6 條超出排隊上限,被 server 直接關閉
    await waitFor(() => clients[5].destroyed, 2000);
    for (const c of clients) c.destroy();
    for (const s of queued) s.destroy();
    server1.destroy();
    await listener.stop();
});

// ── 失敗路徑 ──────────────────────────────────────────────
test('connect 撥不通、listen 埠被占用:都以 Error reject', async () => {
    // 先開一個 server 取得空閒埠,再關掉它
    const probe = net.createServer();
    await new Promise(r => probe.listen(0, '127.0.0.1', r));
    const freePort = probe.address().port;
    await new Promise(r => probe.close(r));
    const dialer = createNetTransport({ connect: `tcp://127.0.0.1:${freePort}` }, { logger, token: TOKEN });
    await assert.rejects(dialer.start(), /連線失敗/);
    await dialer.stop();
    // 同一個埠被占用:監聽失敗
    const occupier = net.createServer();
    await new Promise(r => occupier.listen(freePort, '127.0.0.1', r));
    const listener = createNetTransport({ listen: `tcp://127.0.0.1:${freePort}` }, { logger, token: TOKEN });
    await assert.rejects(listener.start(), /監聽失敗/);
    await listener.stop();
    await new Promise(r => occupier.close(r));
});

// ── 生命週期 ──────────────────────────────────────────────
test('stop() 讓等待連線的 start() 立即以 Error 拒絕;stop() 之後可以再次 start()', async () => {
    // 監聽模式:start() 卡在「等下一條連線」
    const listener = createNetTransport({ listen: 'tcp://0' }, { logger, token: TOKEN });
    const pending = listener.start();
    await waitListening(listener);
    const rejecting = assert.rejects(pending, /transport 已停止/);
    await listener.stop();
    await rejecting;

    // 連線模式:start() 與 stop() 緊鄰:撥線中的 start() 以 Error 結案,而不是靜靜成功
    const target = createNetTransport({ listen: 'tcp://0' }, { logger, token: TOKEN });
    const targetPending = target.start();
    const address = await waitListening(target);
    const dialer = createNetTransport({ connect: address }, { logger, token: TOKEN });
    const dialPending = dialer.start();
    const dialRejecting = assert.rejects(dialPending, /transport 已停止|連線失敗/);
    await dialer.stop();
    await dialRejecting;
    const targetRejecting = assert.rejects(targetPending, /transport 已停止/);
    await target.stop();
    await targetRejecting;

    // 沒 start 過就 stop():一樣安全;stop() 完成後 start() 可以再來(契約)
    const bare = createNetTransport({ listen: 'tcp://0' }, { logger, token: TOKEN });
    await bare.stop();
    const again = bare.start();
    await waitListening(bare);
    const client = net.connect(Number(bare.address.split(':').pop()), '127.0.0.1');
    await new Promise(r => client.once('connect', r));
    const sock = await again;
    client.destroy();
    sock.destroy();
    await bare.stop();
});

test('stop() 之後重新 start():server 重建(埠可重新指派)、對接再次成功', async () => {
    const link = await linkUp();
    try {
        await roundtrip(link, 'c-1');
        await shutdownSessions(link);
        await link.dialer.stop();
        await link.listener.stop();
        // 重新監聽(埠 0 → 可能的新埠),並以新位址重撥
        const pending = link.listener.start();
        const newAddress = await waitListening(link.listener);
        assert.match(newAddress, /^tcp:\/\/127\.0\.0\.1:\d{2,5}$/);
        const dialer2 = createNetTransport({ connect: newAddress }, { logger, token: TOKEN });
        const [serverStream, clientStream] = await Promise.all([pending, dialer2.start()]);
        const service = new AncpSession({ stream: serverStream, role: 'service', serviceId: 'echo', heartbeatMs: 0, token: TOKEN });
        const kernel = new AncpSession({ stream: clientStream, heartbeatMs: 0, token: TOKEN });
        const frames = [];
        service.on('frame', f => frames.push(f));
        await Promise.all([kernel.open(), service.open({ initiate: false })]);
        const p = kernel.request(FRAME.DLVR, dlvr('c-2'), { entries: [msg] });   // 交握完成之後才送請求(§8.4)
        await waitFor(() => frames.length === 1);
        await service.ack('c-2');
        assert.equal((await p).type, FRAME.ACKN);
        await kernel.close('DONE').catch(() => {});
        await service.close('DONE').catch(() => {});
        await dialer2.stop();
    } finally {
        await teardown(link);
    }
});

// ── Windows Named Pipe ───────────────────────────────────
test('pipe:Named Pipe 的 listen + connect 對接完成交握與 DLVR → ACKN 往返', { skip: process.platform !== 'win32' ? 'Named Pipe 僅存在於 Windows' : false }, async () => {
    const name = `up70-net-test-${process.pid}-${Date.now().toString(36)}`;
    const listener = createNetTransport({ listen: `pipe:${name}` }, { logger, token: TOKEN });
    const pending = listener.start();
    assert.equal(listener.label, `pipe:\\\\.\\pipe\\${name}(listen)`);
    assert.equal(listener.address, `pipe:\\\\.\\pipe\\${name}`);
    const dialer = createNetTransport({ connect: `pipe:\\\\.\\pipe\\${name}` }, { logger, token: TOKEN });
    assert.equal(dialer.label, `pipe:\\\\.\\pipe\\${name}`);
    const [serverStream, clientStream] = await Promise.all([
        (async () => { await sleep(80); return pending; })(),          // 稍候監聽就緒,connect 以重試吸收競態
        dialWithRetry(dialer)
    ]);
    const service = new AncpSession({ stream: serverStream, role: 'service', serviceId: 'echo', heartbeatMs: 0, token: TOKEN });
    const kernel = new AncpSession({ stream: clientStream, heartbeatMs: 0, token: TOKEN });
    const frames = [];
    service.on('frame', f => frames.push(f));
    await Promise.all([kernel.open(), service.open({ initiate: false })]);
    const p = kernel.request(FRAME.DLVR, dlvr('c-pipe'), { entries: [msg] });
    await waitFor(() => frames.length === 1);
    await service.ack('c-pipe');
    assert.equal((await p).type, FRAME.ACKN);
    await kernel.close('DONE');
    await service.close('DONE');
    await dialer.stop();
    await listener.stop();
});

// ── 離線守衛(子進程)─────────────────────────────────────
test('守衛(子進程):迴圈以外的連線必紅,迴圈連線照常放行', async () => {
    const guardUrl = new URL('./_no-net-loopback.js', import.meta.url).href;
    const run = code => new Promise(resolve => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { out += d; });
        const killer = setTimeout(() => child.kill(), 15000);
        child.on('close', exitCode => { clearTimeout(killer); resolve({ exitCode, out }); });
    });

    // 被攔下的意圖:子進程以非零結束,輸出含守衛訊息
    const blocked = [
        ['net.connect 對外位址', `import '${guardUrl}';\nimport net from 'node:net';\nnet.connect({ host: '10.255.255.1', port: 9 });\n`],
        ['net.createConnection 對外位址', `import '${guardUrl}';\nimport net from 'node:net';\nnet.createConnection({ host: '10.255.255.1', port: 9 });\n`],
        // 守衛載入「之前」取得的引用:內部以正規化陣列呼叫 Socket.prototype.connect,由原型層攔下
        ['載入守衛前取得的 net.createConnection 引用', `import net from 'node:net';\nconst captured = net.createConnection;\nawait import('${guardUrl}');\ncaptured.call(net, { host: '10.255.255.1', port: 9 });\n`],
        ['dns.lookup 對外名稱', `import '${guardUrl}';\nimport dns from 'node:dns';\ndns.lookup('example.invalid', () => {});\n`],
        ['http.request 對外位址', `import '${guardUrl}';\nimport http from 'node:http';\nhttp.request('http://example.invalid/');\n`],
        ['fetch 對外位址', `import '${guardUrl}';\nawait fetch('http://example.invalid/');\n`],
        ['https 一律攔(即使迴圈)', `import '${guardUrl}';\nimport https from 'node:https';\nhttps.get('https://127.0.0.1/');\n`]
    ];
    for (const [what, code] of blocked) {
        const { exitCode, out } = await run(code);
        assert.notEqual(exitCode, 0, `${what}: 子進程應以非零結束`);
        assert.ok(out.includes(GUARD_MESSAGE), `${what}: 輸出應含守衛訊息;實際輸出:${out}`);
    }

    // 迴圈放行:本機 echo 來回一次後乾淨退場(exit 0)
    const loopback = `import '${guardUrl}';
import net from 'node:net';
const server = net.createServer(socket => {
    socket.on('data', chunk => socket.write(chunk));
    socket.on('error', () => {});
});
server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    const client = net.connect(port, '127.0.0.1');
    client.on('connect', () => client.end('ping'));
    client.on('data', chunk => {
        if (chunk.toString() === 'ping') { server.close(() => process.exit(0)); }
    });
    client.on('error', () => {});
});
setTimeout(() => process.exit(7), 8000);
`;
    const { exitCode, out } = await run(loopback);
    assert.equal(exitCode, 0, `迴圈連線應放行(exit ${exitCode});輸出:${out}`);
});
