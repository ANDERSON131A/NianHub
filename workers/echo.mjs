// echo.mjs — up70 的 ANCP 參考 worker(Node 版,開發期的參考實作)
// 職責:證明「另一個進程」如何成為內核的一等端點 —— 從 process.stdin / stdout 讀寫 ANCP 幀,
// 與核心端完成交握(§8.4)、註冊端點,並對每則人類訊息寫回一則確定的 echo entry。
// 規格:docs/ancp.md §1(wire)、§2/§3(TMSG)、§8(控制面)。Python 版(workers/echo.py)
// 只讀規格自行實作同一套行為,兩支在 wire 上逐位元組一致(由 test/transport-workers.test.js 凍結)。
//
// 指令列:
//   node workers/echo.mjs [--token <t>] [--listen tcp://127.0.0.1:<port>]
//     --token <t>            交握時帶進 HELO(未給時退回環境變數 UP70_WORKER_TOKEN)
//     --listen tcp://…:<port>  改為監聽並服務第一條 TCP 連線;port 0 時把實際埠以
//                            「LISTENING <port>」一行印到 stderr
// 診斷一律走 stderr;stdout 上只有幀。

import { Duplex } from 'node:stream';
import net from 'node:net';
import { AncpSession, FRAME, AERR } from '../src/core/transport/index.js';

const SERVICE_ID = 'echo';
const USAGE = '用法:node workers/echo.mjs [--token <t>] [--listen tcp://127.0.0.1:<port>]';

// ── stdio ↔ Duplex ─────────────────────────────────────────
// 把 process.stdin / process.stdout 接成一條 Duplex(plugins.d/transport/contract.js 的串流契約):
// - 寫入側 _write 把完成通知交給底層(stdout 積壓時 write() 回傳 false,session 先等 drain)
// - 讀取側 _read 只負責放行佇列:push 回傳 false 就停,等消費端再叫 _read 才繼續 —— 如實傳遞背壓
// (Duplex.from({ writable, readable }) 不會如實傳遞背壓,契約明文禁用)
class StdioStream extends Duplex {
    constructor() {
        super({ highWaterMark: 16 * 64 * 1024 });
        this._chunks = [];
        process.stdin.on('data', chunk => {
            this._chunks.push(chunk);
            this._pump();
        });
        process.stdin.once('end', () => {
            // 延後一輪事件循環才結束讀端:最後一批 data 事件排出的非同步續行
            // (回 APND / ACKN / PONG 的寫入)必須先落進 stdout —— session 一看到
            // 串流結束就關閉連線,屆時的寫入一律被拒
            setImmediate(() => this.push(null));
        });
        process.stdin.once('error', err => this.destroy(err));
        process.stdout.once('error', err => this.destroy(err));
    }

    _write(chunk, _encoding, cb) {
        process.stdout.write(chunk, cb);
    }

    // process.stdout 無法以 end() 關閉(Node 對 stdout 的契約):寫入端的收尾
    // 交給行程結束時的常規沖刷,這裡只回報「寫入側已結束」
    _final(cb) {
        cb();
    }

    _read() {
        this._pump();
    }

    _pump() {
        while (this._chunks.length > 0) {
            if (!this.push(this._chunks.shift())) return;    // push 回傳 false:等下一次 _read
        }
    }
}

// ── 指令列 ─────────────────────────────────────────────────
function parseArgs(argv) {
    const out = { token: null, listen: null, error: null };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--token' && i + 1 < argv.length) {
            out.token = argv[++i];
        } else if (argv[i] === '--listen' && i + 1 < argv.length) {
            const url = new URL(argv[++i]);
            if (url.protocol !== 'tcp:') throw new Error(`--listen 只支援 tcp://(收到 ${url.protocol})`);
            out.listen = { host: url.hostname, port: Number(url.port) };
            if (!Number.isInteger(out.listen.port) || out.listen.port < 0 || out.listen.port > 65535) {
                throw new Error(`--listen 的埠不合格:${url.port}`);
            }
        } else {
            throw new Error(`不認得的參數:${argv[i]}`);
        }
    }
    return out;
}

// ── worker 的行為 ──────────────────────────────────────────
// 人類訊息:authorEndpoint 沒有值、且不是活動事件(§3 / §5 的遞迴防護依據)
function isHuman(entry) {
    return entry.authorEndpoint === undefined && entry.kind !== 'activity';
}

// 寫回的 entry 完全確定(§3 的形狀);與 Python 版逐欄位、逐位元組相同。
// origin 缺值時省略(null 不進 TMDT);authorEndpoint 不帶 —— 核心端記錄
// transport:<serviceId>/<endpointId> 為其值(§8.5 的遞迴防護)
function echoReply(entry, via) {
    return {
        id: entry.id == null ? `echo:anonymous` : `echo:${entry.id}`,
        authorId: SERVICE_ID,
        content: `echo: ${entry.content}`,
        timestamp: entry.timestamp + 1,
        replyToId: entry.id ?? null,
        origin: entry.origin ?? null,
        meta: { via }
    };
}

async function onFrame(session, frame, via) {
    if (frame.type !== FRAME.DLVR) return;           // 其餘型別:worker 不預期收到,略過
    const { correlationId, channelId, topicId } = frame.json;
    // 直接回覆(topicId 為 null)只回 ACKN,不寫回(§8.2)
    if (topicId !== null) {
        for (const entry of frame.entries) {
            if (!isHuman(entry)) continue;
            const json = { endpointId: SERVICE_ID, channelId, topicId };
            await session.notify(FRAME.APND, json, { entries: [echoReply(entry, via)] });
        }
    }
    await session.ack(correlationId);
}

// 建一個掛在任一串流上的 worker session:交握由 open({ initiate: false }) 完成,
// QURY 以「不提供查詢」的 INTERNAL 回報(§8.3)
function newWorkerSession(stream, token, via) {
    const session = new AncpSession({
        stream,
        role: 'service',
        serviceId: SERVICE_ID,
        instanceId: `${SERVICE_ID}-${process.pid}`,
        ancp: '1.x',
        heartbeatMs: 0,
        token,
        onQuery: async () => {
            const error = new Error('echo worker 不提供查詢');
            error.code = AERR.INTERNAL;
            throw error;
        }
    });
    session.on('frame', frame => { onFrame(session, frame, via).catch(() => { /* 連線已結束 */ }); });
    session.on('close', ({ reason }) => {
        shutdown(reason === 'ERROR' || reason === 'BAD_FRAME' ? 1 : 0, `連線結束(${reason})`);
    });
    // 服務端(§8.4):等核心端先送 HELO,回自己的 HELO 之後隨即註冊端點(§8.4-2)
    session.open({ initiate: false })
        .then(() => session.notify(FRAME.REGP, { endpointId: SERVICE_ID, kind: 'echo', activities: false }))
        .catch(() => { /* 交握失敗已由 close 事件收尾 */ });
    return session;
}

// ── 結束 ───────────────────────────────────────────────────
let exiting = false;
function shutdown(code, note) {
    if (exiting) return;
    exiting = true;
    if (note) process.stderr.write(`[echo] ${note}\n`);
    if (activeServer) { try { activeServer.close(); } catch { /* 已關閉 */ } }
    try { process.stdin.destroy(); } catch { /* 已關閉 */ }
    const finish = () => process.exit(code);
    // stdout 的沖刷屏障:排隊中的幀全部離開行程之後才退場;保底計時器避免卡死
    try {
        process.stdout.write('', () => finish());
    } catch {
        finish();
    }
    setTimeout(finish, 1000);
}

// ── 兩種啟動模式 ───────────────────────────────────────────
let activeServer = null;

function serveStdio(token) {
    process.stderr.write(`[echo] stdio 模式啟動(pid ${process.pid})\n`);
    newWorkerSession(new StdioStream(), token, 'stdio');
}

function serveListen(listen, token) {
    let served = false;
    // allowHalfOpen:對端先關閉寫入側時,本端的回應仍寫得出去(§8.4 第 7 點的半關閉語義)
    const server = net.createServer({ allowHalfOpen: true }, socket => {
        if (served) { socket.destroy(); return; }    // 只服務第一條連線(§8 的監聽模式契約)
        served = true;
        server.close();
        process.stderr.write(`[echo] 連線進入:${socket.remoteAddress}:${socket.remotePort}\n`);
        newWorkerSession(socket, token, 'tcp');
    });
    server.listen(listen.port, listen.host, () => {
        const { port } = server.address();
        process.stderr.write(`LISTENING ${port}\n`);
    });
    server.on('error', err => {
        process.stderr.write(`[echo] listen 失敗:${err.message}\n`);
        process.exit(1);
    });
    activeServer = server;
}

// ── 進入點 ─────────────────────────────────────────────────
try {
    const { token: tokenFlag, listen } = parseArgs(process.argv.slice(2));
    // token:旗標優先,退回環境變數(§8.6:stdio 子進程受信任,token 可省略)
    const token = tokenFlag ?? process.env.UP70_WORKER_TOKEN ?? null;
    if (listen) serveListen(listen, token);
    else serveStdio(token);
} catch (err) {
    process.stderr.write(`[echo] ${err.message}\n${USAGE}\n`);
    process.exit(2);
}
