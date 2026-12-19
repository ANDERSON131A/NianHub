//RandomReader.js
// 隨機讀取器抽象:解析邏輯(HeaderParser/BoxReader)與資料來源解耦
// 原概念:本機 fd 或瀏覽器 Blob 皆可;本專案提供 fd 與記憶體 Buffer 兩種實作
// 契約: read(offset, length) → Buffer(長度可小於 length,代表檔案尾端不足)
//       size 為來源總長度

import fs from 'fs';

// 介面約定(僅文檔性質)
// class IRandomReader {
//   async read(offset, length) → Buffer
//   get size() → number
//   close()
// }

// 本機檔案的隨機讀取器(基於 fs FileHandle.read 的 position 參數)
export class FdRandomReader {
    constructor(fileHandle, size) {
        this.handle = fileHandle;
        this._size = size;
    }

    // 由路徑開啟並取得檔案大小
    static async open(filePath) {
        const handle = await fs.promises.open(filePath, 'r');
        const { size } = await handle.stat();
        return new FdRandomReader(handle, size);
    }

    get size() {
        return this._size;
    }

    async read(offset, length) {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await this.handle.read(buffer, 0, length, offset);
        return buffer.subarray(0, bytesRead);
    }

    close() {
        return this.handle.close();
    }
}

// 記憶體 Buffer 的隨機讀取器(測試 / 記憶體來源用)
export class BufferRandomReader {
    constructor(buffer) {
        this.buffer = buffer;
        this._size = buffer.length;
    }

    static from(buffer) {
        return new BufferRandomReader(buffer);
    }

    get size() {
        return this._size;
    }

    async read(offset, length) {
        // 比照 fd 語義:檔案尾端不足時回傳實際可讀長度
        const end = Math.min(offset + length, this.buffer.length);
        if (offset >= this.buffer.length || offset < 0) return Buffer.alloc(0);
        return this.buffer.subarray(offset, end);
    }

    close() {}
}
