//_helpers.js — 測試助手:假體注入、訊息工廠、輪詢等待
import StandardMessage from '../src/core/StandardMessage.js';
import Endpoint from '../src/core/endpoints/Endpoint.js';
import { createLogger } from '../src/core/Logger.js';

// 輪詢直到條件成立(端點派發是非同步的,沒有對外的完成 promise)
export async function waitFor(fn, timeout = 3000, interval = 15) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        try { const v = fn(); if (v) return v; } catch { /* 繼續等 */ }
        await new Promise(r => setTimeout(r, interval));
    }
    throw new Error('waitFor 逾時');
}

export const settle = (ms = 60) => new Promise(r => setTimeout(r, ms));

// 等一切靜止(條件等待,不是固定毫秒):接收 → 閘門 → 歸檔的管線裡沒有在途的訊息,端點的序列鏈也排空 ——
// 端點在 deliver 裡寫回的 entry 所觸發的後續派發,hub.drain() 會一併等到。固定的等待只在「觀察一段時間內
// 沒有發生某件事」時才需要;等某件事完成,用這個或 waitFor
export async function settled(kernel) {
    await kernel.gateway.whenIdle?.();
    await kernel.userService.whenIdle?.();
    await kernel.hub.drain();
    await kernel.gateway.whenIdle?.();
}

// 等防抖落盤完成:沒有頻道待寫入、也沒有頻道在退避重試(以狀態摘要的 persist 為準;逾時則拋錯)
export async function flushed(kernel, timeout = 5000) {
    await waitFor(() => { const p = kernel.status().persist; return p.dirty === 0 && p.retrying === 0; }, timeout);
}

// 標準訊息工廠(平台無關)
// 訊息是純資料:沒有 reply 閉包,回覆由平台端點認領 entry 後送達。
// who 是作者 id,tag 是顯示名稱(預設同 id;要驗「日誌不出現作者名」時給不同的值)
export function fakeStdMsg({ content, permissions = [], roles = [], channel = 'ch1', channelName, who = 'alice', tag = who, isBot = false, replyToId, id = 'm-' + Math.random().toString(36).slice(2), platform = 'test' } = {}) {
    return new StandardMessage({
        id,
        platform,
        author: { id: who, tag, isBot, permissions, roles },
        channel: { id: channel, name: channelName ?? channel },
        content,
        timestamp: Date.now(),
        replyToId,
        raw: null
    });
}

// 逐字收下日誌器的輸出:回傳 { logger, lines }。核心的診斷一律經日誌器(src/core/Logger.js),
// 測試要斷言日誌就注入這個日誌器,不攔 console。預設 debug 全收
export function logSink({ level = 'debug', prefix = 'kernel' } = {}) {
    const lines = [];
    return {
        lines,
        logger: createLogger({ level, prefix, stream: { write: line => lines.push(String(line).replace(/\n$/, '')) } })
    };
}

// Fake 端點:記錄每次 deliver 收到的 (channelId, topicId, entries)
// reply:可選函數 (entry) => string;提供時,端點會把回覆寫回同一話題(模擬 LLM 行為)
export class FakeEndpoint extends Endpoint {
    constructor({ id = 'fake', kind = 'fake', reply = null, delay = 0, transform = null } = {}) {
        super(id, kind);
        this.calls = [];          // [{ channelId, topicId, entries }]
        this.reply = reply;
        this.delay = delay;
        this.transform = transform;
    }
    async deliver(channelId, topicId, entries, ctx = null) {
        this.calls.push({ channelId, topicId, entries });
        if (this.delay) await new Promise(r => setTimeout(r, this.delay));
        if (this.transform) await this.transform({ channelId, topicId, entries, ctx });
    }
}

// 把 FakeEndpoint 掛到 hub,並讓它能在 deliver 內把回覆寫回話題
// (模擬插件的行為:收到 entry → 產生回覆 → appendTopicEntry)
export function mountResponder(hub, demuxer, { id = 'responder', reply, delay = 0 } = {}) {
    const ep = new Endpoint(id, 'fake-llm');
    const seen = [];
    ep.deliver = async (channelId, topicId, entries) => {
        seen.push({ channelId, topicId, entries });
        if (delay) await new Promise(r => setTimeout(r, delay));
        const last = entries[entries.length - 1];
        const text = typeof reply === 'function' ? reply(last, entries) : reply;
        if (text != null) {
            demuxer.append(channelId, topicId, {
                id: `${id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                authorId: id, content: text, timestamp: Date.now(),
                replyToId: last.id ?? null, origin: last.origin, authorEndpoint: id
            });
        }
    };
    hub.register(ep);
    return { endpoint: ep, seen };
}

// Fake 頻道歷史:byChannel = { [channelId]: [{authorId, content, timestamp}] }
export class FakeHistoryProvider {
    constructor(byChannel = {}) { this.byChannel = byChannel; }
    async fetchRecentMessages(channelId, limit = 100) {
        const list = this.byChannel[channelId] ?? [];
        return list.slice(-limit).reverse();     // 新→舊(與真實平台一致)
    }
}

// 合成長文:固定詞庫的亂數組合(固定種子 → 可重現),不含任何真實文字。
// 長內容測試用;填充語料與測試主題零重疊(由測試以斷言確認),長度以字元數指定
const PROSE_WORDS = '午餐 公車 捷運 便當 咖啡 牛奶 麵包 水果 蘋果 香蕉 高麗菜 番茄 雞蛋 米飯 麵條 餃子 火鍋 燒烤 沙拉 餅乾 蛋糕 紅茶 綠茶 果汁 冰塊 雨傘 外套 口罩 錢包 鑰匙 筆記本 書桌 椅子 檯燈 窗戶 盆栽 花草 樹木 公園 操場 河濱 海邊 山上 溫泉 露營 自行車 游泳 瑜珈 音樂 電影 小說 漫畫 棋盤 撲克 照片 明信片 郵票 行李 簽證 車站 船班 星期 假日 加班 簡報 報表 鉛筆 橡皮擦 背包 帽子 圍巾 手套 鞋子 襪子'.split(' ');
export function prose(seed, chars) {
    let state = seed >>> 0;
    const rand = () => {
        state = (state + 0x6D2B79F5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let out = '';
    while (out.length < chars) {
        out += PROSE_WORDS[Math.floor(rand() * PROSE_WORDS.length)];
        const r = rand();
        if (r < 0.10) out += '。';
        else if (r < 0.28) out += '，';
    }
    return out.slice(0, chars);
}
