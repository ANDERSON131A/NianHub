// status-file.mjs — 無頭宿主的狀態檔(部署手冊「健康狀態」一章)
//
// 把狀態摘要寫成一份 JSON 檔,給監控腳本與部署端看。三個規則:
//   1. 原子寫入(同目錄暫存 → rename):讀的人不會讀到寫一半的內容
//   2. 內容變動時立刻寫 —— 運行時間(uptimeMs)每一刻都在變,不算變動
//   3. 沒有變動時,每 heartbeatMs 也寫一次:檔案裡的 updatedAt 持續前進;updatedAt 停住就是行程卡住或已經不在
// 寫入失敗只記一行錯誤(代碼),不影響宿主運行;下一次變動或下一次心跳再試

import fs from 'node:fs';

export const STATUS_HEARTBEAT_MS = 5000;

// 原子寫入(同目錄暫存 → rename):讀的人不會讀到寫一半的內容
export function writeFileAtomic(file, text) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
}

export function createStatusWriter({ file, heartbeatMs = STATUS_HEARTBEAT_MS, now = Date.now, log = () => {} }) {
    let lastKey = null;
    let lastWriteAt = -Infinity;
    return {
        // record:狀態摘要加上 ready / required / missing;final = true 時一定寫(關機前的最後一次)。回傳是否寫了
        write(record, { final = false } = {}) {
            const at = now();
            const key = JSON.stringify({ ...record, uptimeMs: 0 });
            if (!final && key === lastKey && at - lastWriteAt < heartbeatMs) return false;
            lastKey = key;
            lastWriteAt = at;
            try {
                writeFileAtomic(file, `${JSON.stringify({ ...record, updatedAt: at }, null, 2)}\n`);
                return true;
            } catch (error) {
                log(`狀態檔寫入失敗(${error.code ?? error.name})`);
                return false;
            }
        }
    };
}
