// _helpers.mjs — 情境共用的小工具:只用公開的讀取 API,不碰內核的內部狀態

// 助手寫進話題的回覆(依話題與時間順序)
export function agentReplies(bench, channel = 'general') {
    return bench.kernel.demuxer.listTopics(channel)
        .flatMap(topic => bench.kernel.demuxer.getTopicContext(channel, topic.topicId, 500))
        .filter(entry => entry.authorEndpoint === 'agent:main');
}

// 直接回覆(不進話題的通知):「引用的訊息:內容」
export function directNotices(bench) {
    return bench.platform.sent
        .filter(sent => sent.topicId === null)
        .map(sent => `${sent.entry.replyToId}:${sent.entry.content}`);
}

// 已歸檔的話題
export function archivedOf(bench, channel = 'general') {
    return bench.kernel.demuxer.listTopics(channel).filter(topic => topic.archived).map(topic => topic.topicId);
}

// 某一則訊息所在的話題
export function topicOf(bench, channel, entryId) {
    return bench.kernel.demuxer.listTopics(channel)
        .find(topic => bench.kernel.demuxer.getTopicContext(channel, topic.topicId, 500).some(entry => entry.id === entryId))?.topicId ?? null;
}

// 在 run 裡記下每一步的樣子,check 再逐一比對
export function recorder(bench) {
    bench.steps = bench.steps ?? {};
    return name => {
        const hook = bench.agentHook();
        bench.steps[name] = {
            stats: hook ? { ...hook.stats } : null,
            calls: bench.model.calls().length,
            notices: directNotices(bench),
            replies: agentReplies(bench, 'ask').length,
            archived: archivedOf(bench)
        };
    };
}
