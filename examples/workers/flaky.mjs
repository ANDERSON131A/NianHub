// flaky.mjs — 會出狀況的 echo:演練「派送中斷線」、重連與對帳用(stdio;行為比照 workers/echo.mjs)
//
// 版本需求:ANCP 1.x;與 workers/echo.mjs 相同,直接 import 核心的原始檔(實際用到 src/core/ 的 16 個檔,零外部依賴)——
//           只在原始碼部署上跑得動;打包部署要連 src/ 一起帶
// 讀寫目錄:無(只讀 stdin、寫 stdout 與 stderr)
// 設定鍵名:無(只認指令列參數;stdio 子進程受信任,不需要 token)
// 送往外部的資料:無(不連網)
// 停用後殘留狀態:寫回話題的回覆留在對話裡(與 workers/echo.mjs 相同);其餘無
//
// 指令列:
//   node examples/workers/flaky.mjs [--ack-after <毫秒>] [--exit-on <文字>]
//     --ack-after <毫秒>   DLVR 回執(ACKN)前先等這麼久;預設 0。等的期間連線斷掉,核心端就把這次派送
//                          記成失敗 —— 回覆在等待之前就已經寫回話題(記成失敗、實際上做了)
//     --exit-on <文字>     DLVR 裡有人類訊息的內容正好等於這段文字:不寫回、不回執,直接以結束碼 1 離開
//                          (派送做到一半崩潰;核心端記成失敗,實際上也沒做)
// 診斷一律走 stderr(核心端轉進自己的日誌,前綴 [worker <名稱>]);stdout 上只有幀。
// 用法:UP70_TRANSPORT_WORKERS="flaky=node /絕對路徑/examples/workers/flaky.mjs --exit-on drop" node …

import { Duplex } from 'node:stream';
import { AncpSession, FRAME, AERR } from '../../src/core/transport/index.js';

const SERVICE_ID = 'flaky';
const USAGE = '用法:node examples/workers/flaky.mjs [--ack-after <毫秒>] [--exit-on <文字>]';

// ── stdio ↔ Duplex(與 workers/echo.mjs 相同)──────────────────
// 寫入側把完成通知交給 stdout;讀取側只放行佇列、如實傳遞背壓(契約見 plugins.d/transport/contract.js)
class StdioStream extends Duplex {
    constructor() {
        super({ highWaterMark: 16 * 64 * 1024 });
        this._chunks = [];
        process.stdin.on('data', chunk => {
            this._chunks.push(chunk);
            this._pump();
        });
        process.stdin.once('end', () => {
            // 延後一輪事件循環才結束讀端:最後一批輸入觸發的回應先寫進 stdout
            setImmediate(() => this.push(null));
        });
        process.stdin.once('error', err => this.destroy(err));
        process.stdout.once('error', err => this.destroy(err));
    }

    _write(chunk, _encoding, cb) {
        process.stdout.write(chunk, cb);
    }

    _final(cb) {
        cb();
    }

    _read() {
        this._pump();
    }

    _pump() {
        while (this._chunks.length > 0) {
            if (!this.push(this._chunks.shift())) return;
        }
    }
}

// ── 指令列 ─────────────────────────────────────────────────
function parseArgs(argv) {
    const out = { ackAfter: 0, exitOn: null };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--ack-after' && i + 1 < argv.length) {
            const value = Number(argv[++i]);
            if (!Number.isSafeInteger(value) || value < 0) throw new Error(`--ack-after 必須是非負整數(收到 ${argv[i]})`);
            out.ackAfter = value;
        } else if (argv[i] === '--exit-on' && i + 1 < argv.length) {
            const value = argv[++i];
            if (value.length === 0) throw new Error('--exit-on 之後必須有文字');
            out.exitOn = value;
        } else {
            throw new Error(`不認得的參數:${argv[i]}`);
        }
    }
    return out;
}

// ── worker 的行為 ──────────────────────────────────────────
// 人類訊息:authorEndpoint 沒有值、且不是活動事件(§3 / §5 的遞迴防護依據)
const isHuman = entry => entry.authorEndpoint === undefined && entry.kind !== 'activity';

// 寫回的 entry:與 workers/echo.mjs 同形,作者與前綴換成本服務的名稱
function flakyReply(entry) {
    return {
        id: entry.id == null ? `${SERVICE_ID}:anonymous` : `${SERVICE_ID}:${entry.id}`,
        authorId: SERVICE_ID,
        content: `${SERVICE_ID}: ${entry.content}`,
        timestamp: entry.timestamp + 1,
        replyToId: entry.id ?? null,
        origin: entry.origin ?? null,
        meta: { via: 'stdio' }
    };
}

async function onFrame(session, frame, { ackAfter, exitOn }) {
    if (frame.type !== FRAME.DLVR) return;
    const { correlationId, channelId, topicId } = frame.json;
    const humans = topicId === null ? [] : frame.entries.filter(isHuman);     // 直接回覆(topicId 為 null)只回 ACKN
    if (exitOn !== null && humans.some(entry => String(entry.content ?? '') === exitOn)) {
        process.stderr.write(`[${SERVICE_ID}] --exit-on 命中:不寫回、不回執,以結束碼 1 離開\n`);
        process.exit(1);
    }
    for (const entry of humans) {
        await session.notify(FRAME.APND, { endpointId: SERVICE_ID, channelId, topicId }, { entries: [flakyReply(entry)] });
    }
    if (ackAfter > 0) await new Promise(resolve => setTimeout(resolve, ackAfter));
    await session.ack(correlationId);
}

// 交握由 open({ initiate: false }) 完成(等核心端先送 HELO);QURY 以「不提供查詢」回報
function newWorkerSession(options) {
    const session = new AncpSession({
        stream: new StdioStream(),
        role: 'service',
        serviceId: SERVICE_ID,
        instanceId: `${SERVICE_ID}-${process.pid}`,
        ancp: '1.x',
        heartbeatMs: 0,
        onQuery: async () => {
            const error = new Error(`${SERVICE_ID} worker 不提供查詢`);
            error.code = AERR.INTERNAL;
            throw error;
        }
    });
    session.on('frame', frame => { onFrame(session, frame, options).catch(() => { /* 連線已結束 */ }); });
    session.on('close', ({ reason }) => shutdown(reason === 'ERROR' || reason === 'BAD_FRAME' ? 1 : 0, `連線結束(${reason})`));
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
    if (note) process.stderr.write(`[${SERVICE_ID}] ${note}\n`);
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

// ── 進入點 ─────────────────────────────────────────────────
try {
    const options = parseArgs(process.argv.slice(2));
    process.stderr.write(`[${SERVICE_ID}] stdio 模式啟動(pid ${process.pid};--ack-after ${options.ackAfter}${options.exitOn === null ? '' : `;--exit-on 已設定`})\n`);
    newWorkerSession(options);
} catch (err) {
    process.stderr.write(`[${SERVICE_ID}] ${err.message}\n${USAGE}\n`);
    process.exit(2);
}
