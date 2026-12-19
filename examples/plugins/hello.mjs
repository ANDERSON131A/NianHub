// hello.mjs — 最小的端點範例:有人說到「哈囉」,就回一句
//
// 安裝:複製到使用者插件目錄(UP70_PLUGINS_DIR,預設 ./plugins)的頂層,重載或重啟。
// 操作與應該看到的結果見 docs/plugins.md。
//
// 插件說明(每支插件都該列的五件事):
//   版本需求       ANCP 主版本 1.0(內核會檢查);用到 ctx.registerEndpoint、ctx.appendTopicEntry,在插件 API 1.10 驗證過
//   讀寫目錄       無(只經 ctx 寫回話題;落盤由內核負責)
//   設定鍵名       無
//   送往外部的資料  無(不連網、不開檔)
//   停用後殘留     它寫進話題的回覆是對話的一部分,留在容器檔裡;沒有其他狀態

export default {
    id: 'hello',
    ancp: '1.0',                   // 支援的 ANCP 主版本
    version: '1.0.0',              // 以下三個欄位只用於插件清冊與文件,核心不據此限制插件
    description: '最小的端點範例:回應含有「哈囉」的人類訊息',
    capabilities: ['endpoints', 'topics'],
    async setup(ctx) {
        ctx.registerEndpoint({
            id: 'main',
            kind: 'hello',         // 自由標籤,內核不解讀
            // 端點平等收到話題裡的新 entry,包括其他端點的回覆 —— 只回應人類訊息(沒有作者端點的),
            // 才不會跟別的端點互相回應
            deliver(channelId, topicId, entries) {
                const humans = entries.filter(e => e.authorEndpoint === undefined && String(e.content ?? '').includes('哈囉'));
                if (humans.length === 0) return;
                const last = humans[humans.length - 1];       // 一批裡有好幾則只回最後一則:一次輸入、一次回應
                ctx.appendTopicEntry(channelId, topicId, {
                    authorId: 'hello',
                    content: `哈囉,${last.authorId}!`,
                    origin: last.origin       // 沿用原訊息的來源 → 平台端點認領送達
                });
            }
        });
    }
};
