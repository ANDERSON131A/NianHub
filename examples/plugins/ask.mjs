// ask.mjs — 最小的閘門範例:「?」開頭的訊息不進話題,由這裡直接回覆
//
// 安裝:複製到使用者插件目錄(UP70_PLUGINS_DIR,預設 ./plugins)的頂層,重載或重啟。
// 操作與應該看到的結果見 docs/plugins.md。
//
// 插件說明(每支插件都該列的五件事):
//   版本需求       ANCP 主版本 1.0(內核會檢查);用到 ctx.registerGate、ctx.reply,在插件 API 1.10 驗證過
//   讀寫目錄       無
//   設定鍵名       無
//   送往外部的資料  無(不連網、不開檔)
//   停用後殘留     話題裡不留東西 —— 被閘門認領的訊息不歸檔;停用之後同樣的訊息改為一般對話歸檔。
//                  例外:還沒載入的頻道這時才冷啟動的話,接入層歷史裡原本被它攔下的訊息與回覆會被重建進話題
//                  (重播以閘門的 peek 判斷哪些舊內容不進話題;閘門不在了,就沒有人認領)—— 見 docs/plugins.md §3

export default {
    id: 'ask',
    ancp: '1.0',                   // 支援的 ANCP 主版本
    version: '1.0.0',              // 以下三個欄位只用於插件清冊與文件,核心不據此限制插件
    description: '最小的閘門範例:「?」開頭的訊息直接回覆,不歸檔',
    capabilities: ['gates', 'reply'],
    async setup(ctx) {
        ctx.registerGate({
            // peek 必須是純函數:冷啟動重播也會拿頻道歷史問它 —— 線上會被認領的舊內容,重播時同樣不進話題
            peek: message => String(message.content ?? '').startsWith('?'),
            handle: message => ctx.reply(message, `你問的是:${String(message.content).slice(1)}`)
        });
    }
};
