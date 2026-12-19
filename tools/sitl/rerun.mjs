// rerun.mjs — 重放分頁:把模擬台到目前為止的輸入,在目前的參數下重放一次
//
// 重放的是分群,不是整個模擬台:時間線上的人類訊息、平台觀察到的活動、端點寫進話題的回覆與
// 插件發的活動被送進一個全新的分群器 —— 不跑模型、不派發端點,所以不改變模擬台的狀態。
// 參數還是預設值時,結果應該與「即時」相同;調了參數再重放,就看得到同一份輸入在別的參數下怎麼分
//
// 人類訊息走 route(與接入層同一條路)。端點的回覆不重新判定,跟線上一樣直接寫進話題 ——
// 寫進它回覆的那一則所在的話題;回覆對象闕如時(同一則回覆的後續分段),接在同一端點在
// 同一頻道的前一則後面
//
// 時間線只含平台看得到的事,而且只重演線上真的歸檔了的:被閘門認領的指令(!ping 之類)不進話題,
// 平台的歷史裡卻有它 —— 以即時的結構為準,不在任何話題裡的就不重演(計入 skipped)。
// 直接回覆(不歸檔的通知)不在話題裡,不重放;別的來源寫進話題的內容(匯入、不帶平台 origin 的端點)
// 平台沒看到,重放裡就沒有 —— 比較時列為「只在即時」。
// 手動搬移(/move)是人的決定,分群規則不知道,重放裡不重演 —— 比較時列為「落點不同」

import { ACTIVITY_KIND } from '../../src/core/box/entryFields.js';
import { TopicDemuxer } from '../../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore } from '../../src/core/context/TopicStore.js';
import { createLogger } from '../../src/core/Logger.js';
import { SETTINGS } from '../../src/core/settings.js';
import { diffStructures, structureOf } from '../replay.mjs';

const QUIET = createLogger({ level: 'silent' });
const PREVIEW_CHARS = 24;                // 話題裡每則訊息的預覽長度(字元)

// 路由參數:設定表「分群」組的全體。滑桿調的就是這幾個;順序、預設與說明都來自設定表
export const ROUTING_INFO = Object.freeze(SETTINGS
    .filter(s => s.group === 'routing')
    .map(s => Object.freeze({ name: s.option, def: s.def, about: s.about })));
export const ROUTING_PARAMS = Object.freeze(ROUTING_INFO.map(s => s.name));

// 分群器目前的路由參數(依 ROUTING_PARAMS 的順序)
export function routingParams(demuxer) {
    const all = demuxer.settings();
    const out = {};
    for (const { name } of ROUTING_INFO) out[name] = all[name];
    return out;
}

// 時間線:平台送出的訊息與活動(platform.history)、平台收到的回覆與活動(platform.sent),
// 依發生的順序。kind 是 'message'(人類訊息)、'activity'(活動)或 'reply'(端點寫進話題的回覆);
// 每一格帶著要送進分群器的 entry
export function timelineOf(platform) {
    return [
        ...platform.history.map(h => (h.kind === 'activity'
            ? {
                order: h.order, kind: 'activity', id: h.id, channel: h.channel,
                entry: { id: h.id, authorId: h.who, activity: h.activity, target: h.target ?? null, timestamp: h.at }
            }
            : {
                order: h.order, kind: 'message', id: h.id, channel: h.channel,
                entry: { id: h.id, authorId: h.who, content: h.content, timestamp: h.at, replyToId: h.replyToId ?? null }
            })),
        // 端點寫進話題的都帶作者標記;人類訊息與平台自己的活動沒有(它們已在 history 裡)。
        // 直接回覆不屬於任何話題,不在時間線上
        ...platform.sent
            .filter(s => s.topicId !== null && s.entry?.authorEndpoint !== undefined)
            .map(s => (s.entry.kind === ACTIVITY_KIND
                ? { order: s.order, kind: 'activity', id: s.entry.id ?? null, channel: s.channelId, entry: s.entry }
                : {
                    order: s.order, kind: 'reply', id: s.entry.id ?? null, channel: s.channelId,
                    endpoint: s.entry.authorEndpoint, replyToId: s.entry.replyToId ?? null, entry: s.entry
                }))
    ].sort((a, b) => a.order - b.order);
}

// 話題裡一則 entry 的預覽(全貌與重放共用同一個形狀):活動事件另帶 kind / activity / target
export function previewOf(entry) {
    const chars = [...String(entry.content ?? '')];
    return {
        author: entry.authorId, endpoint: entry.authorEndpoint ?? null,
        content: chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS).join('')}…` : chars.join(''),
        kind: entry.kind ?? null, activity: entry.activity ?? null, target: entry.target ?? null
    };
}

// 重放。回傳 { channels, compare, counts, params, upTo, moveSeq }:
//   channels  每個頻道的話題清單(含訊息預覽;形狀同全貌裡的 channels)
//   compare   每個頻道「即時 vs 重放」的結構比較(tools/replay.mjs 的 diffStructures;A = 即時)
//   counts    重放了幾則訊息、幾則活動、幾則回覆,以及找不到落點而沒重放的回覆(unplaced)
//   params    重放時的路由參數
//   upTo      平台的時間線走到哪裡:之後又有新輸入,這份結果就過期了
//   moveSeq   最近一次手動搬移的序號:搬移也會改變比較的即時結構
export async function rerun({ kernel, platform, observer }) {
    const live = kernel.demuxer;
    const params = routingParams(live);
    const structures = new Map();
    const archivedIds = new Map();
    for (const channelId of live.channels.keys()) {
        const structure = await structureOf(live, channelId);
        structures.set(channelId, structure);
        archivedIds.set(channelId, new Set(structure.topics.flatMap(topic => topic.msgIds)));
    }
    const demuxer = new TopicDemuxer({ botId: live.botId, store: new MemoryTopicStore(), logger: QUIET });
    demuxer.configure(params);            // 與即時同一組參數(同一張設定表驗證)
    const placed = new Map();             // 重放裡每一則落在哪個話題(entry id → topicId)
    const lastOf = new Map();             // 端點在同一頻道最近寫進的話題(頻道 + 端點 → topicId)
    const counts = { messages: 0, activities: 0, replies: 0, unplaced: 0, skipped: 0 };
    for (const item of timelineOf(platform)) {
        // 平台歷史也包含被閘門認領的指令;只有實際歸檔的訊息與活動才重放
        if (item.id !== null && !archivedIds.get(item.channel)?.has(item.id)) {
            counts.skipped++;
            continue;
        }
        if (item.kind === 'activity') {
            counts.activities++;
            const { topicId } = await demuxer.appendActivity(item.channel, item.entry);
            if (topicId && item.id !== null) placed.set(String(item.id), topicId);
            continue;
        }
        if (item.kind === 'reply') {
            const key = `${item.channel}\u0000${item.endpoint}`;
            const topicId = (item.replyToId !== null ? placed.get(String(item.replyToId)) : undefined) ?? lastOf.get(key);
            if (!topicId || !demuxer.append(item.channel, topicId, item.entry)) { counts.unplaced++; continue; }
            counts.replies++;
            lastOf.set(key, topicId);
            if (item.id !== null) placed.set(String(item.id), topicId);
            continue;
        }
        counts.messages++;
        const { topicId } = await demuxer.route(item.channel, item.entry);
        if (topicId && item.id !== null) placed.set(String(item.id), topicId);
    }
    await demuxer.flushAll();

    const channels = {};
    const compare = {};
    for (const channelId of [...new Set([...structures.keys(), ...demuxer.channels.keys()])].sort()) {
        channels[channelId] = {
            topics: demuxer.listTopics(channelId).map(t => ({
                ...t,
                msgs: demuxer.getTopicContext(channelId, t.topicId, 30).map(previewOf)
            }))
        };
        compare[channelId] = diffStructures(structures.get(channelId), await structureOf(demuxer, channelId));
    }
    const lastOrder = list => list.reduce((top, record) => Math.max(top, record.order ?? 0), 0);
    return {
        channels, compare, counts, params, upTo: Math.max(lastOrder(platform.history), lastOrder(platform.sent)),
        moveSeq: observer.of('move').at(-1)?.seq ?? null
    };
}
