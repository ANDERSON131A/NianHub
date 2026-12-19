//StandardMessage.js
// 統一訊息模型:核心層唯一認得的訊息形狀
// 任何平台(adapter)都必須把自己的訊息轉成這個形狀再送進管線
// 核心不 import 任何平台SDK 只依賴這個契約
//
// 純資料:沒有任何閉包。回覆平台是「平台端點認領 entry 後送達」的事(ANCP §3 的 origin),
// 不靠訊息上掛函數 —— 訊息因此可以被序列化、跨進程傳遞

import { ACTIVITY_KIND, activityContent } from './box/entryFields.js';

export default class StandardMessage{
    constructor({ id, platform, author, channel, content, timestamp, raw = null, replyToId, meta = null, kind = null, activity = null, target = null }) {
        this.id = id == null ? null : String(id);   // 平台訊息ID(活動事件等沒有訊息 id 時為 null)
        this.platform = platform;       // 平台名稱 例如 'mock-cli'
        this.replyToId = replyToId != null ? String(replyToId) : undefined;  // 回覆的訊息ID(話題歸屬最強信號,可選)
        this.meta = meta ?? null;       // 選填:接入層附上的不透明擴充資料(核心原樣攜帶,見 box/entryFields.js)
        // 活動事件(接入層觀察到的成員加入、釘選……):kind = 'activity',activity 為動詞,
        // target 為對象(成員、訊息……)。不是誰說的話 —— 內核歸檔為上下文,對歸屬靜默
        this.kind = kind ?? null;
        this.activity = activity ?? null;
        this.target = target ?? null;
        this.author = {
            id: String(author.id),      // 平台使用者ID 任何平台的唯一字串
            tag: author.tag ?? String(author.id),
            isBot: Boolean(author.isBot),
            permissions: Array.isArray(author.permissions) ? author.permissions : [],
            roles: Array.isArray(author.roles) ? author.roles : []
        };
        this.channel = {
            id: String(channel.id),
            name: channel.name ?? String(channel.id)
        };
        // 活動事件未提供內容時以「動詞 對象」為內容(content 是 entry 的必要欄位)
        this.content = String(content ?? (kind === ACTIVITY_KIND ? activityContent(activity, target) : ''));
        this.timestamp = timestamp ?? Date.now();
        this.raw = raw;                 // 原始平台物件 核心不觸碰
    }

    // 權限檢查 helper:平台無關的權限契約(誰能執行什麼,由插件據此判斷;內核不解讀權限名稱)
    hasPermission(permission) {
        return this.author.permissions.includes(permission);
    }
}


// 這是核心與平台之間的唯一契約
// adapter 端負責:平台事件 → StandardMessage → emitMessage()
// 核心端負責:Gateway 閘門 → 歸檔 → 端點
// 回覆回到平台:插件 ctx.reply / appendTopicEntry → 平台端點依 origin 認領送達
// 兩邊都只透過這個形狀溝通 互不認識
