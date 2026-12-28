// ANCP 觀察事件編解碼器測試:注入 'up70' 套件根入口的 transport,驗證 DLVR + entry.meta 往返、
// 損壞位元組、錯誤端點與無效 shape(缺欄位、額外欄位、型別不符、拒絕非法輸入)。
import './_no-net.js';
import './_env.js';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { encodeFrame, decodeFrame, FRAME, AERR, ProtocolError } from 'up70';
import { createEventCodec, SCHEMA_VERSION } from '../extensions/agent/ancp.mjs';

const codec = createEventCodec({ encodeFrame, decodeFrame, FRAME });
const UUID_NULL = '00000000-0000-0000-0000-000000000000';

// 合法運行事件(精確物件)
function event(over = {}) {
    return {
        schema: SCHEMA_VERSION,
        id: randomUUID(),
        agentId: 'agent.a-1',
        taskId: randomUUID(),
        correlationId: randomUUID(),
        causationId: null,
        type: 'task.started',
        source: 'kernel',
        at: 1000,
        step: 0,
        attempt: 1,
        deadline: 60000,
        ttl: 300000,
        ...over
    };
}

// ── 往返 ──────────────────────────────────────────

test('encode → decode 往返:事件逐欄位相同', () => {
    const e = event();
    assert.deepEqual(codec.decode(codec.encode(e)), e);
});

test('encode 輸出是 DLVR 幀:一筆 entry、meta 攜帶完整事件、固定頻道與端點', () => {
    const e = event();
    const frame = codec.encode(e);
    const out = decodeFrame(frame);
    assert.equal(out.type, FRAME.DLVR);
    assert.equal(out.entries.length, 1);
    assert.equal(out.json.channelId, 'ancp:observe');
    assert.equal(out.json.endpointId, 'audit:events');
    assert.equal(out.json.correlationId, e.correlationId);
    assert.equal(out.json.topicId, null);
    assert.equal(out.entries[0].meta.schema, SCHEMA_VERSION);
    assert.equal(out.entries[0].meta.type, 'task.started');
});

test('causationId 為 UUID 時往返保留', () => {
    const e = event({ causationId: randomUUID() });
    assert.equal(codec.decode(codec.encode(e)).causationId, e.causationId);
});

test('自訂 endpointId 進入 DLVR 幀', () => {
    const c = createEventCodec({ encodeFrame, decodeFrame, FRAME }, 'audit:team-x');
    const out = decodeFrame(c.encode(event()));
    assert.equal(out.json.endpointId, 'audit:team-x');
});

test('編碼器之間互不干擾,事件數字邊界(0 與 safe integer)往返', () => {
    const e = event({ at: 0, step: 0, attempt: 0, deadline: Number.MAX_SAFE_INTEGER, ttl: Number.MAX_SAFE_INTEGER });
    assert.deepEqual(codec.decode(codec.encode(e)), e);
});

// ── 無效 shape(encode 端)────────────────────────

test('拒絕非純物件、缺欄位、額外欄位', () => {
    assert.throws(() => codec.encode(null), /純物件/);
    assert.throws(() => codec.encode('x'), /純物件/);
    assert.throws(() => codec.encode([]), /純物件/);
    const missing = event();
    delete missing.step;
    assert.throws(() => codec.encode(missing), /缺少必填欄位/);
    const extra = { ...event(), extra: 1 };
    assert.throws(() => codec.encode(extra), /不允許的欄位/);
});

test('拒絕 schema 版本不符與非法 UUID / token / 整數', () => {
    assert.throws(() => codec.encode(event({ schema: 2 })), /schema/);
    for (const field of ['id', 'taskId', 'correlationId']) {
        assert.throws(() => codec.encode(event({ [field]: 'not-a-uuid' })), new RegExp(field));
        assert.throws(() => codec.encode(event({ [field]: UUID_NULL.replace(/0/g, 'g') })), new RegExp(field));
    }
    assert.throws(() => codec.encode(event({ causationId: 1 })), /causationId/);
    for (const field of ['agentId', 'type', 'source']) {
        assert.throws(() => codec.encode(event({ [field]: '-bad' })), new RegExp(field));
        assert.throws(() => codec.encode(event({ [field]: 'a'.repeat(65) })), new RegExp(field));
        assert.throws(() => codec.encode(event({ [field]: '含空白' })), new RegExp(field));
    }
    for (const field of ['at', 'step', 'attempt', 'deadline', 'ttl']) {
        assert.throws(() => codec.encode(event({ [field]: -1 })), new RegExp(field));
        assert.throws(() => codec.encode(event({ [field]: 1.5 })), new RegExp(field));
        assert.throws(() => codec.encode(event({ [field]: Number.MAX_SAFE_INTEGER + 1 })), new RegExp(field));
        assert.throws(() => codec.encode(event({ [field]: '1' })), new RegExp(field));
    }
});

test('decode 端對 tamper 後的無效 meta 一律拒絕', () => {
    const e = event();
    const tampered = (over) => {
        // 重編一幀,把 meta 換成不合格內容(經 encodeFrame 的 DLVR 必填欄位檢查)
        return encodeFrame(FRAME.DLVR, {
            correlationId: e.correlationId, endpointId: 'audit:events',
            channelId: 'ancp:observe', topicId: null
        }, { entries: [{ id: e.id, authorId: e.agentId, content: '', timestamp: e.at, meta: over }] });
    };
    assert.throws(() => codec.decode(tampered({ ...e, schema: 99 })), /schema/);
    assert.throws(() => codec.decode(tampered({ ...e, extra: true })), /不允許的欄位/);
    const noMeta = { ...e };
    delete noMeta.id;
    assert.throws(() => codec.decode(tampered(noMeta)), /缺少必填欄位/);
    assert.throws(() => codec.decode(tampered(null)), /純物件/);
});

// ── 外層與內層一致性(decode 端)──────────────────

// 以任意 DLVR json + entries 編幀(可造出「編碼器不會產生」的外層)
function rawDlvr(json, entries) {
    return encodeFrame(FRAME.DLVR, json, { entries });
}
const dlvrJsonOf = (e, over = {}) => ({
    correlationId: e.correlationId, endpointId: 'audit:events',
    channelId: 'ancp:observe', topicId: null, ...over
});
const entryOf = (e, over = {}) => ({ id: e.id, authorId: e.agentId, content: '', timestamp: e.at, meta: e, ...over });

test('錯誤的 endpointId、錯誤的頻道、非 null topicId 都拒絕', () => {
    const e = event();
    assert.throws(() => codec.decode(rawDlvr(dlvrJsonOf(e, { endpointId: 'audit:other' }), [entryOf(e)])), /端點不符/);
    assert.throws(() => codec.decode(rawDlvr(dlvrJsonOf(e, { channelId: 'ancp:other' }), [entryOf(e)])), /頻道不符/);
    assert.throws(() => codec.decode(rawDlvr(dlvrJsonOf(e, { topicId: 't1' }), [entryOf(e)])), /topicId/);
});

test('外層 correlationId 與內層事件不一致拒絕', () => {
    const e = event();
    assert.throws(() => codec.decode(rawDlvr(dlvrJsonOf(e, { correlationId: randomUUID() }), [entryOf(e)])), /correlationId 與事件不一致/);
});

test('entry 的 id / authorId / content / timestamp 與事件對不上都拒絕', () => {
    const e = event();
    assert.throws(() => codec.decode(rawDlvr(dlvrJsonOf(e), [entryOf(e, { id: randomUUID() })])), /id 與事件不一致/);
    assert.throws(() => codec.decode(rawDlvr(dlvrJsonOf(e), [entryOf(e, { id: null })])), /id 與事件不一致/);
    assert.throws(() => codec.decode(rawDlvr(dlvrJsonOf(e), [entryOf(e, { authorId: 'agent.other' })])), /authorId 與事件不一致/);
    assert.throws(() => codec.decode(rawDlvr(dlvrJsonOf(e), [entryOf(e, { authorId: '' })])), /authorId 與事件不一致/);
    assert.throws(() => codec.decode(rawDlvr(dlvrJsonOf(e), [entryOf(e, { content: '有字' })])), /content 必須是空字串/);
    assert.throws(() => codec.decode(rawDlvr(dlvrJsonOf(e), [entryOf(e, { timestamp: e.at + 1 })])), /timestamp 與事件不一致/);
});

test('外層全部一致時照常往返', () => {
    const e = event();
    assert.deepEqual(codec.decode(rawDlvr(dlvrJsonOf(e), [entryOf(e)])), e);
});

// ── validateEvent:自有鍵的普通 JSON 物件 ─────────

test('null 原型的自有鍵物件可用;class 實例與原型繼承欄位都拒絕', () => {
    // null 原型 + 自有鍵:合法(JSON.parse 的結果同形)
    const bare = Object.assign(Object.create(null), event());
    assert.deepEqual(codec.decode(codec.encode(bare)), { ...bare }); // decode 回普通 JSON 物件
    // 原型繼承的欄位不屬於自有鍵:原型非 Object.prototype → 整個拒絕
    const inherited = Object.assign({}, event());
    Object.setPrototypeOf(inherited, { causationId: randomUUID() });
    assert.throws(() => codec.encode(inherited), /純物件/);
    delete inherited.causationId;
    Object.setPrototypeOf(inherited, null);
    assert.throws(() => codec.encode(inherited), /缺少必填欄位/); // 自有鍵真的缺 causationId
    // class 實例(原型非 Object.prototype)拒絕
    class Ev { }
    const inst = new Ev();
    Object.assign(inst, event());
    assert.throws(() => codec.encode(inst), /純物件/);
    // 額外 getter 欄位:在鍵名檢查就被拒,getter 不該被讀
    let flips = 0;
    const tricky = { ...event(), get extra() { flips++; return flips; } };
    assert.throws(() => codec.encode(tricky), /不允許的欄位/);
    assert.throws(() => codec.encode({ ...event(), get step() { flips++; return 1; } }), /純物件/);
    assert.throws(() => codec.encode({ ...event(), [Symbol('private')]: 1 }), /不允許的欄位/);
    assert.throws(() => codec.encode(Object.defineProperty(event(), 'extra', { value: 1 })), /不允許的欄位/);
    assert.equal(flips, 0);
});

// ── 損壞與型別不符(decode 端)────────────────────

test('損壞位元組:截斷、改一個位元組(CRC)、空輸入都拋 ProtocolError', () => {
    const good = codec.encode(event());
    assert.throws(() => codec.decode(good.subarray(0, good.length - 1)), ProtocolError);
    assert.throws(() => codec.decode(good.subarray(0, 7)), ProtocolError);
    assert.throws(() => codec.decode(Buffer.alloc(0)), ProtocolError);
    // 動 payload 一個位元組:CHKS 驗不過即拒
    const corrupt = Buffer.from(good);
    corrupt[corrupt.length - 3] ^= 0xff;
    assert.throws(() => codec.decode(corrupt), e => e instanceof ProtocolError && e.code === AERR.BAD_FRAME);
});

test('只認 DLVR 幀:其他幀型別、未定義型別都拒絕', () => {
    assert.throws(() => codec.decode(encodeFrame(FRAME.PING, { seq: 1, sentAt: 1 })), /幀型別不符/);
    assert.throws(() => codec.decode(encodeFrame(FRAME.ACKN, { correlationId: randomUUID() })), /幀型別不符/);
});

test('entry 數量不符(2 筆)拒絕;encodeFrame 不可能編出 0 筆(DLVR 下限 1)', () => {
    const e = event();
    const dlvrJson = {
        correlationId: e.correlationId, endpointId: 'audit:events',
        channelId: 'ancp:observe', topicId: null
    };
    const entryOf = over => ({ id: e.id, authorId: e.agentId, content: '', timestamp: e.at, meta: over });
    const two = encodeFrame(FRAME.DLVR, dlvrJson, { entries: [entryOf(e), entryOf({ ...e, id: randomUUID() })] });
    assert.throws(() => codec.decode(two), /entry 數量不符/);
    assert.throws(() => encodeFrame(FRAME.DLVR, dlvrJson), ProtocolError);
});

// ── 注入邊界 ─────────────────────────────────────

test('錯誤的 transport 注入即拒', () => {
    assert.throws(() => createEventCodec(null), /transport/);
    assert.throws(() => createEventCodec('x'), /transport/);
    assert.throws(() => createEventCodec({}), /encodeFrame/);
    assert.throws(() => createEventCodec({ encodeFrame, decodeFrame }), /FRAME/);
    assert.throws(() => createEventCodec({ encodeFrame: 1, decodeFrame, FRAME }), /encodeFrame/);
});

test('錯誤的 endpointId 注入即拒', () => {
    assert.throws(() => createEventCodec({ encodeFrame, decodeFrame, FRAME }, ''), /endpointId/);
    assert.throws(() => createEventCodec({ encodeFrame, decodeFrame, FRAME }, 'x'.repeat(257)), /endpointId/);
    assert.throws(() => createEventCodec({ encodeFrame, decodeFrame, FRAME }, 1), /endpointId/);
});

test('錯誤訊息為繁體中文且不帶傳入值', () => {
    try {
        codec.encode(event({ agentId: 'agent.bad value!' }));
        assert.fail('應該拋出錯誤');
    } catch (err) {
        assert.match(err.message, /觀察事件不合格/);
        assert.equal(err.message.includes('agent.bad value!'), false);
    }
});
