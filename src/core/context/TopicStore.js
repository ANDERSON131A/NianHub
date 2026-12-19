// TopicStore.js — 話題容器持久化儲存契約與預設實作
// 契約:{ load(channelId) → Promise<{ meta, topics, integrity, damage? }>, save(channelId, topics, lastUpdated) → Promise<void>,
//        channels()? → Promise<string[]> }
// TopicDemuxer 僅透過本介面讀寫話題容器:
//   - FileTopicStore   : 預設磁碟實作(以實例級 dataDir 包裝 ContextBoxFile + atomicWrite)
//   - MemoryTopicStore : 純記憶體實作(無磁碟環境、重放與隔離測試使用,採快照隔離防共享突變)
// channels()(選填):儲存層看得到哪些頻道 —— 只列表、不載入。有的實作不提供,分群器的頻道清單就只列已載入的
//
// 原檔先保留、再寫新的(FileTopicStore):
//   load 遇到有損壞的容器檔時,回傳值的 damage 記著哪裡讀不到(讀得到的內容照常回傳),包括檔尾總和檢查對不上;
//   檔案讀不到而拋錯時,回傳空容器 + damage(kind = 'unreadable')—— 兩種情形分群器都照常運作
//   (讀到的照用、其餘以頻道歷史重建)。這個頻道的原檔在下一次 save 之前先改名成
//   <頻道>.cbox.<kind>-<時間戳>,之後才寫新的;改名失敗 = 這一次 save 失敗,原檔一個位元組都不動。
//   保留檔屬於生產資料:核心不載入它,backup-data.sh 會備份,確認救回之後由人刪除
// 沒有總和檢查的舊檔(integrity = 'unverified')不算損壞:照常載入,下一次寫入的就是帶總和檢查的新檔

import fs from 'node:fs';
import path from 'node:path';
import ContextBoxFile from '../box/ContextBoxFile.js';
import { resolveDataDir } from '../dataDir.js';
import { fallbackLogger } from '../Logger.js';

// 保留檔名稱裡的時間戳:YYYYMMDD-HHMMSS,時區與日誌相同(Asia/Taipei),方便對照
const stamp = date => date.toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' })
    .replace(/\D/g, '').replace(/^(\d{8})(\d{6})$/, '$1-$2');

export class FileTopicStore {
    // logger:由組裝端注入(與內核共用等級與輸出串流),轉交給容器檔的讀取;單獨建構時用預設日誌器
    constructor({ dataDir, logger = null } = {}) {
        this.dataDir = dataDir;
        this.logger = logger ?? fallbackLogger('cbox');
        this._damaged = new Map();      // channelId → damage:載入時發現、下一次寫入前要先把原檔保留
    }

    async load(channelId) {
        const key = String(channelId);
        let rec;
        try {
            rec = await ContextBoxFile.loadTopics(channelId, { dataDir: this.dataDir, logger: this.logger });
        } catch (error) {
            // 讀不到(I/O 錯誤、權限、被別的行程鎖住):以空容器繼續,分群器會以頻道歷史重建。
            // 原檔同樣不能被改寫覆蓋 —— 留待下一次寫入前保留
            rec = {
                meta: null, topics: [], integrity: 'unverified',
                damage: { kind: 'unreadable', issues: [`讀取失敗(${error?.code ?? error?.name ?? '未知錯誤'})`], topicsLoaded: 0, topicsSkipped: 0, entriesDropped: 0 }
            };
        }
        if (rec.damage) {
            rec.damage.kind ??= 'damaged';
            rec.damage.kept = true;     // 這個頻道的原檔會在下一次寫入前改名保留
            this._damaged.set(key, rec.damage);
        } else {
            this._damaged.delete(key);
        }
        return rec;
    }

    // 資料目錄裡有容器的頻道:*.cbox 與舊式的 *_cab.json。只列表、不載入。
    // 保留檔(<頻道>.cbox.damaged-…、.unreadable-…)不算 —— 那是被保留下來的原檔,不是另一個頻道
    async channels() {
        let names;
        try {
            names = await fs.promises.readdir(resolveDataDir(this.dataDir));
        } catch (error) {
            if (error.code === 'ENOENT') return [];       // 還沒有任何頻道落過盤
            throw error;
        }
        const ids = new Set();
        for (const name of names) {
            if (name.endsWith('.cbox')) ids.add(name.slice(0, -'.cbox'.length));
            else if (name.endsWith('_cab.json')) ids.add(name.slice(0, -'_cab.json'.length));
        }
        return [...ids].sort();
    }

    // 只讀指定話題的 entry(4.5 後半的延遲載入):歸檔話題的內容留在磁碟,記憶體被驅逐後由此讀回。
    async readTopicEntries(channelId, topicIds) {
        return ContextBoxFile.readTopicEntries(channelId, topicIds, { dataDir: this.dataDir, logger: this.logger });
    }

    async save(channelId, topics, lastUpdated = Date.now()) {
        const key = String(channelId);
        const damage = this._damaged.get(key);
        if (damage) {
            await this._keepOriginal(channelId, damage.kind);
            this._damaged.delete(key);
        }
        return ContextBoxFile.saveTopics(channelId, topics, lastUpdated, { dataDir: this.dataDir });
    }

    // 把載入時有問題的原檔改名保留。原檔已經不在就什麼都不做;改名失敗就讓錯誤往上拋(本次寫入失敗)
    async _keepOriginal(channelId, kind) {
        const original = ContextBoxFile.filePath(channelId, this.dataDir);
        const exists = await fs.promises.access(original).then(() => true, error => {
            if (error.code === 'ENOENT') return false;
            throw error;
        });
        if (!exists) return null;
        const base = `${original}.${kind}-${stamp(new Date(Date.now()))}`;
        let target = base;
        for (let n = 2; fs.existsSync(target); n++) target = `${base}.${n}`;     // 同一秒內保留多次:名稱遞增,不覆蓋
        await fs.promises.rename(original, target);
        return path.basename(target);
    }
}

export class MemoryTopicStore {
    constructor() {
        this._channels = new Map();
    }

    async load(channelId) {
        const key = String(channelId);
        const rec = this._channels.get(key);
        if (!rec) return { meta: null, topics: [] };
        return {
            meta: { channelId: key, lastUpdated: rec.lastUpdated },
            topics: structuredClone(rec.topics),
            fromV1: false
        };
    }

    async readTopicEntries(channelId, topicIds) {
        const rec = this._channels.get(String(channelId));
        const out = new Map();
        if (!rec) return out;
        for (const t of rec.topics) {
            if (topicIds.map(String).includes(t.topicId)) out.set(String(t.topicId), structuredClone(t.msgs ?? []));
        }
        return out;
    }

    async save(channelId, topics, lastUpdated = Date.now()) {
        const key = String(channelId);
        this._channels.set(key, {
            lastUpdated,
            topics: structuredClone(topics ?? [])
        });
    }

    channels() {
        return [...this._channels.keys()];
    }
}

export default FileTopicStore;
