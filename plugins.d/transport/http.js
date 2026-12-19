// http.js — 以 HTTP 承載 ANCP 幀的橋接傳輸:把「請求 + 事件流」接成一條 Duplex
// 契約:plugins.d/transport/contract.js —— factory 只負責「給我一條 Duplex」;交握、心跳、
// 請求配對全在 AncpSession(ctx.transport)。本橋搬的是 ANCP 幀的原始位元組,對幀的語義零認知:
// 入向的位元組原樣交給串流,切幀由消費端(AncpSession 的解幀器)負責 —— 與 net.js 的 socket 相同,
// 黏包與半包都安全。本檔不以相對路徑引用核心原始檔:plugins.d/ 不進 bundle,部署時與 dist/ 分開帶走。
//
// 兩種模式(spec.mode,必填):
//   server:核心端當 HTTP server,監聽 host:port(port 可為 0 = 由系統指派)。
//     「核 → 對」的幀以 GET <eventsPath> 的 Server-Sent Events 推給對端
//       (每幀一個事件:event: ancp + data: <base64> + 空行),
//     「對 → 核」的幀由對端以 POST <path> 送進來(主體 = 一或多個 ANCP 幀的原始位元組;回應 200、主體為空)。
//     串流的可寫端接 SSE 回應(背壓如實傳遞 res.write 的水位),可讀端接 POST 主體(原樣 push)。
//   client:核心端當 HTTP client,目標 url(必填)。
//     「核 → 對」以 POST <url><path> 送幀(主體 = 幀的原始位元組),一次只允許一個在途 POST ——
//     寫入的水位以「在途 POST 數」為訊號:POST 完成才呼叫寫入回呼,水位滿時 write() 回傳 false,
//     POST 完成後發 'drain';「對 → 核」從 GET <url><eventsPath> 的 SSE 讀回。
//
// 每個請求都必須帶 Authorization: Bearer <token>;server 端以雜湊後的 timingSafeEqual 常數時間
// 比對,不符即 401(docs/ancp.md §8.6 的信任邊界;交握時 AncpSession 另有一道 ANCP 層的比對)。
//
// 斷線的呈現:server 模式下事件流被對端關閉 → 串流 'end';client 模式下事件流中斷或 POST 失敗
// → 串流以 'error' 結束。本橋不做自動重連 —— 重連是連線監督者的事。
//
// 關機契約:stop() 會讓所有尚未完成的 start()(server 模式在等事件流、client 模式在開事件流)
// 立即以 Error 拒絕 —— 連線監督者的關機流程等各連結的迴圈收尾,懸念的 start() 會讓關機卡住。
//
// 實作注記:串流以自訂 Duplex 實作 _write / _read(不用 Duplex.from({ writable, readable }) ——
// 它不會如實傳遞背壓);HTTP server 的 requestTimeout 設為 0,SSE 是長連線,活性由 ANCP 的
// 心跳租約判定,不由 HTTP 的請求期限判定。

import http from 'node:http';
import { Duplex } from 'node:stream';
import { createHash, timingSafeEqual } from 'node:crypto';
import { assertStream, assertTransport } from './contract.js';

const SSE_EVENT = 'ancp';                       // SSE 的事件名:每個 ANCP 幀一個事件
const MAX_QUEUED_STREAMS = 4;                   // server 模式:排隊等待 start() 領取的事件流上限
const MAX_BODY_BYTES = 64 * 1024 * 1024;        // 單一 POST 主體上限(單幀上限 16 MiB,黏包可多幀)
const OPEN_TIMEOUT_MS = 10000;                  // client 模式:事件流連上後遲遲不回應的期限(測試可以 openTimeoutMs 調短)

const noop = () => {};

// logger 缺方法時補無操作;以箭頭函式轉發,不依賴 logger 的 this 綁定
function normalizeLogger(logger) {
    const src = logger !== null && typeof logger === 'object' ? logger : {};
    const pick = name => (typeof src[name] === 'function' ? (...args) => src[name](...args) : noop);
    return { debug: pick('debug'), info: pick('info'), warn: pick('warn'), error: pick('error') };
}

// 常數時間比較:先雜湊再比,長度不同也不會提早返回(與 AncpSession 同一套手法)
const tokenEquals = (a, b) => timingSafeEqual(
    createHash('sha256').update(String(a)).digest(),
    createHash('sha256').update(String(b)).digest()
);

// 一個 ANCP 幀 → 一個 SSE 事件(event: ancp + data: base64 + 空行)
const sseEvent = frame => Buffer.from(`event: ${SSE_EVENT}\ndata: ${frame.toString('base64')}\n\n`, 'utf8');

// SSE 的增量解析器:收到完整事件(event 行 + data 行 + 空行)就把 base64 還原成幀位元組
class SseParser {
    constructor(onFrame) {
        this._buf = '';
        this._onFrame = onFrame;
    }

    push(chunk) {
        // 正規化三種換行(\r\n、\r、\n);區塊以空行為界
        this._buf = (this._buf + chunk.toString('utf8')).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        let boundary = this._buf.indexOf('\n\n');
        while (boundary !== -1) {
            this._dispatch(this._buf.slice(0, boundary));
            this._buf = this._buf.slice(boundary + 2);
            boundary = this._buf.indexOf('\n\n');
        }
    }

    _dispatch(block) {
        let event = '', data = '';
        for (const line of block.split('\n')) {
            if (line.startsWith(':')) continue;                 // 註解行:忽略
            const colon = line.indexOf(':');
            const field = colon === -1 ? line : line.slice(0, colon);
            let value = colon === -1 ? '' : line.slice(colon + 1);
            if (value.startsWith(' ')) value = value.slice(1);  // SSE 規範:冒號後一個空格屬於語法
            if (field === 'event') event = value;
            else if (field === 'data') data += value;           // 多行 data 以串接合併(base64 無換行)
        }
        if (event === SSE_EVENT && data.length > 0) this._onFrame(Buffer.from(data, 'base64'));
    }
}

// 橋接串流:自訂 Duplex。
//   server 模式:write() → SSE 回應(可寫端);POST 主體 → feed() → 原樣 push(可讀端)
//   client 模式:write() → 佇列 → 一次一個在途 POST(可寫端);SSE GET → feed() → 原樣 push(可讀端)
class HttpBridge extends Duplex {
    constructor({ mode, label, log }) {
        super();
        this.mode = mode;
        this.label = label;
        this.log = log;
        this._chunks = [];                           // 已收到、尚未 push 的位元組(切幀由消費端負責)
        this._paused = false;                       // 消費端追不上:暫停來源(req / SSE 回應)
        this._ended = false;                        // readable 已 push(null)
        this._dead = null;                          // 異常終結的錯誤
        this._quiet = false;                        // stop() 的安靜收尾:不再發 'error'
        this._writeQueue = [];                      // { buf, callback, done }
        this._inflight = null;                      // client 模式:在途的那個 POST
        this._sse = null;                           // server 模式:承載可寫端的 SSE 回應
        this._sseDone = false;                      // 事件流已被對端關閉
        this._sseReq = null;                        // client 模式:開啟事件流的請求(stop() 時中止)
        this._activePost = null;                    // client 模式:在途 POST 的請求(stop() 時中止)
        this._resume = null;                        // 來源恢復函式(消費端追上時呼叫)
    }

    // ── 可讀端:入向的位元組原樣 push;push 回傳 false 就暫停來源,_read() 時恢復 ──
    // 切幀(含黏包、半包、超限大幀的處置)是消費端的事:AncpSession 的解幀器壞幀時會以
    // BAD_FRAME 告知對端,比橋接層直接切斷更符合協定
    feed(bytes) {
        if (this._ended || this._dead !== null || this.destroyed) return;
        this._chunks.push(bytes);
        this._drainChunks();
    }

    _drainChunks() {
        while (this._chunks.length > 0 && !this._ended && !this.destroyed) {
            if (this.push(this._chunks[0]) === false) {
                this._paused = true;                // 消費端追不上:來源暫停,_read() 會恢復
                return;
            }
            this._chunks.shift();
        }
    }

    _read() {
        this._paused = false;
        this._drainChunks();
        this._resume?.();                           // 讓被暫停的來源繼續送
    }

    // ── 可寫端 ─────────────────────────────────────────────
    _write(chunk, encoding, callback) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        const item = { buf, callback, done: false };
        const finish = () => {
            if (item.done) return;                  // drain 與 terminate 賽跑:只結案一次
            item.done = true;
            item.callback();
        };
        item.finish = finish;
        this._writeQueue.push(item);
        this._pump();
    }

    _pump() {
        if (this.mode === 'server') this._pumpServer(); else this._pumpClient();
    }

    // server 模式:幀逐一寫進 SSE 回應;res.write 的水位如實回傳,滿了等 'drain' 再結案
    _pumpServer() {
        while (this._writeQueue.length > 0 && this._dead === null && !this._quiet) {
            if (this._sse === null || this._sseDone) return;        // 事件流不在:扣住(串流尚未交出或已收尾)
            const item = this._writeQueue.shift();
            if (this._sse.write(sseEvent(item.buf))) item.finish();
            else this._sse.once('drain', () => item.finish());
        }
    }

    // client 模式:一次只允許一個在途 POST;POST 完成才結案寫入回呼 → 水位滿時 write() 回傳 false,
    // POST 完成後 Node 發 'drain'(在途 POST 數就是背壓的訊號)
    _pumpClient() {
        if (this._dead !== null || this._quiet || this._inflight !== null) return;
        const item = this._writeQueue.shift();
        if (item === undefined) return;
        this._inflight = item;
        this._post(item.buf).then(() => {
            if (this._inflight !== item) return;    // 已被 terminate / dispose 收案
            this._inflight = null;
            item.finish();
            this._pump();
        }, err => {
            if (this._inflight !== item) return;
            this._inflight = null;
            this.terminate(new Error(`${this.label}: 出向幀的 POST 失敗(${err.message})`));
        });
    }

    // end():Node 保證 _final 之前所有寫入回呼都已完成(最後一幀已送出)
    _final(callback) {
        if (this.mode === 'server') {
            if (this._sse !== null && !this._sse.writableEnded) this._sse.end(() => callback());
            else callback();
        } else {
            callback();
        }
    }

    // ── 生命週期 ───────────────────────────────────────────
    // server 模式:接上 SSE 回應;對端關閉事件流(連線斷)→ 串流以 'end' 結束(契約)
    attachSse(res) {
        this._sse = res;
        res.on('error', err => this.log.debug(`${this.label}: SSE 回應錯誤:${err.message}`));
        res.once('close', () => {
            this._sseDone = true;
            if (this._dead === null && !this._quiet && !this._ended && !this.destroyed) {
                this.log.debug(`${this.label}: 事件流被對端關閉,串流以 end 結束`);
                this._endReadable();
            }
        });
    }

    _endReadable() {
        if (this._ended || this.destroyed) return;
        this._ended = true;
        this.push(null);
    }

    // 異常終結:client 模式的 POST 失敗、SSE 中斷、入向位元組切不動 → 串流以 'error' 結束(契約)。
    // destroy() 會把所有未完成的寫入回呼以錯誤結案,AncpSession 據此結束連線
    terminate(err) {
        if (this._dead !== null || this._quiet || this.destroyed) return;
        this._dead = err;
        this._abortCarrier();
        this.destroy(err);
    }

    // stop() 的安靜收尾:中止底層請求、放行懸念的寫入回呼,不發 'error'
    dispose() {
        if (this._quiet) return;
        this._quiet = true;
        for (const item of this._writeQueue.splice(0)) item.finish();
        this._abortCarrier();
        this._endReadable();
        if (!this.destroyed) this.destroy();
    }

    _abortCarrier() {
        try { if (this._sse !== null && !this._sse.writableEnded) this._sse.end(); } catch { /* 已結束 */ }
        try { this._sseReq?.destroy(); } catch { /* 已結束 */ }
        try { this._activePost?.destroy(); } catch { /* 已結束 */ }
    }
}

export function createHttpTransport(spec, { logger, token, openTimeoutMs = OPEN_TIMEOUT_MS } = {}) {
    if (spec === null || typeof spec !== 'object') {
        throw new TypeError(`HTTP 傳輸 spec 必須是物件({ name?, mode, host?, port? | url?, path?, eventsPath? }),收到 ${spec === null ? 'null' : typeof spec}`);
    }
    const { name, mode, host = '127.0.0.1', port, url, path = '/ancp', eventsPath = '/events' } = spec;
    if (mode !== 'server' && mode !== 'client') {
        throw new Error(`HTTP 傳輸 spec.mode 必須是 'server' 或 'client'(收到 ${JSON.stringify(mode ?? null)})`);
    }
    if (typeof token !== 'string' || token.length === 0) {
        throw new Error('網路傳輸必須設定 token(UP70_TRANSPORT_TOKEN)');
    }
    if (typeof path !== 'string' || !path.startsWith('/')) {
        throw new Error(`HTTP 傳輸 spec.path 必須以 / 開頭(收到 ${JSON.stringify(path ?? null)})`);
    }
    if (typeof eventsPath !== 'string' || !eventsPath.startsWith('/')) {
        throw new Error(`HTTP 傳輸 spec.eventsPath 必須以 / 開頭(收到 ${JSON.stringify(eventsPath ?? null)})`);
    }
    if (path === eventsPath) {
        throw new Error(`HTTP 傳輸的 path 與 eventsPath 不可相同(${path}):入向 POST 與出向事件流必須分道`);
    }

    let listenHost, listenPort, origin;             // server:listenHost/listenPort;client:origin + host/port
    if (mode === 'server') {
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
            throw new Error(`HTTP 傳輸 server 模式必須提供整數 port(0 = 由系統指派,收到 ${JSON.stringify(port ?? null)})`);
        }
        listenHost = host;
        listenPort = port;
    } else {
        if (typeof url !== 'string' || url.length === 0) {
            throw new Error('HTTP 傳輸 client 模式必須提供 url(例:http://127.0.0.1:7080)');
        }
        let parsed;
        try { parsed = new URL(url); } catch { throw new Error(`HTTP 傳輸 spec.url 無法解析(${url})`); }
        if (parsed.protocol !== 'http:') {
            throw new Error(`HTTP 傳輸只支援 http:// 的 url(收到 ${parsed.protocol});TLS 不在本橋的範圍`);
        }
        listenHost = parsed.hostname;
        listenPort = parsed.port !== '' ? Number(parsed.port) : 80;
        origin = parsed.origin;
    }

    const log = normalizeLogger(logger);
    const label = mode === 'server' ? `http://${listenHost}:${listenPort}(server)` : `${origin}(client)`;
    const bearer = `Bearer ${token}`;
    const stoppedError = () => new Error(`${label}: transport 已停止,不再提供串流`);

    // Authorization: Bearer <token> 的常數時間驗證(每個請求都要有)
    const authorized = headerValue => {
        const m = /^Bearer\s+(.+)$/.exec(String(headerValue ?? ''));
        return m !== null && tokenEquals(m[1], token);
    };

    let address = mode === 'server' ? `http://${listenHost}:${listenPort}` : origin;
    let server = null;                              // server 模式的 http.Server;stop() 之後為 null
    let listening = null;                           // 第一次 start() 的監聽建立 promise
    let closing = false;                            // stop() 已開始:之後的 start() 一律以 Error 拒絕
    const bridges = new Set();                      // 本 transport 開出的串流 —— stop() 收尾用
    const sseQueue = [];                            // server 模式:已接上、等待 start() 領取的事件流(最舊在前)
    const sseWaiters = [];                          // server 模式:等待「下一條事件流」的 start()
    const pendingStarts = new Set();                // client 模式:還在開啟事件流的 start() —— stop() 時拒絕
    let current = null;                             // 最後一次交出的串流:入向 POST 的目的地

    const bridgeAlive = bridge => bridge !== null && !bridge._ended && bridge._dead === null && !bridge.destroyed;

    // ── server 模式:監聽與請求分流 ────────────────────────
    function ensureServer() {
        if (listening !== null) return listening;
        if (mode === 'server') address = `http://${listenHost}:${listenPort}`;   // 重新監聽:先回到宣告位址
        const fresh = http.createServer(onRequest);
        fresh.requestTimeout = 0;                   // SSE 是長連線:活性由 ANCP 的心跳租約判定
        fresh.on('clientError', (err, socket) => socket.destroy());
        server = fresh;
        listening = new Promise((resolve, reject) => {
            const bootError = err => {
                server = null;
                listening = null;
                const error = new Error(`${label}: 監聽失敗(${err.message})`);
                reject(error);
                rejectSseWaiters(error);
            };
            fresh.once('error', bootError);
            fresh.listen(listenPort, listenHost, () => {
                fresh.off('error', bootError);
                fresh.on('error', err => {
                    log.error(`${label}: server 錯誤:${err.message}`);
                    rejectSseWaiters(new Error(`${label}: server 錯誤(${err.message})`));
                });
                if (listenPort === 0) address = `http://${listenHost}:${fresh.address().port}`;
                log.debug(`${label}: 監聽中(${address})`);
                resolve();
            });
        });
        return listening;
    }

    function rejectSseWaiters(error) {
        for (const waiter of sseWaiters.splice(0)) waiter.reject(error);
    }

    function onRequest(req, res) {
        const urlPath = (req.url ?? '/').split('?')[0];
        if (!authorized(req.headers.authorization)) {
            log.warn(`${label}: 拒絕未授權的請求(${req.method} ${urlPath})→ 401`);
            res.writeHead(401, { connection: 'close', 'content-length': 0 });
            res.end();
            return;
        }
        if (req.method === 'GET' && urlPath === eventsPath) return acceptSse(res);
        if (req.method === 'POST' && urlPath === path) return acceptPost(req, res);
        log.warn(`${label}: 沒有 ${req.method} ${urlPath} 這條路 → 404`);
        res.writeHead(404, { connection: 'close', 'content-length': 0 });
        res.end();
    }

    // 入向 POST:主體 = 一或多個 ANCP 幀(黏包)→ 串流式切幀後 push;回應 200、主體為空
    function acceptPost(req, res) {
        const bridge = current;
        if (!bridgeAlive(bridge)) {
            // 幀在任何串流交出之前就到:無從投遞,以 503 告知對端
            log.warn(`${label}: 尚未有已交出的串流,拒絕入向幀 → 503`);
            res.writeHead(503, { connection: 'close', 'content-length': 0 });
            res.end();
            req.resume();
            return;
        }
        let size = 0, aborted = false;
        req.on('data', chunk => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {            // 防禦:超限的主體直接斷,不餵給解幀器
                aborted = true;
                log.warn(`${label}: POST 主體超過上限 ${MAX_BODY_BYTES} → 413`);
                res.writeHead(413, { connection: 'close', 'content-length': 0 });
                res.end();
                req.destroy();
                return;
            }
            bridge.feed(chunk);
            // 消費端( AncpSession )追不上:暫停請求,消費端追上後由 _read() → _resume() 恢復(如實的背壓)
            if (bridge._paused && !req.isPaused()) req.pause();
        });
        req.on('error', () => { aborted = true; }); // 對端中途斷:串流的活性由事件流判定
        req.on('end', () => {
            if (aborted) return;
            res.writeHead(200, { 'content-length': 0 });
            res.end();
        });
    }

    // 出向事件流:接上 SSE 回應並交給 start() 的等待者(或排隊;上限同 net.js)。
    // 排隊額度先於表頭檢查:表頭只能送一次,503 與 200 互斥
    function acceptSse(res) {
        const waiter = sseWaiters.shift();
        if (waiter === undefined && sseQueue.length >= MAX_QUEUED_STREAMS) {
            log.warn(`${label}: 事件流排隊額度已滿(${MAX_QUEUED_STREAMS}),拒絕多餘的事件流 → 503`);
            res.writeHead(503, { connection: 'close', 'content-length': 0 });
            res.end();
            return;
        }
        res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            'connection': 'keep-alive'
        });
        res.flushHeaders();                         // 立刻送出表頭:對端不必等第一個幀才知道事件流已開
        const bridge = new HttpBridge({ mode: 'server', label, log });
        registerBridge(bridge);
        bridge.attachSse(res);
        log.debug(`${label}: 事件流已接上`);
        if (waiter !== undefined) {
            current = bridge;                       // 入向 POST 的目的地 = 最後交出的串流
            waiter.resolve(bridge);
            return;
        }
        sseQueue.push(bridge);
    }

    function registerBridge(bridge) {
        bridges.add(bridge);
        bridge.once('close', () => {
            bridges.delete(bridge);
            if (current === bridge) current = null;
            const i = sseQueue.indexOf(bridge);
            if (i !== -1) sseQueue.splice(i, 1);
        });
    }

    // start() 領取「下一條」事件流:排隊中的最舊一條(還活著的),或等待下一次 GET
    function nextSse() {
        while (sseQueue.length > 0) {
            const candidate = sseQueue.shift();
            if (bridgeAlive(candidate)) {
                current = candidate;
                return Promise.resolve(candidate);
            }
        }
        return new Promise((resolve, reject) => sseWaiters.push({ resolve, reject }));
    }

    async function closeServerNow() {
        if (server === null) return;
        const dead = server;
        server = null;
        listening = null;
        await new Promise(resolve => {
            try { dead.close(() => resolve()); } catch { resolve(); }
        });
    }

    // ── client 模式:開啟事件流 + 單一在途的出向 POST ──────
    function postFrame(buf, bridge) {
        return new Promise((resolve, reject) => {
            const req = http.request({
                host: listenHost,
                port: listenPort,
                path,
                method: 'POST',
                headers: {
                    authorization: bearer,
                    'content-type': 'application/octet-stream',
                    'content-length': buf.length
                }
            }, res => {
                res.resume();                       // 回應主體為空:吃掉以利連線回收
                if (res.statusCode < 200 || res.statusCode > 299) {
                    reject(new Error(`HTTP ${res.statusCode}`));
                    return;
                }
                res.on('end', resolve);
                res.on('error', reject);
            });
            bridge._activePost = req;
            req.once('close', () => { if (bridge._activePost === req) bridge._activePost = null; });
            req.on('error', reject);
            req.end(buf);
        });
    }

    function openClient() {
        return new Promise((resolve, reject) => {
            let settled = false;
            let handed = false;                     // start() 已 resolve:之後的錯誤改走串流的 'error'
            const entry = {
                req: null,
                reject: error => {
                    if (settled) return false;
                    settled = true;
                    pendingStarts.delete(entry);
                    reject(error);
                    return true;
                }
            };
            pendingStarts.add(entry);
            const bridge = new HttpBridge({ mode: 'client', label, log });
            registerBridge(bridge);
            bridge._post = buf => postFrame(buf, bridge);
            const req = http.request(`${origin}${eventsPath}`, {
                method: 'GET',
                headers: { authorization: bearer, accept: 'text/event-stream' }
            }, res => {
                // 回應已經開始:事件流是長連線,不再以閒置計時(活性由 ANCP 的心跳租約判定)
                req.setTimeout(0);
                if (res.statusCode !== 200) {
                    res.resume();
                    entry.reject(new Error(`${label}: 事件流被拒(HTTP ${res.statusCode})`));
                    bridge.dispose();               // 尚未交出:安靜收尾(destroy 帶錯誤沒人聽會炸掉進程)
                    req.destroy();
                    return;
                }
                // 200:事件流接上 → 增量解析 SSE,每個事件還原成幀位元組後餵給串流
                bridge._sseReq = req;
                const parser = new SseParser(bytes => bridge.feed(bytes));
                res.on('data', chunk => {
                    parser.push(chunk);
                    if (bridge._paused && !res.isPaused()) res.pause();
                });
                bridge._resume = () => { if (!res.destroyed) res.resume(); };
                res.on('end', () => bridge.terminate(new Error(`${label}: 事件流中斷(對端關閉了 ${eventsPath})`)));
                res.on('error', err => bridge.terminate(new Error(`${label}: 事件流錯誤(${err.message})`)));
                if (!settled) {
                    settled = true;
                    handed = true;
                    pendingStarts.delete(entry);
                    current = bridge;
                    resolve(bridge);
                }
            });
            entry.req = req;
            req.on('error', err => {
                if (handed) {
                    // 已完成交出後才發生的傳輸錯誤:串流以 'error' 結束(契約)
                    bridge.terminate(new Error(`${label}: 事件流錯誤(${err.message})`));
                } else {
                    entry.reject(new Error(`${label}: 事件流無法開啟(${err.message})`));
                    bridge.dispose();
                }
            });
            // 連上了卻遲遲不回應(半開的代理、壞掉的對端):start() 在期限內以錯誤收場,
            // 連線監督者的迴圈才不會無限期懸在這裡
            req.setTimeout(openTimeoutMs, () => req.destroy(new Error(`事件流 ${openTimeoutMs}ms 內沒有回應`)));
            req.end();
        });
    }

    async function start() {
        if (closing) throw stoppedError();             // stop() 進行中:兩種模式都一律拒絕,不再開新的資源
        if (mode === 'server') {
            await ensureServer();                   // 與 stop() 賽跑時,先讓監聽的結果落定
            if (closing) {
                await closeServerNow();             // server 剛建好就遇到 stop():關掉並拒絕
                throw stoppedError();
            }
            return assertStream(await nextSse(), label);
        }
        return assertStream(await openClient(), label);
    }

    async function stop() {
        closing = true;                             // 先擋住新的 start(),再收資源
        rejectSseWaiters(stoppedError());
        for (const entry of pendingStarts) {
            entry.reject(stoppedError());           // 未完成的 start() 立即以 Error 拒絕(關機契約)
            entry.req?.destroy();                   // 中止還在飛的事件流請求,不留懸念的連線
        }
        pendingStarts.clear();
        for (const bridge of sseQueue.splice(0)) bridge.dispose();
        if (current !== null) {
            current.dispose();
            current = null;
        }
        if (listening !== null) { try { await listening; } catch { /* 監聽從未成功也算收尾完成 */ } }
        await closeServerNow();
        closing = false;                            // 收尾完成:之後可以再次 start()(契約)
    }

    const transport = {
        label,
        get address() { return address; },          // server + 埠 0:listening 之後反映系統指派的實際埠
        start,
        stop
    };
    // 產物自我檢核:契約在 factory 出口就成立,不用等監督者發現
    return assertTransport(transport, `http transport(${label})`);
}

export default createHttpTransport;
