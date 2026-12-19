// transport-session.test.js — ANCP 連線階段單測(docs/ancp.md §8.4)
// 以兩個 PassThrough 交叉接成雙工對:核心端與服務端各掛一個 AncpSession;
// 另備「手寫對端」(只會 encodeFrame / decodeFrame)獨立驗證核心端的交握、租約與壞幀處置
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { Duplex, PassThrough } from 'node:stream';

import StreamBoxFramer, { encodeFrame as encodeRawFrame } from '../src/core/box/StreamBoxFramer.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { AERR, FRAME, ProtocolError, encodeFrame, decodeFrame } from '../src/core/transport/protocol.js';
import {
    AncpSession, DEFAULT_HEARTBEAT_MS, DEFAULT_ACK_TIMEOUT_MS, HANDSHAKE_TIMEOUT_MS, MAX_PENDING, LEASE_FACTOR
} from '../src/core/transport/session.js';
import { waitFor } from './_helpers.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const rawBox = (type, con) => Buffer.concat([u32(8 + con.length), Buffer.from(type, 'ascii'), con]);
const T0 = 1700000000000;
const human = { id: 'm-1', authorId: 'alice', content: '你好', timestamp: T0, replyToId: null, origin: { platform: 'mock', channelId: 'ch1' } };
const bot = { id: 'm-2', authorId: 'bot', content: '嗨', timestamp: T0 + 1000, replyToId: 'm-1', origin: null, authorEndpoint: 'transport:echo/main' };
const dlvr = correlationId => ({ correlationId, endpointId: 'main', channelId: 'ch1', topicId: 't1' });
const isCode = code => e => e instanceof ProtocolError && e.code === code;

// 交叉雙工對:a 寫入的位元組由 b 讀到,反之亦然
function makePair(kernelOpts = {}, serviceOpts = {}) {
    const up = new PassThrough(), down = new PassThrough();
    // 心跳與回執期限預設都調短:失敗的測試快速轉紅,不必等規格的預設值(10 秒 / 30 秒)
    const k = new AncpSession({ stream: Duplex.from({ writable: up, readable: down }), heartbeatMs: 0, layout: 2, ackTimeoutMs: 1000, ...kernelOpts });
    const s = new AncpSession({
        stream: Duplex.from({ writable: down, readable: up }),
        role: 'service', serviceId: 'echo', instanceId: 'svc-1', heartbeatMs: 0, layout: 2, ackTimeoutMs: 1000, ...serviceOpts
    });
    const frames = [];                                    // 服務端收到、交給呼叫端的幀
    s.on('frame', f => frames.push(f));
    return { k, s, frames, up, down };
}

// 兩端交握完成(核心端預設先送 HELO)
async function connect(kernelOpts = {}, serviceOpts = {}, { kernelInitiate = true } = {}) {
    const link = makePair(kernelOpts, serviceOpts);
    await Promise.all([link.k.open({ initiate: kernelInitiate }), link.s.open({ initiate: !kernelInitiate })]);
    return link;
}

// 手寫對端:不經過 AncpSession,直接在位元組流上說話
function manualPeer() {
    const up = new PassThrough(), down = new PassThrough();
    const stream = Duplex.from({ writable: up, readable: down });      // 核心端那一側的串流
    const inbox = [];                                                   // 對端收到的幀
    const framer = new StreamBoxFramer();
    up.on('data', chunk => { for (const raw of framer.push(chunk)) inbox.push(decodeFrame(raw)); });
    return {
        stream, inbox,
        send: (type, json, data) => down.write(encodeFrame(type, json, data)),
        raw: bytes => down.write(bytes),
        end: () => down.end()
    };
}

// 手控串流:可讀側由測試餵入(可在同一輪結束),可寫側收集到陣列
class ManualDuplex extends Duplex {
    constructor() { super(); this.written = []; this.finished = false; }
    _write(chunk, encoding, cb) { this.written.push(Buffer.from(chunk)); cb(); }
    _read() {}
    _final(cb) { this.finished = true; cb(); }
}
const decodeAll = buffers => {
    const framer = new StreamBoxFramer();
    return buffers.flatMap(buf => framer.push(buf)).map(decodeFrame);
};
const kernelHelo = { role: 'kernel', serviceId: 'kernel', ancp: '1.x', instanceId: 'k-1', heartbeatMs: 0 };

// 閘門雙工流:關著時 write 的資料先扣住,release() 才交給底層(模擬緩慢的消費者)
class GatedDuplex extends Duplex {
    constructor() { super({ highWaterMark: 1024 }); this.held = []; this.sent = []; }
    _write(chunk, encoding, cb) { this.held.push({ chunk: Buffer.from(chunk), cb }); }
    _read() {}
    release() {
        for (let i = 0, n = this.held.length; i < n; i++) {
            const h = this.held.shift();
            this.sent.push(h.chunk);
            h.cb();
        }
    }
}

// ── 交握 ──────────────────────────────────────────────────
test('交握(核心端先送 HELO):兩端都拿到對端的 HELO,連線就緒', async () => {
    const { k, s } = makePair();
    assert.equal(k.ready, false);
    const [kp, sp] = await Promise.all([k.open(), s.open({ initiate: false })]);
    assert.deepEqual(kp, { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'svc-1', heartbeatMs: 0, layout: 2 });
    assert.deepEqual(sp, { role: 'kernel', serviceId: 'kernel', ancp: '1.x', instanceId: k.instanceId, heartbeatMs: 0, layout: 2 });
    assert.ok(sp.instanceId.length > 0);
    assert.equal(k.peer.serviceId, 'echo');
    assert.equal(k.ready, true);
    assert.equal(s.ready, true);
    assert.equal(k.closed || s.closed, false);
    // 重複呼叫 open() 回傳同一個結果
    assert.equal(await k.open(), kp);
});

test('交握(對端先送 HELO):角色對調後行為相同', async () => {
    const { k, s } = await connect({}, {}, { kernelInitiate: false });
    assert.equal(k.peer.role, 'service');
    assert.equal(s.peer.role, 'kernel');
    assert.equal(k.ready && s.ready, true);
});

test('預設值即規格登記值:心跳 10 秒、回執期限 30 秒、在途上限 256、租約 3 倍', () => {
    assert.equal(DEFAULT_HEARTBEAT_MS, 10000);
    assert.equal(DEFAULT_ACK_TIMEOUT_MS, 30000);
    assert.equal(HANDSHAKE_TIMEOUT_MS, 10000);
    assert.equal(MAX_PENDING, 256);
    assert.equal(LEASE_FACTOR, 3);
    const bare = new AncpSession({ stream: new PassThrough() });      // 只給 stream:其餘全用預設值
    assert.equal(bare.heartbeatMs, 10000);
    assert.equal(bare.ackTimeoutMs, 30000);
    assert.equal(bare.maxPending, 256);
    assert.equal(bare.role, 'kernel');
});

test('ANCP 主版本不符:核心端以 INCOMPAT 拒絕,對端收到 SHUT 後連線關閉', async () => {
    const { k, s } = makePair({}, { ancp: '2.0' });
    const kc = [], sc = [];
    k.on('close', e => kc.push(e));
    s.on('close', e => sc.push(e));
    const ko = k.open();
    s.open({ initiate: false }).catch(() => {});
    await assert.rejects(ko, e => isCode(AERR.INCOMPAT)(e) && e.message.includes('2.0'));
    assert.equal(k.closed, true);
    await waitFor(() => sc.length === 1);
    assert.deepEqual(sc[0], { reason: AERR.INCOMPAT, error: null, remote: true });
    assert.deepEqual(kc, [{ reason: AERR.INCOMPAT, error: kc[0].error, remote: false }]);
    assert.equal(kc[0].error.code, AERR.INCOMPAT);
});

test('服務端也會拒絕版本不符的核心端(雙向對稱)', async () => {
    const { k, s } = makePair({ ancp: '0.9' });
    const kc = [];
    k.on('close', e => kc.push(e));
    k.open().catch(() => {});
    await assert.rejects(s.open({ initiate: false }), isCode(AERR.INCOMPAT));
    await waitFor(() => kc.length === 1);
    assert.deepEqual(kc[0], { reason: AERR.INCOMPAT, error: null, remote: true });
});

test('token:相符才放行;不符、未帶、只差一個字元都是 UNAUTHORIZED', async () => {
    const ok = await connect({ token: 's3cret' }, { token: 's3cret' });
    assert.equal(ok.k.peer.token, 's3cret');

    for (const service of [{ token: 'secreT' }, { token: 's3cret2' }, {}]) {
        const { k, s } = makePair({ token: 's3cret' }, service);
        const sc = [];
        s.on('close', e => sc.push(e));
        const ko = k.open();
        s.open({ initiate: false }).catch(() => {});
        await assert.rejects(ko, isCode(AERR.UNAUTHORIZED));
        await waitFor(() => sc.length === 1);
        assert.equal(sc[0].reason, AERR.UNAUTHORIZED);
        assert.equal(sc[0].remote, true);
    }
});

test('受信任的傳輸(未設 token):對端帶不帶 token 都放行', async () => {
    const a = await connect({}, {});
    assert.equal(a.k.peer.token, undefined);
    const b = await connect({}, { token: 'whatever' });
    assert.equal(b.k.peer.token, 'whatever');
});

test('版本先於 token 驗證:版本不符時,token 正確或不正確都是 INCOMPAT', async () => {
    for (const token of ['s3cret', 'wrong', undefined]) {
        const { k, s } = makePair({ token: 's3cret' }, { ancp: '3.x', ...(token === undefined ? {} : { token }) });
        const ko = k.open();
        s.open({ initiate: false }).catch(() => {});
        await assert.rejects(ko, isCode(AERR.INCOMPAT));
    }
});

test('交握逾時:期限內沒收到 HELO → TIMEOUT,連線關閉', async () => {
    const peer = manualPeer();
    const k = new AncpSession({ stream: peer.stream, heartbeatMs: 0 });
    const kc = [];
    k.on('close', e => kc.push(e));
    await assert.rejects(k.open({ timeoutMs: 40 }), isCode(AERR.TIMEOUT));
    assert.equal(k.closed, true);
    assert.deepEqual(kc.map(c => [c.reason, c.error.code]), [[AERR.TIMEOUT, AERR.TIMEOUT]]);
    await waitFor(() => peer.inbox.length === 1);
    assert.equal(peer.inbox[0].type, FRAME.HELO);          // 本端的 HELO 已送出
    await waitFor(() => k.stream.writableEnded);           // 串流已結束
    await assert.rejects(k.request(FRAME.PING, { seq: 1, sentAt: T0 }), isCode(AERR.INTERNAL));
});

test('stream 不合格即拒(建構期)', () => {
    assert.throws(() => new AncpSession(), TypeError);
    assert.throws(() => new AncpSession({ stream: {} }), TypeError);
    assert.throws(() => new AncpSession({ stream: new PassThrough(), role: 'broker' }), TypeError);
    assert.throws(() => new AncpSession({ stream: new PassThrough(), heartbeatMs: -1 }), RangeError);
    assert.throws(() => new AncpSession({ stream: new PassThrough(), ackTimeoutMs: Infinity }), RangeError);
    assert.throws(() => new AncpSession({ stream: new PassThrough(), maxPending: 0 }), RangeError);
});

// ── 請求配對 ──────────────────────────────────────────────
test('DLVR → ACKN:服務端以 frame 事件收到派發,ack() 使請求以回應幀解析', async () => {
    const { k, s, frames } = await connect();
    const p = k.request(FRAME.DLVR, dlvr('c-1'), { entries: [human, bot] });
    await waitFor(() => frames.length === 1);
    assert.equal(frames[0].type, FRAME.DLVR);
    assert.equal(frames[0].json.correlationId, 'c-1');
    assert.deepEqual(frames[0].entries, [human, bot]);
    await s.ack('c-1');
    const reply = await p;
    assert.deepEqual({ type: reply.type, json: reply.json, entries: reply.entries }, { type: FRAME.ACKN, json: { correlationId: 'c-1' }, entries: [] });
});

test('ACKN 帶 error:請求以對端的錯誤碼拒絕,訊息保留 code 與說明', async () => {
    const { k, s, frames } = await connect();
    const p = k.request(FRAME.DLVR, dlvr('c-1'), { entries: [human] });
    await waitFor(() => frames.length === 1);
    await s.nack('c-1', AERR.NO_ENDPOINT, '端點已註銷');
    await assert.rejects(p, e => isCode(AERR.NO_ENDPOINT)(e) && e.message.includes('NO_ENDPOINT') && e.message.includes('端點已註銷'));
    // 沒有說明文字的錯誤
    const p2 = k.request(FRAME.DLVR, dlvr('c-2'), { entries: [human] });
    await waitFor(() => frames.length === 2);
    await s.nack('c-2', AERR.INTERNAL);
    await assert.rejects(p2, isCode(AERR.INTERNAL));
});

test('期限:期限內沒有 ACKN → TIMEOUT;之後才到的回應被略過,連線不受影響', async () => {
    const { k, s, frames } = await connect({ ackTimeoutMs: 40 });
    const started = Date.now();
    await assert.rejects(k.request(FRAME.DLVR, dlvr('c-1'), { entries: [human] }), e => {
        assert.ok(Date.now() - started >= 35);
        return isCode(AERR.TIMEOUT)(e) && e.message.includes('ACKN');
    });
    assert.equal(k.closed, false);
    await waitFor(() => frames.length === 1);
    await s.ack('c-1');                                   // 遲到的回應
    await s.ack('不存在的-correlationId');
    await sleep(30);
    assert.equal(k.closed, false);
    // 個別請求可覆寫期限
    const pong = await k.request(FRAME.PING, { seq: 1, sentAt: T0 }, undefined, { timeoutMs: 2000 });
    assert.equal(pong.json.seq, 1);
});

test('亂序回應:各自的請求解析為各自的回應', async () => {
    const { k, s, frames } = await connect();
    const p1 = k.request(FRAME.DLVR, dlvr('c-1'), { entries: [human] });
    const p2 = k.request(FRAME.DLVR, dlvr('c-2'), { entries: [bot] });
    const p3 = k.request(FRAME.PING, { seq: 1, sentAt: T0 });      // 由對端自動回應,與手動回執交錯
    await waitFor(() => frames.length === 2);
    await s.ack('c-2');
    await s.ack('c-1');
    assert.equal((await p3).type, FRAME.PONG);
    assert.equal((await p2).json.correlationId, 'c-2');
    assert.equal((await p1).json.correlationId, 'c-1');
});

test('背壓:在途請求額度滿了立即拒絕,額度釋出後恢復', async () => {
    const { k, s, frames } = await connect({ maxPending: 2 });
    const p1 = k.request(FRAME.DLVR, dlvr('c-1'), { entries: [human] });
    const p2 = k.request(FRAME.DLVR, dlvr('c-2'), { entries: [human] });
    await assert.rejects(k.request(FRAME.DLVR, dlvr('c-3'), { entries: [human] }), e => isCode(AERR.INTERNAL)(e) && e.message.includes('背壓'));
    await waitFor(() => frames.length === 2);              // 被拒的 c-3 沒有上線
    await s.ack('c-1');
    await p1;
    const p4 = k.request(FRAME.DLVR, dlvr('c-4'), { entries: [human] });
    await waitFor(() => frames.length === 3);
    assert.deepEqual(frames.map(f => f.json.correlationId), ['c-1', 'c-2', 'c-4']);
    await s.ack('c-2');
    await s.ack('c-4');
    await Promise.all([p2, p4]);
});

test('本地不合格的請求在登記前就被拒:不佔額度、不上線', async () => {
    const { k, s, frames } = await connect({ maxPending: 1 });
    await assert.rejects(k.request(FRAME.DLVR, { correlationId: 'c-1' }, { entries: [human] }), isCode(AERR.BAD_FRAME));   // 缺欄位
    await assert.rejects(k.request(FRAME.PING, { seq: 'x', sentAt: T0 }), isCode(AERR.BAD_FRAME));
    const p = k.request(FRAME.DLVR, dlvr('c-2'), { entries: [human] });        // 額度仍是完整的
    await waitFor(() => frames.length === 1);
    assert.equal(frames[0].json.correlationId, 'c-2');
    await s.ack('c-2');
    await p;
});

test('沒有配對回應幀的型別不能以 request 送出', async () => {
    const { k } = await connect();
    await assert.rejects(k.request(FRAME.REGP, { endpointId: 'main' }), TypeError);
});

test('回應配對:以 seq / correlationId 對上才解析;未知、重複、型別不符的回應一律略過', async () => {
    // 查詢處理器永不回應:QRES 只可能來自下面手動送出的幀
    const { k, s } = await connect({}, { onQuery: () => new Promise(() => {}) });
    await s.notify(FRAME.PONG, { seq: 8, sentAt: T0 });                      // 沒有在途的 seq 8
    await s.notify(FRAME.ACKN, { correlationId: 'Nobody' });
    const ping = k.request(FRAME.PING, { seq: 9, sentAt: T0 });
    assert.equal((await ping).json.seq, 9);
    await s.notify(FRAME.PONG, { seq: 9, sentAt: T0 });                      // 重複的回應
    // ACKN 不能解析 QURY:回應幀的型別必須與請求配對
    const q = k.request(FRAME.QURY, { correlationId: 'q', op: 'listTopics', channelId: 'ch1' }, undefined, { timeoutMs: 40 });
    await s.notify(FRAME.ACKN, { correlationId: 'q' });
    await assert.rejects(q, isCode(AERR.TIMEOUT));
    assert.equal(k.closed, false);
    assert.equal(k._pending.size, 0);
});

test('交握進行中關閉:open() 立即以拒絕結案,不留懸浮的等待', async () => {
    const { k, s } = makePair();
    const ko = k.open();                                   // 還停在「送出 HELO」那一步
    s.open({ initiate: false }).catch(() => { /* 一併結束 */ });
    await k.close('DONE');
    await assert.rejects(ko, isCode(AERR.INTERNAL));
    assert.equal(k._heloWaiters.length, 0);
    assert.equal(k._pending.size, 0);
});

test('最後一批幀與 EOF 同時抵達:同一批輸入觸發的回應先寫出,連線才結束', async () => {
    const stream = new ManualDuplex();
    const s = new AncpSession({
        stream, role: 'service', serviceId: 'echo', heartbeatMs: 0, layout: 2,
        onQuery: async () => ({ json: { topics: [{ topicId: 't1' }] } })       // 非同步處理器:QRES 排在微任務
    });
    const closes = [];
    s.on('close', e => closes.push(e));
    const opened = s.open({ initiate: false });

    // 同一輪:核心端的 HELO、PING、QURY 一起進來,緊接著 EOF(stdio 管線裡常見的樣子)
    stream.push(encodeFrame(FRAME.HELO, kernelHelo));
    stream.push(encodeFrame(FRAME.PING, { seq: 1, sentAt: T0 }));
    stream.push(encodeFrame(FRAME.QURY, { correlationId: 'q-1', op: 'listTopics', channelId: 'c1' }));
    stream.push(null);

    assert.equal((await opened).role, 'kernel');
    await waitFor(() => closes.length === 1);
    // 三個回應都寫出了,而且本端的 HELO 在最前面:對 PING 的回應不搶在 HELO 之前上線
    assert.deepEqual(decodeAll(stream.written).map(f => f.type), ['HELO', 'PONG', 'QRES'], '三個回應都寫出了');
    assert.deepEqual(decodeAll(stream.written)[2].json, { correlationId: 'q-1', topics: [{ topicId: 't1' }] });
    assert.deepEqual([closes[0].reason, stream.finished], ['CLOSED', true]);
});

test('交握完成前的送出:request / notify 在本地拒絕、線上不出幀;close() 不送 SHUT(線上還沒有 HELO)', async () => {
    const peer = manualPeer();
    const k = new AncpSession({ stream: peer.stream, heartbeatMs: 0, layout: 2, ackTimeoutMs: 200 });   // 期限調短:把關失效時快速轉紅
    await assert.rejects(k.request(FRAME.DLVR, dlvr('c-1'), { entries: [human] }), e => isCode(AERR.INTERNAL)(e) && /交握完成前/.test(e.message));
    await assert.rejects(k.notify(FRAME.REGP, { endpointId: 'main' }), e => isCode(AERR.INTERNAL)(e) && /交握完成前/.test(e.message));
    await assert.rejects(k.request(FRAME.PING, { seq: 1, sentAt: T0 }), e => isCode(AERR.INTERNAL)(e) && /交握完成前/.test(e.message));
    await k.close('DONE');                                 // 交握沒完成就關閉:直接收線
    assert.deepEqual(peer.inbox, [], '交握完成前:線上不出任何幀');
    assert.equal(k.closed, true);

    // 服務端(對端先送 HELO)同樣:本端的 HELO 回覆之前不得送出
    const service = manualPeer();
    const s = new AncpSession({ stream: service.stream, role: 'service', serviceId: 'echo', heartbeatMs: 0 });
    await assert.rejects(s.notify(FRAME.REGP, { endpointId: 'main' }), e => isCode(AERR.INTERNAL)(e) && /交握完成前/.test(e.message));
    await s.close('DONE');
    assert.deepEqual(service.inbox, []);
});

test('對端把 HELO 與 PING 放在同一批送來:核心端先完成交握再回 PONG(回應不遺失、順序在 HELO 之後)', async () => {
    const stream = new ManualDuplex();
    const k = new AncpSession({ stream, heartbeatMs: 0 });
    const opened = k.open();                                  // 核心端先送 HELO
    stream.push(encodeFrame(FRAME.HELO, { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'svc-1', heartbeatMs: 0 }));
    stream.push(encodeFrame(FRAME.PING, { seq: 7, sentAt: T0 }));
    assert.equal((await opened).serviceId, 'echo');
    await waitFor(() => decodeAll(stream.written).some(f => f.type === FRAME.PONG));
    assert.deepEqual(decodeAll(stream.written).map(f => f.type), ['HELO', 'PONG']);
    assert.deepEqual(k._early, [], '交握完成後搶先抵達的幀已全部處理');
});

test('交握完成前收到 HELO 以外的已定義幀 → BAD_FRAME;未定義的幀型別照舊略過', async () => {
    const peer = manualPeer();
    const k = new AncpSession({ stream: peer.stream, heartbeatMs: 0 });
    const kc = [];
    k.on('close', e => kc.push(e));
    peer.raw(encodeRawFrame('ZZZZ', Buffer.from('未定義的內容')));
    await sleep(20);
    assert.equal(k.closed, false, '未定義的幀型別在交握前一樣略過');
    peer.send(FRAME.PING, { seq: 1, sentAt: T0 });
    await waitFor(() => kc.length === 1);
    assert.deepEqual([kc[0].reason, kc[0].error.code], ['BAD_FRAME', 'BAD_FRAME']);
    assert.match(kc[0].error.message, /HELO 以外/);
    await waitFor(() => peer.inbox.some(f => f.type === FRAME.SHUT));
    // 對端的第一個幀是 HELO 時,其餘的幀照常
    const peer2 = manualPeer();
    const k2 = new AncpSession({ stream: peer2.stream, heartbeatMs: 0 });
    const ko = k2.open();
    peer2.send(FRAME.HELO, { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'x', heartbeatMs: 0 });
    await ko;
    peer2.send(FRAME.REGP, { endpointId: 'main' });
    assert.equal(k2.closed, false);
});

// ── 斷線與關閉 ────────────────────────────────────────────
test('串流結束(沒有 SHUT):在途請求以 TIMEOUT 結案,之後的送出立即拒絕', async () => {
    const { k, s, frames, down } = await connect();
    const kc = [];
    k.on('close', e => kc.push(e));
    const p1 = k.request(FRAME.DLVR, dlvr('c-1'), { entries: [human] });
    const p2 = k.request(FRAME.DLVR, dlvr('c-2'), { entries: [human] });
    await waitFor(() => frames.length === 2);
    down.end();                                           // 對端串流結束
    await assert.rejects(p1, e => isCode(AERR.TIMEOUT)(e) && e.message.includes('CLOSED'));
    await assert.rejects(p2, isCode(AERR.TIMEOUT));
    await waitFor(() => kc.length === 1);
    assert.deepEqual(kc[0], { reason: 'CLOSED', error: null, remote: false });
    assert.deepEqual([k.closed, k.ready], [true, false]);
    assert.equal(k._pending.size, 0);
    await assert.rejects(k.request(FRAME.DLVR, dlvr('c-3'), { entries: [human] }), isCode(AERR.INTERNAL));
    await assert.rejects(k.notify(FRAME.UNRG, { endpointId: 'main' }), isCode(AERR.INTERNAL));
    await waitFor(() => s.closed);
    assert.equal(s.closed, true);
});

test('串流錯誤:以 ERROR 結案並帶出原因', async () => {
    const { k, s, frames } = await connect();
    const kc = [];
    k.on('close', e => kc.push(e));
    const p = k.request(FRAME.DLVR, dlvr('c-1'), { entries: [human] });
    await waitFor(() => frames.length === 1);
    k.stream.emit('error', new Error('pipe 斷了'));
    await assert.rejects(p, e => isCode(AERR.INTERNAL)(e) && e.message.includes('pipe 斷了'));
    assert.deepEqual(kc, [{ reason: 'ERROR', error: kc[0].error, remote: false }]);
    assert.equal(kc[0].error.message, '串流錯誤:pipe 斷了');
});

test('對端送 SHUT:以對端的理由關閉,在途請求結案', async () => {
    const { k, s, frames } = await connect();
    const kc = [];
    k.on('close', e => kc.push(e));
    const p = k.request(FRAME.DLVR, dlvr('c-1'), { entries: [human] });
    await waitFor(() => frames.length === 1);
    await s.close('RESTARTING');
    assert.equal(s.closed, true);
    await assert.rejects(p, isCode(AERR.TIMEOUT));
    await waitFor(() => kc.length === 1);
    assert.deepEqual(kc[0], { reason: 'RESTARTING', error: null, remote: true });
    await s.close('再關一次');                             // 冪等
});

test('close():送 SHUT、結束串流;空理由以 DONE 送出', async () => {
    const peer = manualPeer();
    const s = new AncpSession({ stream: peer.stream, role: 'service', serviceId: 'echo', heartbeatMs: 0 });
    const sc = [];
    s.on('close', e => sc.push(e));
    peer.send(FRAME.HELO, kernelHelo);                      // 對端先送 HELO:交握完成之後才有 SHUT 可送
    await s.open({ initiate: false });
    await s.close();
    assert.deepEqual(sc, [{ reason: 'DONE', error: null, remote: false }]);
    await waitFor(() => peer.inbox.length === 2);
    assert.deepEqual(peer.inbox.map(f => f.type), [FRAME.HELO, FRAME.SHUT]);   // 本端的 HELO 在前,SHUT 在後
    // 手工對端的 HELO 沒有宣告版次 = 舊對端 → 對它寫版次 1
    assert.deepEqual(peer.inbox[1], { type: FRAME.SHUT, json: { reason: 'DONE' }, entries: [], topics: [], layout: 1 });
    await s.close('x'.repeat(300));                         // 已關閉:冪等,不再送出
    assert.equal(peer.inbox.length, 2);
    await assert.rejects(s.notify(FRAME.ACKN, { correlationId: 'c' }), isCode(AERR.INTERNAL));
});

// ── 壞幀與略過規則 ────────────────────────────────────────
test('壞幀:以 BAD_FRAME 關閉,並先告知對端', async () => {
    const over = (() => {                                   // JSON 子箱宣告到幀的結尾之外
        const frame = Buffer.from(encodeFrame(FRAME.UNRG, { endpointId: 'main' }));
        frame.writeUInt32BE(frame.length, 8);
        return frame;
    })();
    const cases = [
        ['非法 4CC', Buffer.concat([u32(8), Buffer.from([0, 0, 0, 0])])],
        ['超限的幀表頭', (() => {
            const head = Buffer.alloc(16);
            head.writeUInt32BE(1, 0);
            head.write('PING', 4, 'ascii');
            head.writeBigUInt64BE(2n ** 40n, 8);
            return head;
        })()],
        ['欄位型別不符', encodeRawFrame(FRAME.REGP, rawBox('JSON', Buffer.from('{"endpointId":1}')))],
        ['子箱越界', over],
        ['子箱截斷', encodeRawFrame(FRAME.UNRG, rawBox('JSON', Buffer.from('{}')).subarray(0, 10))],
        ['JSON 非法', encodeRawFrame(FRAME.UNRG, rawBox('JSON', Buffer.from('{oops')))]
    ];
    for (const [label, bytes] of cases) {
        const peer = manualPeer();
        const k = new AncpSession({ stream: peer.stream, heartbeatMs: 0 });
        const kc = [];
        k.on('close', e => kc.push(e));
        const ko = k.open();
        peer.send(FRAME.HELO, { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'x', heartbeatMs: 0 });
        await ko;
        peer.raw(bytes);
        await waitFor(() => kc.length === 1);
        assert.deepEqual([kc[0].reason, kc[0].error.code, kc[0].remote], [AERR.BAD_FRAME, AERR.BAD_FRAME, false], label);
        assert.equal(k.closed, true, label);
        await waitFor(() => peer.inbox.some(f => f.type === FRAME.SHUT));
        assert.deepEqual(peer.inbox.find(f => f.type === FRAME.SHUT).json, { reason: AERR.BAD_FRAME }, label);
        await waitFor(() => k.stream.writableEnded);        // 串流已結束
    }
});

test('未定義的幀型別整幀略過,而且算「線上還有動靜」', async () => {
    const peer = manualPeer();
    const k = new AncpSession({ stream: peer.stream, heartbeatMs: 0 });
    const kc = [];
    k.on('close', e => kc.push(e));
    const ko = k.open();
    peer.send(FRAME.HELO, { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'x', heartbeatMs: 20 });
    await ko;
    assert.equal(k.leaseMs, 60);
    // 每 30ms 一個未定義的幀,持續 200ms:遠超過 60ms 的租約,但連線保持存活
    // (IMPX 已於 4.8 定義 → 改以 ZZZZ 與尚未定義的 QQQ 代替)
    for (let i = 0; i < 7; i++) {
        peer.raw(encodeRawFrame(i % 2 ? 'QQQQ' : 'ZZZZ', Buffer.from('未定義的內容')));
        await sleep(30);
        assert.equal(k.closed, false, `第 ${i} 個未定義幀之後`);
    }
    // 沉默之後租約才到期
    await waitFor(() => kc.length === 1, 2000);
    assert.equal(kc[0].reason, AERR.TIMEOUT);
});

test('重複的 HELO 以第一次為準', async () => {
    const peer = manualPeer();
    const k = new AncpSession({ stream: peer.stream, heartbeatMs: 0 });
    const ko = k.open();
    peer.send(FRAME.HELO, { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'first', heartbeatMs: 0 });
    peer.send(FRAME.HELO, { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'second', heartbeatMs: 0 });
    assert.equal((await ko).instanceId, 'first');
    assert.equal(k.closed, false);
});

// ── 心跳與租約 ────────────────────────────────────────────
test('心跳:核心端每 heartbeatMs 送 PING,對端自動回 PONG,連線持續存活', async () => {
    const { k, s } = makePair({ heartbeatMs: 15 }, {});
    const pongs = [];
    const answer = s.notify.bind(s);
    s.notify = (type, json, data) => { if (type === FRAME.PONG) pongs.push(json.seq); return answer(type, json, data); };
    await Promise.all([k.open(), s.open({ initiate: false })]);
    // 持續的心跳橫跨多個租約期間(45ms):收滿 6 個 PONG 之後連線仍然存活
    await waitFor(() => pongs.length >= 6, 5000);
    assert.deepEqual(pongs, [...new Set(pongs)].sort((a, b) => a - b));     // seq 嚴格遞增
    assert.equal(k.closed || s.closed, false);
    assert.equal(k.leaseMs, 45);
    assert.equal(s.leaseMs, 45);                           // 服務端不發心跳,租約取對端宣告的間隔
    // 來回時間只量不停線:發心跳的一端記下最近一次與最大的來回時間;不發心跳的一端量不到
    await waitFor(() => k.rttMs !== null, 2000);
    assert.ok(k.rttMs >= 0 && k.maxRttMs >= k.rttMs, `rtt=${k.rttMs} max=${k.maxRttMs}`);
    assert.equal(s.rttMs, null);
});

test('心跳關閉(heartbeatMs = 0):不送 PING、不設租約', async () => {
    const { k, s, frames } = await connect();
    assert.equal(k.leaseMs, 0);
    await sleep(80);
    assert.deepEqual(frames, []);
    assert.equal(k.closed || s.closed, false);
});

test('對端不再回應:租約到期(3 × heartbeatMs 沒收到任何幀)→ TIMEOUT', async () => {
    const { k, s } = makePair({ heartbeatMs: 15 }, {});
    await Promise.all([k.open(), s.open({ initiate: false })]);
    await sleep(60);                                      // 先確認穩定心跳下是存活的
    assert.equal(k.closed, false);
    s.notify = async () => {};                            // 對端從此沉默
    const kc = [];
    k.on('close', e => kc.push(e));
    // 沉默開始時,距離最後一次收到幀已經過的時間:租約是從那一刻起算的,
    // 計時器的粒度(Windows 約 15ms)會讓「最後的 PONG 落在多久之前」因地而異
    const idleBefore = Date.now() - k._lastRx;
    const started = Date.now();
    await waitFor(() => kc.length === 1, 2000);
    assert.equal(kc[0].reason, AERR.TIMEOUT);
    assert.equal(kc[0].error.code, AERR.TIMEOUT);
    const elapsed = Date.now() - started;
    assert.ok(elapsed + idleBefore >= 40, `租約到期不可早於租約時長:最後收到幀之後 ${elapsed + idleBefore}ms 就到期(租約 ${k.leaseMs}ms)`);
    assert.ok(elapsed < HANDSHAKE_TIMEOUT_MS / 4, `租約應在數個租約期間內到期(實際 ${elapsed}ms)`);
});

test('服務端的租約:核心端宣告心跳後沉默 → 服務端自行判定斷線', async () => {
    const up = new PassThrough(), down = new PassThrough();
    up.resume();
    const s = new AncpSession({ stream: Duplex.from({ writable: up, readable: down }), role: 'service', serviceId: 'echo', heartbeatMs: 0 });
    const sc = [];
    s.on('close', e => sc.push(e));
    // 手寫的核心端:只送 HELO(宣告 heartbeatMs 15),之後沉默
    down.write(encodeFrame(FRAME.HELO, { role: 'kernel', serviceId: 'kernel', ancp: '1.x', instanceId: 'k', heartbeatMs: 15 }));
    assert.equal((await s.open({ initiate: false })).heartbeatMs, 15);
    assert.equal(s.leaseMs, 45);
    await waitFor(() => sc.length === 1, 2000);
    assert.deepEqual(sc[0], { reason: AERR.TIMEOUT, error: sc[0].error, remote: false });
    assert.equal(sc[0].error.code, AERR.TIMEOUT);
});

test('單次 PING 沒等到 PONG 不算斷線:其他幀仍在流就還活著', async () => {
    const up = new PassThrough(), down = new PassThrough();
    up.resume();
    const k = new AncpSession({ stream: Duplex.from({ writable: up, readable: down }), heartbeatMs: 25, ackTimeoutMs: 25 });
    const kc = [];
    k.on('close', e => kc.push(e));
    const ko = k.open();
    down.write(encodeFrame(FRAME.HELO, { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'x', heartbeatMs: 0 }));
    await ko;
    assert.equal(k.leaseMs, 75);
    // 手寫的對端不回 PONG,但每 15ms 送一個別的幀(累計 240ms,橫跨多個租約期間)
    for (let i = 0; i < 16; i++) {
        down.write(encodeFrame(FRAME.UNRG, { endpointId: `e${i}` }));
        await sleep(15);
    }
    assert.equal(kc.length, 0);
    assert.equal(k.closed, false);
    // 連 PING 都送不出去之後,租約才到期
    await k.close('DONE');
});

// ── 自動應答 ──────────────────────────────────────────────
test('PING → PONG 雙向自動回應', async () => {
    const { k, s } = await connect();
    const before = Date.now();
    const pong = await k.request(FRAME.PING, { seq: 7, sentAt: T0 });
    assert.equal(pong.type, FRAME.PONG);
    assert.equal(pong.json.seq, 7);
    assert.ok(pong.json.sentAt >= before);
    const pong2 = await s.request(FRAME.PING, { seq: 1, sentAt: T0 });
    assert.equal(pong2.type, FRAME.PONG);
    assert.equal(pong2.json.seq, 1);
});

test('QURY → QRES:交給查詢處理器;可帶 TOPC;處理器拋錯以 INTERNAL 回報;未登記則回「未提供」', async () => {
    const source = new TopicDemuxer({ botId: 'bot' });
    await source.route('ch1', { id: 'm-1', authorId: 'alice', content: '單獨一句' });
    const topicBytes = source.serializeTopic('ch1', source.listTopics('ch1')[0].topicId);
    const { k } = await connect({}, {
        onQuery: async json => {
            if (json.op === 'listTopics') return { json: { topics: [{ topicId: 't1', msgCount: 1 }] } };
            if (json.op === 'serializeTopic') return { json: {}, topics: [topicBytes] };
            if (json.op === 'getTopicContext') return { json: { entries: [human] } };
            throw new Error('永遠不會到這裡');
        }
    });
    const odd = await connect({}, {
        onQuery: async json => {
            if (json.channelId === 'boom') throw new Error('儲存區讀不到');
            return { json: {} };
        }
    });
    const list = await k.request(FRAME.QURY, { correlationId: 'q-1', op: 'listTopics', channelId: 'ch1' });
    assert.deepEqual(list.json, { correlationId: 'q-1', topics: [{ topicId: 't1', msgCount: 1 }] });
    assert.deepEqual(list.topics, []);

    const ser = await k.request(FRAME.QURY, { correlationId: 'q-2', op: 'serializeTopic', channelId: 'ch1', topicId: 't1' });
    assert.equal(ser.topics.length, 1);
    assert.ok(ser.topics[0].equals(topicBytes));

    const ctx = await k.request(FRAME.QURY, { correlationId: 'q-3', op: 'getTopicContext', channelId: 'ch1', topicId: 't1', limit: 5 });
    assert.deepEqual(ctx.json, { correlationId: 'q-3', entries: [human] });

    await assert.rejects(odd.k.request(FRAME.QURY, { correlationId: 'q-4', op: 'listTopics', channelId: 'boom' }),
        e => isCode(AERR.INTERNAL)(e) && e.message.includes('儲存區讀不到'));

    const plain = await connect();
    await assert.rejects(plain.k.request(FRAME.QURY, { correlationId: 'q-5', op: 'listTopics', channelId: 'ch1' }),
        e => isCode(AERR.INTERNAL)(e) && e.message.includes('未提供查詢'));
});

test('處理器回傳不合格的形狀:改以 INTERNAL 回報,而不是讓對端等到期限', async () => {
    const { k } = await connect({}, { onQuery: async () => ({ json: {}, topics: ['不是 TOPC'] }) });
    await assert.rejects(k.request(FRAME.QURY, { correlationId: 'q-1', op: 'serializeTopic', channelId: 'ch1', topicId: 't1' }),
        e => isCode(AERR.INTERNAL)(e) && e.message.includes('TOPC'));
    assert.equal(k.closed, false);
});

test('GATE → GDEC:交給閘門處理器;未登記則不認領(fail-open)', async () => {
    const seen = [];
    const { k } = await connect({}, { onGate: async (json, frame) => { seen.push([json.gateId, frame.entries]); return json.gateId === 'commands' ? { claimed: true, hit: { command: 'ping' } } : { claimed: false }; } });
    const yes = await k.request(FRAME.GATE, { correlationId: 'g-1', gateId: 'commands', deadlineMs: 500, replay: false }, { entries: [human] });
    assert.deepEqual(yes.json, { correlationId: 'g-1', claimed: true, hit: { command: 'ping' } });
    const no = await k.request(FRAME.GATE, { correlationId: 'g-2', gateId: 'other', deadlineMs: 500, replay: true }, { entries: [human] });
    assert.deepEqual(no.json, { correlationId: 'g-2', claimed: false });
    assert.deepEqual(seen, [['commands', [human]], ['other', [human]]]);

    const plain = await connect();
    const d = await plain.k.request(FRAME.GATE, { correlationId: 'g-3', gateId: 'commands', deadlineMs: 500, replay: false }, { entries: [human] });
    assert.deepEqual(d.json, { correlationId: 'g-3', claimed: false });
});

// ── 寫入背壓 ──────────────────────────────────────────────
test('底層串流積壓:先等 drain 再寫,位元組依序交給底層', async () => {
    const g = new GatedDuplex();
    const k = new AncpSession({ stream: g, heartbeatMs: 0 });
    const big = { authorId: 'a', content: 'x'.repeat(4096) };       // 遠高於 1024 的水位
    const apnd = n => k.notify(FRAME.APND, { endpointId: `e${n}`, channelId: 'ch1', topicId: 't1' }, { entries: [big] });
    // 先完成交握(HELO 是小幀,低於水位),再讓它離開閘門:閘門裡從此只有本測試的幀
    g.push(encodeFrame(FRAME.HELO, { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'svc-1', heartbeatMs: 0 }));
    await k.open();
    g.release();
    const base = g.sent.length;                           // 本端的 HELO
    assert.equal(base, 1);
    await apnd(1);                                        // 第一次寫入直接交給串流
    assert.equal(g.sent.length - base, 0);                // 底層還沒收到(閘門關著)
    assert.equal(k._waitingDrain, true);

    let second = false, third = false;
    const p2 = apnd(2).then(() => { second = true; });
    const p3 = apnd(3).then(() => { third = true; });
    await sleep(30);
    assert.equal(second, false);                          // 串流積壓:在等 drain
    assert.equal(g.held.length, 1);
    g.release();                                          // 底層收走第一幀 → drain:只放行下一位
    await p2;
    await sleep(10);
    assert.equal(third, false);                           // 第二幀的寫入又回傳 false:第三幀繼續等
    assert.equal(g.sent.length - base, 1);
    assert.equal(g.held.length, 1);
    assert.match(g.sent[base].toString('latin1').slice(4, 8), /APND/);
    g.release();
    await p3;
    g.release();
    assert.equal(g.sent.length - base, 3);
    for (const [i, chunk] of g.sent.slice(base).entries()) {
        const f = decodeFrame(chunk);
        assert.equal(f.json.endpointId, `e${i + 1}`);
    }
    assert.equal(k.closed, false);
});
