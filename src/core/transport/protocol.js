// protocol.js — ANCP 控制面(跨進程)的幀編解碼:純資料、無 I/O
// 規格:docs/ancp.md §8(跨語言實作者的唯一依據);本檔是它的參考實作,核心端與 Node 參考 worker 共用
//
// 版次 2(2026-12-16 起,4.7(b)):每個控制幀 =
//   [size][4CC][ [size][FIXD](該幀必填欄位,依形狀表的順序固定版面) ]
//           [ [size][OPTX](選填欄位的 JSON;有才出現) ]
//           [ [size][TMSG]… ][ [size][TOPC]… ]
//           [ [size][CHKS](CRC-32,涵蓋幀內 CHKS 之前的全部位元組) ]
// 版次 1(仍然會讀,不再寫):中繼資料裝在 JSON leaf(沿用 TMDT「JSON 裝在 leaf box」的前例)。
// entry 與話題沿用檔案格式的同一套編解碼(ContextBoxFile)—— 落盤的位元組與上線的位元組同形,
// 任何語言的實作者只需要讀懂 §1 的表頭與 §3 的 TMSG 佈局。
// 判別版次:幀內第一個箱是 FIXD 即版次 2;是 JSON 即版次 1。兩種都讀;寫哪一種由 HELO 的版次宣告決定(見 session.js)。
// 向下相容:未知的幀型別、選填欄位鍵、子箱一律略過 —— 新增欄位不必升主版本。
// 防禦(OPTX 64 KiB、單幀沿用 16 MiB、子箱越界 / 截斷 / 非法 JSON 即拒 BAD_FRAME;CHKS 驗不過即拒):
// 一個壞幀只使它自己被拒,後面的幀仍然對齊。

import { crc32 } from '../box/checksum.js';
import BoxWriter from '../box/BoxWriter.js';
import ContextBoxFile, { BOX_TYPE } from '../box/ContextBoxFile.js';
import { isValidFourCC } from '../box/HeaderParser.js';
import {
    DEFAULT_MAX_FRAME_BYTES, FramerError,
    encodeFrame as encodeRawFrame, decodeFrameHeader
} from '../box/StreamBoxFramer.js';

// 幀型別(4CC)。IMPX 的游標語義屬於 4.8
export const FRAME = Object.freeze({
    HELO: 'HELO',                       // 交握:雙方宣告角色、版次、心跳
    REGP: 'REGP', UNRG: 'UNRG',         // 服務 → 核心:註冊 / 註銷遠端端點
    DLVR: 'DLVR', ACKN: 'ACKN',         // 核心 → 服務:派發;服務 → 核心:回執
    INGT: 'INGT',                       // 服務 → 核心:遠端平台的入向訊息(以 id 冪等)
    APND: 'APND',                       // 服務 → 核心:遠端端點寫回話題
    RPLY: 'RPLY',                       // 服務 → 核心:直接回覆平台
    GATE: 'GATE', GDEC: 'GDEC',         // 歸檔前的閘門詢問 / 裁決
    QURY: 'QURY', QRES: 'QRES',         // 話題查詢 / 結果
    PING: 'PING', PONG: 'PONG',         // 心跳
    SHUT: 'SHUT',                       // 優雅關閉
    IMPX: 'IMPX'                        // 服務 → 核心:增量回補的游標(重連後自報;4.8)
});

// 型別化錯誤碼:ACKN / QRES 的 error.code,以及 SHUT 的 reason
export const AERR = Object.freeze({
    INCOMPAT: 'INCOMPAT',       // ANCP 主版本不符
    UNAUTHORIZED: 'UNAUTHORIZED',   // 交握 token 不符
    BAD_FRAME: 'BAD_FRAME',     // 幀結構或欄位不合格
    NO_ENDPOINT: 'NO_ENDPOINT', // 派發目標端點已不存在
    TIMEOUT: 'TIMEOUT',         // 期限內未完成
    INTERNAL: 'INTERNAL'        // 對端內部錯誤
});

export const ANCP_MAJOR = 1;
export const LAYOUT_VERSION = 2;            // 本版寫入的幀版次(HELO 宣告)
export const JSON_BOX = 'JSON';             // 版次 1 的中繼資料 leaf(只讀不寫)
export const FIXD_BOX = 'FIXD';             // 版次 2 的固定版面欄位
export const OPTX_BOX = 'OPTX';             // 版次 2 的選填欄位(JSON)
export const DEFAULT_MAX_JSON_BYTES = 64 * 1024;    // OPTX 上限(位元組;版次 1 的 JSON leaf 同限)
export const MAX_ID_CHARS = 256;                    // 識別字串(correlationId、endpointId……)上限
export const MAX_TEXT_CHARS = 4096;                 // 說明文字(error.message、token)上限

// 請求 → 回應的配對表:連線階段據此等待回應(DLVR 等 ACKN、PING 等 PONG……)
export const REPLY_OF = Object.freeze({
    [FRAME.DLVR]: FRAME.ACKN,
    [FRAME.PING]: FRAME.PONG,
    [FRAME.QURY]: FRAME.QRES,
    [FRAME.GATE]: FRAME.GDEC
});

// 反向表:收到回應幀時找回它所配對的請求型別(ACKN → DLVR、PONG → PING……)
export const REQUEST_OF = Object.freeze(Object.fromEntries(Object.entries(REPLY_OF).map(([request, reply]) => [reply, request])));

// QURY.op:與 PluginContext 的讀取 API 同名
export const QUERY_OPS = Object.freeze(['listTopics', 'getTopicContext', 'serializeTopic']);

export class ProtocolError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'ProtocolError';
        this.code = code;
    }
}

// 版本字串('1.x'、'1.0'、1)→ 主版本;讀不出數字即 NaN
export function ancpMajor(version) {
    const m = /^(\d+)(?:\.|$)/.exec(String(version ?? '').trim());
    return m ? Number(m[1]) : NaN;
}

// ── 欄位形狀(§8.2;版次 2 的 FIXD 依同一份表排出固定版面)──────
// 檢查只看規格已定義的鍵:多出的鍵屬於前向相容,原樣保留在 json 裡

const isStr = (v, max = MAX_ID_CHARS) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isCount = v => Number.isSafeInteger(v) && v >= 0 && v <= 0x7fffffff;   // 毫秒數、序號、筆數
const isTime = v => Number.isSafeInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;   // epoch ms 時間戳
const isBool = v => typeof v === 'boolean';
const isStrList = v => Array.isArray(v) && v.every(s => typeof s === 'string');
const oneOf = values => v => values.includes(v);
const isPlainObject = v => typeof v === 'object' && v !== null && !Array.isArray(v);
const isIdOrNull = v => v === null || isStr(v);
const isCode = v => typeof v === 'string' && Object.values(AERR).includes(v);

const authorShape = v => isPlainObject(v)
    && (v.id === undefined || isStr(v.id)) && (v.tag === undefined || isStr(v.tag))
    && (v.isBot === undefined || isBool(v.isBot))
    && (v.permissions === undefined || isStrList(v.permissions)) && (v.roles === undefined || isStrList(v.roles));
const errorShape = v => isPlainObject(v) && isCode(v.code)
    && (v.message === undefined || isStr(v.message, MAX_TEXT_CHARS));
const truthy = () => true;

// 每種幀的形狀:required = [鍵, 檢查](必填;FIXD 依這個順序排版);optional = { 鍵: 檢查 }(OPTX);
// entries / topics = [資料箱數量下限, 上限]
const NONE = Object.freeze([0, 0]);
const shape = (required, optional = {}, entries = NONE, topics = NONE) => ({ required, optional, entries, topics });
const MANY = [1, Infinity];

const SHAPES = Object.freeze({
    [FRAME.HELO]: shape([
        ['role', oneOf(['kernel', 'service']), 'str'], ['serviceId', isStr], ['ancp', isStr], ['instanceId', isStr], ['heartbeatMs', isCount]
    ], { token: v => isStr(v, MAX_TEXT_CHARS) }),
    [FRAME.REGP]: shape([['endpointId', isStr]], { kind: isStr, activities: isBool, direct: isBool, platform: isStr }),
    [FRAME.UNRG]: shape([['endpointId', isStr]]),
    // backfill(4.8):回補批次的最後一批 = true(對端收到就知道回補結束)
    [FRAME.DLVR]: shape([['correlationId', isStr], ['endpointId', isStr], ['channelId', isStr], ['topicId', isIdOrNull]],
        { backfill: isBool }, MANY),
    [FRAME.ACKN]: shape([['correlationId', isStr]], { error: errorShape }),
    [FRAME.INGT]: shape([], { author: authorShape }, [1, 1]),
    [FRAME.APND]: shape([['endpointId', isStr], ['channelId', isStr], ['topicId', isStr]], {}, MANY),
    [FRAME.RPLY]: shape([['platform', isStr], ['channelId', isStr], ['replyToId', isIdOrNull]], {}, [1, 1]),
    [FRAME.GATE]: shape([['correlationId', isStr], ['gateId', isStr], ['deadlineMs', isCount], ['replay', isBool]], {}, [1, 1]),
    [FRAME.GDEC]: shape([['correlationId', isStr], ['claimed', isBool]], { hit: truthy }),
    [FRAME.QURY]: shape([['correlationId', isStr], ['op', oneOf(QUERY_OPS), 'str'], ['channelId', isStr]], { topicId: isStr, limit: isCount }),
    [FRAME.QRES]: shape([['correlationId', isStr]], { error: errorShape }, NONE, [0, 1]),
    [FRAME.PING]: shape([['seq', isCount], ['sentAt', isTime]]),
    [FRAME.PONG]: shape([['seq', isCount], ['sentAt', isTime]]),
    [FRAME.SHUT]: shape([], { reason: isStr }),
    // IMPX(4.8):服務端重連後自報「我收到過哪裡」,核心以 DLVR 分批回補其後的資訊活動(尾批 backfill: true)
    [FRAME.IMPX]: shape([['sinceTs', isTime], ['sinceId', isIdOrNull]], { channelId: isStr })
});

// FIXD 的欄位編碼:鍵 → 型別。u32 / u64 = 固定寬;str = [2B 長][UTF-8];bool = 1B;idOrNull = [1B 有無][2B 長][UTF-8]。
// 必填欄位的型別由值域決定:isCount / isTime → u32(u64),isStr → str,isBool → bool,isIdOrNull → idOrNull。
const fixedTypeOf = check => {
    if (check === isCount || check === isTime) return 'u64';
    if (check === isStr) return 'str';
    if (check === isBool) return 'bool';
    if (check === isIdOrNull) return 'idOrNull';
    return null;                                    // 形狀不是固定版面能表達的(欄位落在 OPTX)
};

// 幀型別是否已有定義(保留的 IMPX 與未來新增者為 false → 讀取端整幀略過)
export const isDefinedFrame = type => Object.hasOwn(SHAPES, type);

const bad = (type, detail) => { throw new ProtocolError(AERR.BAD_FRAME, `${type}:${detail}`); };

function validateShape(type, json, entries, topics) {
    const { required, optional, entries: entryRange, topics: topicRange } = SHAPES[type];
    for (const [key, ok] of required) if (!ok(json[key])) bad(type, `${key} 欄位缺失或型別不符`);
    for (const [key, ok] of Object.entries(optional)) if (json[key] !== undefined && !ok(json[key])) bad(type, `${key} 欄位型別不符`);
    if (entries.length < entryRange[0] || entries.length > entryRange[1]) bad(type, `TMSG 數量須為 ${entryRange[0]}–${entryRange[1]}(收到 ${entries.length})`);
    if (topics.length < topicRange[0] || topics.length > topicRange[1]) bad(type, `TOPC 數量須為 ${topicRange[0]}–${topicRange[1]}(收到 ${topics.length})`);
    // 查詢失敗以 error 表達:結果與錯誤互斥,接收端不必猜哪一個才算數
    if (type === FRAME.QRES && json.error !== undefined && topics.length > 0) bad(type, 'error 與 TOPC 不可並存');
}

// 完整幀內的子箱遊走:size < 表頭長度、越出父容器、表頭截斷、非法 4CC 一律拒絕
// (box 串接的讀取規則見 §1;磁碟讀取對損壞「即停」,線上對損壞「即拒」—— 線上沒有下一次重讀的機會)
function* childBoxes(buf) {
    let ptr = 0;
    while (ptr < buf.length) {
        if (buf.length - ptr < 8) throw new Error('子箱表頭截斷');
        const size32 = buf.readUInt32BE(ptr);
        const type = buf.toString('ascii', ptr + 4, ptr + 8);
        if (!isValidFourCC(buf.subarray(ptr + 4, ptr + 8))) throw new Error(`子箱 4CC 非法: hex=${buf.subarray(ptr + 4, ptr + 8).toString('hex')}`);
        let headerSize = 8, size = size32;
        if (size32 === 1) {
            if (buf.length - ptr < 16) throw new Error('64-bit 子箱表頭截斷');
            const big = buf.readBigUInt64BE(ptr + 8);
            if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('子箱長度超過 safe integer');
            size = Number(big);
            headerSize = 16;
        }
        if (size < headerSize || ptr + size > buf.length) throw new Error(`子箱長度 ${size} 越出父容器`);
        yield { type, bytes: buf.subarray(ptr, ptr + size), con: buf.subarray(ptr + headerSize, ptr + size) };
        ptr += size;
    }
}

const toBuffer = (v, what) => {
    if (Buffer.isBuffer(v)) return v;
    if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    throw new ProtocolError(AERR.BAD_FRAME, `${what} 必須是 Buffer`);
};

// ── FIXD 的編解碼 ───────────────────────────────────────────
// 順序即形狀表 required 的順序;讀寫兩端以同一張表為準,內容裡不再帶鍵名

const putField = (parts, type, key, value) => {
    const kind = type[2] ?? fixedTypeOf(type[1]);
    if (kind === 'u64') {
        const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(value), 0); parts.push(b);
    } else if (kind === 'str') {
        const s = Buffer.from(String(value), 'utf8');
        const b = Buffer.alloc(2); b.writeUInt16BE(s.length, 0); parts.push(b, s);
    } else if (kind === 'bool') {
        parts.push(Buffer.from([value === true ? 1 : 0]));
    } else if (kind === 'idOrNull') {
        if (value === null) { parts.push(Buffer.from([0])); }
        else {
            const s = Buffer.from(String(value), 'utf8');
            const b = Buffer.alloc(3); b.writeUInt8(1, 0); b.writeUInt16BE(s.length, 1); parts.push(b, s);
        }
    } else {
        bad(type[0] ?? 'FIXD', `欄位 ${key} 沒有固定版面的編碼`);
    }
};

function encodeFixdFor(type, json) {
    const parts = [];
    for (const field of SHAPES[type].required) putField(parts, field, field[0], json[field[0]]);
    return Buffer.concat(parts);
}

function decodeFixd(type, body) {
    const out = {};
    let p = 0;
    for (const field of SHAPES[type].required) {
        const key = field[0];
        const kind = field[2] ?? fixedTypeOf(field[1]);
        if (kind === 'u64') {
            if (p + 8 > body.length) bad(type, `FIXD 的 ${key} 讀不出(內容 ${body.length} 位元組)`);
            out[key] = Number(body.readBigUInt64BE(p)); p += 8;
        } else if (kind === 'str') {
            if (p + 2 > body.length) bad(type, `FIXD 的 ${key} 讀不出(內容 ${body.length} 位元組)`);
            const len = body.readUInt16BE(p); p += 2;
            if (p + len > body.length) bad(type, `FIXD 的 ${key} 宣告 ${len} 位元組超出內容`);
            out[key] = body.subarray(p, p + len).toString('utf8'); p += len;
        } else if (kind === 'bool') {
            if (p + 1 > body.length) bad(type, `FIXD 的 ${key} 讀不出(內容 ${body.length} 位元組)`);
            out[key] = body[p] === 1; p += 1;
        } else if (kind === 'idOrNull') {
            if (p + 1 > body.length) bad(type, `FIXD 的 ${key} 讀不出(內容 ${body.length} 位元組)`);
            const present = body[p] === 1; p += 1;
            if (!present) { out[key] = null; continue; }
            if (p + 2 > body.length) bad(type, `FIXD 的 ${key} 讀不出(內容 ${body.length} 位元組)`);
            const len = body.readUInt16BE(p); p += 2;
            if (p + len > body.length) bad(type, `FIXD 的 ${key} 宣告 ${len} 位元組超出內容`);
            out[key] = body.subarray(p, p + len).toString('utf8'); p += len;
        } else {
            bad(type, `欄位 ${key} 沒有固定版面的編碼`);
        }
    }
    return out;
}

// 編一個控制幀(版次 2)。json = 中繼資料物件;data.entries = entry 物件陣列(各編為一個 TMSG);
// data.topics = serializeTopic() 的 TOPC bytes 陣列(整箱原樣裝載)。
// 必填欄位進 FIXD(依形狀表順序的固定版面);選填欄位進 OPTX(JSON;有才出現);
// 幀尾接 CHKS(CRC-32,涵蓋幀內 CHKS 之前的全部位元組)。
// 本地 API 不合格即拒:欄位形狀、JSON 上限、單幀上限在編碼端就擋下,錯誤回到呼叫端而非對端
export function encodeFrame(type, json = {}, { entries = [], topics = [], layout = LAYOUT_VERSION } = {}) {
    if (!isDefinedFrame(type)) {
        throw new ProtocolError(AERR.BAD_FRAME, `未定義的幀型別: ${type}`);
    }
    validateShape(type, json ?? {}, entries, topics);
    if (layout === 1) {                            // 版次 1:JSON leaf、無 CHKS(給宣告版次 1 的對端)
        let legacy;
        try { legacy = JSON.stringify(json ?? {}); } catch (e) {
            throw new ProtocolError(AERR.BAD_FRAME, `${type}:JSON 無法序列化(${e.message})`);
        }
        const legacyBody = Buffer.from(legacy, 'utf8');
        if (legacyBody.length > DEFAULT_MAX_JSON_BYTES) {
            throw new ProtocolError(AERR.BAD_FRAME, `${type}:JSON leaf ${legacyBody.length} 位元組超過上限 ${DEFAULT_MAX_JSON_BYTES}`);
        }
        const legacyParts = [BoxWriter.encode(BoxWriter.leaf(JSON_BOX, legacyBody))];
        for (const entry of entries) {
            try { legacyParts.push(ContextBoxFile.encodeEntry(entry)); } catch (e) {
                throw new ProtocolError(AERR.BAD_FRAME, `${type}:TMSG 編碼失敗(${e.message})`);
            }
        }
        for (const topic of topics) {
            const bytes = toBuffer(topic, `${type}:TOPC`);
            let head;
            try { head = decodeFrameHeader(bytes); } catch (e) { head = null; }
            if (!head || head.type !== BOX_TYPE.TOPC) throw new ProtocolError(AERR.BAD_FRAME, `${type}:topics 項必須是完整的 TOPC box`);
            legacyParts.push(bytes);
        }
        const legacyFrame = encodeRawFrame(type, Buffer.concat(legacyParts));
        if (legacyFrame.length > DEFAULT_MAX_FRAME_BYTES) {
            throw new ProtocolError(AERR.BAD_FRAME, `${type}:幀長度 ${legacyFrame.length} 超過上限 ${DEFAULT_MAX_FRAME_BYTES}`);
        }
        return legacyFrame;
    }

    const parts = [BoxWriter.encode(BoxWriter.leaf(FIXD_BOX, encodeFixdFor(type, json ?? {})))];
    // OPTX 裝「FIXD 以外的全部鍵」:形狀表上的選填欄位,加上未知的鍵(前向相容 —— 與版次 1 一樣原樣保留)
    const requiredKeys = new Set(SHAPES[type].required.map(([key]) => key));
    const optionalKeys = Object.keys(json ?? {}).filter(key => !requiredKeys.has(key));
    if (optionalKeys.length > 0) {
        let text;
        try {
            text = JSON.stringify(Object.fromEntries(optionalKeys.map(key => [key, json[key]])));
        } catch (e) {
            throw new ProtocolError(AERR.BAD_FRAME, `${type}:OPTX 無法序列化(${e.message})`);
        }
        const body = Buffer.from(text, 'utf8');
        if (body.length > DEFAULT_MAX_JSON_BYTES) {
            throw new ProtocolError(AERR.BAD_FRAME, `${type}:OPTX ${body.length} 位元組超過上限 ${DEFAULT_MAX_JSON_BYTES}`);
        }
        parts.push(BoxWriter.encode(BoxWriter.leaf(OPTX_BOX, body)));
    }
    for (const entry of entries) {
        try {
            parts.push(ContextBoxFile.encodeEntry(entry));
        } catch (e) {
            throw new ProtocolError(AERR.BAD_FRAME, `${type}:TMSG 編碼失敗(${e.message})`);
        }
    }
    for (const topic of topics) {
        const bytes = toBuffer(topic, `${type}:TOPC`);
        let head;
        try { head = decodeFrameHeader(bytes); } catch (e) { head = null; }
        if (!head || head.type !== BOX_TYPE.TOPC) throw new ProtocolError(AERR.BAD_FRAME, `${type}:topics 項必須是完整的 TOPC box`);
        parts.push(bytes);
    }
    const payload = Buffer.concat(parts);
    const crcBox = Buffer.alloc(13);
    crcBox.writeUInt32BE(13, 0);
    crcBox.write('CHKS', 4, 'ascii');
    crcBox.writeUInt8(1, 8);                              // 演算法代號 1 = CRC-32
    crcBox.writeUInt32BE(crc32(payload) >>> 0, 9);
    parts.push(crcBox);

    const frame = encodeRawFrame(type, Buffer.concat(parts));
    if (frame.length > DEFAULT_MAX_FRAME_BYTES) {
        throw new ProtocolError(AERR.BAD_FRAME, `${type}:幀長度 ${frame.length} 超過上限 ${DEFAULT_MAX_FRAME_BYTES}`);
    }
    return frame;
}

// 解一個已收齊的完整幀 → { type, json, entries, topics, layout }
// json:中繼資料(版次 2 = FIXD + OPTX 的合成;版次 1 = JSON leaf,含未知的鍵);
// entries:解碼後的 §3 entry;topics:TOPC box 的完整 bytes;layout:1 | 2。
// 未定義的幀型別(含保留的 IMPX)回傳 json = null —— 呼叫端整幀略過
export function decodeFrame(frame, { maxJsonBytes = DEFAULT_MAX_JSON_BYTES, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES } = {}) {
    let head;
    try {
        head = decodeFrameHeader(frame);
    } catch (e) {
        throw new ProtocolError(AERR.BAD_FRAME, `幀表頭不合格:${e instanceof FramerError ? e.code : e.message}`);
    }
    // 串流解幀器已在上限處攔下大幀;這裡再擋一次 —— 直接餵入完整緩衝區的呼叫路徑有同一道上界
    if (head.frameSize > maxFrameBytes) {
        throw new ProtocolError(AERR.BAD_FRAME, `幀長度 ${head.frameSize} 超過上限 ${maxFrameBytes}`);
    }
    const { type, payload } = head;
    if (!isDefinedFrame(type)) return { type, json: null, entries: [], topics: [], layout: null };

    // 子箱結構先整體驗過:損壞的幀在讀任何內容之前就被拒,錯誤一律是 BAD_FRAME
    let boxes;
    try {
        boxes = [...childBoxes(payload)];
    } catch (e) {
        bad(type, e.message);
    }

    let fixd = null, optx = null, jsonV1 = null, chks = null, jsonLeaves = 0;
    const entries = [], topics = [];
    for (const box of boxes) {
        if (box.type === FIXD_BOX) {
            if (fixd !== null) bad(type, 'FIXD 超過一個');
            fixd = box.con;
        } else if (box.type === OPTX_BOX) {
            if (optx !== null) bad(type, 'OPTX 超過一個');
            if (box.con.length > maxJsonBytes) bad(type, `OPTX ${box.con.length} 位元組超過上限 ${maxJsonBytes}`);
            try {
                optx = JSON.parse(box.con.toString('utf8'));
            } catch {
                bad(type, 'OPTX 不是合法的 JSON');
            }
            if (!isPlainObject(optx)) bad(type, 'OPTX 必須是物件');
        } else if (box.type === JSON_BOX) {
            if (box.con.length > maxJsonBytes) bad(type, `JSON leaf ${box.con.length} 位元組超過上限 ${maxJsonBytes}`);
            if (++jsonLeaves > 1) bad(type, 'JSON leaf 超過一個');
            try {
                jsonV1 = JSON.parse(box.con.toString('utf8'));
            } catch {
                bad(type, 'JSON leaf 不是合法的 JSON');
            }
            if (!isPlainObject(jsonV1)) bad(type, 'JSON leaf 必須是物件');
        } else if (box.type === BOX_TYPE.MSG) {
            const entry = ContextBoxFile.decodeEntry(box.con);
            if (!entry || typeof entry.content !== 'string') bad(type, 'TMSG 缺少可解讀的 TMDH');
            // §3 的形狀:人類訊息沒有 authorEndpoint 這個欄位 —— entry 進、entry 出,逐欄位相同
            if (entry.authorEndpoint === undefined) delete entry.authorEndpoint;
            entries.push(entry);
        } else if (box.type === BOX_TYPE.TOPC) {
            topics.push(Buffer.from(box.bytes));      // 獨立副本:不受來源緩衝區後續重用影響
        } else if (box.type === 'CHKS') {
            if (chks !== null) bad(type, 'CHKS 超過一個');
            if (box.con.length !== 5) bad(type, `CHKS 的內容是 ${box.con.length} 個位元組(應為 5)`);
            if (box.con[0] !== 1) bad(type, `CHKS 的演算法代號不認得(${box.con[0]})`);
            chks = box.con;
        }
        // 其餘 4CC:略過(前向相容)
    }

    // 版次判別:有 FIXD = 版次 2;只有 JSON leaf = 版次 1。兩者都不存在 = 缺少中繼資料
    let json, layout;
    if (fixd !== null) {
        layout = 2;
        if (jsonV1 !== null) bad(type, 'FIXD 與 JSON leaf 不可並存');
        json = { ...decodeFixd(type, fixd), ...(optx ?? {}) };
    } else if (jsonV1 !== null) {
        layout = 1;
        json = jsonV1;
    } else {
        bad(type, '缺少中繼資料(FIXD 或 JSON leaf)');
    }

    // 幀的完整性:有 CHKS 就必須驗得起來,而且涵蓋 CHKS 之前的全部位元組(位置也要在幀尾)
    if (chks !== null) {
        const chksBox = boxes[boxes.length - 1];
        const covered = payload.length - chksBox.bytes.length;
        const actual = crc32(payload.subarray(0, covered)) >>> 0;
        const recorded = chks.readUInt32BE(1);
        if (recorded !== actual) {
            bad(type, `總和檢查不符(幀內記 ${recorded.toString(16).padStart(8, '0')},實際算出 ${actual.toString(16).padStart(8, '0')})`);
        }
    }

    validateShape(type, json, entries, topics);
    return { type, json, entries, topics, layout };
}

export default {
    FRAME, AERR, REPLY_OF, REQUEST_OF, QUERY_OPS, ProtocolError, ancpMajor, isDefinedFrame,
    LAYOUT_VERSION, encodeFrame, decodeFrame
};
