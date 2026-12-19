<!-- 由 tools/gen-docs.mjs 產生;不要手改 —— 執行 node tools/gen-docs.mjs 重新產生 -->

# 服務與插件清冊

本清冊由程式讀取內核與第一方插件後產生:「會隨程式變動」的清單不由手寫,`node tools/gen-docs.mjs --check` 把同步釘成提交前的硬關卡。

## 內核服務

`createKernel` 註冊進 ServiceRegistry 的服務(依註冊序 start、逆序 dispose;每一項都能於建構時以選項替換):

| 服務 | 用途 |
|---|---|
| `logger` | 結構化日誌(層級過濾、前綴;內核與插件的輸出都走它) |
| `store` | 話題容器的落盤儲存(File / Memory 兩種實作) |
| `hub` | 端點匯流排:註冊端點、每端點序列派發、遞迴防護與熔斷 |
| `userService` | 使用者統計與身分紀錄(userlist.json) |
| `gates` | 閘門登記表(歸檔前的詢問;Gateway 依登記序詢問) |
| `gateway` | 訊息管線入口:接收 → isBot 過濾 → 閘門 → 歸檔 → 派發 → 統計 |
| `demuxer` | 話題解複用器的狀態機:索引、落檔、遷移、持久化與衍生狀態(分群政策在可替換的 RoutingStrategy) |
| `plugins` | 插件載入器(掃描 → 驗證 → scoped ctx → setup) |

## 第一方插件

`plugins.d/` 頂層的插件 manifest(掃描規則與 PluginLoader 相同;capabilities 的詞彙見 `src/core/plugins/PluginContext.js` 的 `PLUGIN_CAPABILITIES`):

| 插件 | ancp | version | 說明 | capabilities |
|---|---|---|---|---|
| `agent` | 1.0 | 0.1.0 | 第一方插件:以端點參與話題的助手(被點名才回;預設停用) | endpoints / gates / reply / topics |
| `commands` | 1.0 | 1.0.0 | 第一方指令插件:! 與 ; 前綴的指令以閘門表達(ping、hello、你好、purge) | gates / reply / activity |
| `transport` | 1.0 | 1.0.0 | 第一方傳輸插件:stdio / net / http 傳輸、遠端端點的本地代理與連線監督 | endpoints / forward / reply / topics / transport / services / status |

## 參考 worker

`workers/` 頂層的 ANCP 參考 worker(進版控、不自動載入;說明取自各檔的第一行註解):

| worker | 說明 |
|---|---|
| `echo.mjs` | echo.mjs — up70 的 ANCP 參考 worker(Node 版,開發期的參考實作) |
| `echo.py` | echo.py — up70 的 ANCP 參考 worker(Python 標準庫實作) |
