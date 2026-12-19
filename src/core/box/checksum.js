// checksum.js — CRC-32(落盤檔尾端總和檢查的演算法)
// CRC-32,IEEE 802.3 多項式:反射式 0xEDB88320、初值 0xFFFFFFFF、結果再 XOR 0xFFFFFFFF,
// 與 zlib 的 crc32() 算出來的值相同。自己實作而不取 zlib:各版本的 Node 20 都有,不必挑小版本。
// 這是「位元組有沒有壞」的檢查,不是防竄改的簽章。
// 本模組是葉節點(不 import 任何核心模組)。

const TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    TABLE[n] = c;
}

// buf 的 CRC-32(0–0xFFFFFFFF)。可以分段算:seed 帶上一段的結果,初值 0
export function crc32(buf, seed = 0) {
    let c = (seed ^ 0xFFFFFFFF) >>> 0;
    for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}
