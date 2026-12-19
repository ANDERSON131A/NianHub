// atomicWrite.js — 原子檔案寫入(同目錄暫存 → fsync → rename)
// 原理:生產資料(.cbox / userlist.json)承載唯一一份持久化結構。寫入先落到
// 同目錄的獨立暫存檔並以 fsync 刷盤,再由作業系統原子替換目標路徑 ——
// 磁碟上在任何時刻都只存在完整舊版或完整新版;任一步驟失敗時主動清除暫存檔,
// 原檔位元組原封不動。
// Windows 上目標檔被短暫讀取或同時重命名時,rename 可能拋出瞬時 EPERM/EBUSY/EACCES,
// 對這三類暫時性鎖定進行有限次短退避重試,其餘錯誤立即回報。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export async function atomicWrite(filePath, data, opts = {}) {
    const resolved = path.resolve(filePath);
    const dir = path.dirname(resolved);
    const base = path.basename(resolved);
    const fsOps = opts.fs ?? fs.promises;
    const maxRetries = opts.renameRetries ?? 5;
    const baseDelayMs = opts.renameRetryDelayMs ?? 15;
    const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
    const tmpPath = path.join(dir, `.${base}.tmp.${suffix}`);

    await fsOps.mkdir(dir, { recursive: true });

    let handle = null;
    try {
        handle = await fsOps.open(tmpPath, 'w');
        await handle.writeFile(data, opts.encoding);
        await handle.sync();
        await handle.close();
        handle = null;

        let attempt = 0;
        while (true) {
            try {
                await fsOps.rename(tmpPath, resolved);
                break;
            } catch (err) {
                if (TRANSIENT_RENAME_CODES.has(err?.code) && attempt < maxRetries) {
                    attempt++;
                    await sleep(baseDelayMs * attempt);
                    continue;
                }
                throw err;
            }
        }
    } catch (err) {
        if (handle) await handle.close().catch(() => {});
        await fsOps.unlink(tmpPath).catch(() => {});
        throw err;
    }
}

export default atomicWrite;
