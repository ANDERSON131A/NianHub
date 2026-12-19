// session.js — ANCP 連線階段:掛在任一 Duplex 上的交握、幀往返、請求配對、期限與心跳
// 規格:docs/ancp.md §8.4。純資料層:位元組流從哪裡來(stdio / socket / HTTP 橋)由呼叫端決定,
// 本層只看 Duplex —— 內核端與 Node 參考 worker 共用同一個類別,差別只在 role 與誰先送 HELO。
//
// 一次連線 = 一個 session。收到的一切幀都走「解幀 → 解碼 → 分流」:
//   回應幀(ACKN / PONG / QRES / GDEC)→ 依 correlationId 配對在途的請求
//   PING → 回 PONG;QURY / GATE → 交給呼叫端登記的處理器(未登記時回「未提供」/「不認領」)
//   SHUT → 對端要關了;其餘(REGP / UNRG / INGT / APND / RPLY / DLVR)→ 以 'frame' 事件交給呼叫端
// 未定義的幀型別(json = null)整幀略過,但仍算「線上還有動靜」。
//
// 送達語意 at-most-once:request() 等回應並計期限;期限到、對端回報錯誤、連線中斷 → 拒絕。
// 本層不重播 —— 重播可能讓非冪等的服務重複執行(計費的模型呼叫、purge 這類活動)。
//
// 活性靠「租約」:連續 3 × heartbeatMs 沒收到任何幀即視為斷線。租約雙向生效,半開連線
// (對端已消失、本地還不知道)也會到期;心跳 PING 的作用是讓線上一直有幀。單次 PING 沒等到
// PONG 而其他幀仍在流,代表連線還活著 —— 活性只由租約判定。
//
// 背壓有兩道:在途請求上限 256 筆,額度滿了立即拒絕新請求;底層串流積壓時先等 drain 再寫
// (積壓的訊號取 Node 串流的標準契約:write() 回傳 false,之後發 'drain')。
//
// 'close' 事件的 reason:對端 SHUT 帶的理由、BAD_FRAME(壞幀)、TIMEOUT(租約到期 / 交握逾時)、
// INCOMPAT / UNAUTHORIZED(交握被本地拒絕)、CLOSED / ERROR(串流結束 / 出錯)、DONE(本地主動關閉)。

import { EventEmitter } from 'node:events';
import { createHash, timingSafeEqual } from 'node:crypto';
import StreamBoxFramer, { DEFAULT_MAX_FRAME_BYTES } from '../box/StreamBoxFramer.js';
import {
    AERR, ANCP_MAJOR, FRAME, MAX_TEXT_CHARS, REPLY_OF, REQUEST_OF, ProtocolError, ancpMajor, LAYOUT_VERSION, encodeFrame, decodeFrame
} from './protocol.js';

export const DEFAULT_HEARTBEAT_MS = 10000;
export const DEFAULT_ACK_TIMEOUT_MS = 30000;
export const HANDSHAKE_TIMEOUT_MS = 10000;
export const MAX_PENDING = 256;          // 同時在途的請求上限
export const LEASE_FACTOR = 3;           // 租約 = LEASE_FACTOR × heartbeatMs
export const CLOSE_GRACE_MS = 2000;      // close() 等串流收尾的上限

// 常數時間比較:先雜湊再比,長度不同也不會提早返回
const tokenEquals = (a, b) => timingSafeEqual(
    createHash('sha256').update(String(a)).digest(),
    createHash('sha256').update(String(b)).digest()
);
const closedError = () => new ProtocolError(AERR.INTERNAL, '連線已關閉');
// 交握完成前的送出:線上的第一個幀必須是 HELO(§8.4),對端對其餘的幀一律以 BAD_FRAME 拒絕 ——
// 呼叫順序的錯誤在本地就說清楚,不送出一個註定被拒絕的幀
const notReadyError = type => new ProtocolError(AERR.INTERNAL, `${type}:交握完成前不得送出(線上的第一個幀必須是 HELO;先 await open())`);
const unref = timer => { timer.unref?.(); return timer; };

// 在途請求的鍵:心跳以 seq 配對(PING / PONG),其餘以 correlationId
const keyOf = (type, json) => (type === FRAME.PING || type === FRAME.PONG) ? `seq:${json.seq}` : `cid:${json.correlationId}`;

export class AncpSession extends EventEmitter {
    constructor({
        stream, role = 'kernel', serviceId = 'kernel', instanceId = null, ancp = `${ANCP_MAJOR}.x`,
        heartbeatMs = DEFAULT_HEARTBEAT_MS, ackTimeoutMs = DEFAULT_ACK_TIMEOUT_MS, maxPending = MAX_PENDING,
        token = null, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES, onQuery = null, onGate = null, log = null
    } = {}) {
        super();
        if (!stream || typeof stream.on !== 'function' || typeof stream.write !== 'function' || typeof stream.end !== 'function') {
            throw new TypeError('AncpSession: stream 必須是 Duplex(具備 on / write / end)');
        }
        if (role !== 'kernel' && role !== 'service') throw new TypeError(`AncpSession: role 必須是 kernel 或 service(收到 ${role})`);
        for (const [name, value] of [['heartbeatMs', heartbeatMs], ['ackTimeoutMs', ackTimeoutMs]]) {
            if (!Number.isFinite(value) || value < 0) throw new RangeError(`AncpSession: ${name} 必須是非負的有限數(收到 ${value})`);
        }
        if (!Number.isSafeInteger(maxPending) || maxPending < 1) throw new RangeError(`AncpSession: maxPending 必須是正整數(收到 ${maxPending})`);
        this.stream = stream;
        // role = kernel:交握時驗證對端的 token(role = service 則是在 HELO 帶出 token)
        this.role = role;
        this.serviceId = serviceId;
        this.instanceId = instanceId ?? `i-${process.pid.toString(36)}-${Date.now().toString(36)}`;
        this.ancp = ancp;
        this.heartbeatMs = heartbeatMs;          // 本端送 PING 的間隔;0 = 本端不發心跳
        this.ackTimeoutMs = ackTimeoutMs;
        this.maxPending = maxPending;
        this.token = token;
        // 查詢處理器:async (json, frame) → { json: { …QRES 的 JSON 欄位 }, topics?: Buffer[] }
        // (topics 是資料箱:serializeTopic 的 TOPC bytes;listTopics 的清單請放在 json.topics)
        this.onQuery = onQuery;
        this.onGate = onGate;                    // 閘門處理器:async (json, frame) → { claimed, hit? };訊息在 frame.entries
        this.log = log;

        this.peer = null;                        // 對端的 HELO(JSON)
        this.ready = false;                      // 交握完成
        this._closed = false;
        this._opening = null;
        this._framer = new StreamBoxFramer({ maxFrameBytes });
        this._pending = new Map();               // 鍵 → { type, key, resolve, reject, timer }
        this._seq = 0;
        this._lastRx = Date.now();
        this._leaseTimer = null;
        this._pingTimer = null;
        this.rttMs = null;                       // 最近一次心跳的來回時間(毫秒;還沒量到時為 null)
        this.maxRttMs = 0;                       // 這條連線量到的最大來回時間(毫秒)
        this._endTimer = null;
        this._helo = null;                      // 對端的 HELO(已收到)
        this._heloTimer = null;
        this._heloWaiters = [];
        this._early = [];                       // 交握完成之前抵達的幀(對端的 HELO 之後搶先送出的),交握完成後依序處理
        this._leaseDeadline = 0;
        this._drainWaiters = [];
        this._waitingDrain = false;

        stream.on('data', chunk => this._onData(chunk));
        // drain 一次只放行一位:它的寫入若又回傳 false,其餘者繼續等下一次 drain
        stream.on('drain', () => {
            this._waitingDrain = false;
            this._drainWaiters.shift()?.resolve();
        });
        const ended = err => this._onStreamEnd(err);
        stream.once('end', ended);
        stream.once('close', ended);
        stream.once('error', ended);
    }

    get closed() { return this._closed; }

    // 送出幀的版次:交握前 = 本端版次(HELO 先出場,對端兩種都讀);交握後 = 對端宣告的版次
    // (舊對端宣告 1 或不宣告 → 對它寫版次 1;新版次 2 的對端 → 寫版次 2)
    get sendLayout() { return this.ready ? this.peerLayout : LAYOUT_VERSION; }

    // 租約時長:本端發心跳就用自己的間隔,否則用對端宣告的間隔;雙方都是 0 = 不設租約
    get leaseMs() { return LEASE_FACTOR * (this.heartbeatMs || this.peer?.heartbeatMs || 0); }

    // ── 交握 ────────────────────────────────────────────────
    // initiate = true:先送 HELO 再等對端(核心端);false:等到對端的 HELO 再回(服務端)。
    // 完成後 peer 為對端的 HELO;失敗即以 ProtocolError 拒絕,且連線已經關閉
    open({ initiate = true, timeoutMs = HANDSHAKE_TIMEOUT_MS } = {}) {
        if (!this._opening) this._opening = this._handshake(initiate, timeoutMs);
        return this._opening;
    }

    async _handshake(initiate, timeoutMs) {
        const hello = {
            role: this.role, serviceId: this.serviceId, ancp: this.ancp,
            instanceId: this.instanceId, heartbeatMs: this.heartbeatMs,
            layout: LAYOUT_VERSION               // 之後的幀依對端宣告的版次寫(見 sendLayout)
        };
        // 服務端在 HELO 帶出 token,由核心端驗證
        if (this.token !== null && this.role === 'service') hello.token = String(this.token);

        if (initiate) await this.notify(FRAME.HELO, hello);
        const peer = await this._awaitHelo(timeoutMs);
        if (!initiate) await this.notify(FRAME.HELO, hello);
        if (this._closed) throw closedError();   // 等待期間對端已經關閉

        // 先驗版本再驗 token:版本不符的對端,其後的欄位都不可信
        if (ancpMajor(peer.ancp) !== ANCP_MAJOR) {
            throw this._refuse(AERR.INCOMPAT, `ANCP 主版本不符:對端 ${peer.ancp},本端 ${ANCP_MAJOR}`);
        }
        if (this.role === 'kernel' && this.token !== null) {
            if (peer.token === undefined || !tokenEquals(peer.token, this.token)) {
                throw this._refuse(AERR.UNAUTHORIZED, '交握 token 不符');
            }
        }

        this.peer = peer;
        // 幀版次的協商:對端宣告的版次(缺 = 1,舊對端),不超過本端會寫的版次 —— 之後依它寫幀
        this.peerLayout = Number.isInteger(peer.layout) && peer.layout >= 1
            ? Math.min(peer.layout, LAYOUT_VERSION) : 1;
        this.ready = true;
        this._lastRx = Date.now();
        this._armLease();
        this._startPing();
        // 交握完成之後,才處理搶先抵達的幀(見 _dispatch)
        const early = this._early;
        this._early = [];
        for (const frame of early) {
            try {
                this._dispatch(frame);
            } catch (e) {
                this._badFrame(e instanceof ProtocolError ? e : new ProtocolError(AERR.BAD_FRAME, e.message));
                break;
            }
        }
        this.log?.(`[session] 交握完成:${peer.role} ${peer.serviceId}/${peer.instanceId}(ancp ${peer.ancp},心跳 ${peer.heartbeatMs}ms)`);
        return peer;
    }

    _awaitHelo(timeoutMs) {
        if (this._helo) return Promise.resolve(this._helo.json);
        if (this._closed) return Promise.reject(closedError());    // 等待期間連線已關閉:不留下沒人拒絕的等待
        return new Promise((resolve, reject) => {
            this._heloWaiters.push({ resolve, reject });
            // 交握逾時:直接結束連線,等待者由 _fail 統一拒絕
            this._heloTimer = unref(setTimeout(() => {
                this._fail(AERR.TIMEOUT, new ProtocolError(AERR.TIMEOUT, `交握逾時:${timeoutMs}ms 內未收到 HELO`));
            }, timeoutMs));
        });
    }

    // 交握被本地拒絕:告知對端原因、關閉連線,回傳要拋出的錯誤
    _refuse(code, message) {
        try { this.stream.write(encodeFrame(FRAME.SHUT, { reason: code }, { layout: this.sendLayout })); } catch { /* 對端已斷 */ }
        const error = new ProtocolError(code, message);
        this._fail(code, error);
        return error;
    }

    _onHelo(frame) {
        if (this._helo) return;                  // 重複的 HELO 以第一次為準
        this._helo = frame;
        clearTimeout(this._heloTimer);
        this._heloTimer = null;
        for (const w of this._heloWaiters.splice(0)) w.resolve(frame.json);
    }

    // ── 送出 ────────────────────────────────────────────────
    // 送出一個請求並等待配對的回應幀(DLVR → ACKN、PING → PONG、QURY → QRES、GATE → GDEC)。
    // 期限到、對端回報 error、連線中斷 → 拒絕;在途額度已滿 → 立即拒絕(背壓)
    request(type, json, data, { timeoutMs = this.ackTimeoutMs } = {}) {
        if (!REPLY_OF[type]) return Promise.reject(new TypeError(`request:${type} 沒有配對的回應幀(改用 notify)`));
        if (this._closed) return Promise.reject(closedError());
        if (!this.ready) return Promise.reject(notReadyError(type));
        if (this._pending.size >= this.maxPending) {
            return Promise.reject(new ProtocolError(AERR.INTERNAL, `在途請求已達上限 ${this.maxPending}(背壓)`));
        }
        const payload = { ...json };
        const key = keyOf(type, payload);
        const wait = timeoutMs > 0 ? timeoutMs : this.ackTimeoutMs;
        // 先編碼再登記:本地不合格的幀在登記前就被拒,不留佔額度的空位
        let frame;
        try {
            frame = encodeFrame(type, payload, { ...data, layout: this.sendLayout });
        } catch (e) {
            return Promise.reject(e);
        }
        return new Promise((resolve, reject) => {
            const timer = unref(setTimeout(() => {
                this._pending.delete(key);
                reject(new ProtocolError(AERR.TIMEOUT, `${type} ${key.slice(4)} 未在 ${wait}ms 內收到 ${REPLY_OF[type]}`));
            }, wait));
            this._pending.set(key, { type, key, resolve, reject, timer });
            this._write(frame).catch(error => {
                const p = this._pending.get(key);
                if (!p) return;                  // 已被期限或斷線結案
                this._pending.delete(key);
                clearTimeout(p.timer);
                reject(error);
            });
        });
    }

    // 送出一個不等回應的幀(REGP / UNRG / INGT / APND / RPLY / HELO / SHUT / ACKN……)。
    // HELO 以外的幀同樣在交握完成之後才可送出(交握本身以 notify 送 HELO)
    async notify(type, json, data) {
        if (this._closed) throw closedError();
        if (!this.ready && type !== FRAME.HELO) throw notReadyError(type);
        return this._write(encodeFrame(type, json, { ...data, layout: this.sendLayout }));
    }

    // DLVR 的回執:成功,或以型別化錯誤回報
    ack(correlationId) {
        return this.notify(FRAME.ACKN, { correlationId });
    }

    nack(correlationId, code = AERR.INTERNAL, message) {
        const error = message === undefined ? { code } : { code, message: String(message).slice(0, MAX_TEXT_CHARS) };
        return this.notify(FRAME.ACKN, { correlationId, error });
    }

    // 串流積壓時先等 drain:寫入的位元組因此有上界
    _write(frame) {
        if (this._closed) return Promise.reject(closedError());
        if (this._waitingDrain || this.stream.writableNeedDrain === true) {
            return new Promise((resolve, reject) => { this._drainWaiters.push({ resolve, reject }); })
                .then(() => this._send(frame));
        }
        return Promise.resolve(this._send(frame));
    }

    _send(frame) {
        if (this._closed) throw closedError();
        if (this.stream.write(frame) === false) {
            this._waitingDrain = true;
        } else {
            this._drainWaiters.shift()?.resolve();          // 串流仍可寫:輪到下一位
        }
    }

    // ── 關閉 ────────────────────────────────────────────────
    // 主動關閉:送 SHUT、結束串流;在途請求以拒絕結案。等串流收尾至多 waitMs
    async close(reason = 'DONE', { waitMs = CLOSE_GRACE_MS } = {}) {
        if (this._closed) return;
        const text = typeof reason === 'string' && reason.length > 0 && reason.length <= 256 ? reason : 'DONE';
        // 交握未完成的連線直接收掉即可:此時線上還沒有 HELO,SHUT 會是對端看到的第一個幀
        if (this.ready) {
            try { this.stream.write(encodeFrame(FRAME.SHUT, { reason: text }, { layout: this.sendLayout })); } catch { /* 對端已斷 */ }
        }
        this._fail(text);
        await new Promise(resolve => {
            const done = () => { clearTimeout(timer); resolve(); };
            const timer = unref(setTimeout(done, waitMs));
            this.stream.once('finish', done);
            this.stream.once('close', done);
        });
    }

    // 連線結束的唯一出口:計時器全停、在途請求全部拒絕、發出 'close'、結束串流
    _fail(reason, error = null, { remote = false } = {}) {
        if (this._closed) return;
        this._closed = true;
        this.ready = false;
        clearImmediate(this._endTimer);
        clearTimeout(this._heloTimer);
        clearTimeout(this._leaseTimer);
        clearInterval(this._pingTimer);
        this._leaseTimer = this._pingTimer = null;

        const cut = error ?? new ProtocolError(AERR.TIMEOUT, `連線已結束(${reason}):在途請求未獲回應`);
        for (const p of this._pending.values()) {
            clearTimeout(p.timer);
            p.reject(cut);
        }
        this._pending.clear();
        for (const w of this._heloWaiters.splice(0)) w.reject(cut);
        for (const w of this._drainWaiters.splice(0)) w.reject(closedError());
        this._early.length = 0;

        this.emit('close', { reason, error, remote });
        try { this.stream.end(); } catch { /* 串流早已結束 */ }
    }

    // 可讀側結束(對端關閉了它的寫入側,或串流被關)。
    // 同一批輸入所觸發的回應 —— HELO 的回覆、處理器之後的 ACKN、查詢的 QRES —— 排在微任務裡;
    // 'end' 以 nextTick 發出,走在微任務之前。因此延後一個巡迴再結束連線:回應先寫出,連線才收尾。
    // (stdio 之類「最後一批幀與 EOF 同時抵達」的傳輸,少了這一步會靜默丟掉最後的回應)
    _onStreamEnd(err) {
        if (this._closed || this._endTimer) return;
        if (err) return this._fail('ERROR', new ProtocolError(AERR.INTERNAL, `串流錯誤:${err.message}`));
        this._endTimer = unref(setImmediate(() => {
            this._endTimer = null;
            this._fail('CLOSED');
        }));
    }

    // 壞幀:告知對端後關閉 —— 線上沒有「下一次重讀」的機會
    _badFrame(error) {
        try { this.stream.write(encodeFrame(FRAME.SHUT, { reason: AERR.BAD_FRAME }, { layout: this.sendLayout })); } catch { /* 對端已斷 */ }
        this._fail(AERR.BAD_FRAME, error);
    }

    // ── 接收 ────────────────────────────────────────────────
    _onData(chunk) {
        if (this._closed) return;
        let frames;
        try {
            frames = this._framer.push(chunk);
        } catch (e) {
            return this._badFrame(new ProtocolError(AERR.BAD_FRAME, `解幀失敗:${e.code ?? ''} ${e.message}`));
        }
        for (const raw of frames) {
            if (this._closed) return;            // 前一幀的處理器可能已經關閉了連線
            let frame;
            try {
                frame = decodeFrame(raw);
                this._dispatch(frame);
            } catch (e) {
                return this._badFrame(e instanceof ProtocolError ? e : new ProtocolError(AERR.BAD_FRAME, e.message));
            }
        }
    }

    _dispatch(frame) {
        const { type, json } = frame;
        this._touch();                                       // 任何幀都續約,包含略過的
        if (json === null) return;                           // 未定義的幀型別:整幀略過
        // 連線階段的順序是交握 → 其餘(§8.4):對端的第一個幀必須是 HELO
        if (type !== FRAME.HELO && !this._helo) {
            throw new ProtocolError(AERR.BAD_FRAME, `交握完成前收到 HELO 以外的幀:${type}`);
        }

        if (type === FRAME.HELO) return this._onHelo(frame);
        // 交握還沒完成(對端的 HELO 剛到,本端的 HELO 回覆與驗證排在微任務):其餘的幀先排隊,交握完成後依序處理。
        // 立即處理的話,對這些幀的回應(例如 PONG)會搶在本端的 HELO 之前上線(線上的第一個幀就不是 HELO 了),
        // 或者在本端就緒之前就被送出的把關擋下
        if (!this.ready) return this._early.push(frame);
        if (type === FRAME.SHUT) return this._fail(typeof json.reason === 'string' ? json.reason : 'SHUT', null, { remote: true });
        if (REQUEST_OF[type]) return this._settle(type, frame);    // 回應幀:配對在途的請求
        if (type === FRAME.PING) {
            return this.notify(FRAME.PONG, { seq: json.seq, sentAt: Date.now() }).catch(() => { /* 連線已結束 */ });
        }
        if (type === FRAME.QURY) return this._answer(FRAME.QRES, frame, this.onQuery, { error: { code: AERR.INTERNAL, message: '未提供查詢' } });
        if (type === FRAME.GATE) return this._answer(FRAME.GDEC, frame, this.onGate, { claimed: false });
        this.emit('frame', frame);
    }

    _settle(type, frame) {
        const key = keyOf(type, frame.json);
        const p = this._pending.get(key);
        if (!p || REPLY_OF[p.type] !== type) return;         // 未知、重複或型別不符的回應:略過
        this._pending.delete(key);
        clearTimeout(p.timer);
        const { error } = frame.json;
        if (error !== undefined) {
            p.reject(new ProtocolError(error.code, `${p.type} ${key.slice(4)} 失敗:${error.code}${error.message ? `(${error.message})` : ''}`));
        } else {
            p.resolve(frame);
        }
    }

    // QURY / GATE 的應答:處理器拋錯或未登記 → 以預設結果回應;連線已結束則不作聲。
    // 應答本身在本地就編不出來(處理器回傳了不合格的形狀)→ 改以 INTERNAL 回報,別讓對端等到期限
    async _answer(replyType, request, handler, fallback) {
        const { correlationId } = request.json;
        let result = null, failure = null;
        if (handler) {
            try {
                result = await handler(request.json, request);
            } catch (e) {
                failure = { code: e?.code ?? AERR.INTERNAL, message: String(e?.message ?? e).slice(0, MAX_TEXT_CHARS) };
            }
        }
        const out = result ?? fallback;
        const json = failure ? { correlationId, error: failure } : { correlationId, ...(out.json ?? out) };
        try {
            await this.notify(replyType, json, { topics: failure ? [] : (out.topics ?? []) });
        } catch (error) {
            if (this._closed) return;
            try {
                await this.notify(replyType, { correlationId, error: { code: AERR.INTERNAL, message: String(error?.message ?? error).slice(0, MAX_TEXT_CHARS) } });
            } catch { /* 連線已結束 */ }
        }
    }

    // ── 租約與心跳 ──────────────────────────────────────────
    // 續約:最後收到幀的時刻往後推。計時器只在截止時刻真的往後移時才重設 ——
    // 一個租約窗口內收再多的幀,也只動一次計時器
    _touch() {
        this._lastRx = Date.now();
        if (this.ready && this.leaseMs && this._lastRx + this.leaseMs > this._leaseDeadline) this._armLease();
    }

    _armLease() {
        clearTimeout(this._leaseTimer);
        if (!this.leaseMs) return;
        this._leaseDeadline = this._lastRx + this.leaseMs;
        this._leaseTimer = unref(setTimeout(() => {
            const idle = Date.now() - this._lastRx;
            if (idle >= this.leaseMs) {
                return this._fail(AERR.TIMEOUT, new ProtocolError(AERR.TIMEOUT, `租約到期:${idle}ms 未收到任何幀(上限 ${this.leaseMs}ms)`));
            }
            this._armLease();
        }, Math.max(this._leaseDeadline - Date.now(), 1)));
    }

    _startPing() {
        clearInterval(this._pingTimer);
        if (!(this.heartbeatMs > 0)) return;
        this._pingTimer = unref(setInterval(() => {
            const sentAt = Date.now();
            this.request(FRAME.PING, { seq: ++this._seq, sentAt }, undefined, { timeoutMs: this.leaseMs || this.ackTimeoutMs })
                .then(() => {                    // 來回時間只量不停線:量不到也不影響活性(活性由租約判定)
                    this.rttMs = Date.now() - sentAt;
                    this.maxRttMs = Math.max(this.maxRttMs, this.rttMs);
                })
                .catch(() => { /* 活性由租約判定 */ });
        }, this.heartbeatMs));
    }
}

export default AncpSession;
