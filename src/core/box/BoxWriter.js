//BoxWriter.js
// box 序列化:{type(4CC), con:Buffer} → [4B size BE][4B type][con]
// 超過 32-bit 上限(或顯式指定 extended:true)自動採 64-bit extended header:
//   [4B size32=1][4B type][8B BigUInt64BE totalSize][con]
// 巢狀 children 遞迴組裝(容器 box 的 con = 子 box 串接)
// 與 HeaderParser 的讀取格式嚴格互為鏡像

import { isValidFourCC } from './HeaderParser.js';

const MAX_UINT32 = 0xffffffff;

export class BoxWriter {
    // 把單個 box(含巢狀 children)序列化為 Buffer
    static encode(box) {
        // 合法性檢查:4CC 必須剛好 4 個可列印 ASCII 字元(與 HeaderParser 讀取端一致)
        if (!isValidFourCC(box?.type)) {
            throw new Error(
                `非法 4CC 型別 (必須 4 個可列印 ASCII 字元): type="${box?.type}", length=${box?.type?.length}`
            );
        }

        const con = box.children && box.children.length > 0
            ? Buffer.concat(box.children.map(child => this.encode(child)))
            : (Buffer.isBuffer(box.con) ? box.con : Buffer.alloc(0));

        const useExtended = box.extended === true || (8 + con.length) > MAX_UINT32;
        if (useExtended) {
            const total = BigInt(16) + BigInt(con.length);
            const head = Buffer.alloc(16);
            head.writeUInt32BE(1, 0);              // size32 == 1 → 64-bit extended size
            head.write(box.type, 4, 8, 'ascii');
            head.writeBigUInt64BE(total, 8);
            return Buffer.concat([head, con]);
        }

        const head = Buffer.alloc(8);
        head.writeUInt32BE(8 + con.length, 0);     // size 含 header
        head.write(box.type, 4, 8, 'ascii');       // 4CC

        return Buffer.concat([head, con]);
    }

    // 把 box 樹序列化為檔案內容(頂層可放多個 box,本專案習慣單一根容器)
    static encodeAll(boxes) {
        return Buffer.concat(boxes.map(box => this.encode(box)));
    }

    // 建立容器 box(帶 children)的便捷工廠
    static container(type, children, opts = {}) {
        return opts.extended ? { type, children, extended: true } : { type, children };
    }

    // 建立葉 box(帶任意 con)的便捷工廠
    static leaf(type, con, opts = {}) {
        return opts.extended ? { type, con, extended: true } : { type, con };
    }
}

export default BoxWriter;
