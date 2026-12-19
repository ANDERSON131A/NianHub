//HeaderParser.js
// 移植自 MP4/ISO-BMFF HeaderParser 概念:box = [4B size][4B type(4CC)][content]
// head 解析後不可變(以 Object.freeze 實現原 readonly 語義)
// 三種 size 模式齊備:32-bit / size32==1 → 64-bit extended / size32==0 → EOF
// 由抽象讀取器建立(RandomReader),本專案 fd 或 Buffer 來源皆可

// 合法 4CC 檢核:剛好 4 個可列印 ASCII 位元組(0x20–0x7E),排除控制字元與 NUL
export function isValidFourCC(input) {
    if (Buffer.isBuffer(input)) {
        if (input.length !== 4) return false;
        for (let i = 0; i < 4; i++) {
            const b = input[i];
            if (b < 0x20 || b > 0x7e) return false;
        }
        return true;
    }
    if (typeof input !== 'string' || input.length !== 4) return false;
    for (let i = 0; i < 4; i++) {
        const c = input.charCodeAt(i);
        if (c < 0x20 || c > 0x7e) return false;
    }
    return true;
}

export class HeaderParser {
    // 使用凍結確保數據解析後不可變(原 TS readonly 語義)
    constructor(offset, boxType, boxSize, headerSize) {
        this.offset = offset;          // Box 的絕對起始位置
        this.boxType = boxType;        // 四個字符的標籤 (4CC)
        this.boxSize = boxSize;        // Box 總長度 (含 Header)
        this.headerSize = headerSize;  // Header 長度 (8 或 16)
        this.contentOffset = this.offset + this.headerSize; // 數據內容的絕對起始位置
        this.nextHeader = this.offset + this.boxSize;       // 下一個 Box 的起始位置
        Object.freeze(this);
    }

    // 由抽象讀取器建立(本專案 FdRandomReader 或 BufferRandomReader 皆可)
    static async fromReader(reader, offset) {
        const { size, type, headerSize } = await this.readHeader(reader, offset);
        return new HeaderParser(offset, type, size, headerSize);
    }

    static async readHeader(reader, offset) {
        // --- 1️⃣ 讀取基本 Header (8 bytes) ---
        const buf8 = await reader.read(offset, 8);

        if (buf8.length < 8) {
            throw new Error(
                `Header 讀取失敗: offset=0x${offset.toString(16)}`
            );
        }

        // --- 2️⃣ 解析 size & type ---
        const size32 = buf8.readUInt32BE(0);
        const typeBytes = buf8.subarray(4, 8);
        if (!isValidFourCC(typeBytes)) {
            throw new Error(
                `非法 4CC 型別 (需為 4 個可列印 ASCII): offset=0x${offset.toString(16)}, hex=${typeBytes.toString('hex')}`
            );
        }
        const type = typeBytes.toString("ascii");

        let finalSize;
        let headerSize;

        // --- 3️⃣ 判斷 size 類型 ---
        if (size32 === 1) {
            // ===== 64-bit extended size =====
            const bufExt = await reader.read(offset + 8, 8);
            if (bufExt.length < 8) {
                throw new Error(
                    `Extended size 讀取失敗: offset=0x${offset.toString(16)}`
                );
            }

            const sizeBig = bufExt.readBigUInt64BE(0);

            // ⚠️ JS number 安全檢查
            if (sizeBig > BigInt(Number.MAX_SAFE_INTEGER)) {
                throw new Error(
                    `Box size 超過 JS 安全範圍: ${sizeBig.toString()}`
                );
            }

            finalSize = Number(sizeBig);
            headerSize = 16;

        } else if (size32 === 0) {
            // ===== box extends to EOF =====
            finalSize = reader.size - offset;

            if (finalSize <= 0) {
                throw new Error(
                    `非法 box size (EOF 模式): offset=0x${offset.toString(16)}`
                );
            }

            headerSize = 8;

        } else {
            // ===== normal 32-bit size =====
            finalSize = size32;
            headerSize = 8;
        }

        // --- 4️⃣ 合法性檢查 ---
        if (finalSize < headerSize) {
            throw new Error(
                `非法 box size (小於 header): size=${finalSize}, header=${headerSize}`
            );
        }

        const end = offset + finalSize;

        if (end > reader.size) {
            throw new Error(
                `Box 超出文件範圍: end=0x${end.toString(16)}, fileSize=0x${reader.size.toString(16)}`
            );
        }

        // --- 5️⃣ 返回結果 ---
        return {
            size: finalSize,
            type,
            headerSize,
        };
    }

    toLog() {
        const hexOffset = `0x${this.offset
            .toString(16)
            .toUpperCase()
            .padStart(8, "0")}`;

        const hexNext = `0x${this.nextHeader
            .toString(16)
            .toUpperCase()
            .padStart(8, "0")}`;

        const type = this.boxType.replace(/\s/g, "_");

        return `[${type.padEnd(4)}] Offset: ${hexOffset} | Size: ${this.boxSize
            .toString()
            .padStart(10)} | Next: ${hexNext}`;
    }
}

export default HeaderParser;
