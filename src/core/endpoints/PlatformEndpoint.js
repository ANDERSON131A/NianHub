//PlatformEndpoint.js — 平台端點(回覆送達的認領者)
// ANCP §3:每則 entry 帶 origin { platform, channelId }。
// 內核把話題的新 entry 平等廣播給所有端點;平台端點只認領「origin.platform 是我」的 entry,
// 交給自己的 send(entry) 送達(印到終端機 / 推送到網頁 / 呼叫某個通訊平台的 API ……)。
// 平台送出的人類訊息不帶 authorEndpoint,所以本端點一定會收到它們 —— 故須略過
// 「自己剛送出的那則」(由 platform 以 seenIds 判別),只送達「別的端點寫進話題」的回覆。
// 這讓內核在不知道任何平台的情況下,仍能把回覆送回它該去的地方。
// 活動事件:平台端點預設訂閱 —— 平台是活動的執行者(插件以活動表達「刪除這幾則」
// 「釘選」這類動作,平台端點認領後交給 send 執行)。接入層自己觀察到、已經在平台上
// 發生的活動不帶 authorEndpoint,與人類訊息同樣略過。

import Endpoint from './Endpoint.js';

export class PlatformEndpoint extends Endpoint {
    /**
     * @param {string} platform    平台名稱,須與 StandardMessage.platform 一致
     * @param {(entry, channelId, info: { topicId: string|null }) => Promise<void>} send  送達函數;
     *        info.topicId 為 null 表示直接回覆(閘門的 ctx.reply,不經話題)
     * @param {(entry) => boolean} [isOwn]  判別 entry 是否為本平台自己送出的(預設:無 authorEndpoint 即視為人類訊息)
     * @param {boolean} [activities] 是否訂閱活動事件(預設 true)
     */
    constructor(platform, send, { isOwn = null, activities = true } = {}) {
        // direct:接受直接回覆(閘門的 ctx.reply 不經話題,直接送到平台)
        super(`platform:${platform}`, 'platform', { activities, direct: true });
        if (typeof send !== 'function') throw new Error('PlatformEndpoint 需要 send 函數');
        this.platform = platform;
        this.send = send;
        this.isOwn = isOwn;
    }

    async deliver(channelId, topicId, entries) {
        for (const entry of entries) {
            if (entry.origin?.platform !== this.platform) continue;   // 不是我的頻道,不認領
            if (entry.authorEndpoint === this.id) continue;            // 遞迴防護(hub 已擋,雙保險)
            if (this.isOwn ? this.isOwn(entry) : entry.authorEndpoint === undefined) continue;  // 人類訊息:平台自己已經顯示過
            await this.send(entry, channelId, { topicId });
        }
    }
}

export default PlatformEndpoint;
