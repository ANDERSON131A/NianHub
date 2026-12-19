// transport-protocol.test.js — ANCP 控制面幀編解碼單測(docs/ancp.md §8 的參考實作)
// 每個控制幀 = [4CC] + JSON leaf + 零或多個資料箱(TMSG / TOPC);本檔以「手寫組幀」餵入線上才會出現的形狀
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';

import BoxWriter from '../src/core/box/BoxWriter.js';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import { crc32 } from '../src/core/box/checksum.js';
import StreamBoxFramer, { encodeFrame as encodeRawFrame, DEFAULT_MAX_FRAME_BYTES } from '../src/core/box/StreamBoxFramer.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import {
    AERR, FRAME, REPLY_OF, REQUEST_OF, ProtocolError, ancpMajor, isDefinedFrame,
    encodeFrame, decodeFrame, DEFAULT_MAX_JSON_BYTES
} from '../src/core/transport/protocol.js';

// ── 手寫組幀(依 §1 / §8 的佈局,不經過受測的編碼器)───────────
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const rawBox = (type, con) => Buffer.concat([u32(8 + con.length), Buffer.from(type, 'ascii'), con]);
const jsonLeaf = text => rawBox('JSON', Buffer.from(typeof text === 'string' ? text : JSON.stringify(text)));
// TMSG = TMDH + 選填 TMDT(§2 / §3):replyToId、authorEndpoint、id 有值才放
const rawTmsg = ({ timestamp, roleCode, speaker, content, tmdt }) => {
    const head = Buffer.concat([u64(timestamp), Buffer.from([roleCode]), u16(Buffer.byteLength(speaker))]);
    const tmdh = rawBox('TMDH', Buffer.concat([head, Buffer.from(speaker), Buffer.from(content)]));
    return tmdt === undefined ? rawBox('TMSG', tmdh)
        : rawBox('TMSG', Buffer.concat([tmdh, rawBox('TMDT', Buffer.from(tmdt))]));
};
const wire = (type, ...children) => encodeRawFrame(type, Buffer.concat(children));
const tmsgOf = entry => ContextBoxFile.encodeEntry(entry);      // 檔案格式的同一套 entry 編碼

const isBadFrame = e => e instanceof ProtocolError && e.code === AERR.BAD_FRAME;
const badFrame = (fn, message) => assert.throws(fn, isBadFrame, message);

const T0 = 1700000000000;
const human = { id: 'm-1', authorId: 'alice', content: '你好', timestamp: T0, replyToId: null, origin: { platform: 'mock', channelId: 'ch1' } };
const bot = { id: 'm-2', authorId: 'bot', content: '嗨', timestamp: T0 + 1000, replyToId: 'm-1', origin: null, authorEndpoint: 'transport:echo/main' };
const activity = {
    id: 'a-1', authorId: 'commands:admin', content: 'purge m-9', timestamp: T0 + 2000, replyToId: null,
    origin: { platform: 'mock', channelId: 'ch1' }, authorEndpoint: 'commands:admin',
    kind: 'activity', activity: 'purge', target: 'm-9', meta: { count: 5 }
};
const dlvrJson = { correlationId: 'c-1', endpointId: 'main', channelId: 'ch1', topicId: 't1' };

// 每種已定義的幀:樣本 → 編碼 → 解碼 → 與樣本逐欄位相同
const SAMPLES = [
    [FRAME.HELO, { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'i-1', heartbeatMs: 10000, token: 't0ken' }],
    [FRAME.HELO, { role: 'kernel', serviceId: 'kernel', ancp: '1.0', instanceId: 'k-1', heartbeatMs: 0 }],
    [FRAME.REGP, { endpointId: 'main', kind: 'service', activities: true, direct: true, platform: 'mock' }],
    [FRAME.REGP, { endpointId: 'aux' }],
    [FRAME.UNRG, { endpointId: 'main' }],
    [FRAME.DLVR, dlvrJson, { entries: [human, bot] }],
    [FRAME.DLVR, { correlationId: 'c-2', endpointId: 'main', channelId: 'ch1', topicId: null }, { entries: [human] }],
    [FRAME.DLVR, dlvrJson, { entries: [activity] }],
    [FRAME.ACKN, { correlationId: 'c-1' }],
    [FRAME.ACKN, { correlationId: 'c-1', error: { code: AERR.INTERNAL, message: 'boom' } }],
    [FRAME.ACKN, { correlationId: 'c-1', error: { code: AERR.NO_ENDPOINT } }],
    [FRAME.INGT, { author: { id: 'u1', tag: 'alice', isBot: false, permissions: ['MANAGE'], roles: [] } }, { entries: [human] }],
    [FRAME.INGT, {}, { entries: [human] }],
    [FRAME.APND, { endpointId: 'main', channelId: 'ch1', topicId: 't1' }, { entries: [bot, human] }],
    [FRAME.RPLY, { platform: 'mock', channelId: 'ch1', replyToId: 'm-1' }, { entries: [bot] }],
    [FRAME.RPLY, { platform: 'mock', channelId: 'ch1', replyToId: null }, { entries: [bot] }],
    [FRAME.GATE, { correlationId: 'g-1', gateId: 'commands', deadlineMs: 500, replay: false }, { entries: [human] }],
    [FRAME.GDEC, { correlationId: 'g-1', claimed: true, hit: { command: 'ping' } }],
    [FRAME.GDEC, { correlationId: 'g-1', claimed: false }],
    [FRAME.QURY, { correlationId: 'q-1', op: 'listTopics', channelId: 'ch1', limit: 10 }],
    [FRAME.QURY, { correlationId: 'q-2', op: 'serializeTopic', channelId: 'ch1', topicId: 't1' }],
    [FRAME.QRES, { correlationId: 'q-1', topics: [{ topicId: 't1', msgCount: 2 }] }],
    [FRAME.QRES, { correlationId: 'q-2' }],
    [FRAME.QRES, { correlationId: 'q-3', error: { code: AERR.TIMEOUT, message: '來不及' } }],
    [FRAME.PING, { seq: 1, sentAt: T0 }],
    [FRAME.PONG, { seq: 1, sentAt: T0 }],
    [FRAME.SHUT, { reason: 'DONE' }],
    [FRAME.SHUT, { reason: AERR.INCOMPAT }],
    [FRAME.IMPX, { sinceTs: T0, sinceId: null }],
    [FRAME.IMPX, { sinceTs: T0, sinceId: 'act-1', channelId: 'room' }]
];

test('每一種已定義的幀都能往返(JSON 欄位、TMSG、topicId 的 null 都不失真)', () => {
    const seen = new Set(SAMPLES.map(([type]) => type));
    for (const type of Object.values(FRAME)) {
        assert.ok(seen.has(type), `缺少 ${type} 的樣本`);
    }
    for (const [type, json, data] of SAMPLES) {
        const out = decodeFrame(encodeFrame(type, json, data));
        assert.deepEqual({ type: out.type, json: out.json, entries: out.entries, topics: out.topics },
            { type, json, entries: data?.entries ?? [], topics: data?.topics ?? [] });
    }
});

test('幀型別、錯誤碼、請求配對表即 wire 規格的登記值', () => {
    assert.deepEqual(Object.values(FRAME), [
        'HELO', 'REGP', 'UNRG', 'DLVR', 'ACKN', 'INGT', 'APND', 'RPLY', 'GATE', 'GDEC', 'QURY', 'QRES', 'PING', 'PONG', 'SHUT', 'IMPX'
    ]);
    for (const type of Object.values(FRAME)) assert.equal(type.length, 4);
    assert.deepEqual(Object.values(AERR), ['INCOMPAT', 'UNAUTHORIZED', 'BAD_FRAME', 'NO_ENDPOINT', 'TIMEOUT', 'INTERNAL']);
    assert.deepEqual({ ...REPLY_OF }, { DLVR: 'ACKN', PING: 'PONG', QURY: 'QRES', GATE: 'GDEC' });
    assert.deepEqual({ ...REQUEST_OF }, { ACKN: 'DLVR', PONG: 'PING', QRES: 'QURY', GDEC: 'GATE' });     // 互為反向表
    assert.equal(isDefinedFrame(FRAME.IMPX), true);            // 4.8:游標與回補已定義
    assert.equal(isDefinedFrame(FRAME.DLVR), true);
});

test('TMSG 往返:id、origin、replyToId、authorEndpoint、活動擴充欄位與 meta 都保留', () => {
    const out = decodeFrame(encodeFrame(FRAME.DLVR, dlvrJson, { entries: [human, bot, activity] }));
    assert.deepEqual(out.entries, [human, bot, activity]);
    // 線上的 TMSG 與落盤的 TMSG 是同一串位元組(檔案寫入端的 encodeEntry)
    const frame = encodeFrame(FRAME.DLVR, dlvrJson, { entries: [human] });
    assert.ok(frame.includes(tmsgOf(human)));
    assert.ok(frame.subarray(16).includes(tmsgOf(human)));           // 排在 JSON leaf 之後
});

test('TOPC 原樣裝載:serializeTopic 的位元組逐位元組相同,且可直接反序列化與匯入', async () => {
    const source = new TopicDemuxer({ botId: 'bot' });
    await source.route('ch1', { id: 'm-1', authorId: 'alice', content: '想在陽台種薄荷' });
    await source.route('ch1', { id: 'm-2', authorId: 'bob', content: '薄荷需要多少陽光', replyToId: 'm-1' });
    const topicId = source.listTopics('ch1')[0].topicId;
    const bytes = source.serializeTopic('ch1', topicId);

    const out = decodeFrame(encodeFrame(FRAME.QRES, { correlationId: 'q-2' }, { topics: [bytes] }));
    assert.equal(out.topics.length, 1);
    assert.ok(out.topics[0].equals(bytes));

    const tree = await new TopicDemuxer({ botId: 'bot' }).deserializeTopic(out.topics[0]);
    assert.equal(tree.topic.topicId, topicId);
    assert.deepEqual(tree.entries.map(e => e.content), ['想在陽台種薄荷', '薄荷需要多少陽光']);

    // 解出的 topic 是獨立副本:改動來源緩衝區不影響它
    const frame = encodeFrame(FRAME.QRES, { correlationId: 'q-2' }, { topics: [bytes] });
    const copy = decodeFrame(frame).topics[0];
    frame.fill(0);
    assert.ok(copy.equals(bytes));
});

test('未知的子箱與未知的 JSON 鍵一律略過:幀其餘部分照常解出(前向相容)', () => {
    const frame = wire(FRAME.DLVR,
        rawBox('XXXX', Buffer.from([1, 2, 3])),
        jsonLeaf({ ...dlvrJson, future: { nested: [1, 2] } }),
        tmsgOf(human),
        rawBox('TINF', Buffer.from('不是本幀該有的箱')),
        tmsgOf(bot));
    const out = decodeFrame(frame);
    assert.deepEqual(out.json, { ...dlvrJson, future: { nested: [1, 2] } });
    assert.deepEqual(out.entries, [human, bot]);
    assert.deepEqual(out.topics, []);

    // 已知型別的資料箱有語義:出現在未定義它的幀裡即拒(新增攜帶內容請開新的幀型別)
    badFrame(() => decodeFrame(wire(FRAME.PING, jsonLeaf({ seq: 2, sentAt: T0 }), tmsgOf(human))));
    // 只多出未知鍵的 PING 照常
    assert.deepEqual(decodeFrame(wire(FRAME.PING, jsonLeaf({ seq: 2, sentAt: T0, since: '1.4' }))).json, { seq: 2, sentAt: T0, since: '1.4' });
});

test('未定義的幀型別整幀略過:json 為 null、不拋錯', () => {
    for (const type of ['ZZZZ', 'TMSG', 'CBOX']) {
        const out = decodeFrame(wire(type, Buffer.from('不認得的內容')));
        assert.deepEqual(out, { type, json: null, entries: [], topics: [], layout: null });
    }
    badFrame(() => encodeFrame('IMPX', {}));
    badFrame(() => encodeFrame('NOPE', {}));
});

test('OPTX 上限 64 KiB:編碼端與解碼端都拒;版次 1 的 JSON leaf 同限(兼容讀)', () => {
    assert.equal(DEFAULT_MAX_JSON_BYTES, 64 * 1024);
    // 以未知鍵當填充(OPTX 裝 FIXD 以外的全部鍵;鍵的內容都計入大小;reason 本身另有長度上限)
    const overhead = Buffer.byteLength(JSON.stringify({ reason: 'DONE', pad: '' }));   // OPTX 內容的固定位元組數
    const edge = DEFAULT_MAX_JSON_BYTES - overhead;
    const fits = encodeFrame(FRAME.SHUT, { reason: 'DONE', pad: 'x'.repeat(edge) });
    assert.equal(fits.length, 8 + 8 + 8 + DEFAULT_MAX_JSON_BYTES + 13);           // 幀表頭 + FIXD(空) + OPTX 表頭 + 剛好 64 KiB + CHKS
    assert.equal(decodeFrame(fits).json.pad.length, edge);
    badFrame(() => encodeFrame(FRAME.SHUT, { reason: 'DONE', pad: 'x'.repeat(edge + 1) }));

    const big = wire(FRAME.SHUT, jsonLeaf({ reason: 'DONE', pad: 'x'.repeat(edge + 1) }));
    assert.throws(() => decodeFrame(big), e => e instanceof ProtocolError && e.code === AERR.BAD_FRAME && e.message.includes('超過上限'));
    // 上限可由呼叫端調低
    badFrame(() => decodeFrame(encodeFrame(FRAME.SHUT, { reason: 'x'.repeat(200) }), { maxJsonBytes: 100 }));
    assert.equal(decodeFrame(encodeFrame(FRAME.SHUT, { reason: 'x'.repeat(50) }), { maxJsonBytes: 100 }).json.reason.length, 50);
});

test('單幀上限 16 MiB:編碼端與解碼端都拒', () => {
    assert.equal(DEFAULT_MAX_FRAME_BYTES, 16 * 1024 * 1024);
    const huge = { authorId: 'a', content: 'x'.repeat(DEFAULT_MAX_FRAME_BYTES) };
    assert.throws(() => encodeFrame(FRAME.DLVR, dlvrJson, { entries: [huge] }),
        e => e instanceof ProtocolError && e.code === AERR.BAD_FRAME && e.message.includes('幀長度'));
    const big = wire(FRAME.DLVR, jsonLeaf(dlvrJson), tmsgOf(huge));
    assert.throws(() => decodeFrame(big),
        e => e instanceof ProtocolError && e.code === AERR.BAD_FRAME && e.message.includes('幀長度'));
});

test('截斷、越界、非法 4CC 一律 BAD_FRAME', () => {
    const good = wire(FRAME.ACKN, jsonLeaf({ correlationId: 'c-1' }));
    // 幀被截斷:宣告長度與實際不符
    badFrame(() => decodeFrame(good.subarray(0, good.length - 1)));
    badFrame(() => decodeFrame(good.subarray(0, 7)));
    badFrame(() => decodeFrame(Buffer.alloc(0)));
    // 子箱宣告的長度越出父容器
    const over = Buffer.from(wire(FRAME.ACKN, jsonLeaf({ correlationId: 'c-1' })));
    over.writeUInt32BE(over.length - 8 + 10, 8);
    badFrame(() => decodeFrame(over));
    // 子箱長度小於表頭 / 尾端殘缺的表頭
    badFrame(() => decodeFrame(wire(FRAME.ACKN, Buffer.concat([Buffer.from([0, 0, 0, 4]), Buffer.from('JSON')]))));
    badFrame(() => decodeFrame(wire(FRAME.ACKN, jsonLeaf({ correlationId: 'c-1' }), Buffer.from([0, 0, 1]))));
    // 尾端殘缺 1–7 個位元組(不足一個表頭)都拒
    for (let r = 1; r <= 7; r++) badFrame(() => decodeFrame(wire(FRAME.ACKN, jsonLeaf({ correlationId: 'c-1' }), Buffer.alloc(r))), `尾端 ${r} 位元組`);
    // 幀或子箱的 4CC 非法(幀以改寫位元組手造:編碼器本身會先拒絕非法 4CC)
    const bad4cc = Buffer.from(good);
    bad4cc[6] = 0;
    badFrame(() => decodeFrame(bad4cc));
    badFrame(() => decodeFrame(wire(FRAME.ACKN, Buffer.concat([u32(11), Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.from([1, 2, 3])]))));
    // 子箱的 4CC 非法:其餘部分完好(有 JSON leaf)也拒 —— 不當成「不認得的箱、略過」
    badFrame(() => decodeFrame(wire(FRAME.ACKN, jsonLeaf({ correlationId: 'c-1' }), Buffer.concat([u32(11), Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.from([1, 2, 3])]))));
});

test('非法 JSON、非物件、多個或缺少中繼資料(OPTX / JSON leaf)一律 BAD_FRAME', () => {
    const cases = [
        ['{oops', '不是合法的 JSON'],
        ['[1,2]', '必須是物件'],
        ['null', '必須是物件'],
        ['"text"', '必須是物件'],
        ['12', '必須是物件']
    ];
    for (const [text, detail] of cases) {
        assert.throws(() => decodeFrame(wire(FRAME.ACKN, jsonLeaf(text))),
            e => e instanceof ProtocolError && e.code === AERR.BAD_FRAME && e.message.includes(detail), text);
        // 版次 2 的 OPTX 同樣受限
        assert.throws(() => decodeFrame(wire(FRAME.ACKN, rawBox('OPTX', Buffer.from(text)))),
            e => e instanceof ProtocolError && e.code === AERR.BAD_FRAME && e.message.includes(detail), text);
    }
    assert.throws(() => decodeFrame(wire(FRAME.ACKN, jsonLeaf({ correlationId: 'c-1' }), jsonLeaf({ correlationId: 'c-1' }))),
        e => e.code === AERR.BAD_FRAME && e.message.includes('超過一個'));
    assert.throws(() => decodeFrame(wire(FRAME.ACKN, rawBox('OPTX', Buffer.from('{}')), rawBox('OPTX', Buffer.from('{}')))),
        e => e.code === AERR.BAD_FRAME && e.message.includes('超過一個'));
    assert.throws(() => decodeFrame(wire(FRAME.INGT, tmsgOf(human))),
        e => e.code === AERR.BAD_FRAME && e.message.includes('缺少中繼資料'));
    // FIXD 與 JSON leaf 不可並存(版次宣告不一致即拒)
    assert.throws(() => decodeFrame(wire(FRAME.ACKN, rawBox('FIXD', Buffer.from('c-1'.length.toString(16).padStart(4, '0') + '632d31')), jsonLeaf({ correlationId: 'c-1' }))),
        e => e.code === AERR.BAD_FRAME && e.message.includes('不可並存'));
});
test('TMSG 壞掉(沒有可解讀的 TMDH)即拒', () => {
    badFrame(() => decodeFrame(wire(FRAME.INGT, jsonLeaf({}), rawBox('TMSG', Buffer.from([1, 2, 3])))));
    badFrame(() => decodeFrame(wire(FRAME.INGT, jsonLeaf({}), rawBox('TMSG', rawBox('TMDT', Buffer.from('{"id":"x"}'))))));
});

test('欄位形狀:編碼端(本地 API)與解碼端(線上)以同一份形狀表擋下', () => {
    const cases = [
        [FRAME.ACKN, {}, undefined],
        [FRAME.ACKN, { correlationId: '' }, undefined],
        [FRAME.ACKN, { correlationId: 'x'.repeat(257) }, undefined],
        [FRAME.ACKN, { correlationId: 'c-1', error: { code: 'WHATEVER' } }, undefined],
        [FRAME.ACKN, { correlationId: 'c-1', error: 'INTERNAL' }, undefined],
        [FRAME.ACKN, { correlationId: 'c-1' }, { entries: [human] }],
        [FRAME.HELO, { role: 'other', serviceId: 'echo', ancp: '1.x', instanceId: 'i', heartbeatMs: 1 }, undefined],
        [FRAME.HELO, { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'i', heartbeatMs: -1 }, undefined],
        [FRAME.HELO, { role: 'service', serviceId: 'echo', instanceId: 'i', heartbeatMs: 1 }, undefined],       // 缺 ancp
        [FRAME.HELO, { role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'i', heartbeatMs: 1, token: 7 }, undefined],
        [FRAME.REGP, { endpointId: 'main', activities: 'yes' }, undefined],
        [FRAME.REGP, { endpointId: 'main', direct: 1 }, undefined],
        [FRAME.DLVR, { correlationId: 'c', endpointId: 'main', channelId: 'ch1' }, { entries: [human] }],    // 缺 topicId
        [FRAME.DLVR, { correlationId: 'c', endpointId: 'main', channelId: 'ch1', topicId: 5 }, { entries: [human] }],
        [FRAME.DLVR, dlvrJson, { entries: [] }],
        [FRAME.DLVR, dlvrJson, { entries: [human], topics: [Buffer.from('x')] }],
        [FRAME.INGT, {}, { entries: [] }],
        [FRAME.INGT, {}, { entries: [human, bot] }],
        [FRAME.INGT, { author: { isBot: 'no' } }, { entries: [human] }],
        [FRAME.INGT, { author: { permissions: 'MANAGE' } }, { entries: [human] }],
        [FRAME.APND, { endpointId: 'main', channelId: 'ch1' }, { entries: [bot] }],                          // 缺 topicId
        [FRAME.RPLY, { platform: 'mock', channelId: 'ch1' }, { entries: [bot] }],                            // 缺 replyToId
        [FRAME.RPLY, { platform: 'mock', channelId: 'ch1', replyToId: null }, { entries: [bot, human] }],
        [FRAME.GATE, { correlationId: 'g', gateId: 'x', deadlineMs: 5 }, { entries: [human] }],              // 缺 replay
        [FRAME.GATE, { correlationId: 'g', gateId: 'x', deadlineMs: 5, replay: false }, { entries: [] }],
        [FRAME.GDEC, { correlationId: 'g', claimed: 'yes' }, undefined],
        [FRAME.QURY, { correlationId: 'q', op: 'dropTables', channelId: 'ch1' }, undefined],
        [FRAME.QURY, { correlationId: 'q', op: 'listTopics', limit: 5 }, undefined],                          // 缺 channelId
        [FRAME.QURY, { correlationId: 'q', op: 'listTopics', channelId: 'ch1', limit: 1.5 }, undefined],
        [FRAME.QRES, { correlationId: 'q' }, { topics: [Buffer.from('x'), Buffer.from('y')] }],
        [FRAME.PING, { seq: -1, sentAt: T0 }, undefined],
        [FRAME.PING, { seq: 1.5, sentAt: T0 }, undefined],
        [FRAME.PING, { seq: 1, sentAt: -3 }, undefined],
        [FRAME.PING, { seq: 1 }, undefined],
        [FRAME.SHUT, { reason: '' }, undefined],
        [FRAME.SHUT, { reason: 3 }, undefined]
    ];
    for (const [type, json, data] of cases) {
        const label = `${type} ${JSON.stringify(json)}`;
        badFrame(() => encodeFrame(type, json, data), label);
        // 線上版本:資料箱照放(解碼端的數量檢查要擋的是幀的實際內容,不是呼叫端的參數)
        const children = [jsonLeaf(json)];
        for (const e of data?.entries ?? []) children.push(tmsgOf(e));
        for (const t of data?.topics ?? []) children.push(t);
        badFrame(() => decodeFrame(wire(type, ...children)), label);
    }
});

test('QRES 的 error 與 TOPC 不可並存', async () => {
    const source = new TopicDemuxer({ botId: 'bot' });
    await source.route('ch1', { id: 'm-1', authorId: 'alice', content: '單獨一句' });
    const bytes = source.serializeTopic('ch1', source.listTopics('ch1')[0].topicId);
    badFrame(() => encodeFrame(FRAME.QRES, { correlationId: 'q', error: { code: AERR.INTERNAL } }, { topics: [bytes] }));
    badFrame(() => decodeFrame(wire(FRAME.QRES, jsonLeaf({ correlationId: 'q', error: { code: AERR.INTERNAL } }), bytes)));
    // 成功結果帶 TOPC 也合法
    assert.equal(decodeFrame(encodeFrame(FRAME.QRES, { correlationId: 'q' }, { topics: [bytes] })).topics.length, 1);
});

test('資料箱數量上限以「合法的 TOPC」驗證:QRES 至多一個,其餘幀零個', async () => {
    const source = new TopicDemuxer({ botId: 'bot' });
    await source.route('ch1', { id: 'm-1', authorId: 'alice', content: '單獨一句' });
    const bytes = source.serializeTopic('ch1', source.listTopics('ch1')[0].topicId);
    assert.equal(decodeFrame(encodeFrame(FRAME.QRES, { correlationId: 'q' }, { topics: [bytes] })).topics.length, 1);

    badFrame(() => encodeFrame(FRAME.QRES, { correlationId: 'q' }, { topics: [bytes, bytes] }));
    badFrame(() => decodeFrame(wire(FRAME.QRES, jsonLeaf({ correlationId: 'q' }), bytes, bytes)));
    for (const [type, json, data] of [[FRAME.DLVR, dlvrJson, { entries: [human] }], [FRAME.PING, { seq: 1, sentAt: T0 }, {}], [FRAME.QURY, { correlationId: 'q', op: 'listTopics', channelId: 'ch1' }, {}]]) {
        badFrame(() => encodeFrame(type, json, { ...data, topics: [bytes] }), type);
        badFrame(() => decodeFrame(wire(type, jsonLeaf(json), ...(data.entries ?? []).map(tmsgOf), bytes)), type);
    }
});

test('topics 項必須是完整的 TOPC box', () => {
    badFrame(() => encodeFrame(FRAME.QRES, { correlationId: 'q' }, { topics: [Buffer.from('不是 box')] }));
    badFrame(() => encodeFrame(FRAME.QRES, { correlationId: 'q' }, { topics: [tmsgOf(human)] }));
    badFrame(() => encodeFrame(FRAME.QRES, { correlationId: 'q' }, { topics: ['字串'] }));
});

test('ancpMajor:主版本取首個數字段,讀不出即 NaN', () => {
    assert.equal(ancpMajor('1.x'), 1);
    assert.equal(ancpMajor('1.0'), 1);
    assert.equal(ancpMajor(1), 1);
    assert.equal(ancpMajor(' 1.3.2 '), 1);
    assert.equal(ancpMajor('2.0'), 2);
    assert.ok(Number.isNaN(ancpMajor('x')));
    assert.ok(Number.isNaN(ancpMajor('')));
    assert.ok(Number.isNaN(ancpMajor(undefined)));
    assert.ok(Number.isNaN(ancpMajor('v1')));
});

// ── 凍結的 wire fixture:位元組級,跨語言實作對這兩串位元組(版次 2;登記在 docs/ancp.md §8.7)──
// PING = [45][PING][24][FIXD]u64 seq=1、u64 sentAt[13][CHKS]
const PING_FIXTURE = '0000002d50494e47000000184649584400000000000000010000018bcfe568000000000d43484b530174441612';
// DLVR = [148][DLVR][25][FIXD]{c-1,echo,ch1,topicId=null}[102][TMSG](版次 2:TMDH 去內容 + TEXT + MSID + ORGN)[13][CHKS]
const DLVR_FIXTURE = '00000094444c565200000019464958440003632d3100046563686f00036368310000000066544d534700000018544d44480000018bcfe56800000005616c6963650000000e54455854e4bda0e5a5bd0000000b4d5349446d2d310000002d4f52474e7b22706c6174666f726d223a226d6f636b222c226368616e6e656c4964223a22636831227d0000000d43484b53010c2ecbfb';

test('凍結的 wire fixture:編碼器輸出、手寫組幀、規格登記值三者逐位元組相同', () => {
    const pingJson = { seq: 1, sentAt: T0 };
    assert.equal(encodeFrame(FRAME.PING, pingJson).toString('hex'), PING_FIXTURE);
    // 手寫組幀:FIXD(u64 seq + u64 sentAt)+ CHKS(CRC-32,涵蓋幀內 CHKS 之前的全部位元組 = FIXD 箱本身)
    const pingFixd = rawBox('FIXD', Buffer.concat([u64(1), u64(T0)]));
    const pingChks = rawBox('CHKS', Buffer.concat([Buffer.from([1]), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(crc32(pingFixd) >>> 0, 0); return b; })()]));
    assert.equal(wire(FRAME.PING, pingFixd, pingChks).toString('hex'), PING_FIXTURE);

    const direct = { correlationId: 'c-1', endpointId: 'echo', channelId: 'ch1', topicId: null };
    const entry = { id: 'm-1', authorId: 'alice', content: '你好', timestamp: T0, replyToId: null, origin: human.origin };
    assert.equal(encodeFrame(FRAME.DLVR, direct, { entries: [entry] }).toString('hex'), DLVR_FIXTURE);
    // 手寫組幀:FIXD(correlationId、endpointId、channelId、topicId=null = 有無旗標 0)+ 版次 2 的 TMSG + CHKS
    const dlvrFixd = rawBox('FIXD', Buffer.concat([u16(3), Buffer.from('c-1'), u16(4), Buffer.from('echo'), u16(3), Buffer.from('ch1'), Buffer.from([0])]));
    const dlvrBody = Buffer.concat([dlvrFixd, tmsgOf(entry)]);
    const dlvrChks = rawBox('CHKS', Buffer.concat([Buffer.from([1]), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(crc32(dlvrBody) >>> 0, 0); return b; })()]));
    assert.equal(wire(FRAME.DLVR, dlvrBody, dlvrChks).toString('hex'), DLVR_FIXTURE);

    // 反方向:規格登記的位元組解出登記的值(版次 2)
    assert.deepEqual(decodeFrame(Buffer.from(PING_FIXTURE, 'hex')), { type: 'PING', json: pingJson, entries: [], topics: [], layout: 2 });
    const out = decodeFrame(Buffer.from(DLVR_FIXTURE, 'hex'));
    assert.equal(out.layout, 2);
    assert.deepEqual({ type: out.type, json: out.json, entries: out.entries, topics: out.topics },
        { type: 'DLVR', json: direct, entries: [entry], topics: [] });
    assert.equal(out.entries[0].timestamp, T0);

    // 版次 1 的位元組(上面的 JSON leaf 形狀)仍然會讀:layout = 1
    const legacy = wire(FRAME.PING, jsonLeaf(pingJson));
    assert.deepEqual(decodeFrame(legacy), { type: 'PING', json: pingJson, entries: [], topics: [], layout: 1 });
});

test('64-bit extended 表頭(幀與子箱)同樣可解', () => {
    const extendedLeaf = BoxWriter.encode(BoxWriter.leaf('JSON', Buffer.from('{"seq":7,"sentAt":1}'), { extended: true }));
    const frame = encodeRawFrame(FRAME.PONG, extendedLeaf, { extended: true });
    assert.equal(frame.readUInt32BE(0), 1);
    assert.equal(frame.readBigUInt64BE(8), BigInt(frame.length));
    assert.deepEqual(decodeFrame(frame).json, { seq: 7, sentAt: 1 });
});

test('與串流解幀器接力:黏包、逐位元組切分、跨表頭切分都解出同一批幀', () => {
    const frames = [
        encodeFrame(FRAME.PING, { seq: 1, sentAt: T0 }),
        encodeFrame(FRAME.DLVR, dlvrJson, { entries: [human, bot] }),
        encodeFrame(FRAME.QRES, { correlationId: 'q-2' }),
        encodeFrame(FRAME.SHUT, { reason: 'DONE' })
    ];
    const stream = Buffer.concat(frames);
    for (const step of [1, 3, 7, 64, stream.length]) {
        const framer = new StreamBoxFramer();
        const got = [];
        for (let i = 0; i < stream.length; i += step) got.push(...framer.push(stream.subarray(i, i + step)));
        assert.deepEqual(got.map(f => f.toString('hex')), frames.map(f => f.toString('hex')), `切分步長 ${step}`);
    }
    // 一個壞幀之後,串流解幀器重置;後續幀仍可解
    const framer = new StreamBoxFramer();
    assert.throws(() => framer.push(Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('PING')])));
    const again = framer.push(stream);
    assert.deepEqual(again.map(f => decodeFrame(f).type), ['PING', 'DLVR', 'QRES', 'SHUT']);
});
