// net.js — 網路傳輸 factory:TCP / Unix domain socket / Windows Named Pipe
// 契約:plugins.d/transport/contract.js —— factory 只負責「給我一條 Duplex」;交握、心跳、
// 請求配對全在 AncpSession(src/core/transport/session.js)。socket 本身就是符合契約的串流:
// 原生背壓(write() 回傳 false → 'drain')、對端的 'end' / 'close' / 'error' 都由核心直接處置。
//
// 位址(spec.listen 或 spec.connect,恰好一個):
//   tcp://<host>:<port>   tcp://<port>(host 省略時為 127.0.0.1)   tcp://0(listen:由系統指派埠)
//   unix://<絕對路徑> 或以 / 開頭的裸路徑 —— Unix domain socket(Windows 不支援,建立期即拒)
//   pipe:\\.\pipe\<名稱> 或 pipe:<名稱> —— Windows Named Pipe(非 Windows 不支援,建立期即拒)
//
// 監聽模式:第一次 start() 建立 net.Server 並等到 listening(失敗即 reject);之後沿用同一個
// server,每次 start() 交出「下一條」連線 —— 已在排隊的立刻交出最舊一條,排隊上限 4 條,
// 超出的連線直接關閉。stop() 之後 server 一併收掉,下一次 start() 重新建立(埠 0 會重新指派)。
// 連線模式:每次 start() 撥一條新連線,'connect' 時 resolve;建立前失敗或斷線即 reject。
//
// 關機契約:stop() 會讓所有尚未完成的 start()(監聽模式下等待「下一條連線」者)立即以 Error
// 拒絕 —— 連線監督者的關機流程等各連結的迴圈收尾,懸念的 start() 會讓關機卡住。
//
// 信任邊界(docs/ancp.md §8.6):網路傳輸必須設定共用密鑰 —— 建立期先拒絕未設 token 的 spec,
// 交握時再由 AncpSession 以常數時間比對 HELO 裡的 token。
//
// 半關閉(§8.4 第 7 點):socket 一律 allowHalfOpen —— 對端先關閉它的寫入側(本端收到 FIN)時,
// 本端的寫入側保持可用,連線階段讓同一批輸入所觸發的回應寫出之後才結束連線。
// 預設的 allowHalfOpen = false 會在收到 FIN 的瞬間連帶結束本端的寫入側,那些回應就寫不出去了。

import net from 'node:net';
import { assertStream, assertTransport } from './contract.js';

const MAX_QUEUED_CONNECTIONS = 4;   // listen 模式的排隊上限:超出的連線直接關閉
const STOP_GRACE_MS = 250;          // stop() 給每條 socket「FIN → close」的寬限,逾時即強制 destroy

const noop = () => {};

// logger 缺方法時補無操作;以箭頭函式轉發,不依賴 logger 的 this 綁定
function normalizeLogger(logger) {
    const src = logger !== null && typeof logger === 'object' ? logger : {};
    const pick = name => (typeof src[name] === 'function' ? (...args) => src[name](...args) : noop);
    return { debug: pick('debug'), info: pick('info'), warn: pick('warn'), error: pick('error') };
}

// 位址字串無法解析時的統一說明:把可接受的格式一次講清楚
const addressFormats = () => '可接受的位址格式:'
    + 'tcp://<host>:<port>、tcp://<port>(host 省略時為 127.0.0.1)、tcp://0(listen:由系統指派埠)、'
    + 'unix://<絕對路徑> 或以 / 開頭的裸路徑(Unix domain socket)、'
    + String.raw`pipe:\\.\pipe\<名稱> 或 pipe:<名稱>(Windows Named Pipe)`;

const badAddress = (raw, why) => new Error(`無法解析的網路傳輸位址(${raw ?? 'undefined'})${why ? `:${why}` : ''}。${addressFormats()}`);

// 解析位址字串 → { kind, host?, port?, path?, text };text 是規格化的位址字串(label / address 共用)
function parseAddress(raw, mode) {
    if (typeof raw !== 'string' || raw.length === 0) throw badAddress(raw);
    if (raw.startsWith('tcp://')) {
        const rest = raw.slice('tcp://'.length);
        const colon = rest.indexOf(':');
        const host = colon === -1 ? '127.0.0.1' : rest.slice(0, colon);
        const portText = colon === -1 ? rest : rest.slice(colon + 1);
        if (!/^\d{1,5}$/.test(portText)) throw badAddress(raw, `埠必須是數字(收到 ${portText})`);
        const port = Number(portText);
        if (port > 65535) throw badAddress(raw, `埠超過 65535(收到 ${port})`);
        if (mode === 'connect' && port === 0) {
            throw new Error(`網路傳輸 connect 模式的埠必須為 1–65535,0 只用於 listen 的位址(${raw})`);
        }
        return { kind: 'tcp', host, port, text: `tcp://${host}:${port}` };
    }
    if (raw.startsWith('unix://') || raw.startsWith('/')) {
        const path = raw.startsWith('unix://') ? raw.slice('unix://'.length) : raw;
        if (!path.startsWith('/')) throw badAddress(raw, 'unix:// 之後必須是絕對路徑');
        if (process.platform === 'win32') {
            throw new Error(`此平台(Windows)不支援 Unix domain socket(${raw});Windows 上請改用 Named Pipe(${String.raw`pipe:<名稱>`})`);
        }
        return { kind: 'unix', path, text: `unix://${path}` };
    }
    if (raw.startsWith('pipe:')) {
        if (process.platform !== 'win32') {
            throw new Error(`此平台不支援 Windows Named Pipe(${raw});請改用 Unix domain socket(unix://<絕對路徑>)`);
        }
        const rest = raw.slice('pipe:'.length);
        if (rest.length === 0) throw badAddress(raw, 'pipe: 之後必須有名稱');
        const pipePrefix = '\\\\.\\pipe\\';         // \\.\pipe\(字面值;一般字串需雙寫反斜線)
        const path = rest.startsWith(pipePrefix) ? rest : pipePrefix + rest;
        return { kind: 'pipe', path, text: `pipe:${path}` };
    }
    throw badAddress(raw);
}

export function createNetTransport(spec, { logger, token } = {}) {
    if (spec === null || typeof spec !== 'object') {
        throw new TypeError(`網路傳輸 spec 必須是物件({ name?, listen? | connect? }),收到 ${spec === null ? 'null' : typeof spec}`);
    }
    const { name, listen, connect } = spec;
    const hasListen = listen !== undefined, hasConnect = connect !== undefined;
    if (hasListen === hasConnect) {
        throw new Error(`網路傳輸 spec 必須「恰好一個」listen 或 connect(收到 listen=${JSON.stringify(listen ?? null)}, connect=${JSON.stringify(connect ?? null)})。${addressFormats()}`);
    }
    if (typeof token !== 'string' || token.length === 0) {
        throw new Error('網路傳輸必須設定 token(UP70_TRANSPORT_TOKEN)');
    }
    const mode = hasListen ? 'listen' : 'connect';
    const addr = parseAddress(hasListen ? listen : connect, mode);
    const log = normalizeLogger(logger);
    const label = mode === 'listen' ? `${addr.text}(listen)` : addr.text;

    const live = new Set();      // 本 transport 開出、還活著的 socket(交出的與排隊中的都算)—— stop() 收尾用
    const queue = [];            // listen:已 accept、等待 start() 領取的連線(最舊在前)
    const waiters = [];          // listen:等待「下一條連線」的 start()
    let server = null;           // listen 模式的 net.Server;stop() 之後為 null,下次 start() 重新建立
    let listening = null;        // 第一次 start() 的監聽建立 promise
    let closing = false;         // stop() 已開始:之後的 start() 一律以 Error 拒絕
    let address = addr.text;     // listen + 埠 0:listening 之後更新為系統指派的實際埠

    const describe = socket => addr.kind === 'tcp'
        ? `${socket.remoteAddress ?? '?'}:${socket.remotePort ?? '?'}`
        : addr.path;

    // 每條 socket 都補一個記錄用的 'error' 處理器:交出後的錯誤由 AncpSession 處置,
    // 這裡的存在只是保證「未處理的 'error' 事件」不會中斷整個進程
    const track = socket => {
        live.add(socket);
        socket.once('close', () => live.delete(socket));
        socket.on('error', err => log.error(`${label}: socket 錯誤(${describe(socket)}):${err.message}`));
    };

    const rejectWaiters = error => {
        for (const waiter of waiters.splice(0)) waiter.reject(error);
    };

    // ── 連線模式:撥一條新連線 ──────────────────────────────
    const dialJobs = new Set();                     // 進行中的撥線:stop() 時全部以 Error 結案
    function dial() {
        return new Promise((resolve, reject) => {
            let settled = false;
            const socket = addr.kind === 'tcp'
                ? net.connect({ allowHalfOpen: true, port: addr.port, host: addr.host })
                : net.connect({ allowHalfOpen: true, path: addr.path });
            if (addr.kind === 'tcp') socket.setNoDelay(true);   // 控制幀以小封包為主,關閉 Nagle 換低延遲
            const settle = error => {
                if (settled) return;                        // 'close' 也會跟在 'error' 後面:以第一個為準
                settled = true;
                dialJobs.delete(job);
                if (error === undefined) resolve(socket);
                else {
                    socket.destroy();
                    reject(error);
                }
            };
            const job = { reject: error => settle(error) };
            dialJobs.add(job);
            socket.once('error', err => settle(new Error(`${label}: 連線失敗(${err.message})`)));
            socket.once('close', () => settle(new Error(`${label}: 連線失敗(連線在建立前就斷了)`)));
            socket.once('connect', () => {
                if (closing) return job.reject(stoppedError());   // stop() 與連線建立賽跑:連上也算失敗
                settle();
                track(socket);
                log.debug(`${label}: 已連線(${describe(socket)})`);
            });
        });
    }

    // ── 監聽模式:第一次 start() 建立並等到 listening;之後沿用 ──
    function ensureServer() {
        if (listening !== null) return listening;
        address = addr.text;                        // 重新監聽:先回到宣告位址(listening 之後再反映實際埠)
        const fresh = net.createServer({ allowHalfOpen: true }, onConnection);
        server = fresh;
        listening = new Promise((resolve, reject) => {
            const bootError = err => {
                server = null;
                listening = null;
                const error = new Error(`${label}: 監聽失敗(${err.message})`);
                reject(error);
                rejectWaiters(error);
            };
            fresh.once('error', bootError);
            const onListening = () => {
                fresh.off('error', bootError);
                // 運行中的 server 錯誤:記錄,並讓還在等待連線的 start() 以失敗收場(server 已不可用)
                fresh.on('error', err => {
                    log.error(`${label}: server 錯誤:${err.message}`);
                    rejectWaiters(new Error(`${label}: server 錯誤(${err.message})`));
                });
                if (addr.kind === 'tcp') address = `tcp://${addr.host}:${fresh.address().port}`;
                log.debug(`${label}: 監聽中(${address})`);
                resolve();
            };
            if (addr.kind === 'tcp') fresh.listen(addr.port, addr.host, onListening);
            else fresh.listen(addr.path, onListening);
        });
        return listening;
    }

    // 已 accept 的連線:有等待者立刻交出;沒有就排隊(最舊在前),超過上限直接關閉
    function onConnection(socket) {
        if (addr.kind === 'tcp') socket.setNoDelay(true);
        track(socket);
        const waiter = waiters.shift();
        if (waiter !== undefined) {
            log.debug(`${label}: 接受連線,立即交出(${describe(socket)})`);
            waiter.resolve(socket);
            return;
        }
        if (queue.length >= MAX_QUEUED_CONNECTIONS) {
            log.warn(`${label}: 排隊額度已滿(${MAX_QUEUED_CONNECTIONS}),關閉多餘的連線(${describe(socket)})`);
            socket.destroy();
            return;
        }
        queue.push(socket);
        log.debug(`${label}: 接受連線,排隊等待 start()(${queue.length}/${MAX_QUEUED_CONNECTIONS})`);
    }

    // start() 領取「下一條」連線:排隊中的最舊一條,或等待下一次 'connection'
    function nextConnection() {
        const queued = queue.shift();
        if (queued !== undefined) {
            log.debug(`${label}: 交出排隊中的連線(${describe(queued)})`);
            return Promise.resolve(queued);
        }
        return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    }

    const stoppedError = () => new Error(`${label}: transport 已停止,不再提供連線`);

    async function start() {
        if (mode === 'connect') {
            if (closing) throw stoppedError();
            return assertStream(await dial(), label);
        }
        await ensureServer();                       // 與 stop() 賽跑時,先讓監聽的結果落定
        if (closing) {
            await closeServerNow();                 // server 剛建好就遇到 stop():關掉並拒絕
            throw stoppedError();
        }
        return assertStream(await nextConnection(), label);
    }

    async function closeServerNow() {
        if (server === null) return;
        const closing0 = server;
        server = null;
        listening = null;
        await new Promise(resolve => {
            try { closing0.close(() => resolve()); } catch { resolve(); }   // 未在監聽:close 拋錯也算關完
        });
    }

    // 關機時對每條還活著的 socket 先送 FIN(結束)再等 close;寬限內沒收尾就強制 destroy
    function gracefulEnd(socket) {
        if (socket.destroyed) return Promise.resolve();
        return new Promise(resolve => {
            const done = () => { clearTimeout(timer); resolve(); };
            const timer = setTimeout(() => { socket.destroy(); resolve(); }, STOP_GRACE_MS);
            timer.unref?.();
            socket.once('close', done);
            try {
                if (!socket.writableEnded) socket.end();
            } catch { socket.destroy(); }
        });
    }

    async function stop() {
        closing = true;                             // 先擋住進行中的 start(),再收資源
        rejectWaiters(stoppedError());
        for (const job of [...dialJobs]) job.reject(stoppedError());   // 撥線中的 start() 立即結案
        for (const socket of queue.splice(0)) socket.destroy();
        if (listening !== null) { try { await listening; } catch { /* 監聽從未成功也算收尾完成 */ } }
        await closeServerNow();
        await Promise.all([...live].map(gracefulEnd));
        closing = false;                            // 收尾完成:之後可以再次 start()(契約)
    }

    const transport = {
        label,
        get address() { return address; },          // 監聽 + 埠 0:listening 之後反映系統指派的實際埠
        start,
        stop
    };
    // 產物自我檢核:契約在 factory 出口就成立,不用等監督者發現
    return assertTransport(transport, `net transport(${label})`);
}

export default createNetTransport;
