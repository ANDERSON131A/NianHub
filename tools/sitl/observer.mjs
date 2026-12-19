// observer.mjs — 觀測:把內核本來就提供的觀察點收進事件環
//
// 來源:
//   demuxerOptions 的 onDecision / onSplit / onAppend / onMove —— 分群對每一則訊息的判定、話題的拆分、
//     寫進話題的 entry(人類訊息與端點回覆都在內)、手動搬移
//   log() —— 每一行日誌:內核日誌(來源 kernel,等級是日誌器的等級)與直接寫主控台的輸出
//     (來源 console,等級是 console 的方法名)
// 只讀不寫:內核的行為不因為被觀察而改變。事件有上限(環),舊的先掉。
// 事件帶著訊息內容與詞彙:模擬台的輸入全是合成的,這裡是唯一適合把它們攤開來看的地方

const round = value => Math.round(value * 1000) / 1000;

export function createObserver({ clock, limit = 800 } = {}) {
    if (!clock) throw new Error('observer 需要時鐘');
    const events = [];
    const logs = [];
    const listeners = new Set();
    let seq = 0;
    let lastChannel = null;        // 拆分事件本身不帶頻道:以最後一次判定的頻道為準(同一頻道的訊息依序處理)

    function push(event) {
        const record = { seq: ++seq, at: clock.now(), ...event };
        events.push(record);
        if (events.length > limit) events.splice(0, events.length - limit);
        for (const fn of listeners) fn(record);
        return record;
    }

    const demuxerOptions = {
        // 每一則訊息落在哪裡、憑什麼:scores 是當下每個未歸檔話題的詞彙覆蓋率(判定前取樣)
        onDecision: ({ channelId, msg, terms, scores, decision, topicId }) => {
            lastChannel = channelId;
            push({
                type: 'decision', channelId,
                id: msg.id, author: msg.authorId, content: msg.content,
                terms, decision, topicId,
                scores: scores.map(s => ({ topicId: s.topicId, coverage: round(s.coverage) }))
            });
        },
        onSplit: ({ parent, child, novel, movedMsgIds }) => push({
            type: 'split', channelId: lastChannel, parent, child, novel, moved: movedMsgIds.length, movedMsgIds
        }),
        // 手動搬移(/move):哪一則從哪個話題搬到哪個話題
        onMove: ({ channelId, entryId, from, to }) => push({ type: 'move', channelId, entryId, from, to }),
        onAppend: (channelId, topicId, entries) => push({
            type: 'append', channelId, topicId,
            entries: entries.map(e => ({
                id: e.id ?? null, author: e.authorId, endpoint: e.authorEndpoint ?? null,
                kind: e.kind ?? null, replyToId: e.replyToId ?? null, content: e.content
            }))
        })
    };

    return {
        events,
        logs,
        demuxerOptions,
        push,
        // source:kernel(內核的日誌器;level 是它的等級)或 console(直接寫主控台的輸出;level 是方法名)
        log(line, level = 'info', source = null) {
            logs.push({ seq: ++seq, at: clock.now(), level, source, line: String(line).replace(/\s+$/, '') });
            if (logs.length > limit) logs.shift();
        },
        onEvent(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
        of(type) {
            return events.filter(e => e.type === type);
        },
        // 判定的統計:種類 → 次數
        tally(channelId = null) {
            const out = {};
            for (const e of events) {
                if (e.type !== 'decision') continue;
                if (channelId !== null && e.channelId !== channelId) continue;
                out[e.decision] = (out[e.decision] ?? 0) + 1;
            }
            return out;
        }
    };
}
