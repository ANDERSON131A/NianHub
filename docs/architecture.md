# architecture.md — 一念之間(up70)實用微內核與微服務架構規格

> 本文定義 up70 的目標系統架構：**實用微內核（Practical Microkernel）＋ 位置透明微服務（Location-Transparent Microservices）**。
> 文件分工：**本文件（系統長什麼樣）** · [ancp.md](ancp.md)（位元組格式）· [deployment.md](deployment.md)（部署手冊）· [plugins.md](plugins.md)（插件指南）· [versioning.md](versioning.md)（版本與相容）。

---

## 1. 設計定位與核心原則

up70 是一個**零執行期外部依賴的中央文字處理微內核**。架構設計圍繞四項核心取捨：

1. **實用微內核（而非空殼微內核）**：內核本身只保留不可再分的最小機制（協議幀、匯流排、生命週期、服務註冊表），同時隨附開箱即用的預設服務（話題分群引擎、`.cbox` 檔案儲存、結構化日誌、統計與 CLI 接入）。單機 `node index.js` 零配置即可跑，但**每一項預設服務皆可替換或外移成獨立進程**。
2. **位置透明（Location Transparency）**：任何功能模組——無論是同行程 ESM 插件、本機子進程（Node / Python / Go / Rust），或遠端網路節點——皆面向同一套純資料契約與 ANCP 協議。內核只認端點與能力，不區分對方跑在同一個記憶體空間還是另一台機器。
3. **一切皆 ANCP Box**：內部資料結構、磁碟 `.cbox` 容器、以及跨進程控制面／資料面訊息，皆使用一致的 `[4B size BE][4B 4CC][con]` 盒式編碼（大於 32-bit 自動走 `size32=1` 64-bit extended header）。
4. **內核零知識、零外部依賴**：`src/` 僅使用 Node.js 內建模組，對所有特定平台與外部服務保持零認知（由測試守衛強制執行）。

---

## 2. 系統分層與邊界

```
  ┌───────── 接入層 / 外部服務（位置透明：同一契約跑行程內或跨進程）─────────┐
  │  [行程內 ESM 插件]   [本機 stdio 子進程: Node/Python/Go/Rust]   [遠端 TCP / Named Pipe / HTTP] │
  └────────────┬──────────────────────┬──────────────────────────┬──────────────┘
               │ (zero-copy)          │ ANCP 串流幀              │ ANCP 串流 / HTTP 橋
               ▼                      ▼                          ▼
  ┌──────────── 第一方傳輸插件 plugins.d/transport（Phase 4.1 已落地）───────────┐
  │  transport/{stdio,net,http}.js（位元組流的來源）· Supervisor（退避重連）        │
  │  TransportLink（遠端端點的本地代理 = 標準 Endpoint）                            │
  │  每條連線一個 AncpSession：交握 · 請求配對 · 期限 · 心跳租約 · 背壓               │
  │  （協議編解碼與 AncpSession 是核心的純資料碼，經 ctx.transport 交給插件）         │
  └────────────────────────────────────┬───────────────────────────────────────┘
                                       ▼ 只靠公開的 ctx API（registerEndpoint · forward · appendTopicEntry · reply）
  ┌─────────────────────────── up70 微內核 (createKernel) ─────────────────────┐
  │  Core Mechanisms : ANCP Box Codec (HeaderParser/BoxReader/BoxWriter/Framer)│
  │                    ANCP 控制面 transport/protocol · session（純資料 · 無 I/O）│
  │                    EndpointsHub (序列·防遞迴·隔離·熔斷·背壓·逾時·排空)       │
  │                    GateRegistry (歸檔前詢問·認領·fail-open·deadline)          │
  │                    Kernel Lifecycle (start / stop / drain) + ServiceRegistry│
  │                    PluginLoader (掃描·版本檢核·熱重載·teardown 隔離)         │
  │  Default Services: TopicDemuxer (可換 RoutingStrategy) · TopicStore (.cbox) │
  │  (全部可注入替換)   Logger (stderr 結構化) · UserService · Gateway           │
  └────────────────────────────────────────────────────────────────────────────┘
```

### 邊界對照：機制 vs 預設服務 vs 外部微服務

| 層級 | 成員 | 職責 | 可替換性 |
|---|---|---|---|
| **微內核機制** | `Kernel` / `ServiceRegistry`、`EndpointsHub`、`GateRegistry`、`PluginLoader` / `PluginContext`、`box/*`（含 `StreamBoxFramer`）、`transport/*`（ANCP 控制面：`protocol.js` 幀編解碼、`session.js` 連線階段 —— 純資料、無 I/O，經 `ctx.transport` 開放給插件） | 生命週期、組裝隔離、端點序列匯流排、歸檔前的閘門詢問、盒式協議與安全防禦、跨進程控制面的協議碼 | 內核常駐骨架 |
| **可替換預設服務** | `TopicStore`（預設 `FileTopicStore`）、`TopicDemuxer`（含可換 `RoutingStrategy`）、`Logger`（預設 `stderr`）、`UserService`、`Gateway`（接收 → 閘門 → 歸檔；不含任何分流政策） | 訊息接收、話題結構化、持久化、觀測與統計 | 建構 `createKernel(opts)` 時可自由替換為記憶體版、自訂版或遠端代理 |
| **外圍與微服務** | `MockCliCatch`（終端機接入）、指令插件（第一方 `plugins.d/commands.mjs`，Phase 3.1 ☑ 已外移）、傳輸插件（第一方 `plugins.d/transport.mjs` 與 `transport/`，Phase 4.1 ☑：stdio / net / http 傳輸、遠端端點的本地代理、連線監督）、助手插件（第一方 `plugins.d/agent.mjs`，預設停用：被點名才回的對等端點，模型介面卡是版控之外的外掛模組）、參考 worker（`workers/`）、使用者插件（git 外的 `plugins/`）、外部平台接入器（本機實作置於 git 外的 `log/`，日後另立 repo）、回應／轉發／摘要服務、本機 `log/webpanel.mjs` | 一切政策、平台連線、位元組流的來源、外部處理邏輯 | 動態掛載／卸載、可獨立進程部署 |

---

## 3. 核心介面契約

### 3.1 無頭微內核與服務註冊表 (`src/core/Kernel.js`)

`createKernel(options)` 回傳可獨立運作、可同行程並存多份的微內核實例（不依賴全域單例與 `process.stdin`）：

- `kernel.services`（`ServiceRegistry`）：
  - `register(name, instance, { dispose, start })`
  - `get(name)` / `has(name)` / `list()`
- `kernel.attachAdapter(adapter)`：將任意實作 `MessageCatch` 介面（發出 `newMessage` 事件、可選 `registerTo(hub)`、`pauseIncoming()` 與 `close()`）的平台接入層接上內核；核心已關機或正在關機時以 `ERR_UP70_STATE` 拒絕。`pauseIncoming()` 在關機時先停止接收新輸入；`close()` 保留到所有排空、卸載與服務釋放之後才呼叫。
- `createKernel({ beforeMessage })`：可選的線上訊息前處理回呼 `(message) => message | null`，在 `isBot`／閘門／歸檔之前執行；回傳替換後的訊息或 `null` 丟棄。歷史重播不經過它，回呼的等待計入 `gateway.whenIdle()`。
- `createKernel({ stopHooks })`：可選的宿主關機鉤子 `{ quiesce(context), drainExternal(context) }`，`context = { reason, deadline }`；`quiesce` 在停接輸入之後、第一次排空之前，`drainExternal` 在第一次排空之後（用來把外部來源的工作注入內核），之後再排空一次。
- `await kernel.start()`：依註冊順序啟動服務並執行 `plugins.loadAll()`。並行呼叫共用同一個進行中的啟動；失敗時回滾（卸載已載入的插件、已啟動的服務逆序釋放）、階段回到 `created`，可以重試（以原始錯誤拒絕）。
- `await kernel.drain()`：等待所有已受理工作靜止 —— 每輪 `demuxer.flushAll()` → `gateway.whenIdle()` → `userService.whenIdle()` → `hub.drain()` → `demuxer.flushAll()`，直到接入計數（`received`、`gateway.workCount`、`userService.workCount`、`hub.workCount`、`demuxer.workCount`）連續兩輪不變；沒有輪數上限。各步驟的非彙整錯誤會收集成 `AggregateError` 一次拋出。
- `await kernel.stop(reason, { timeoutMs, deadline })`（亦接受 `stop({ reason, timeoutMs, deadline })`）：具防重入保護的確定性關機序列（同步重入拿到同一個 Promise）。順序即依賴順序：
  1. 等進行中的 `start()` 底定（若啟動失敗，回滾已完成，這裡只收階段）
  2. 關機預告：`plugins.notifyStopping(reason)` —— 依載入順序執行各插件以 `ctx.onStopping(fn)` 登記的回呼（帶著停止的原因），在停接輸入、排空與落盤之前。慢端點據此收手，關機不必等它的期限
  3. 停止已掛載的接入層：對每個不重複的 adapter 呼叫 `pauseIncoming()`（仍不關閉、仍保留 `newMessage` 監聽）
  4. 宿主 `stopHooks.quiesce(context)`
  5. 排空：`demuxer.flushAll()` → `gateway.whenIdle()` → `userService.whenIdle()` → `hub.drain()` → `demuxer.flushAll()`（在途訊息、統計與端點序列鏈靜止，端點回寫的 entry 落盤；只寫有變動的頻道）
  6. 宿主 `stopHooks.drainExternal(context)`（若有），之後再走一次步驟 5 的排空
  7. 解除接入層的 `newMessage` 監聽（兩個排空完成之後；排空期間 adapter 仍能送出晚到的回報）
  8. `plugins.unloadAll()`（註銷端點與閘門，並執行插件 `teardown` / `onTeardown`）
  9. `demuxer.flushAll()`（插件在 `teardown` / `onTeardown` 裡寫回的 entry 落盤；沒有寫回時一個頻道都不寫）
  10. 逆序呼叫 `services` 註冊的 `dispose()` 釋放資源
  11. 最後關閉接入層：`adapter.close()`（或 `rl.close()`）

  **期限與容錯**：總期限 = `options.timeoutMs` ?? 設定表的 `stopTimeoutMs`（毫秒；0 = 不限時）。上面每一個步驟以剩餘期限為界：逾時就記下步驟名、跳過，走完其餘收尾；每個插件回呼、宿主 `stopHooks` 與服務 `dispose()` 另以 `CALLBACK_CAP_MS`（1 秒）為限。落盤、清理與接入層關閉錯誤都不中斷後續收尾；全部走完才以 `AggregateError` 拒絕（`.errors` 依序包含各項錯誤；`.code` 依序取第一個落盤錯誤碼、逾時時的 `ERR_UP70_STOP_TIMEOUT`、否則 `ERR_UP70_STOP_FAILED`；逾時時 `.details = { steps, timeoutMs }`）。`ERR_UP70_PERSIST_TIMEOUT` 表示有頻道在期限內沒寫入、保持待寫。全部乾淨才進 `stopped`；否則階段停在 `stopping`。發生過什麼記在 `kernel.status().guards.lastStop`。`src/core/deadline.js`、`src/core/errors.js`；`test/lifecycle-guard.test.js`、`test/stop-hooks.test.js`、`test/kernel-drain.test.js`。

**套件的公開入口**（`src/public.js`）：別的專案以套件名稱匯入（`import { createKernel, MemoryTopicStore } from 'up70'`）拿到的成員由 `package.json` 的 `main` / `exports` 指向這裡 —— 只做轉匯出：`createKernel` 與 `ServiceRegistry`、兩種儲存層、內建的分群策略與工具箱（§3.8）、傳輸層的協議函式庫（§5，與 `ctx.transport` 同一份）、日誌器、錯誤類別與版本常數。名單以外的路徑封裝在套件裡；終端機入口 `index.js` 是執行檔，不是模組。型別宣告在 `types/index.d.ts`（手寫、零依賴）：介面的成員**名稱**由 `tools/gen-docs.mjs --check` 與程式雙向核對，成員的**型別**由 `tools/types-check.mjs` 以型別消費者範例實際編譯。哪一些成員有相容承諾、改了它們要做什麼，見 [versioning.md](versioning.md)。

### 3.2 儲存契約 (`src/core/context/TopicStore.js`)

```js
// TopicStore 最小對稱契約
{
  async load(channelId)                    // → { meta, topics, fromV1?, fromLegacy?, integrity, damage? }
  async save(channelId, topics, timestamp) // → void
}
```

- `FileTopicStore({ dataDir })`：以實例級 `dataDir` 包裝 `ContextBoxFile`（原子寫入 + 舊版遷移 + 損壞的容器檔先保留原檔再寫新的）。
- `load()` 的回傳值在容器檔有損壞時多帶一個 `damage`（完好時沒有）：`{ issues: [說明], topicsLoaded, topicsSkipped, entriesDropped }` —— 讀得到的內容照常回傳，讀不到的逐項記下（說明只有型別、位址與計數）。`FileTopicStore` 另標上 `kind`（`damaged` 內容有損壞、`unreadable` 檔案讀不到）與 `kept: true`：這個頻道的原檔會在下一次 `save()` 之前改名成 `<頻道>.cbox.<kind>-<時間戳>`，改名失敗即該次 `save()` 失敗。
- **落盤檔帶檔尾總和檢查**：寫出的每個 `.cbox` 在根容器之後有一個 13 個位元組的 `CHKS` box（CRC-32，涵蓋它之前的全部位元組；格式見 [ancp.md](ancp.md) §2）。`load()` 一律帶 `integrity`：`ok` 對得上、`unverified` 還沒有總和檢查的舊檔（照常載入、不算損壞，下一次 `save()` 補上）、`mismatch` 有卻驗不過（記在 `damage`，原檔先保留）。任何一個位元組被改過都會被發現 —— 結構讀不到的記在 `damage`，結構讀得到而總和檢查對不上的，通報多一句「載入到的內容可能有錯」。`node tools/verify-cbox.mjs`（`sh doctor.sh --verify`）以同一套讀取逐一驗證資料目錄。解析器另有確定性的模糊測試釘住（`test/box-fuzz.test.js`：固定種子，任何位元組都不拋錯）。
- **落盤的髒追蹤**：每個頻道有一個變動序號 —— 內容有變動就排程落盤（落檔、拆分、活動、匯入、歷史重建的共同出口 `_schedulePersist`）並把序號加一；`flush()` 只在序號不為 0 時寫，寫成功且寫入期間沒有新變動才歸零（寫入失敗、或寫入期間又進來訊息，都維持有變動，下一次補寫）。所以 `kernel.stop()` 的三次 `flushAll()` 只寫有變動的頻道：沒有新訊息的頻道關機時不重寫，有新訊息的頻道整個關機只寫一次。載入時發現原檔有損壞也算有變動 —— 即使沒有新訊息，關機時也會寫出完好的新檔、讓原檔被保留（`test/persist-dirty.test.js`）。
- `MemoryTopicStore()`：純記憶體實作（回傳深拷貝快照避免外部突變），供無盤微服務、單元測試與重放工具使用。
- **記憶體上界與冷存（4.5 後半，2026-12-16）**：`maxMemoryEntries`（預設 0 = 不啟用）設了之後，已載入頻道的 entry 總數超過上界時，最久沒動的**已歸檔**話題先釋放內容（內容在磁碟上，索引與則數保留；`topic.evicted`）—— 只釋放已成功落盤、其後沒有再變動的話題（逐話題的 `dirty` 旗標：落檔、拆分、搬移都會標記，落盤成功後清除），還只在記憶體裡的內容不會被放掉。歸檔掃描與每一次落檔之後都檢查。被釋放的話題不參與計分（已歸檔）也不參與拆分；讀回之前 `getTopicContext` 回空、`searchTopics` 略過、`serializeTopic` 明確拒絕（訊息指向 `loadArchivedEntries`）；喚醒（回覆它的內容）、搬移、落盤或 `demuxer.loadArchivedEntries(channelId, topicId?)` 會把它從儲存層讀回來（`TopicStore` 的選填介面 `readTopicEntries(channelId, topicIds)`，第一方兩種都支援），驅逐期間排到的新 entry 排在讀回的內容之後。版面再壓縮的兩個候選（位移表、字串表）量測後不採用。`test/cold-store.test.js`。

### 3.3 結構化日誌 (`src/core/Logger.js`)

- `createLogger({ level, stream, prefix, onWrite })`：等級為 `debug` < `info`（`log` 與 `info` 同級）< `warn` < `error` < `silent`，附 `Asia/Taipei` 時間戳，單行格式「時間 [等級] [前綴] 訊息」。`child(tag)` 的前綴接在後面（`[kernel:gateway]`），與根日誌器共用等級與輸出串流；`onWrite(level, line)` 在每寫出一行之前通知（觀測端據此分級，不必解析整行文字；被等級濾掉的行不通知）。
- **預設輸出至 `process.stderr`**：將 `process.stdout` 嚴格保留給互動介面或 `stdio` 模式的二進位 ANCP 幀流，確保診斷訊息永不污染協定串流。
- **核心的診斷一律經日誌器**（2026-12-13）：`createKernel` 建立一個日誌器，`Gateway`、`TopicDemuxer`、`FileTopicStore` / `ContextBoxFile`、`UserService` 與插件（`ctx.log`）都從它分出子日誌器，所以 `UP70_LOG_LEVEL` 管得到每一行；單獨建構的模組（工具、測試）用 `fallbackLogger(tag)`，等級設定與輸出串流相同。`ctx.log(line, level)` 的等級照字面（`debug` / `info` / `warn` / `error`，預設 `info`）。
- **stdout 只留給互動介面與隨需的傾印**：終端機接入層（`MockCliCatch`）呈現對話的輸出與開場說明，以及 `ContextBoxFile.dumpBoxes()` 的 box 表，是給人看的輸出，不走日誌器。核心其餘任何 `console.*` 都由 `test/logger.test.js` 的結構守衛擋下。
- **逐則的追蹤是 `debug`**：歸檔、閘門認領、活動事件、指令成功這類每則訊息一行的追蹤預設不印（`UP70_LOG_LEVEL=debug` 才看得到），而且只有頻道 id 與長度 —— 作者名、頻道名與內容都不進日誌（`test/log-privacy.test.js`）。`info` 留給事件：冷啟動的歷史重建、話題拆分、已載入的插件、`.env` 的首次建立與修復；損壞通報與落盤失敗是 `error`。容器檔讀不到的 box 細節（哪個 `TINF` 過短）是 `debug`：預設等級下一個損壞的檔案只有分群器的一行通報（型別、位址與計數）。
- **入口的兩個例外**：`.env` 的狀態由 `envBootstrap` 自建日誌器（內核還沒建立）；`index.js` 在核心建立之前就失敗時（設定的值不合規、啟動失敗）以固定的 `info` 等級輸出 —— 讓行程以結束碼 1 跳出的原因，不能被設成 `silent` 藏起來。

### 3.4 插件生命週期與對稱能力 (`PluginContext` / `PluginLoader`)

- **載入順序與目錄**：`PluginLoader` 的 `pluginsDir` 接受字串或**目錄陣列**（依序掃描、依序載入；`id` 衝突時後載入者報錯、不覆蓋）。`createKernel` 預設 `pluginsDirs = [plugins.d, plugins]` —— **第一方（`plugins.d/`，進版控，隨內核發布）先於使用者（`plugins/`，git 外）**。環境變數：`UP70_PLUGINS_D_DIR`（預設 `./plugins.d`）、`UP70_PLUGINS_DIR`（預設 `./plugins`），兩個預設路徑皆相對於**行程的工作目錄**；`createKernel({ pluginsDirs })` 可完全指定，`firstPartyDir` / `pluginsDir` 可個別覆寫。
- **版本宣告**：`ctx.api` 採 `major.minor`（目前 `1.10`；每個次版本的內容記在 `PluginContext.js` 的檔頭 —— 1.8 改的是 `ctx.appendTopicEntry` 的兩條規則（依 `id` 冪等、在 `deliver` 之外沒帶作者標記的寫入一律標記 `<插件 id>:plugin`），1.9 加 `ctx.activitiesSince`，1.10 加 `ctx.provideStrategy`），`plugin.ancp` 檢核 ANCP 主版本。
- **manifest 的中繼資料（選填）**：`version` / `description` / `capabilities`（詞彙見 `PluginContext.js` 的 `PLUGIN_CAPABILITIES`）。形狀不對即拒載（與其他 manifest 檢查一起驗證，不合格的 manifest 永遠不執行 `setup`）；未知的能力名只記一行、照樣載入。`PluginLoader.list()` 每筆攜帶這三個欄位，只用於插件清冊與文件，核心不據此限制插件。
- **出向**：`ctx.registerEndpoint({ id, kind, deliver, dispose, activities, direct })`、`ctx.unregisterEndpoint(id)`；`activities: true` 的端點才會收到活動事件；`direct: true` 的端點另接受直接回覆（`deliver` 以 `topicId = null` 收到）。
- **入向與查詢**：`ctx.ingest(channelId, msg)`（經 `demuxer.route()` 冪等分群並計入使用者統計）、`ctx.listTopics(channelId)`、`ctx.getTopicContext(channelId, topicId, limit)`、`ctx.appendTopicEntry(...)`、`ctx.serializeTopic(...)` / `ctx.deserializeTopic(...)` / `ctx.importTopic(..., { source, as })`。`msg` / entry 可帶選填擴充欄位（`meta`、`kind: 'activity'`，白名單見 `box/entryFields.js`）。`ctx.appendTopicEntry` 依 `id` 冪等：同一個頻道裡 `id` 已存在就略過（不重複落檔、不派發，回 `false`；第一次的落點為準），與 `ctx.ingest`、活動事件、`APND` 一致；略過的次數計在 `kernel.status()` 的 `persist.duplicateAppends`。它寫入的 entry 一律帶作者標記：在 `deliver` 之內是該端點，明寫的 `authorEndpoint` 優先，其餘是 `<插件 id>:plugin`（活動事件是 `<插件 id>:activity`）—— 沒有標記的 entry 會被當成人類訊息，這條路不留下寫入人類訊息的後門；人類訊息走 `ctx.forward` / `ctx.ingest`（`ctx.api` 1.8）。
- **查詢與匯出**（`ctx.api` 1.5，純讀取）：`ctx.listChannels()` 回 `[{ channelId, loaded }]` —— 已載入的頻道，與儲存層看得到而還沒載入的（`TopicStore` 的選填介面 `channels()`：`FileTopicStore` 列資料目錄裡的 `*.cbox` 與舊式 `*_cab.json`）；只列表、不載入，因為載入會觸發冷啟動重建與落盤排程。`ctx.searchTopics({ keyword, author, since, channelId, limit })` 在**已載入**的頻道裡找 entry：關鍵字是內容的子字串（不分大小寫，給陣列時全部都要出現在同一則）、作者 id 完全比對、`since` 之後；條件同時成立才算，以話題為單位回傳命中（最近活動的在前，每個話題帶最近的幾則）。`ctx.exportTopic(channelId, topicId, { format })` 把話題子樹（含子話題）轉成 `markdown`（給人讀的逐字稿）或 `json`（純資料）。比對與呈現是純函數（`context/topicQuery.js`）；搜尋讀的是訊息內容，過程不寫日誌。
- **話題標籤**（`ctx.api` 1.5）：話題摘要帶 `tags` —— `ctx.listTopics` 的每一筆、`ctx.searchTopics` 的命中、`ctx.exportTopic` 的 `topic`。至少出現在兩則訊息裡的詞，次數多的在前、平手時先出現的在前，最多 5 個；只出現一次的雙字詞多半是跨詞邊界的碎片（「在陽」「台種」），不成標籤。標籤直接數訊息（`context/terms.js` 的 `termCounts` / `topTerms`；活動事件不算、端點的回覆算），不讀路由用的詞彙表 —— 它是分群的索引，記法與「含有這個詞的訊息數」不一定是同一件事；結果按話題快取。只供顯示：讀取時才算，容器檔與 wire 的形狀沒有它，日誌也不記（它是訊息文字的片段，只給顯示的那一端）。
- **手動歸屬修正**（`ctx.api` 1.6）：`ctx.moveTopicEntry(channelId, entryId, targetTopicId)`（回 `Promise`）把一則訊息搬到同一頻道的另一個話題 —— 人認為分群歸錯了時的修正。目標話題已歸檔就喚醒；被搬的訊息排在目標話題的最後；兩個話題的詞彙與指紋、頻道的衍生狀態（作者落點、問答鏈、最後落點）都由訊息重算，與重新載入之後的結果相同，之後回覆這則訊息的人落到它現在所在的話題。不通知端點（它不是新的訊息）、不觸發拆分（人才剛說了它屬於哪裡）；活動事件不能搬。回 `{ channelId, entryId, from, to }`，訊息或目標話題不存在回 `null`；參數不合格或活動事件以 `TypeError` 拒絕。與路由共用頻道序列鏈。
- **平台訊息入口**：`ctx.forward(message)` —— 遠端平台的使用者訊息走完整管線（isBot 過濾 → 空內容略過 → 閘門 → 歸檔 → 派發 → 統計），與行程內接入層同一條路；`ctx.ingest` 維持純資料面（直接分群、略過閘門）。
- **傳輸協議**：`ctx.transport` 是 ANCP §8 的協議函式庫（幀編解碼、連線階段 `AncpSession`、`StandardMessage`），原樣開放給插件 —— 跨進程的插件據此與核心說同一種語言；打包後的部署只有 `dist/` 而沒有 `src/`，插件仍然拿得到。
- **活動事件**：`ctx.emitActivity(channelId, { activity, target, topicId })`（見 §3.6）。
- **閘門與直接回覆**：`ctx.registerGate({ id, peek, handle })` / `ctx.unregisterGate(id)`、`ctx.reply(target, text, { replyToId })`（見 §3.7）。
- **服務視圖**：`ctx.services` 是白名單的只讀視圖(預設僅公開 `logger`);部署端可透過 `createKernel({ publicServices: [...] })` 明確擴充,其餘內部服務(`hub` / `demuxer` / `plugins` / `gateway`)對插件維持不可見。
- **清理保證**：插件可透過 `export default { teardown(ctx) {} }` 或於 `setup` 內呼叫 `ctx.onTeardown(fn)` 註冊清理（例如關閉 HTTP 監聽器、清除 timer）；熱重載與關機時皆隔離執行，單一插件清理失敗不影響其他插件。
- **關機預告**：`ctx.onStopping(fn)` 登記的回呼在 `kernel.stop()` 的第一步執行（帶著停止的原因），早於停接輸入、排空與落盤 —— 慢端點據此收手（例如中止進行中的工作），關機不必等它的期限；之後的排空與落盤照常，所以收手前寫回的回覆一樣落盤。插件依載入順序、回呼依登記順序執行；核心會等每一個回呼（應該很快返回；關機時每個回呼以 1 秒為上限，逾時的回呼記一行日誌、不擋其他回呼與後續收尾），單一回呼拋錯只記一行日誌、不影響其餘。只在關機時執行，熱重載不執行（卸載的收尾靠 `teardown` / `onTeardown`）。`test/shutdown.test.js`。
- **向部署端公開狀態（`ctx.api` 1.7）**：`ctx.provideStatus(fn)` —— `fn()` 回傳一個普通物件，放進內核的唯讀狀態摘要 `kernel.status()` 的 `components[pluginId]`；核心每次取摘要時呼叫它，後登記的取代先前的，卸載（含熱重載）之後就不在。摘要是階段（`created → starting → running → stopping → stopped`）、運行時間、插件的載入清單、端點與閘門的計數（積壓、送達、略過、逾時、熔斷、錯誤）、落盤的狀態（待寫入、重試、最近成功的時間與最近失敗的類別），以及各插件公開的部分 —— 只有計數、識別碼與時間，沒有訊息內容、作者、頻道名與錯誤訊息；核心只是轉述插件的物件，不解釋內容，`fn` 拋錯、回傳的不是普通物件或超過 16 KiB 時，這一部分只留一個標記。無頭宿主據此提供必要項的就緒、狀態檔與 IPC 訊息 `status`（部署手冊 §9）。`test/health.test.js`。
- **活動事件的游標（`ctx.api` 1.9）**：`ctx.activitiesSince(channelId, sinceTs, sinceId)` —— 某頻道游標之後的資訊活動（`[{ topicId, entry }]`，依 `(timestamp, id)` 排序；只含資訊活動 —— 接入層觀察到、不帶作者端點標記的活動，端點產生的執行請求不回補），唯讀、不寫日誌；第一方傳輸插件據此回應遠端的 `IMPX`（§3.6 的回補）。
- **提供分群策略（`ctx.api` 1.10）**：`ctx.provideStrategy(strategy)` —— 換掉「這則訊息該落在哪裡、這個話題該怎麼拆」的答案來源（契約見 §3.8）；`strategy` 給物件就直接用，給函式視為工廠（以完整的路由參數與工具箱 `ROUTING_KIT` 呼叫，回傳策略物件）。一顆內核同時只有一個策略：已有別支插件提供時 `setup` 拋錯（這支因此載入失敗，先載入的留著）；形狀不合格（缺 `params`，或缺 `coverage` / `decide` / `planSplit`）也拋錯 —— 不合格的策略不會被採用。只影響之後的判定（已載入的頻道不重建、已歸檔的 entry 不搬動）；提供的插件卸載（含熱重載與 `setup` 失敗的回滾）時退回原本的策略，所以改策略不必重啟內核。核心的狀態機（頻道、索引、落檔、遷移、持久化）不換。`kernel.demuxer.strategySource` 是提供者的插件 id（`null` = 建構時的策略）。`test/strategy-plugin.test.js`。
- **文件由程式產出**：README「寫一個插件」的 ctx 表與 [services.md](services.md)（內核服務、第一方插件、參考 worker）由 `tools/gen-docs.mjs` 產生 —— 文件表與 `PluginContext` 的公開成員做雙向核對（少了文件的成員、或寫了不存在的成員，產生時即拋錯），`ctx.api` 的版本直接取自程式。`node tools/gen-docs.mjs --check` 不寫檔、不同步即結束碼 1；`test/docs-sync.test.js` 把同步釘進單元套件。
- **設定也由程式產出**：核心的每一個設定在 `src/core/settings.js` 的設定表上各有一列（環境變數名、對應的 `createKernel` 選項、型別、範圍、預設、說明）——預設值只寫在這裡，各服務向它取。README 的「設定」表、`.env.example` 與首次啟動自動建立的 `.env` 範本都從這張表產生（第一方插件自己的設定是範本裡手寫的一段文件，同樣由 `gen-docs --check` 與單元套件釘住）。優先序：明確的選項 > 環境變數 > 預設；值不合規時擋在啟動之前，一次列出所有問題，訊息只有名稱與規則、不含值。`node tools/check-settings.mjs`（`sh doctor.sh` 的最後一段）以同一套規則事先檢查。

### 3.5 頻道歷史提供者（HistoryProvider）

頻道沒有本地容器時（首次啟動、新加入的頻道、清理快取後），`TopicDemuxer` 向接入層的歷史提供者要頻道近期訊息，依時間軸重建話題結構。`historyProvider` 是 demuxer 的**實例級預設**（`TalkHandler` 建構時注入）：頻道不論被話語（`route`）、活動（`appendActivity`）、插件入向（`ctx.ingest`）還是 `importTopic` 先觸及，冷啟動的歷史重建都會發生 —— 重建的機會只有一次（頻道狀態一經建立即記憶化，之後再帶 provider 也只拿得到已建立的狀態）。容器檔有損壞（結構讀不到，或檔尾總和檢查對不上）或讀不到時走同一條重建路：讀得到的內容照常載入，其餘由歷史重建補上；原檔在下一次落盤前改名保留（§3.2、§5）。

```js
// HistoryProvider 契約
{
  async fetchRecentMessages(channelId, limit)   // → 新→舊的 [{ id, authorId, content, timestamp, replyToId, origin, isBot }]
}
```

- `origin`：`{ platform, channelId }`，重播的內容因此帶著來源；`isBot`：由本平台機器人身分發出的內容。
- **重建只還原結構，不派發給端點**：歷史是既有對話的形狀，端點的工作從即時訊息開始。
- **收錄規則**：
  - 已排隊、尚未分類的訊息不重播（接入層「先記錄歷史再分類」時，同批抵達的訊息已在歷史裡），由序列鏈依到達順序各自路由。
  - `historyFilter(entry, channelId)`（`demuxerOptions` 可覆寫；可為同步或非同步）回傳假值的內容不進話題。`Gateway` 預設**「非空白即收錄」** —— 核心不再知道任何指令前綴；線上會被閘門認領的內容（如指令）由下一條排除，其機器人回覆一併略過。
  - **被閘門認領的舊內容一律排除**：重播以同一組閘門的 `peek` 詢問歷史（`GateRegistry.wouldClaim`，見 §3.7）—— 只問不領、不執行 `handle`、一律有逾時上限。線上被認領的訊息雖未歸檔，卻留在頻道歷史裡；少了這一步，重啟後它會被當成對話補回話題。自訂 `historyFilter` 只是**額外的篩選**：被閘門認領的內容在任何篩選之下都不進話題。
  - 活動事件不重播：接入層不把活動寫進頻道歷史。冷啟動之後容器裡的資訊活動另有回補（4.8，見 §3.6）—— 那是讀自己落盤的內容，不是重播接入層的歷史；歷史重建的路徑裡沒有活動可補。
  - 機器人自己先前的回覆留作上下文，以 `platform:<platform>` 標記 `authorEndpoint`（非人類 entry）；沒有 `origin` 者無從歸屬，略過。
  - 其他機器人的訊息比照線上路徑略過。
- 同時間戳的訊息維持發言順序（歷史先反轉成舊→新再做穩定排序）。

### 3.6 活動事件（`TopicDemuxer.appendActivity` / `ctx.emitActivity`）

成員加入、釘選、刪除……不是誰說的話，卻是話題的上下文。`Gateway` 把接入層以 `kind: 'activity'` 標記的 `StandardMessage` 判型為 `ACTV`，交 `TalkHandler.handleActivity()` 歸檔；插件以 `ctx.emitActivity()` 發出。

- **形狀**：entry 帶 `kind: 'activity'`、`activity`（動詞）、`target`（對象）；落盤時 `roleCode = 2`（系統），其餘欄位與一般 entry 相同（[ancp.md](ancp.md) §3）。
- **落點**：指定的話題 → `target` 是訊息 ID → `target` 是發過言的作者 → 頻道最後落點 →（頻道尚無話語時）前一則活動的落點 → 新話題。與訊息共用頻道序列鏈，`id` 已存在即視為重送。
- **靜默**：對歸屬完全透明 —— 不更新關鍵字、作者落點、頻道最後落點、問答鏈、參與者、活躍時間，不參與拆分（尾窗與既有詞彙只計話語），重啟重建衍生狀態時同樣排除。活動因此不會讓任何一則訊息改變歸屬。
- **訂閱**：只派給 `activities: true` 的端點；平台端點預設訂閱 —— 平台是活動的執行者，插件以活動表達「讓平台做一件事」（帶上該平台的 `origin`）。接入層自己觀察到、已在平台發生的活動不帶 `authorEndpoint`，與人類訊息同樣不被平台端點送達。
- **統計**：活動不是使用者打的字，不計入使用者統計。
- **回補（4.8，2026-12-16）**：冷啟動的磁碟載入之後，容器裡的**資訊活動**（接入層觀察到、已經在平台上發生的 join、pin 之類；不帶作者端點標記）逐話題派發一次給訂閱活動的端點（不設上限；每個頻道只做一次）。端點產生的活動（帶 `authorEndpoint` —— 平台端點只執行這一種）是「讓平台做一件事」的執行請求，重複派發等於重新執行，所以不回補（匯入的活動只歸檔也是同一條規則）。判準是作者端點標記、不是 `origin`：接入層轉進來的活動一律帶 `origin`（`TalkHandler.handleActivity`），以 `origin` 為判準時真實管線裡沒有任何活動會被回補 —— 2026-12-17 修正（`test/backfill.test.js` 有經 gateway 與插件 API 的管線測試）。遠端端點重連後以 `IMPX` 自報游標（`sinceTs` / `sinceId`，可限定頻道），第一方傳輸插件以 `ctx.activitiesSince` 收集其後的資訊活動，經一般的 `DLVR` 送給該連結上訂閱活動的端點（平台端點除外）：每批至多 100 則、一批一個話題，最後一批帶 `backfill: true`；沒有可回補的活動時不送。對端以活動 id 去重。
- **受眾（K-c，2026-12-16）**：entry 可帶 `audience` —— 完整端點 id 的陣列（至多 16 個、每個 ≤ 256 字元）。`EndpointsHub` 的 `dispatch` 與 `deliverDirect` 只把這則 entry 派給名單上的端點，其餘端點（含平台端點）收不到；遞迴防護與活動的訂閱規則不變。它是本地派發的提示，照樣落盤（`AUDI` 箱）與傳輸 —— 不實作該箱的讀取器略過它，所以遠端不能依賴它被過濾。`ctx.appendTopicEntry` 驗證後透傳（不合格即拋錯）；入向與 wire 上不合格則整組放下。

### 3.7 閘門與直接回覆（`GateRegistry` / `ctx.registerGate` / `ctx.reply`）

內核不認識任何分流政策，卻必須能執行它們。閘門是「歸檔前的詢問」：規則（自訂指令、關鍵字回應、審核、忽略名單……）由插件登記，內核只負責順序、認領、錯誤隔離與期限。與 §4.2 的 `GATE` / `GDEC` 控制幀同形，日後跨進程不必重新設計。

```js
ctx.registerGate({
  id: 'keyword-reply',                // 選填，插件內唯一
  peek: message => …,                 // 同步或非同步；真值 = 本則由本閘門處理（必須是純函數）
  handle: async (message, hit) => {}  // 選填；認領後執行
});
ctx.reply(target, text, { replyToId });   // target = 閘門收到的訊息，或 { platform, channelId }
```

- **位置與順序**：`Gateway._process()` 只做四件事 —— `isBot` 過濾 → 空內容略過（不歸檔、不派發、不問閘門、不計統計）→ 依登記順序詢問閘門（第一個認領者勝）→ 活動判型（`kind === 'activity'` 走活動歸檔，其餘走對話歸檔）。沒有登記任何閘門時，詢問這一段不執行；核心不含任何分流政策，「什麼是指令」由插件的閘門決定。
- **認領**：被認領的訊息不歸檔、不派發（仍計統計），交給該閘門的 `handle`。
- **fail-open**：`peek` 拋錯或逾時 → 記錄、視為放行，繼續問後面的閘門（一條壞掉的規則不該讓整個頻道靜默）；`handle` 拋錯或逾時 → 記錄，訊息維持不歸檔。
- **期限**：`peek` 預設 500 毫秒（與重播詢問同一個上限），`handle` 預設不限時（處理的是已認領的訊息，做完比準時重要）。`createKernel({ gateTimeoutMs })` 兩段一起設（0 = 不限時），`gatePeekTimeoutMs` / `gateHandleTimeoutMs` 可單獨設定。逾時只記錄、不中止工作（逾時的 `handle` 仍在背景做完）；拋錯與逾時另有 `onGateError` 觀察者。派發的 `deliverTimeoutMs` 預設 30000 毫秒（30 秒；0 = 不限時）：卡住的 `deliver` 在期限後釋放該端點的序列並記一次 `timedOut` 與一行錯誤 —— 不取消背景工作，逾時之後要對帳。
- **冷啟動重播**：重播以同一組 `peek` 詢問歷史（`GateRegistry.wouldClaim`）—— 只問不領、不執行 `handle`、一律有逾時上限（卡在一則歷史的 `peek` 上，整個頻道都載入不了），錯誤只計數不逐一通報。因此 `peek` 必須是純函數，且只依賴訊息的基本形狀（歷史訊息沒有權限、身分群等平台細節）。
- **直接回覆**：`ctx.reply()` → `EndpointsHub.deliverDirect()`，與 §4.2 的 `RPLY` 同形 —— 不進話題、不觸發 `onAppend`，只排入接受直接回覆的端點（平台端點）。第一方指令插件對指令的即時回覆就走這條路徑。平台端點的 `send` 以 `send(entry, channelId, { topicId })` 被呼叫，`topicId` 為 `null` 即直接回覆（舊的 `send` 忽略第三個參數即可）。認不認領（`origin` 是不是自己的平台）由平台端點在 `deliver` 決定；熔斷器以 `direct:<channelId>` 為鍵，遞迴防護同樣生效。回傳值是排入的端點數，不代表已送達（回覆經端點的序列鏈非同步送達）。乾跑時是否真的送出取決於接入層的 `send`（外部平台接入層在乾跑下攔下送出）。
- **範例：第一方指令插件（`plugins.d/commands.mjs`，進版控）即閘門** —— 「`!` 開頭是指令、`;` 開頭是管理指令」這條規則已不在核心，由它以一個閘門實作：`peek` 是純函數，只看內容是否以指令前綴 / 管理前綴開頭（`UP70_COMMAND_PREFIX` / `UP70_ADMIN_PREFIX`，預設 `!` / `;`，`setup` 時讀取一次）；權限在 `handle` 檢查（歷史重播的 `peek` 沒有權限等平台細節），流程為剝前綴 → 查表（別名、子字串與拼音聲母模糊比對）→ 權限 → 執行 → `ctx.reply`，任何拋錯在插件內收斂、不外溢到內核。管理指令 `;sudo purge N` 不呼叫任何刪除函式：以 `ctx.emitActivity` 發出 `purge` 活動（帶該平台的 `origin` 與 `meta.count`），歸檔進話題後派給訂閱活動的端點，平台端點認領後由自己的 `send` 執行實際刪除 —— 內核對「刪除」零認知。
- **生命週期**：`ctx.unregisterGate(id)`；`PluginLoader` 的卸載與 setup 失敗回滾一併註銷閘門（與端點同一套釋放流程）；關機時 `gateway.whenIdle()` 涵蓋進行中的 `handle`。

### 3.8 分群策略（`RoutingStrategy`，Phase 3.2 已落地）

機制與政策分家：`TopicDemuxer` 是狀態機（頻道狀態、索引、落檔、遷移、持久化與衍生狀態），「這則訊息該落在哪裡、這個話題該怎麼拆」由可替換的策略回答。取詞、問句偵測與覆蓋率是詞彙層的純函數（`context/terms.js`），策略與狀態機共用同一份。

```js
// 契約：自訂策略實作這四個成員。注入的三個入口：new TopicDemuxer({ strategy })、demuxer.useStrategy()、
// 插件經 ctx.provideStrategy（後兩個是同一條路）
{
  params,                        // 路由參數；archiveTtlMs、humanOnlyKeywords、childVocabularyRebuild 由狀態機讀取
                                 // （archiveTtlMs 沒有 = 永不歸檔）
  coverage(terms, topic),        // 覆蓋率（觀測快照用）
  decide(view, msg, terms),      // → 決定物件，或它的 Promise（可為非同步）
  planSplit(view, topic)         // → [{ novel, moved: [{ entry, tail }], at }]（同步）
}
// 決定：{ kind: 'reply' | 'tag' | 'answer' | 'join' | 'join-child' | 'spawn-child' | 'new', topicId?, parentId?, depth? }
// 給函式視為工廠：(params, kit) => 策略物件 —— params 是完整的路由參數，kit 是工具箱 ROUTING_KIT
```

- **注入**：`strategy` 給物件就直接用（`params` 原樣使用：狀態機會讀的三個參數缺了就等於該項關閉）；給函式視為工廠 —— `(params, kit) => 策略物件`，`params` 是完整的路由參數（設定表的值，加上 `configure()` 調整過的），`kit` 是 `ROUTING_KIT`（`DefaultRoutingStrategy`、`DECISION_KINDS`，以及 `terms.js` 的 `extractTerms` / `isQuestion` / `extractMentions` / `coverage` / `sharedTerms` / `weightedCoverage`）—— 在核心之外寫的策略不必以相對路徑引用核心的原始檔（打包後的部署沒有 `src/`），量測時也與核心用同一套取詞。要沿用核心的設定，就用工廠形式。三個入口：`createKernel({ demuxerOptions: { strategy } })`（建構時）、`demuxer.useStrategy(strategy, source)`（執行期；先以 `checkStrategy` 查核形狀，不合格拋 `TypeError` 且不採用）、插件經 `ctx.provideStrategy(strategy)`（§3.4）。省略即內建規則 `DefaultRoutingStrategy`（reply 鏈 → tag 信號 → 問答無中斷 → 詞彙覆蓋率 → 全新話題，平手時先建立者勝）。`demuxer.strategy` 唯讀，`demuxer.strategySource` 是提供者的識別字（`null` = 建構時的策略）。路由參數（`joinThreshold` / `spawnThreshold` / `archiveTtlMs` / `maxDepth` / `splitWindow` / `coverageWindow` 與七個可調整項）的預設值在 `ROUTING_DEFAULTS`。
- **策略不寫狀態**：它讀 `view`（頻道狀態的唯讀視圖：`topics`、`msgIndex`、`authorLast`、`qa`、`lastRoutedTopicId`），把決定交回解複用器執行 —— 建話題、落檔、喚醒歸檔話題、維護問答鏈、拆分的遷移與衍生狀態重映射都在狀態機。
- **分群的可調整參數**：七個路由參數各對應一項調整。四項自 2026-12-16 起是預設（擁有者依 `tools/cluster-eval.mjs` 在合成語料上的量測決定採用）—— `termCountWeighting`（次數加權：話題裡含這個詞的訊息愈多，證據力愈高，1 + ln 次數）、`childVocabularyRebuild`（拆分後子話題的詞彙由遷入的訊息重建，次數與最後出現時間都取自那些訊息）、`splitMinSize`（一次拆分至少遷走幾則帶著新詞的訊息，預設 3）、`humanOnlyKeywords`（路由詞彙只取人類訊息：帶作者端點標記的 entry 不進詞彙、對拆分靜默）；各設成採用前的值（0、0、2、0）就回到原本的行為。其餘三項仍是候選，預設值就是原本的行為 —— `coverageNormalize`（覆蓋率依話題大小常態化：1 = 分數本身，2 = 只在平手時以常態化分數決勝）、`keywordHalfLifeMs`（關鍵字的證據力隨時間衰減的半衰期）、`minSharedTerms`（歸併至少共用幾個詞）。加權與常態化是 `terms.js` 的 `weightedCoverage`（每個詞等重時與 `coverage` 相同；次數加權與時間衰減都關著、而且不常態化時走的仍是 `coverage`）；時間衰減讀 `topic.termLastAt`（詞 → 最近一次出現在話題裡的時間，由訊息重建、不入持久化），以訊息自己的時間戳計算，重放才會得到相同的結果。`tools/cluster-eval.mjs` 在合成語料上比較「關掉已採用的四項」與其餘三個候選（只有統計）。
- **拆分檢查的增量索引**：`planSplit` 每一則落檔都要看「尾窗裡的新詞，窗前有沒有出現過」。狀態機為每個話題維護一份索引（對拆分不靜默的訊息依序列出、每個詞第一次出現的位置），取詞的結果按 entry 快取，並以第三個引數 `index` 交給策略；話題的訊息被拆分遷移、手動搬移改動之後才整份重建。沒有 `index` 時策略整份現算，結果相同。
- **同步與非同步**：同步策略的決定即回即用，決定與套用之間沒有讓出點。非同步策略（例如把分群委託給遠端微服務）的決定由頻道序列鏈等候：同頻道的訊息保持抵達順序，`flushAll()` 等得出在途的決定。非同步策略的決定有期限：`strategyTimeoutMs`（設定表，預設 5000 毫秒；0 = 不限時）—— 逾時就計數（`kernel.status().guards.strategyTimeouts`）、記一行（只有頻道 id 與期限），由內建規則當下決定這一則（退路的參數與目前設定一致）；遲來的決定不套用、不落檔，遲來的拒絕由核心吸收；策略自己的拒絕（不是逾時）照原樣傳出。內建策略是同步的，不受影響。`test/strategy-timeout.test.js`。
- **套用守衛**：非同步策略等待期間狀態可能已變 —— 決定指向的話題必須此刻仍在，否則改開新話題並以 `new` 回報；決定的形狀不對（缺少 `topicId` / `parentId`、種類不明）則明確拋錯。
- **分群的研究移到核心之外（做法 A，2026-12-17）**：分群的政策（策略）與機制（狀態機）本來就分家，外移的只有政策 —— 策略寫成插件（`ctx.provideStrategy`，§3.4）或一個獨立的模組，`TopicDemuxer`、`TopicStore`、`terms.js`、`topicQuery.js` 與它們的測試留在核心。策略模組的匯出契約（`tools/strategy-module.mjs`）：`default` 是策略物件或工廠；插件與策略寫在同一個檔案時以具名匯出 `strategy` 提供策略。三支工具吃同一種模組、走與插件相同的採用規則（`useStrategy`），所以重放量到的就是線上掛到的：`tools/replay.mjs --strategy`（真實或合成語料的重放）、`tools/cluster-eval.mjs --strategy`（合成語料上的成對 F1，每一支策略一列）、`tools/strategy-check.mjs`（契約檢查：載入、形狀、完整跑一遍、決定、拆分計畫、覆蓋率、可重現；另列與內建規則是否相同）。範例：[examples/plugins/strategy.mjs](../examples/plugins/strategy.mjs)。狀態機留在核心的緣故，外部的策略只能在既有的資料結構上做不同的決定（取詞、話題的詞彙表、拆分遷移與衍生狀態的重映射都由核心執行）；要改資料結構本身，得動核心。
- **回歸工具**：`tools/replay.mjs` 讀 `.cbox` 頻道或合成語料、以指定參數重跑分群（隔離的記憶體儲存，來源檔唯讀；`--strategy` 換上外部的策略），輸出統計與結構的 SHA-256 摘要並以 `--compare` 比較兩份結構；輸出不含內容、詞彙、作者。分群實作的任何重構都以它保證行為一字不差。

---

## 4. 跨進程微服務傳輸與 ANCP 控制面（Phase 4.1 已落地）

本節描述已落地的實作；wire 格式的權威規格在 [ancp.md §8](ancp.md)（控制幀的 JSON 欄位、錯誤碼、連線階段、固定的 wire 範例）。協議碼與連線階段是核心的純資料（`src/core/transport/`），位元組流的來源與連線監督在第一方插件（`plugins.d/transport/`）。

### 4.1 串流分幀（Phase 1A 已奠基）

`StreamBoxFramer` 讓任意位元組流（`stdio` pipe、Unix Domain Socket、TCP Socket）直接使用 ANCP 原生二進位幀：

```
位元組流 → StreamBoxFramer.push(chunk) → 驗證 [size][4CC] + maxFrameBytes → 完整 ANCP Frame Buffer[]
```

- 支援任意切分（單 byte、跨 header、黏包多幀）與 32-bit / 64-bit extended size。
- 讀取端強制檢查 4CC 為 4 個可列印 ASCII（`0x20–0x7E`）、`size >= headerSize`、子 box 不越出父容器邊界、以及單幀大小上限。
- 傳輸層的用法：每一種傳輸（stdio / net / HTTP 橋）都只把位元組原樣交給 `AncpSession`，由它以 `StreamBoxFramer` 切幀 —— 傳輸本身對幀的語義零認知。

### 4.2 ANCP 控制面幀（已落地；規格見 ancp.md §8）

跨進程傳輸採用純資料 ANCP 幀（不依賴 JS 閉包與 `AsyncLocalStorage`）。版次 2（4.7(b)，2026-12-16 起）的每個控制幀 = `[4CC]` + `FIXD`（該幀必填欄位的固定版面）+ 選填 `OPTX`（選填欄位與未知的鍵，JSON）+ 零或多個資料箱（`TMSG` / `TOPC`）+ `CHKS`（CRC-32，涵蓋它之前的全部幀內位元組）；對端是舊版（交握時沒有宣告 `layout`）時仍寫版次 1 的 `[4CC]` + 一個 `JSON` leaf。兩式都讀；未知的幀型別、JSON 鍵、子箱一律略過（前向相容）。版面、協商與相容規則見 [ancp.md §8.1](ancp.md)。

| 4CC | 方向 | 用途（本輪落地範圍） |
|---|---|---|
| `HELO` | 雙向 | 交握：宣告 `role`、`serviceId`、`ancp` 版本、`instanceId`、`heartbeatMs`、版次（`layout`；4.7(b)）與可選 `token`；對端的第一個幀必須是 `HELO` |
| `REGP` / `UNRG` | Service → Kernel | 註冊／註銷遠端端點（`endpointId`、`kind`、`activities`、`direct`、`platform`） |
| `PING` / `PONG` | 雙向 | 心跳與租約續期：連續 `3 × heartbeatMs` 未收到任何幀即視為斷線，代理端點隨即摘除 |
| `SHUT` | 雙向 | 優雅關閉通知（帶 `reason`） |
| `DLVR` | Kernel → Service | 派發話題的新 entry（`correlationId`、`endpointId`、`channelId`、`topicId` 或 `null` + `TMSG[]`） |
| `ACKN` | Service → Kernel | 回執：成功，或以型別化錯誤（`error.code`）回報 |
| `INGT` | Service → Kernel | 遠端平台的入向訊息：核心端走 `ctx.forward`（完整管線：閘門 → 歸檔 → 派發 → 統計），以 `id` 冪等 |
| `APND` | Service → Kernel | 寫回 entry（核心端記 `transport:<serviceId>/<endpointId>` 為 `authorEndpoint`，維持遞迴防護；逐則以 `id` 去重） |
| `RPLY` | Service → Kernel | 不經話題的直接回覆（`ctx.reply`） |
| `GATE` / `GDEC` | 雙向 | 歸檔前閘門詢問的 **wire 格式**；核心端的遠端閘門代理不在本輪 |
| `QURY` / `QRES` | 雙向 | 話題查詢（`listTopics` / `getTopicContext` / `serializeTopic`）與回應 |
| `IMPX` | 服務 → 核心 | 增量回補的游標（4.8）：服務端重連後自報「收到過哪裡」（`sinceTs` / `sinceId`，可限定頻道），核心把其後的**資訊活動**以 `DLVR` 分批送回（尾批 `backfill: true`）；端點產生的執行請求（帶 `authorEndpoint`）不回補 |

行程內的形式與上表語義一致：閘門（`GateRegistry`，§3.7）、活動訂閱（`Endpoint.activities`）、直接回覆（`EndpointsHub.deliverDirect`）—— 跨進程時沿用同一組語義，只換傳輸。

### 4.3 傳輸實作與位置透明代理（已落地）

內核不認識傳輸：第一方傳輸插件只靠公開的 `ctx` API 運作，把遠端服務的每個端點包成標準 `Endpoint` 掛進 `EndpointsHub`。未設定 = 待命（零連結、零端點、零計時器）；乾跑（`UP70_DRY_RUN=1`）下一律不啟動 —— 唯讀守衛看不到子進程與原生 socket 內的對外行為。

1. **傳輸契約**（`plugins.d/transport/contract.js`）：每種傳輸是一個 factory —— `createXxxTransport(spec, { logger, token })` → `{ label, start(): Promise<Duplex>, stop(): Promise<void> }`。交握、心跳、請求配對全在 `AncpSession`，傳輸只負責「給我一條 Duplex」：背壓必須如實傳遞，`stop()` 必須拒絕未完成的 `start()`。插件目錄不以相對路徑引用核心原始檔（部署時與 `dist/` 分開帶走；協議經 `ctx.transport` 取得）。
2. **本機 `stdio` 子進程傳輸**（`transport/stdio.js`）：`spawn(command, args, { shell: false })`，子進程 `stdin` / `stdout` 走純二進位 ANCP 幀、`stderr` 逐行轉 `Logger`。零網路埠、跨語言（只需標準庫讀寫 stdin / stdout）；子進程由本端拉起，視為受信任。非零結束即斷線，連線監督者退避重啟；關閉時給已看到 EOF 的 worker 自行退場的寬限。
3. **網路傳輸**（`transport/net.js`、`transport/http.js`）：`node:net` 承載 TCP / Unix Domain Socket / Windows Named Pipe 上的持久雙向幀流（socket 即 Duplex，設 `allowHalfOpen` 以支援半關閉）；`node:http` 橋（`POST <path>` 收幀 + `GET <eventsPath>` 以 SSE 送幀，核心端可為 server 或 client）適合跨網段、穿透反向代理。網路傳輸**必須**設共用密鑰：HTTP 層每個請求帶 `Authorization: Bearer`，交握時 `AncpSession` 再以常數時間比對 `HELO` 的 `token`。
4. **代理與監督**（`transport/proxy.js`、`transport/supervisor.js`）：`TransportLink` 為每個遠端端點建立代理端點（完整 id = `transport:<serviceId>/<endpointId>`），`deliver` 時以 `DLVR` 送出並等 `ACKN`；`Supervisor` 對每條連結反覆執行「建立串流 → 交握 → 上線 → 等待斷線 → 退避重連」（200 毫秒起倍增、上限 10 秒；連續失敗達上限即停；連線穩定 30 秒後額度重算）。
5. **送達語意 at-most-once**：`DLVR` 的期限到（預設 30 秒）、對端回報錯誤、連線中斷 → 該次派發以失敗結案並記錄（`onError`），**不自動重播** —— 重播可能讓非冪等的服務重複執行。入向以 `id` 冪等：`INGT` 由分群的去重把關，`APND` 由代理端以每端點 4096 筆的 LRU 去重。
6. **位置透明的邊界**：核心端的遠端閘門代理（`GATE` / `GDEC` 僅定格式）仍不做 —— 冷啟動重播會對每則歷史各問遠端一次，期限與信任需要單獨設計；話題子樹的增量同步（只傳 delta）沒有做，也沒有為它保留容器（`IMPX` 自 4.8 起用於活動事件的回補）。

參考實作：`workers/echo.mjs`（與核心端共用 `AncpSession`）與 `workers/echo.py`（只靠規格、只用 Python 標準庫）在 wire 上逐位元組相同 —— 這是「只靠 ancp.md 也能接入」的證據（見 [workers/README.md](../workers/README.md)）。

---

## 5. 可靠性與隔離保證

| 面向 | 機制 | 位置 |
|---|---|---|
| **每端點序列、跨端點平行** | 逐端點 promise chain | `EndpointsHub.chains` |
| **遞迴防護** | `entry.authorEndpoint === endpoint.id` 略過；匯入對齊完整端點 ID | `EndpointsHub`、`PluginContext` |
| **循環熔斷** | 單話題時間窗內端點產出達上限即斷開 | `EndpointsHub._admit` |
| **單次派發逾時** | `deliverTimeoutMs` 預設 30000 毫秒（可設定；0 = 不限時），避免卡死服務拖垮鏈與關機排空 | `EndpointsHub._run` |
| **佇列背壓** | 可設定 `maxQueueDepth`，超載時丟棄新派發、計數並觸發 `onError` | `EndpointsHub.dispatch` |
| **資料原子落盤** | 同目錄暫存 → `fsync` → 原子 `rename`（含瞬時鎖定重試） | `atomicWrite.js` |
| **只重寫有變動的頻道** | 每個頻道一個變動序號：有變動才寫，寫成功才歸零；寫入期間的新訊息、寫入失敗都維持有變動。關機的三次 `flushAll()` 因此只寫這一輪有變動的頻道，沒有新訊息的頻道一次都不寫；載入時發現原檔有損壞也算有變動（關機時就換成完好的新檔、原檔保留） | `TopicDemuxer._schedulePersist`、`TopicDemuxer.flush`、`Kernel.stop` |
| **容器檔損壞不丟原檔** | 載入時掃描提前停止、表頭讀不出來、`META` 過短、訊息解不開 —— 讀得到的照常載入，讀不到的逐項記在 `damage`，不拋錯、不靜默截斷；檔案讀不到（權限、被鎖住、I/O 錯誤）以空容器繼續，其餘由頻道歷史重建。`FileTopicStore` 在這個頻道下一次寫入前，先把原檔改名成 `<頻道>.cbox.<kind>-<時間戳>`；改名失敗即本次寫入失敗，原檔一個位元組都不動 | `BoxReader.scanLevel`、`ContextBoxFile.loadTopics`、`TopicDemuxer._reportDamage`、`FileTopicStore` |
| **落盤檔帶總和檢查** | 每個 `.cbox` 的根容器之後有一個 `CHKS` box（CRC-32，涵蓋它之前的全部位元組）。任何一個位元組被改過都會被發現：結構讀得到的照常載入、記為損壞（原檔先保留），通報多一句「載入到的內容可能有錯」；還沒有總和檢查的舊檔標為「未驗證」、照常載入。解析器不拋錯的性質以固定種子的模糊測試釘住（完好檔案一字不差、逐位元窮舉與隨機變異全被抓到、亂數位元組不拋錯、同種子同結果） | `checksum.js`、`ContextBoxFile.encodeTopics` / `readTopics`、`tools/verify-cbox.mjs`、`test/box-fuzz.test.js` |
| **dry run 唯讀守衛** | `node --import` 預載：fetch/http/https 方法層——唯讀方法放行、寫入方法攔下並計數（報告只記 host）；彩排探針確認守衛有武裝。守衛看不到子進程與原生 socket 內的對外行為，所以傳輸層在乾跑下一律不啟動 | `test/_net-readonly.mjs`、`dryrun.sh`、`plugins.d/transport.mjs` |
| **診斷日誌不帶內容與名字** | 核心的診斷一律經內核的日誌器：等級、時間戳、`stderr`，`UP70_LOG_LEVEL` 管得到每一行。逐則的追蹤是 `debug`、預設不印，而且只記頻道 id 與長度 —— 作者名、頻道名與訊息內容都不進日誌；`stdout` 只留給終端機給人看的輸出與隨需的傾印，結構守衛不讓核心走回直呼 `console` 的回頭路 | `Gateway._process`、`TopicDemuxer._reportDamage` / `_maybeSplit`、`test/log-privacy.test.js`、`test/logger.test.js` |
| **遠端端點的送達語意** | `DLVR` 等 `ACKN`；期限到、對端回報錯誤、連線中斷 → 該次派發以失敗結案並觸發 `onError`，不重播；入向以 `id` 去重（`INGT` 由分群把關、`APND` 由每端點的 LRU 把關） | `AncpSession.request`、`TransportLink`、`EntryDedupe` |
| **傳輸的信任邊界** | stdio 子進程由本端以 `spawn`（不經 shell）拉起，視為受信任；網路傳輸必設 token —— 交握先驗版本、再以常數時間比對，不符即 `UNAUTHORIZED`；交握完成前不收發 `HELO` 以外的幀 | `transport.mjs`、`net.js`、`http.js`、`AncpSession` |
| **連線監督** | 每條連結退避重連（等待與次數都有上限）；斷線時代理端點立即摘除、在途請求全部結案；`stop()` 確定性收尾（`SHUT` → 停傳輸 → 等迴圈結束） | `Supervisor` |
| **關機先通知插件收手** | `kernel.stop()` 的第一步是關機預告：依載入順序執行插件以 `ctx.onStopping(fn)` 登記的回呼（帶著停止的原因），早於停接輸入、排空與落盤 —— 慢端點據此收手，關機不必等它的期限；單一回呼拋錯只記一行日誌。只在關機時執行，熱重載不執行 | `PluginLoader.notifyStopping`、`PluginContext.onStopping`、`Kernel.stop` |
| **關機不丟回覆** | 排空採迴圈比對鏈尾直到靜止；端點排空後再落盤一次，插件卸載後再落盤一次（`teardown` 裡寫回的 entry）；在途訊息與統計寫入有靜止信號。關機預告之後排空照常：端點收手前寫回的回覆一樣落盤 | `EndpointsHub.drain`、`Kernel.stop`、`Gateway.whenIdle`、`UserService.whenIdle` |
| **關機有期限與容錯** | 總期限 `stopTimeoutMs`（預設 8000；0 = 不限時）；每個步驟以剩餘期限為界，逾時記下並跳過、其餘照做；每個插件回呼、宿主 `stopHooks` 與服務釋放另以 1 秒為限；落盤、清理與關閉錯誤不中斷後續，最後以 `AggregateError` 拒絕（`.code` 保留落盤／逾時／失敗碼，逾時附 `.details`）；全部乾淨才 `stopped`，否則停在 `stopping`；`status().guards.lastStop` 記下原因、逾時的步驟與耗時。關機最後才關閉接入層（先 `pauseIncoming`，等排空後才解除監聽，最後 `close`） | `Kernel.stop`、`deadline.js`、`errors.js` |
| **開始失敗可重試** | 並行的 `start()` 共用同一個啟動；失敗回滾（插件卸載、已啟動的服務逆序釋放）、階段回到 `created`；正在關機時 `start()` 以 `ERR_UP70_STATE` 拒絕 | `Kernel.start`、`ServiceRegistry.startAll` |
| **冷啟動只還原結構** | 歷史重播不派發；排除已排隊訊息；`historyFilter` 收錄判準，被閘門認領的舊內容同樣排除；機器人舊回覆標記為非人類 | `TopicDemuxer._hydrateChannel`、`Gateway`、`GateRegistry.wouldClaim`（契約見 §3.5） |
| **活動事件靜默** | 活動 entry 不更新任何路由衍生狀態、不參與拆分；重啟重建時同樣排除 | `TopicDemuxer._appendToTopic` / `_maybeSplit` / `_rebuildDerivedState` |
| **閘門 fail-open** | `peek` 拋錯或逾時視為放行並記錄，不擋後續閘門與歸檔；重播詢問一律有逾時上限 | `GateRegistry.run` / `wouldClaim` |
| **直接回覆不進話題** | 只排入平台端點，不觸發其他端點；熔斷以 `direct:<channelId>` 為鍵 | `EndpointsHub.deliverDirect` |
| **故障與清理隔離** | 單一插件載入／派發／`teardown` 拋錯皆不影響內核與其他服務 | `EndpointsHub`、`PluginLoader` |
