// ancp.mjs — ANCP 觀察事件編解碼器(可獨立拔掉、零依賴、無 I/O)
// 契約:createEventCodec(transport, endpointId) → { encode(event), decode(bytes) }
//   transport:公開 ctx.transport 或 'up70' 套件根入口對應的傳輸函式庫
//   (需要 encodeFrame / decodeFrame / FRAME.DLVR;本模組不 import 核心原始碼)
// 定位:唯讀、只供觀察。把協作運行事件裝進既有 DLVR 幀的「一筆 entry.meta」(PMET 箱),
//   單獨固定頻道 —— 只做轉換示範,不進對話;不新增 4CC;不作為動作或授權來源。
// 驗證:只傳 allowlist 欄位;形狀不合格、缺少欄位或帶額外欄位一律拒絕。
//   錯誤訊息為繁體中文,不帶傳入值。

// 運行事件的 allowlist 欄位(順序即 encode 輸出欄位的順序)
const FIELDS = Object.freeze([
    'schema', 'id', 'agentId', 'taskId', 'correlationId', 'causationId',
    'type', 'source', 'at', 'step', 'attempt', 'deadline', 'ttl'
]);
const FIELD_SET = new Set(FIELDS);
export const SCHEMA_VERSION = 1;

const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = v => typeof v === 'string' && UUID_RE.test(v);
const isToken = v => typeof v === 'string' && TOKEN_RE.test(v);
const isCount = v => Number.isSafeInteger(v) && v >= 0;
// 普通資料物件:自有鍵、原型為 Object.prototype 或 null(拒絕 class 實例與外部原型)
const isPlainObject = v => typeof v === 'object' && v !== null && !Array.isArray(v)
    && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

// 單獨固定頻道:觀察事件與對話訊息走不同的路,接收端按頻道辨識
const CHANNEL = 'ancp:observe';

const bad = message => { throw new Error(`觀察事件不合格:${message}`); };

function fail(message, ok) { if (!ok) bad(message); }

// 嚴格驗證:恰為 allowlist 欄位、形狀逐項合格。回傳按 FIELDS 順序排列的新物件。
// 僅接受自有的純資料欄位，不觸發 getter。
function validateEvent(event) {
    if (!isPlainObject(event)) bad('事件必須是純物件');
    for (const key of Reflect.ownKeys(event)) if (!FIELD_SET.has(key)) bad('事件含有不允許的欄位');
    const snapshot = {};
    for (const field of FIELDS) {
        const desc = Object.getOwnPropertyDescriptor(event, field);
        if (!desc) bad('事件缺少必填欄位');
        if (!desc.enumerable || !Object.hasOwn(desc, 'value')) bad('事件必須是純物件');
        snapshot[field] = desc.value;
    }
    fail('schema 版本不符', snapshot.schema === SCHEMA_VERSION);
    for (const field of ['id', 'taskId', 'correlationId']) fail(`${field} 必須是 UUID`, isUuid(snapshot[field]));
    fail('causationId 必須是 UUID 或 null', snapshot.causationId === null || isUuid(snapshot.causationId));
    for (const field of ['agentId', 'type', 'source']) fail(`${field} 必須是 token`, isToken(snapshot[field]));
    for (const field of ['at', 'step', 'attempt', 'deadline', 'ttl']) fail(`${field} 必須是非負安全整數`, isCount(snapshot[field]));
    return snapshot;
}

// transport 的形狀檢查(注入邊界):需要幀編解碼與 DLVR 常數
function validateTransport(transport) {
    if (!isPlainObject(transport)) throw new Error('transport 必須是物件');
    if (typeof transport.encodeFrame !== 'function') throw new Error('transport 必須提供 encodeFrame');
    if (typeof transport.decodeFrame !== 'function') throw new Error('transport 必須提供 decodeFrame');
    if (transport.FRAME?.DLVR !== 'DLVR') throw new Error('transport 必須提供 FRAME.DLVR');
}

export function createEventCodec(transport, endpointId = 'audit:events') {
    validateTransport(transport);
    if (typeof endpointId !== 'string' || endpointId.length === 0 || endpointId.length > 256) {
        throw new Error('endpointId 必須是長度 1–256 的字串');
    }

    return {
        // 事件 → DLVR 幀 bytes:一筆 entry,事件在 entry.meta(PMET 箱);幀 json 帶 DLVR 必填欄位
        encode(event) {
            const e = validateEvent(event);
            const frame = transport.encodeFrame(transport.FRAME.DLVR, {
                correlationId: e.correlationId,
                endpointId,
                channelId: CHANNEL,
                topicId: null
            }, {
                entries: [{
                    id: e.id,
                    authorId: e.agentId,
                    content: '',
                    timestamp: e.at,
                    meta: e
                }]
            });
            return frame instanceof Uint8Array ? frame : Buffer.from(frame);
        },

        // bytes → 事件:只認 DLVR 幀、恰一筆 entry;外層(幀 json、entry 欄位)與內層(meta 事件)
        // 逐項一致才放行;其餘一律拒絕。entry 欄位各讀一次,比對都用已驗證的事件快照。
        decode(bytes) {
            const frame = transport.decodeFrame(bytes);
            if (frame.type !== transport.FRAME.DLVR) bad('幀型別不符');
            if (!Array.isArray(frame.entries) || frame.entries.length !== 1) bad('entry 數量不符');
            const json = frame.json;
            if (!isPlainObject(json)) bad('幀中繼資料必須是純物件');
            if (json.endpointId !== endpointId) bad('幀的端點不符');
            if (json.channelId !== CHANNEL) bad('幀的頻道不符');
            if (json.topicId !== null) bad('幀的 topicId 必須是 null');
            const { id, authorId, content, timestamp, meta } = frame.entries[0];
            const e = validateEvent(meta);
            if (json.correlationId !== e.correlationId) bad('幀的 correlationId 與事件不一致');
            if (id !== e.id) bad('entry 的 id 與事件不一致');
            if (authorId !== e.agentId) bad('entry 的 authorId 與事件不一致');
            if (content !== '') bad('entry 的 content 必須是空字串');
            if (timestamp !== e.at) bad('entry 的 timestamp 與事件不一致');
            return e;
        }
    };
}

export default createEventCodec;
