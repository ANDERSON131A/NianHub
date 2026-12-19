//MockCliHistory.js
// mock-cli 平台的頻道歷史(記憶體版 HistoryProvider)
// 契約: fetchRecentMessages(channelId, limit) → 新→舊的 [{ id, authorId, content, timestamp, replyToId, origin, isBot }]
//   origin:{ platform, channelId } 訊息來源;isBot:由本平台機器人身分發出者
// 核心的 TopicDemuxer 只依賴這個契約,平台細節全留在本層

export default class MockCliHistory {
    constructor() {
        this.channels = new Map(); // channelId → 訊息陣列
    }

    // 記錄一則訊息(保留 id 與 replyToId,供冷啟動重建還原 reply 鏈)
    record(channelId, entry) {
        if (!this.channels.has(channelId)) this.channels.set(channelId, []);
        this.channels.get(channelId).push({
            id: entry.id ?? null,
            authorId: String(entry.authorId),
            content: String(entry.content),
            timestamp: entry.timestamp ?? Date.now(),
            replyToId: entry.replyToId ?? null,
            origin: entry.origin ?? null,
            isBot: entry.isBot ?? false
        });
    }

    // 回傳新→舊排列的近期訊息(與原 mock 平台 fetch 後的排序一致)
    async fetchRecentMessages(channelId, limit = 100) {
        const list = this.channels.get(String(channelId)) ?? [];
        return list.slice(-limit).reverse();
    }

    // 刪除該頻道最近 count 則訊息(模擬平台的批次刪除能力;purge 活動的執行者)。
    // 回傳實際刪除的則數。被刪除的內容不留下任何紀錄 —— 平台上的訊息消失了
    removeRecent(channelId, count) {
        const list = this.channels.get(String(channelId));
        if (!list || !(count > 0)) return 0;
        const removed = Math.min(Math.floor(count), list.length);
        if (removed === 0) return 0;
        list.splice(list.length - removed, removed);
        return removed;
    }
}
