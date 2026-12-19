// TalkHandler.js — 對話處理(內核版:純路由)
// 職責只有兩件事:
//   1. 把訊息分類歸檔進話題(TopicDemuxer,非 AI 前處理)
//   2. 讓話題的新 entry 進入端點匯流排(EndpointsHub)
// 內核不知道誰會回話、回話長什麼樣 —— 那是端點(插件)的事。
// 回覆如何回到平台:見 ANCP §3 的 origin —— 平台端點認領自己頻道的 entry 並送達。

import TopicDemuxer from '../../context/TopicDemuxer.js';

export default class TalkHandler {
    /**
     * @param {object} opts
     * @param {EndpointsHub} opts.hub            端點匯流排(必須由組裝端注入)
     * @param {object}       opts.demuxerOptions  分群參數與觀測 hook(onDecision/onSplit/onMove);logger 給分群器
     * @param {object|null}  opts.historyProvider 冷啟動時的頻道歷史來源
     */
    constructor({ hub, demuxerOptions = {}, botId = 'ancraftbot', historyProvider = null } = {}) {
        if (!hub) throw new Error('TalkHandler 需要注入 EndpointsHub');
        this.hub = hub;
        this.botId = botId;
        this.historyProvider = historyProvider;   // 冷啟動重建用(頻道當資料庫)
        this.demuxer = new TopicDemuxer({
            botId,
            // 實例級預設:頻道不論被話語、活動還是插件入向先觸及,冷啟動都會重建歷史
            historyProvider,
            ...demuxerOptions,
            // 話題新 entry → 匯流排(呼叫端自設的 onAppend 先執行,再交給 hub)
            onAppend: (channelId, topicId, entries) => {
                demuxerOptions.onAppend?.(channelId, topicId, entries);
                this.hub.dispatch(channelId, topicId, entries);
            }
        });
    }

    // 依頻道序列交由 TopicDemuxer 分群歸檔,隨後由 EndpointsHub 逐端點序列、端點間平行派發
    async handleTalk(message) {
        // 分群歸檔。歸檔的瞬間 onAppend 已把這則 entry 送上匯流排 —— 端點開始工作。
        // meta:接入層附在不透明擴充欄位上的資訊,核心原樣攜帶
        await this.demuxer.classify(message.channel.id, {
            id: message.id,
            authorId: message.author.id,
            content: message.content,
            timestamp: message.timestamp,
            replyToId: message.replyToId,
            origin: { platform: message.platform, channelId: message.channel.id },
            meta: message.meta ?? null
        }, { historyProvider: this.historyProvider });
    }

    // 活動事件(接入層觀察到的成員加入、釘選……):歸檔進話題當上下文,對歸屬靜默。
    // 這件事接入層已在平台上呈現,因此不帶 authorEndpoint(與人類訊息同樣不被平台端點送達)
    async handleActivity(message) {
        await this.demuxer.appendActivity(message.channel.id, {
            id: message.id,
            activity: message.activity,
            target: message.target,
            authorId: message.author.id,
            content: message.content,
            timestamp: message.timestamp,
            origin: { platform: message.platform, channelId: message.channel.id },
            meta: message.meta ?? null
        });
    }
}

// 這是對話處理器(內核版):
// classify 歸檔 → onAppend → EndpointsHub → 端點(插件)
// 回覆送達由平台端點依 origin 認領;內核對「誰在說話、誰在回話」零認知
