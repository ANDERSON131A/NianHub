// index.js — 傳輸層對外的單一入口:內核把它原樣交給插件(ctx.transport)
// 插件據此與核心說同一種語言(ANCP §8),不必以相對路徑 import 核心原始檔 ——
// 打包後的部署只有 dist 而沒有 src/,插件仍然拿得到協議與連線階段。
// 內容全是純資料(沒有內核狀態),開放給插件不違反「插件拿不到內核內部物件」的隔離原則。

import { DEFAULT_MAX_FRAME_BYTES } from '../box/StreamBoxFramer.js';
import StandardMessage from '../StandardMessage.js';
import {
    AERR, ANCP_MAJOR, FRAME, JSON_BOX, MAX_ID_CHARS, MAX_TEXT_CHARS, QUERY_OPS, REPLY_OF, REQUEST_OF,
    ProtocolError, ancpMajor, isDefinedFrame, encodeFrame, decodeFrame, DEFAULT_MAX_JSON_BYTES
} from './protocol.js';
import {
    AncpSession, CLOSE_GRACE_MS, DEFAULT_ACK_TIMEOUT_MS, DEFAULT_HEARTBEAT_MS,
    HANDSHAKE_TIMEOUT_MS, LEASE_FACTOR, MAX_PENDING
} from './session.js';

export const TRANSPORT_API = Object.freeze({
    // 幀編解碼(docs/ancp.md §8.1–8.3)
    FRAME, AERR, REPLY_OF, REQUEST_OF, QUERY_OPS, ANCP_MAJOR,
    JSON_BOX, DEFAULT_MAX_JSON_BYTES, MAX_ID_CHARS, MAX_TEXT_CHARS, DEFAULT_MAX_FRAME_BYTES,
    ProtocolError, ancpMajor, isDefinedFrame, encodeFrame, decodeFrame,
    // 連線階段(§8.4):掛在任一 Duplex 上
    AncpSession, DEFAULT_HEARTBEAT_MS, DEFAULT_ACK_TIMEOUT_MS, HANDSHAKE_TIMEOUT_MS, MAX_PENDING, LEASE_FACTOR, CLOSE_GRACE_MS,
    // 平台訊息的標準形狀:遠端平台的入向訊息據此組成,再以 ctx.forward 送進管線
    StandardMessage
});

// 具名匯出:與命名空間的鍵一一對應(插件與 worker 兩種寫法都可用)
export {
    AERR, ANCP_MAJOR, FRAME, JSON_BOX, MAX_ID_CHARS, MAX_TEXT_CHARS, QUERY_OPS, REPLY_OF, REQUEST_OF,
    ProtocolError, ancpMajor, isDefinedFrame, encodeFrame, decodeFrame, DEFAULT_MAX_JSON_BYTES
} from './protocol.js';
export { DEFAULT_MAX_FRAME_BYTES } from '../box/StreamBoxFramer.js';
export {
    AncpSession, CLOSE_GRACE_MS, DEFAULT_ACK_TIMEOUT_MS, DEFAULT_HEARTBEAT_MS, HANDSHAKE_TIMEOUT_MS, LEASE_FACTOR, MAX_PENDING
} from './session.js';
export { StandardMessage };

export default TRANSPORT_API;
