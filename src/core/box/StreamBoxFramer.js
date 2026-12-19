// StreamBoxFramer.js — ANCP 連續位元組流增量解幀器(stdio / TCP / Unix Socket 共用底座)
// 原理:BoxReader 仰賴已知總大小的隨機讀取器(RandomReader),適合磁碟與完整記憶體緩衝;
// 跨進程串流傳輸則是連續片段流(可能單 byte 切分、半個表頭、多幀黏包)。
// 本解幀器依 ISO-BMFF [4B size BE][4B 4CC][con] 邊界即時切分完整幀,並於收齊前
// 即驗證 4CC 合法性、最小長度與 maxFrameBytes 上限,阻擋惡意大幀造成記憶體耗盡。

import { isValidFourCC } from './HeaderParser.js';
import BoxWriter from './BoxWriter.js';

export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;   // 16 MiB

export class FramerError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'FramerError';
        this.code = code;
    }
}

export class StreamBoxFramer {
    constructor({ maxFrameBytes = DEFAULT_MAX_FRAME_BYTES } = {}) {
        if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 8) {
            throw new Error(`StreamBoxFramer: maxFrameBytes 必須為 >= 8 的安全整數(收到 ${maxFrameBytes})`);
        }
        this.maxFrameBytes = maxFrameBytes;
        this._buf = Buffer.alloc(0);
    }

    get bufferedBytes() {
        return this._buf.length;
    }

    reset() {
        this._buf = Buffer.alloc(0);
    }

    // 餵入任意切分的位元組片段,回傳本次收齊的完整 ANCP 幀 Buffer 陣列
    push(chunk) {
        if (chunk == null || chunk.length === 0) return [];
        const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        this._buf = this._buf.length === 0 ? piece : Buffer.concat([this._buf, piece]);

        const frames = [];
        while (this._buf.length >= 8) {
            const size32 = this._buf.readUInt32BE(0);
            const typeBytes = this._buf.subarray(4, 8);
            if (!isValidFourCC(typeBytes)) {
                this.reset();
                throw new FramerError('INVALID_4CC', `串流幀含非法 4CC: hex=${typeBytes.toString('hex')}`);
            }

            let frameSize;
            if (size32 === 0) {
                this.reset();
                throw new FramerError('EOF_MODE_UNSUPPORTED', '連續串流幀必須宣告明確長度(size32 不可為 0)');
            } else if (size32 === 1) {
                if (this._buf.length < 16) break;   // 64-bit extended header 尚未收齊
                const sizeBig = this._buf.readBigUInt64BE(8);
                if (sizeBig > BigInt(Number.MAX_SAFE_INTEGER) || sizeBig < 16n) {
                    this.reset();
                    throw new FramerError('INVALID_SIZE', `非法 64-bit 幀長度: ${sizeBig.toString()}`);
                }
                frameSize = Number(sizeBig);
            } else {
                if (size32 < 8) {
                    this.reset();
                    throw new FramerError('INVALID_SIZE', `非法 32-bit 幀長度(小於 8B 表頭): ${size32}`);
                }
                frameSize = size32;
            }

            // 先驗上限再等待收齊:立即拒絕超限大幀,保護記憶體上界
            if (frameSize > this.maxFrameBytes) {
                this.reset();
                throw new FramerError('FRAME_TOO_LARGE', `幀長度 ${frameSize} 超過上限 ${this.maxFrameBytes}`);
            }

            if (this._buf.length < frameSize) break;

            // 複製獨立幀切片,避免後續內部緩衝重用影響已吐出的幀
            frames.push(Buffer.from(this._buf.subarray(0, frameSize)));
            this._buf = this._buf.subarray(frameSize);
        }

        return frames;
    }
}

// 便捷編碼:4CC + payload Buffer/Uint8Array/string → 單一 ANCP 幀 Buffer
export function encodeFrame(type4cc, payload = Buffer.alloc(0), opts = {}) {
    const con = Buffer.isBuffer(payload)
        ? payload
        : (typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload));
    return BoxWriter.encode({ type: type4cc, con, extended: opts.extended === true });
}

// 便捷拆頭:已收齊的完整幀 → { type, headerSize, frameSize, payload }
export function decodeFrameHeader(frame) {
    if (!Buffer.isBuffer(frame) || frame.length < 8) {
        throw new FramerError('INVALID_FRAME', '幀長度不足 8 位元組');
    }
    const size32 = frame.readUInt32BE(0);
    const typeBytes = frame.subarray(4, 8);
    if (!isValidFourCC(typeBytes)) {
        throw new FramerError('INVALID_4CC', `非法 4CC: hex=${typeBytes.toString('hex')}`);
    }
    const headerSize = size32 === 1 ? 16 : 8;
    if (frame.length < headerSize) {
        throw new FramerError('INVALID_FRAME', `幀表頭截斷(需要 ${headerSize}B)`);
    }
    const frameSize = size32 === 1 ? Number(frame.readBigUInt64BE(8)) : size32;
    if (frameSize !== frame.length) {
        throw new FramerError('INVALID_SIZE', `宣告長度 ${frameSize} 與實際緩衝 ${frame.length} 不符`);
    }
    return {
        type: typeBytes.toString('ascii'),
        headerSize,
        frameSize,
        payload: frame.subarray(headerSize)
    };
}

export default StreamBoxFramer;
