// transport-http.test.js — HTTP 橋接傳輸(plugins.d/transport/http.js)單測:
// server 模式(核心當 HTTP server)與 client 模式(核心當 HTTP client)各自對上一個以 node:http
// 手搭的「假對端」(server 模式:假對端收 SSE、送 POST;client 模式:假對端收 POST、發 SSE),
// 驗證交握、DLVR → ACKN、黏包切幀、大幀往返、401 信任邊界、SSE 中斷的呈現與在途 POST 背壓
import './_no-net-loopback.js';   // 離線守衛(只放行迴圈)
import './_env.js';               // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AncpSession, FRAME, encodeFrame, decodeFrame } from '../src/core/transport/index.js';
import StreamBoxFramer from '../src/core/box/StreamBoxFramer.js';
import { createHttpTransport } from '../plugins.d/transport/http.js';
import { assertStream, assertTransport } from '../plugins.d/transport/contract.js';
import { waitFor } from './_helpers.js';

const TOKEN = 'http-test-token';
const T0 = 1700000000000;
const quiet = () => {};
const logger = { debug: quiet, info: quiet, warn: quiet, error: quiet };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const msg = { id: 'm-1', authorId: 'alice', content: '你好', timestamp: T0, replyToId: null, origin: { platform: 'mock', channelId: 'ch1' } };
const dlvr = correlationId => ({ correlationId, endpointId: 'echo', channelId: 'ch1', topicId: 't1' });
const serviceHelo = { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'svc-1', heartbeatMs: 0, token: TOKEN };

// 等監聽就緒:位址從「宣告值」(埠 0)變成系統指派的實際埠
async function waitListening(transport) {
    await waitFor(() => typeof transport.address === 'string' && !transport.address.endsWith(':0'), 3000);
    return transport.address;
}

// SSE 的增量解析器(假對端側):與 http.js 的解析規則相同,獨立實作以交叉驗證格式
class FakeSseParser {
    constructor(onEvent) {
        this._buf = '';
        this._onEvent = onEvent;
    }

    push(chunk) {
        this._buf = (this._buf + chunk.toString('utf8')).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        let boundary = this._buf.indexOf('\n\n');
        while (boundary !== -1) {
            this._dispatch(this._buf.slice(0, boundary));
            this._buf = this._buf.slice(boundary + 2);
            boundary = this._buf.indexOf('\n\n');
        }
    }

    _dispatch(block) {
        let name = '', data = '';
        for (const line of block.split('\n')) {
            if (line.startsWith(':')) continue;
            const colon = line.indexOf(':');
            const field = colon === -1 ? line : line.slice(0, colon);
            let value = colon === -1 ? '' : line.slice(colon + 1);
            if (value.startsWith(' ')) value = value.slice(1);
            if (field === 'event') name = value;
            else if (field === 'data') data += value;
        }
        if (name === 'ancp' && data.length > 0) this._onEvent({ name, data });
    }
}

// 假對端(HTTP client 側):測 server 模式 —— 開一條 SSE 收核心端送出的幀,以 POST 送幀進來
function fakeClientPeer(base, { token = TOKEN } = {}) {
    const frames = [];                              // 收到的幀(decodeFrame 之後)
    const events = [];                              // 原始事件 { name, data }(驗 SSE 格式)
    const framer = new StreamBoxFramer();
    const parser = new FakeSseParser(event => {
        events.push(event);
        for (const f of framer.push(Buffer.from(event.data, 'base64'))) frames.push(decodeFrame(f));
    });
    let req = null;
    const open = (auth = `Bearer ${token}`) => new Promise((resolve, reject) => {
        req = http.request(`${base}/events`, {
            method: 'GET',
            headers: { authorization: auth, accept: 'text/event-stream' }
        }, res => {
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`SSE HTTP ${res.statusCode}`));
                return;
            }
            res.on('data', chunk => parser.push(chunk));
            res.on('error', () => {});
            resolve(res);
        });
        req.on('error', reject);
        req.end();
    });
    const post = (bytes, { auth = `Bearer ${token}`, withAuth = true } = {}) => new Promise((resolve, reject) => {
        const headers = { 'content-length': bytes.length };
        if (withAuth) headers.authorization = auth;
        const r = http.request(`${base}/ancp`, { method: 'POST', headers }, res => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        });
        r.on('error', reject);
        r.end(bytes);
    });
    const close = () => { try { req?.destroy(); } catch { /* 已斷 */ } };
    return { frames, events, open, post, close };
}

// 假對端(HTTP server 側):測 client 模式 —— 收核心端的 POST 幀,以 SSE 把幀送回來
function fakeServerPeer({ token = TOKEN } = {}) {
    let sse = null;
    let concurrent = 0;
    const state = { rejectPosts: false, delayMs: 0 };
    const stats = { maxConcurrent: 0, totalPosts: 0 };
    const posts = [];                               // 每個 POST 解出的幀(依抵達順序)
    const framer = new StreamBoxFramer();
    const server = http.createServer((req, res) => {
        const url = (req.url ?? '/').split('?')[0];
        if (req.method === 'GET' && url === '/events') {
            if (req.headers.authorization !== `Bearer ${token}`) {
                res.writeHead(401, { 'content-length': 0 });
                res.end();
                return;
            }
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
            res.flushHeaders();
            sse = res;
            return;
        }
        if (req.method === 'POST' && url === '/ancp') {
            concurrent++;
            stats.maxConcurrent = Math.max(stats.maxConcurrent, concurrent);
            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('error', () => { concurrent--; });
            req.on('end', () => {
                concurrent--;
                const bytes = Buffer.concat(chunks);
                const frames = [];
                for (const f of framer.push(bytes)) frames.push(decodeFrame(f));
                const deliver = () => {
                    posts.push({ frames });
                    stats.totalPosts++;
                    if (state.rejectPosts) {
                        res.writeHead(401, { connection: 'close', 'content-length': 0 });
                        res.end();
                        return;
                    }
                    res.writeHead(200, { 'content-length': 0 });
                    res.end();
                };
                if (state.delayMs > 0) setTimeout(deliver, state.delayMs);
                else deliver();
            });
            return;
        }
        res.writeHead(404, { 'content-length': 0 });
        res.end();
    });
    const listen = async () => {
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        return `http://127.0.0.1:${server.address().port}`;
    };
    return {
        state, stats, posts,
        listen,
        close: () => new Promise(r => server.close(r)),
        get sseUp() { return sse !== null; },
        send: bytes => {
            if (sse === null) throw new Error('SSE 尚未接上');
            sse.write(`event: ancp\ndata: ${bytes.toString('base64')}\n\n`);
        },
        dropSse: () => { const r = sse; sse = null; r?.destroy(); }
    };
}

// ── factory 把關 ──────────────────────────────────────────
test('factory 把關:token 必填、mode 必填且合法、server 要 port、client 要 http:// 的 url', () => {
    const opts = { logger, token: TOKEN };
    // token 缺省或空字串(訊息與 net.js 相同)
    assert.throws(() => createHttpTransport({ mode: 'server', port: 0 }, { logger }),
        e => e instanceof Error && e.message === '網路傳輸必須設定 token(UP70_TRANSPORT_TOKEN)');
    assert.throws(() => createHttpTransport({ mode: 'client', url: 'http://127.0.0.1:7080' }, { logger, token: '' }), /必須設定 token/);
    // mode
    assert.throws(() => createHttpTransport({}, opts), /mode 必須是 'server' 或 'client'/);
    assert.throws(() => createHttpTransport({ mode: 'relay', port: 0 }, opts), /mode 必須是 'server' 或 'client'/);
    // server 模式:port 必須是整數(0 = 由系統指派)
    assert.throws(() => createHttpTransport({ mode: 'server' }, opts), /必須提供整數 port/);
    assert.throws(() => createHttpTransport({ mode: 'server', port: -1 }, opts), /必須提供整數 port/);
    assert.throws(() => createHttpTransport({ mode: 'server', port: '80' }, opts), /必須提供整數 port/);
    // client 模式:url 必填、必須能解析、必須是 http://
    assert.throws(() => createHttpTransport({ mode: 'client' }, opts), /必須提供 url/);
    assert.throws(() => createHttpTransport({ mode: 'client', url: 'not-a-url' }, opts), /無法解析/);
    assert.throws(() => createHttpTransport({ mode: 'client', url: 'https://127.0.0.1:7080' }, opts), /只支援 http:\/\//);
    // path / eventsPath 形狀與互斥
    assert.throws(() => createHttpTransport({ mode: 'server', port: 0, path: 'ancp' }, opts), /必須以 \/ 開頭/);
    assert.throws(() => createHttpTransport({ mode: 'server', port: 0, eventsPath: 'events' }, opts), /必須以 \/ 開頭/);
    assert.throws(() => createHttpTransport({ mode: 'server', port: 0, path: '/x', eventsPath: '/x' }, opts), /不可相同/);
    // 合格的 spec:label / address 格式
    const serverT = createHttpTransport({ name: 'bridge', mode: 'server', host: '127.0.0.1', port: 7080 }, opts);
    assert.equal(serverT.label, 'http://127.0.0.1:7080(server)');
    assert.equal(serverT.address, 'http://127.0.0.1:7080');
    const clientT = createHttpTransport({ mode: 'client', url: 'http://127.0.0.1:7080' }, opts);
    assert.equal(clientT.label, 'http://127.0.0.1:7080(client)');
    assert.equal(clientT.address, 'http://127.0.0.1:7080');
    assert.equal(assertTransport(serverT), serverT);
    assert.equal(assertTransport(clientT), clientT);
});

// ── server 模式(核心當 HTTP server;假對端收 SSE、送 POST)──
test('server 模式 ↔ 假對端:交握、黏包切幀、DLVR → ACKN、RPLY 經 SSE 下行、未授權 → 401', async () => {
    const serverT = createHttpTransport({ mode: 'server', port: 0 }, { logger, token: TOKEN });
    const pending = serverT.start();
    const base = await waitListening(serverT);
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d{2,5}$/);

    const peer = fakeClientPeer(base);
    const sseRes = await peer.open();
    assert.equal(sseRes.headers['content-type'], 'text/event-stream');
    const kernelStream = await pending;                     // 事件流接上後,start() 才交出串流
    assertStream(kernelStream, serverT.label);

    const kernel = new AncpSession({ stream: kernelStream, heartbeatMs: 0, token: TOKEN });
    const kframes = [];
    kernel.on('frame', f => kframes.push(f));
    const openP = kernel.open();                            // 核心端先送 HELO(經 SSE 推給對端)
    await waitFor(() => peer.frames.some(f => f.type === FRAME.HELO));
    assert.equal(peer.events[0].name, 'ancp');              // SSE 格式:event: ancp + data: <base64>
    await peer.post(encodeFrame(FRAME.HELO, serviceHelo));  // 對端以 POST 回 HELO
    const peerHelo = await openP;
    assert.equal(peerHelo.serviceId, 'echo');

    // 黏包:REGP + INGT 兩幀黏在同一個 POST 主體 → 正確切幀、依序送達
    const glued = Buffer.concat([
        encodeFrame(FRAME.REGP, { endpointId: 'main' }),
        encodeFrame(FRAME.INGT, {}, { entries: [msg] })
    ]);
    assert.equal(await peer.post(glued), 200);
    await waitFor(() => kframes.length >= 2);
    assert.deepEqual(kframes.map(f => f.type), [FRAME.REGP, FRAME.INGT]);
    assert.deepEqual(kframes[1].entries, [msg]);

    // DLVR → ACKN:核心出向(SSE),對端以 POST 回 ACKN
    const p = kernel.request(FRAME.DLVR, dlvr('c-1'), { entries: [msg] });
    await waitFor(() => peer.frames.some(f => f.type === FRAME.DLVR));
    assert.deepEqual(peer.frames.find(f => f.type === FRAME.DLVR).json, dlvr('c-1'));
    assert.equal(await peer.post(encodeFrame(FRAME.ACKN, { correlationId: 'c-1' })), 200);
    assert.equal((await p).type, FRAME.ACKN);

    // RPLY:核心出向(不進話題的直接回覆)經 SSE 抵達對端
    await kernel.notify(FRAME.RPLY, { platform: 'mock', channelId: 'ch1', replyToId: null }, { entries: [msg] });
    await waitFor(() => peer.frames.some(f => f.type === FRAME.RPLY));

    // 信任邊界:沒帶或帶錯 Bearer → 401,且不影響已建立的連線
    assert.equal(await peer.post(encodeFrame(FRAME.UNRG, { endpointId: 'x' }), { withAuth: false }), 401);
    assert.equal(await peer.post(encodeFrame(FRAME.UNRG, { endpointId: 'x' }), { auth: 'Bearer wrong-token' }), 401);
    assert.equal(kernel.closed, false);

    await kernel.close('DONE');
    peer.close();
    await serverT.stop();
});

test('server 模式:POST 主體不是 ANCP 幀 → 連線階段以 BAD_FRAME 結案,並先經事件流告知對端', async () => {
    const serverT = createHttpTransport({ mode: 'server', port: 0 }, { logger, token: TOKEN });
    const pending = serverT.start();
    const base = await waitListening(serverT);
    const peer = fakeClientPeer(base);
    await peer.open();
    const kernelStream = await pending;
    const kernel = new AncpSession({ stream: kernelStream, heartbeatMs: 0, token: TOKEN });
    const closes = [];
    kernel.on('close', e => closes.push(e));
    const openP = kernel.open();
    await waitFor(() => peer.frames.some(f => f.type === FRAME.HELO));
    await peer.post(encodeFrame(FRAME.HELO, serviceHelo));
    await openP;

    // 橋接層對位元組零認知:HTTP 照常 200 收下,切幀與處置在連線階段(§8.4 的壞幀規則)
    assert.equal(await peer.post(Buffer.from('這不是 ANCP 幀', 'utf8')), 200);
    await waitFor(() => closes.length === 1, 5000);
    assert.deepEqual([closes[0].reason, closes[0].error.code], ['BAD_FRAME', 'BAD_FRAME']);
    await waitFor(() => peer.frames.some(f => f.type === FRAME.SHUT && f.json.reason === 'BAD_FRAME'));
    peer.close();
    await serverT.stop();
});

test('server 模式:對端關閉事件流 → 串流以 end 結束;server 仍在監聽,下一條 start() 可再接上', async () => {
    const serverT = createHttpTransport({ mode: 'server', port: 0 }, { logger, token: TOKEN });
    const pending = serverT.start();
    const base = await waitListening(serverT);
    const peer = fakeClientPeer(base);
    await peer.open();
    const kernelStream = await pending;
    const kernel = new AncpSession({ stream: kernelStream, heartbeatMs: 0, token: TOKEN });
    const closes = [];
    kernel.on('close', e => closes.push(e));
    const openP = kernel.open();
    await waitFor(() => peer.frames.some(f => f.type === FRAME.HELO));
    await peer.post(encodeFrame(FRAME.HELO, serviceHelo));
    await openP;

    peer.close();                                           // 對端把 SSE 收掉
    await new Promise(r => kernelStream.once('end', r));    // 契約:串流以 'end' 呈現
    await waitFor(() => closes.length === 1);
    assert.equal(closes[0].reason, 'CLOSED');

    // server 一直在監聽:下一條事件流接上後,start() 交出新的串流(監督者重建)
    const pending2 = serverT.start();
    const peer2 = fakeClientPeer(base);
    await peer2.open();
    const stream2 = await pending2;
    assert.notEqual(stream2, kernelStream);
    peer2.close();
    await serverT.stop();
});

// ── client 模式(核心當 HTTP client;假對端收 POST、發 SSE)──
test('client 模式 ↔ 假對端:交握、大幀(300KB)往返、SSE 幀序保持', async () => {
    const peer = fakeServerPeer();
    const base = await peer.listen();
    const clientT = createHttpTransport({ mode: 'client', url: base }, { logger, token: TOKEN });
    const stream = await clientT.start();
    assertStream(stream, clientT.label);

    const kernel = new AncpSession({ stream, heartbeatMs: 0, token: TOKEN });
    const kframes = [];
    kernel.on('frame', f => kframes.push(f));
    const openP = kernel.open();                            // 核心端先送 HELO(經 POST 給對端)
    await waitFor(() => peer.sseUp);
    await waitFor(() => peer.posts.some(p => p.frames.some(f => f.type === FRAME.HELO)));
    peer.send(encodeFrame(FRAME.HELO, serviceHelo));        // 對端以 SSE 回 HELO
    await openP;

    // 大幀:300KB 的 entry 以 POST 出向,ACKN 經 SSE 回來
    const big = { ...msg, id: 'big', content: '文'.repeat(300000) };
    const p = kernel.request(FRAME.DLVR, dlvr('c-big'), { entries: [big] });
    await waitFor(() => peer.posts.some(x => x.frames.some(f => f.type === FRAME.DLVR && f.json.correlationId === 'c-big')), 5000);
    const delivered = peer.posts.flatMap(x => x.frames).find(f => f.type === FRAME.DLVR);
    assert.equal(delivered.entries[0].content.length, 300000);
    peer.send(encodeFrame(FRAME.ACKN, { correlationId: 'c-big' }));
    assert.equal((await p).type, FRAME.ACKN);

    // 幀序:REGP、INGT 連續兩個 SSE 事件,核心端依序收到
    peer.send(encodeFrame(FRAME.REGP, { endpointId: 'a' }));
    peer.send(encodeFrame(FRAME.INGT, {}, { entries: [msg] }));
    await waitFor(() => kframes.length >= 2);
    assert.deepEqual(kframes.map(f => f.type), [FRAME.REGP, FRAME.INGT]);

    await kernel.close('DONE');
    await clientT.stop();
    await peer.close();
});

test('client 模式:對端 401(SSE GET 帶錯 Bearer)→ start() 以錯誤拒絕', async () => {
    const peer = fakeServerPeer({ token: 'a-different-token' });
    const base = await peer.listen();
    const clientT = createHttpTransport({ mode: 'client', url: base }, { logger, token: TOKEN });
    await assert.rejects(clientT.start(), /事件流被拒\(HTTP 401\)/);
    await clientT.stop();
    await peer.close();
});

test('client 模式:POST 被對端 401 → 串流以 error 結束,在途請求結案', async () => {
    const peer = fakeServerPeer();
    const base = await peer.listen();
    const clientT = createHttpTransport({ mode: 'client', url: base }, { logger, token: TOKEN });
    const stream = await clientT.start();
    const kernel = new AncpSession({ stream, heartbeatMs: 0, token: TOKEN });
    const closes = [];
    kernel.on('close', e => closes.push(e));
    const openP = kernel.open();
    await waitFor(() => peer.sseUp && peer.posts.length >= 1);
    peer.send(encodeFrame(FRAME.HELO, serviceHelo));
    await openP;

    peer.state.rejectPosts = true;                          // 對端從此對 POST 回 401
    // 出向幀的 POST 收到 401 → 串流以 'error' 結束(session.notify 本身不等寫入回呼,
    // 失敗呈現在本橋串流的 'error' 事件上;AncpSession 據此以 ERROR 結案、在途請求全部拒絕)
    kernel.notify(FRAME.APND, { endpointId: 'e', channelId: 'ch1', topicId: 't1' }, { entries: [msg] }).catch(() => {});
    const writeErr = await new Promise(r => stream.once('error', r));
    assert.match(writeErr.message, /POST 失敗\(HTTP 401\)/);
    await waitFor(() => closes.length === 1);
    assert.equal(closes[0].reason, 'ERROR');

    await clientT.stop();
    await peer.close();
});

test('client 模式:事件流中斷 → 串流以 error 結束', async () => {
    const peer = fakeServerPeer();
    const base = await peer.listen();
    const clientT = createHttpTransport({ mode: 'client', url: base }, { logger, token: TOKEN });
    const stream = await clientT.start();
    const kernel = new AncpSession({ stream, heartbeatMs: 0, token: TOKEN });
    const closes = [];
    kernel.on('close', e => closes.push(e));
    const openP = kernel.open();
    await waitFor(() => peer.sseUp && peer.posts.length >= 1);
    peer.send(encodeFrame(FRAME.HELO, serviceHelo));
    await openP;

    peer.dropSse();
    const err = await new Promise(r => stream.once('error', r));
    assert.match(err.message, /事件流中斷|事件流錯誤/);
    await waitFor(() => closes.length === 1);
    assert.equal(closes[0].reason, 'ERROR');

    await clientT.stop();
    await peer.close();
});

// ── 背壓與生命週期 ─────────────────────────────────────────
test('背壓:一次只允許一個在途 POST;write() 回傳 false,POST 完成後發 drain、幀序保持', async () => {
    const peer = fakeServerPeer();
    const base = await peer.listen();
    peer.state.delayMs = 200;                               // 假對端慢回:在途 POST 因此可觀察
    const clientT = createHttpTransport({ mode: 'client', url: base }, { logger, token: TOKEN });
    const stream = await clientT.start();

    const bigFrame = marker => encodeFrame(FRAME.APND, { endpointId: 'e', channelId: 'ch1', topicId: 't1' },
        { entries: [{ ...msg, content: marker.repeat(40 * 1024) }] });
    let drained = false;
    stream.once('drain', () => { drained = true; });

    assert.equal(stream.write(bigFrame('甲')), false, '40KB 幀超過水位:第一個寫入即回傳 false');
    assert.equal(stream.write(bigFrame('乙')), false);
    await sleep(50);
    assert.equal(peer.stats.maxConcurrent, 1, '同時在途的 POST 至多一個');
    assert.equal(peer.posts.length, 0, '第一個 POST 還在途(假對端延遲回應中)');

    await waitFor(() => drained, 4000);                     // 兩個 POST 先後完成後才 drain
    assert.equal(peer.posts.length, 2);
    assert.deepEqual(peer.posts.map(x => x.frames[0].entries[0].content[0]), ['甲', '乙'], '幀序保持');

    await clientT.stop();
    await peer.close();
});

test('stop() 讓未完成的 start() 立即以 Error 拒絕(server 等事件流、client 開事件流)', async () => {
    // server:start() 已在等「下一條事件流」
    const serverT = createHttpTransport({ mode: 'server', port: 0 }, { logger, token: TOKEN });
    const pending = serverT.start();
    await waitListening(serverT);
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    await sleep(50);
    assert.equal(settled, false, 'start() 應還在等事件流');
    const rejecting = assert.rejects(pending, /transport 已停止/);
    await serverT.stop();
    await rejecting;

    // client:start() 卡在開啟事件流(對端接受連線但故意不回應)
    const silent = http.createServer(() => { /* 故意不回應 */ });
    await new Promise(r => silent.listen(0, '127.0.0.1', r));
    const clientT = createHttpTransport({ mode: 'client', url: `http://127.0.0.1:${silent.address().port}` }, { logger, token: TOKEN });
    const pending2 = clientT.start();
    let settled2 = false;
    pending2.then(() => { settled2 = true; }, () => { settled2 = true; });
    await sleep(50);
    assert.equal(settled2, false, 'start() 應還在等事件流的回應');
    const rejecting2 = assert.rejects(pending2, /transport 已停止/);
    await clientT.stop();
    await rejecting2;
    silent.close();
});

test('stop() 進行中才呼叫的 start():同樣以「已停止」拒絕,而且不開新的資源;stop() 完成後可以再次 start()', { timeout: 8000 }, async () => {
    // server:stop() 期間不重新監聽;之後 start() 重新監聽並再次等待事件流
    const serverT = createHttpTransport({ mode: 'server', port: 0 }, { logger, token: TOKEN });
    const stopping = serverT.stop();                       // closing 已同步生效
    await assert.rejects(serverT.start(), /transport 已停止/);
    await stopping;
    const again = serverT.start().then(() => 'resolved', error => error);
    const address = await waitListening(serverT);          // stop() 完成後:重新監聽
    const stopping2 = serverT.stop();
    assert.match(String(await again), /transport 已停止/);
    await stopping2;

    // client:stop() 期間不開事件流;之後 start() 會真的去開(此處對端不存在 → 連線被拒)。
    // 埠取自「剛關掉的探針」—— 不寫死埠號:本機可能正好有服務在聽同一個埠
    const probe = http.createServer();
    await new Promise(r => probe.listen(0, '127.0.0.1', r));
    const deadPort = probe.address().port;
    await new Promise(r => probe.close(r));
    const clientT = createHttpTransport({ mode: 'client', url: `http://127.0.0.1:${deadPort}` }, { logger, token: TOKEN });
    const stoppingClient = clientT.stop();
    await assert.rejects(clientT.start(), /transport 已停止/);
    await stoppingClient;
    await assert.rejects(clientT.start(), /無法開啟/);
    await clientT.stop();
});

test('client 模式:對端接受連線卻一直不回應 → start() 在期限內以錯誤收場(連線監督者的迴圈不會無限期懸著)', { timeout: 8000 }, async () => {
    const silent = http.createServer(() => { /* 接受連線、故意不回應 */ });
    await new Promise(r => silent.listen(0, '127.0.0.1', r));
    const clientT = createHttpTransport(
        { mode: 'client', url: `http://127.0.0.1:${silent.address().port}` },
        { logger, token: TOKEN, openTimeoutMs: 200 }
    );
    const started = Date.now();
    await assert.rejects(clientT.start(), /200ms 內沒有回應/);
    assert.ok(Date.now() - started >= 150, `期限到才拒絕(實際 ${Date.now() - started}ms)`);
    await clientT.stop();                                 // start() 已自行收尾:stop() 無害
    silent.closeAllConnections?.();
    await new Promise(r => silent.close(r));
});

test('server ↔ client 全迴路:兩個 factory 對接,兩個 AncpSession 完成交握與 DLVR → ACKN', async () => {
    const serverT = createHttpTransport({ mode: 'server', port: 0 }, { logger, token: TOKEN });
    const pending = serverT.start();
    const base = await waitListening(serverT);
    const clientT = createHttpTransport({ mode: 'client', url: base }, { logger, token: TOKEN });
    const [kernelStream, serviceStream] = await Promise.all([pending, clientT.start()]);
    assertStream(kernelStream, serverT.label);
    assertStream(serviceStream, clientT.label);

    const kernel = new AncpSession({ stream: kernelStream, heartbeatMs: 0, token: TOKEN });
    const service = new AncpSession({ stream: serviceStream, role: 'service', serviceId: 'echo', heartbeatMs: 0, token: TOKEN });
    const frames = [];
    service.on('frame', f => frames.push(f));
    const [kp] = await Promise.all([kernel.open(), service.open({ initiate: false })]);
    assert.equal(kp.serviceId, 'echo');

    const p = kernel.request(FRAME.DLVR, dlvr('c-loop'), { entries: [msg] });
    await waitFor(() => frames.length === 1);
    assert.equal(frames[0].type, FRAME.DLVR);
    assert.deepEqual(frames[0].entries, [msg]);
    await service.ack('c-loop');
    assert.equal((await p).type, FRAME.ACKN);

    await kernel.close('DONE');
    await service.close('DONE');
    await clientT.stop();
    await serverT.stop();
});

test('stop() 之後可以再次 start()(server 模式重新監聽並交出新串流)', async () => {
    const serverT = createHttpTransport({ mode: 'server', port: 0 }, { logger, token: TOKEN });
    const pending1 = serverT.start();
    const base1 = await waitListening(serverT);
    await serverT.stop();                                   // start() 還在等事件流就停:以 Error 拒絕
    await assert.rejects(pending1, /transport 已停止/);

    const pending2 = serverT.start();
    const base2 = await waitListening(serverT);
    assert.match(base2, /^http:\/\/127\.0\.0\.1:\d{2,5}$/);
    const peer = fakeClientPeer(base2);
    await peer.open();
    const stream = await pending2;
    assertStream(stream, serverT.label);
    peer.close();
    await serverT.stop();
});

test('client 模式:事件流接上之後不再以閒置計時 —— 一段沒有事件的期間串流仍然存活(活性由 ANCP 的租約判定)', async () => {
    // 假對端:回應 200 與表頭之後保持沉默(事件流上什麼都不送)
    const quiet = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders();
        res.on('error', () => {});
    });
    await new Promise(r => quiet.listen(0, '127.0.0.1', r));
    const clientT = createHttpTransport(
        { mode: 'client', url: `http://127.0.0.1:${quiet.address().port}` },
        { logger, token: TOKEN, openTimeoutMs: 200 }
    );
    const stream = await clientT.start();                  // 回應已經開始:開啟期限解除
    stream.on('data', () => {});
    let finished = false;
    stream.on('end', () => { finished = true; });
    stream.on('error', () => { finished = true; });
    await sleep(700);                                      // 遠超過 openTimeoutMs,事件流上沒有任何事件
    assert.equal(finished, false, '接上之後的閒置不可以讓串流結束');
    assert.equal(stream.destroyed, false);
    await clientT.stop();
    quiet.closeAllConnections?.();
    await new Promise(r => quiet.close(r));
});
