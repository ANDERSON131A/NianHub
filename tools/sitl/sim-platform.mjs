// sim-platform.mjs — 模擬的平台接入層:零 I/O
//
// 它與終端機接入層是同一種東西 —— 把「平台上發生的事」轉成 StandardMessage 交給內核,
// 再由平台端點認領別的端點寫進話題的回覆。差別只在訊息不來自鍵盤,而來自 bench.say(),
// 送達的回覆不印到畫面,而收進陣列。內核分不出它和真的平台。
//
// 訊息的 id 與時間戳都來自模擬時鐘:同一份劇本永遠得到同一份資料

import MessageCatch from '../../src/core/MessageCatch.js';
import StandardMessage from '../../src/core/StandardMessage.js';
import PlatformEndpoint from '../../src/core/endpoints/PlatformEndpoint.js';
import { ACTIVITY_KIND } from '../../src/core/box/entryFields.js';

export const PLATFORM = 'sitl';

export class SimPlatform extends MessageCatch {
    constructor(clock) {
        super({ platform: PLATFORM, autoConnect: false });
        this.clock = clock;
        this.seq = 0;                    // 同一個模擬時刻可以有很多則訊息:序號讓 id 不重複
        this.history = [];               // 依序的人類訊息與活動(對話欄的資料來源)
        this.sent = [];                  // 送達的回覆:話題回覆(topicId 有值)與直接回覆(topicId = null)
        this.lastMsgId = new Map();      // 頻道 → 最後一則訊息的 id(`>>` 回覆的對象)
        this.order = 0;                  // 時間線的序號:人類訊息、活動與送達的回覆共用,依發生的順序遞增
        this.onSend = null;              // 每送達一則就呼叫(前端即時顯示)
    }

    // 模擬平台沒有連線動作
    async connect() {
        this.connected = true;
    }

    // 以 who 的身分在 channel 說一句話。origin 由內核依平台與頻道補上,回覆因此認得回家的路
    say({ who = 'owner', channel = 'general', content, replyToId = null, id = null, timestamp = null }) {
        const at = timestamp ?? this.clock.now();
        const msgId = id ?? `m-${at.toString(36)}-${++this.seq}`;
        const record = { id: msgId, who, channel, content: String(content), at, replyToId: replyToId ?? null, order: ++this.order };
        this.history.push(record);
        this.lastMsgId.set(channel, msgId);
        this.emitMessage(new StandardMessage({
            id: msgId,
            platform: PLATFORM,
            author: { id: who, isBot: false },
            channel: { id: channel },
            content: record.content,
            timestamp: at,
            replyToId: replyToId ?? undefined
        }));
        return record;
    }

    // 平台觀察到的活動(加入、釘選……):不是誰說的話,歸檔為話題的上下文
    activity({ who = 'owner', channel = 'general', activity = 'join', target = null }) {
        const at = this.clock.now();
        const record = { id: `act-${at.toString(36)}-${++this.seq}`, who, channel, activity, target, at, order: ++this.order };
        this.history.push({ ...record, kind: 'activity' });
        this.emitMessage(new StandardMessage({
            id: record.id,
            platform: PLATFORM,
            author: { id: who, isBot: false },
            channel: { id: channel },
            content: null,
            timestamp: at,
            kind: ACTIVITY_KIND,
            activity,
            target
        }));
        return record;
    }

    lastOf(channel = 'general') {
        return this.lastMsgId.get(channel) ?? null;
    }

    // 註冊平台端點:認領帶本平台 origin 的 entry(與終端機接入層同一個做法)
    registerTo(hub) {
        this.endpoint = hub.register(new PlatformEndpoint(PLATFORM, async (entry, channelId, { topicId } = {}) => {
            const record = { entry, channelId, topicId: topicId ?? null, at: this.clock.now(), order: ++this.order };
            this.sent.push(record);
            this.onSend?.(record);
        }));
        return this.endpoint;
    }
}
