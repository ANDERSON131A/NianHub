// strategy.mjs — 最小的分群策略插件:以內建規則為底,只改一件事(拆分加嚴)
//
// 安裝:複製到使用者插件目錄(UP70_PLUGINS_DIR,預設 ./plugins)的頂層,重載或重啟。
// 契約、量測與契約檢查的做法見 docs/architecture.md §3.8 與 docs/plugins.md §10。
//
// 插件說明(每支插件都該列的五件事):
//   做什麼         分群策略:決定「這則訊息該落在哪裡、這個話題該怎麼拆」。這支以內建規則為底,
//                  只把拆分加嚴 —— 尾窗的新詞群至少要帶走 5 則才拆(內建預設是 3)。它只是示範契約的形狀:
//                  要調這個門檻,設定 splitMinSize 就好,不必寫插件
//   版本需求       ANCP 主版本 1.0(內核會檢查);用到 ctx.provideStrategy,在插件 API 1.10 驗證過
//   讀寫目錄       無
//   設定鍵名       無
//   送往外部的資料  無(不連網、不開檔)
//   停用後殘留     這段期間照它分群的話題留著(對話的一部分);卸載之後的判定退回內建規則

// 策略工廠:(params, kit) => 策略物件。params 是完整的路由參數(設定表的值,加上執行期調整過的);
// kit 是核心的工具箱 —— 預設策略、決定的種類、取詞與覆蓋率的純函數。策略因此不必引用核心的原始檔
// (打包後的部署沒有 src/)。同一個檔案量測得了:node tools/strategy-check.mjs examples/plugins/strategy.mjs
export const strategy = (params, kit) => {
    const base = new kit.DefaultRoutingStrategy(params);
    const MIN_MOVED = 5;
    return {
        params,                                                        // 狀態機從這裡讀 archiveTtlMs 等參數
        coverage: (terms, topic, context) => base.coverage(terms, topic, context),
        decide: (view, msg, terms) => base.decide(view, msg, terms),
        // 拆分的規劃交給內建規則,只留下夠大的計畫;遷移、索引與衍生狀態的重映射由狀態機執行
        planSplit: (view, topic, index) => base.planSplit(view, topic, index).filter(plan => plan.moved.length >= MIN_MOVED)
    };
};

export default {
    id: 'strategy-strict-split',
    ancp: '1.0',                   // 支援的 ANCP 主版本
    version: '0.1.0',              // 以下三個欄位只用於插件清冊與文件,核心不據此限制插件
    description: '最小的分群策略插件:以內建規則為底,拆分加嚴(新詞群至少帶走 5 則才拆)',
    capabilities: ['strategy'],
    async setup(ctx) {
        ctx.provideStrategy(strategy);     // 一顆內核同時只有一個策略;卸載(含熱重載)時退回內建規則
    }
};
