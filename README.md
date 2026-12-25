# 一念之間(up70)· 中央文字處理系統(內核)

**一念之間**是這個專案的代號(對外的稱呼);**up70** 是它的機器識別 —— 套件名、環境變數前綴 `UP70_*`、資料目錄與腳本名稱都沿用它,不隨代號改變。

一個**中央文字處理系統的內核**:接收 → 分群 → 歸檔 → 分發。
它不關心內容來自誰 —— 人、對話模型、微服務、另一個 up70 實例,一律是**對等端點**;
也不關心內容要去哪 —— 回應、轉發、封存、匯出,一律是**插件**。

## 從這裡開始

運行只需要 Node.js([package.json](package.json) 宣告 20 以上),不必安裝任何套件,也不必連網。三個命令都從 repo 根目錄執行;
每一步應該看到什麼、第一次啟動會遇到的狀況,以及各環境「已實測 / 宣告可用」的分列,都在 **[docs/deployment.md](docs/deployment.md)**:

```cmd
node tools/sitl/run.mjs --all --check     十個情境(七個 JS、三個資料)全部通過、與基線相同 —— 這一份原始碼是完好的
node tools/sitl/front-web.mjs             網頁儀表板 → http://127.0.0.1:7789 —— 送兩則相關的訊息,看它們落進同一個話題(Ctrl+C 關閉)
node index.js                             終端機:打 !ping、聊兩句、/quit 離開;對話落在 tempjson/
```

| 想要做的事 | 入口 | 需要什麼 |
|---|---|---|
| 離線看懂話題怎麼形成 | 網頁儀表板:`node tools/sitl/front-web.mjs`(或 `sh play.sh web`);說明見 [tools/sitl/README.md](tools/sitl/README.md) | 只要 Node.js。只綁本機;資料在暫存目錄,關閉即清 |
| 用終端機收對話、存成話題容器 | `node index.js`(或 `sh startservice.sh`) | 只要 Node.js。`sh startservice.sh` 需要 Bash,而且缺 `node_modules/` 時會先連網執行 `npm install` —— 離線試用直接 `node index.js` |
| 長期在背景運行(服務管理器、容器) | 無頭宿主 `examples/headless/host.mjs`;[docs/deployment.md](docs/deployment.md) §3.4 | 只要 Node.js。沒有終端機也能收訊;以停止訊號關機;可宣告必要的插件與端點、把狀態摘要寫成檔 |
| 判讀運行得好不好、故障時怎麼復原 | [docs/deployment.md](docs/deployment.md) §9(故障判讀表、狀態摘要的欄位、設定的取捨) | 只要 Node.js。可重跑的隔離演練 `node tools/health-drill.mjs` |
| 確認這一份原始碼是完好的 | `node tools/sitl/run.mjs --all --check`(或 `sh play.sh run --all --check`) | 只要 Node.js |
| 部署到自己的主機;備份、還原與版本回退 | [docs/deployment.md](docs/deployment.md)(部署手冊;備份、還原與回退在 §7) | 見手冊的「支援範圍」;可重跑的隔離演練 `node tools/backup-drill.mjs` 需要 Bash |
| 把內核嵌進自己的程式(多實例、微服務宿主) | 下方「無頭內核」;[docs/architecture.md](docs/architecture.md);以套件名稱使用時帶得到型別(`types/index.d.ts`) | 只要 Node.js |
| 接上別的語言寫的程式 | [docs/deployment.md](docs/deployment.md) §8(部署:怎麼接、斷線與對帳)、[workers/README.md](workers/README.md)(寫 worker)、[docs/ancp.md](docs/ancp.md) §8(協議) | 只要 Node.js;執行 Python 參考 worker 才需要 Python;跨機器的連線未實測 |
| 寫插件;裝別人寫的插件、熱重載、停用 | 下方「寫一個插件」;[docs/plugins.md](docs/plugins.md)(安裝、熱重載、停用、信任邊界) | 只要 Node.js |
| 升級核心會不會壞掉自己的插件或嵌入程式;改了公開介面之後要做什麼 | [docs/versioning.md](docs/versioning.md)(四個版本、各介面的相容規則、變更時的義務) | 只要 Node.js |
| 改內核、跑關卡 | 下方「開發腳本」 | Bash;`sh build.sh` 需要先連網安裝打包工具 |

內核只做三件事:

1. **結構化** —— 把交錯的訊息流解析成可嵌套的話題容器(非 AI、純詞彙前處理)
2. **分發** —— 把話題的新內容平等派發給所有端點
3. **承載插件** —— Minecraft class loader 式:丟進 `plugins/`(使用者,git 外)或隨內核發布的 `plugins.d/`(第一方,進版控)就載入,刪掉就消失,可熱重載

> **內核零外部依賴**:`src/` 裡沒有任何對話模型、通訊平台、特定服務的知識,
> 隨內核發布的第一方插件目錄 `plugins.d/` 也一樣 —— 連註解裡都不會出現它們的名字(有測試釘住這件事)。
> 連分流政策都不在核心:「`!` 開頭是指令、`;` 開頭是管理指令」由插件以閘門登記 ——
> 隨附的第一方指令插件 `plugins.d/commands.mjs` 讓指令開箱即用。

**無頭可組裝**:`createKernel(options)` 能在同一行程建立多顆資料隔離的內核(記憶體或檔案儲存、可替換服務、可掛載任意接入層),`index.js` 只是掛上終端機接入層的薄殼。微內核 / 微服務的完整架構規格見 **[docs/architecture.md](docs/architecture.md)**。

## 從頭看:一則訊息的旅程

(給第一次看的人;每一步的細節都在後面的章節)

```
使用者打字
   │
   ▼
① 接收   接入層(終端機 / 平台 adapter)把訊息交給內核
② 閘門   插件可「認領」訊息 —— 例如「! 開頭是指令」;被認領的不進話題、直接回覆
③ 分群   這句話屬於哪個話題?(純規則,不用 AI —— 見下)
④ 歸檔   寫進 .cbox:話題容器本身就是產物,可備份、可搬遷
⑤ 分發   通知所有訂閱的端點(插件);每端點依序、出錯互不波及
⑥ 回應   插件寫回的內容照樣歸檔、照樣送回原平台
```

**分群怎麼做到不用 AI**:信號按「指向強度」排序 —— 明確的指向行為蓋過統計證據:
回覆鏈(回覆誰,就屬於誰的話題)→ @點名(歸入對方最近說話的話題)→ 問答無中斷
(問句之後、詞彙定位不到的訊息視為回答;有人插話,鏈就斷)→ 詞彙重疊(重疊夠多就歸入;
重疊很弱就在話題底下開子話題)→ 全新話題。
沒有 AI 的聰明,換來完全可預測:原理寫進註解,行為被單元測試與重放工具(`tools/replay.mjs`)釘住。

**它是微內核**(實用微內核):核心只保留**機制** —— box 編解碼、端點匯流排、閘門、插件載入器、
生命週期;**政策**全在外面 ——「什麼是指令」是指令插件用閘門表達的,「怎麼回話」是插件自己的事。
預設服務(儲存、日誌、統計、Gateway,甚至分群策略 `RoutingStrategy`)都能在 `createKernel({...})`
時注入替換;每個插件只拿到一個 scoped `ctx`,核心對插件的內容零認知。
與作業系統那種微內核的差別:插件與核心跑在同一個行程,隔離是**邏輯的**
(scoped ctx、錯誤隔離、熔斷器),不是位址空間級的。

**跨進程也是端點**:任何語言寫的另一個進程可以透過 ANCP 協議接上來(本機子進程 / TCP / HTTP;
`workers/` 有 Node 與純標準庫 Python 的參考實作),核心不知道對方跑在同一台機器還是另一台
—— 這是「微服務」的那一半,見下方「跨進程傳輸層」。

## ANCP — ANCRAFT Content Protocol

內容的形狀、傳輸、轉發規則,定義在 **[docs/ancp.md](docs/ancp.md)**。
它是同一份東西的三種身分:內部資料結構、磁碟持久化格式、以及跨程序的 wire protocol。

```
[4B size][4B type 4CC][con]                      ← 一切皆 box

CBOX ─ META + TOPC × N                           ← 根容器(磁碟以平面 TOPC 存檔,階層靠 TINF.parentId)
TOPC ─ TINF + TMSG × N(+ wire 巢狀 TOPC 子樹)     ← 話題(serializeTopic 輸出巢狀 TOPC 供轉發套娃)
TMSG ─ TMDH + TMDT                                ← 一則內容 + 選填擴充欄位
```

## 內核保證

| 保證 | 意義 |
|---|---|
| **每端點序列** | 同一端點的 `deliver` 不並發;端點之間平行 |
| **遞迴防護** | 端點不會收到自己產生的 entry —— 端點不對自己說話 |
| **錯誤隔離** | 一個端點拋錯,只影響它自己 |
| **熔斷器** | 單一話題在時間窗內的端點回覆超過額度即停止派發 —— 防護失效時循環仍有界 |
| **前向相容** | 未知的 4CC 一律略過,不報錯 |
| **派發有期限(預設 30 秒)、佇列背壓(可選)** | `deliverTimeoutMs` 讓卡住的 `deliver` 在期限後釋放該端點的序列並記錄一次 `timedOut`:預設 30000 毫秒(0 = 不限時)—— 逾時不取消背景工作、不補送,慢於 30 秒的端點要自己調高,逾時之後要對帳;`maxQueueDepth` 讓慢端點的積壓達上限後略過並回報 —— 預設關閉 |
| **分群策略有期限(預設 5 秒)** | 非同步的 `decide` 超過 `strategyTimeoutMs`(設定表,預設 5000 毫秒;0 = 不限時)→ 計數、記一行(頻道 id 與期限)、由內建規則當下決定這一則;遲來的決定略過。內建策略是同步的,不受影響;次數看 `kernel.status().guards.strategyTimeouts` |
| **關機先通知插件收手** | `kernel.stop()` 的第一步是關機預告:插件以 `ctx.onStopping(fn)` 登記的回呼帶著停止的原因被呼叫,早於停接輸入、排空與落盤 —— 慢端點據此收手,關機不必等它的期限;單一回呼拋錯只記一行日誌。只在關機時執行,熱重載不執行 |
| **關機不丟回覆** | `kernel.stop()` 先請接入層 `pauseIncoming()`、再跑宿主 `stopHooks.quiesce(context)`，等訊息管線與端點序列鏈完全靜止後再落盤，接著跑 `stopHooks.drainExternal(context)` 並再排空一次 —— 關機瞬間仍在產生的端點回覆、還沒寫完的統計,一樣進容器;插件在收尾(`teardown`)時寫回的也一樣。期間接入層的 `newMessage` 監聽保留到排空完成才解除,`close()` 最後才呼叫。只重寫有變動的頻道:沒有新訊息的頻道關機時不重寫 |
| **關機有期限,卡住不會讓行程永不結束** | `kernel.stop()` 有總期限:設定表的 `stopTimeoutMs`(預設 8000 毫秒;0 = 不限時),或單次呼叫的 `stop('原因', { timeoutMs })`(亦可 `stop({ reason, deadline })` 或 `stop('原因', { deadline })`)。每個步驟以剩餘期限為界:逾時就記下步驟、跳過,其餘收尾照做 —— 插件照樣卸載、服務照樣釋放、接入層照樣關閉;每個插件回呼(`teardown` / `onTeardown` / `onStopping`)、宿主 `stopHooks` 與服務 `dispose()` 另以 1 秒為限,卡住的不擋其他。落盤、清理與關閉錯誤不再中斷後續收尾,全部走完才以 `AggregateError` 拒絕(`.code` 依序取第一個落盤錯誤碼、`ERR_UP70_STOP_TIMEOUT`、`ERR_UP70_STOP_FAILED`;逾時時 `.details = { steps, timeoutMs }`)。全部乾淨才進 `stopped`;否則階段停在 `stopping`;原因、逾時的步驟與耗時記在 `kernel.status().guards.lastStop` |
| **宿主可前處理輸入與排空** | `createKernel({ beforeMessage })`:線上訊息在 `isBot`／閘門／歸檔之前先過 `beforeMessage(message)`,可回傳替換後的訊息或 `null` 丟棄;歷史重播不呼叫,回呼的等待計入 `gateway.whenIdle()`。`kernel.drain()` 等待所有已受理工作靜止(接入計數連續兩輪不變才停,沒有輪數上限),各步驟錯誤彙整成 `AggregateError`。`createKernel({ stopHooks: { quiesce, drainExternal } })` 取得關機鉤子,`context = { reason, deadline }`,順序見 [docs/architecture.md §3.1](docs/architecture.md);接入層可實作 `pauseIncoming()` 於關機時先停止接收新輸入 |
| **開始失敗可以重試** | `kernel.start()` 的並行呼叫共用同一個進行中的啟動;失敗時回滾(已載入的插件卸載、已啟動的服務逆序釋放)、階段回到 `created`,再呼叫一次即可重試(仍以原始錯誤拒絕)。正在關機時呼叫 `start()` 以 `ERR_UP70_STATE` 拒絕;`stop()` 碰到進行中的啟動會先等它底定 |
| **容器檔壞了不丟原檔** | 載入時發現容器檔有損壞或讀不到:讀得到的內容照常載入、其餘以頻道歷史重建,日誌說明哪裡讀不到(只有型別、位址與計數);寫入之前先把原檔改名保留(`〈頻道〉.cbox.damaged-〈時間戳〉`、`.unreadable-〈時間戳〉`),改名失敗就不寫 |
| **落盤檔帶總和檢查** | 內核寫出的每個 `.cbox` 檔尾都有 CRC-32:任何一個位元組被改過都會被發現 —— 結構讀得到的照常載入並提醒「內容可能有錯」,原檔先保留再寫新的;還沒有總和檢查的舊檔照常載入,下一次落盤自動補上。`sh doctor.sh --verify` 可逐一驗證 |
| **診斷日誌不帶內容與名字** | 核心的診斷一律經內核的日誌器:寫到 stderr、帶時間戳與等級,`UP70_LOG_LEVEL` 管得到每一行。逐則訊息的追蹤是 `debug`、預設不印,而且只記頻道 id 與長度 —— 作者名、頻道名與訊息內容都不進日誌;終端機上給人看的輸出(對話的呈現、回覆)走 stdout,不受等級影響 |
| **冷啟動只還原結構** | 頻道沒有本地容器時,以平台歷史重建話題,過程不派發給端點;已排隊的訊息、被閘門認領的內容(如指令)、其他機器人的訊息不重播;機器人自己先前的回覆留作上下文(標記為非人類) |
| **活動事件靜默** | 成員加入、釘選這類「不是誰說的話」歸檔為話題上下文,對歸屬完全透明(不動關鍵字、作者落點、問答鏈、拆分);只派給訂閱活動的端點 |
| **閘門先於歸檔** | 插件可在歸檔前認領訊息;被認領的不歸檔、不派發。閘門拋錯或逾時一律視為放行(fail-open);冷啟動重播比照線上,被認領的舊內容同樣不進話題 |
| **核心不含分流政策** | 內核不知道「什麼是指令」—— `!` 開頭、`;` 開頭這類規則由插件以閘門登記;`Gateway` 只做「接收 → 閘門 → 歸檔」,第一方指令插件是參考實作 |
| **跨進程端點** | 另一個進程的端點經第一方傳輸插件代理進匯流排,與行程內端點同一套規則(遞迴防護、熔斷、每端點序列);送達 at-most-once —— 失敗如實回報、不重播;網路傳輸必設共用密鑰 |

## 架構

```
                    ┌──────────────── up70 微內核(createKernel)─────────────────┐
                    │  ServiceRegistry:logger · store · hub · userService        │
                    │                   gates · gateway · demuxer · plugins      │
 平台 adapter ──► Gateway.forward ──► TalkHandler ──► TopicDemuxer ──► EndpointsHub ──► 端點(插件)
 (終端機等接入層)    (接收 → 閘門      (純路由)      (分群·歸檔)       (每端點序列派發)   (回應/轉發/…)
                     → 歸檔)          │ TopicStore          ▲
                     + UserService     ▼                     │ PluginLoader
                           FileTopicStore → tempjson/*.cbox   plugins.d/commands.mjs(第一方·進版控)
                                                            plugins.d/transport.mjs(第一方·另一個進程的端點的本地代理)
                                                            plugins/*.mjs(git 外·使用者)
```

- **平台是端點的一種**:`PlatformEndpoint` 認領 `origin` 屬於自己頻道的 entry 並送達。
  內核在不知道任何平台的情況下,仍能把回應送回它該去的地方(ANCP §3 `origin`)。
- **插件之間互不相識**:每個插件拿到一個 scoped `ctx`,只能透過它讀話題、寫 entry、註冊端點。
- **分流政策全在插件**:`Gateway` 問過插件的閘門、沒人認領才歸檔,核心不含任何分流層 ——
  自訂指令、關鍵字回應、審核這類規則不必改內核(見下方「閘門」);
  第一方指令插件 `plugins.d/commands.mjs`(`!` / `;`)即閘門的參考實作。
- **另一個進程也是端點**:第一方傳輸插件把 stdio 子進程或網路對端註冊的端點代理進 `EndpointsHub`,
  核心不知道對方跑在哪裡(見下方「跨進程傳輸層」)。

### 無頭內核(嵌入式 / 多實例 / 微服務宿主)

```js
import { createKernel } from './src/core/Kernel.js';
import { MemoryTopicStore } from './src/core/context/TopicStore.js';

const kernel = createKernel({ store: new MemoryTopicStore(), pluginsDir: './plugins', logLevel: 'silent' });
kernel.attachAdapter(myAdapter);     // 任何會發出 newMessage 事件的接入層(可選 registerTo / close)
await kernel.start();                // 依註冊序啟動服務 → 載入插件
await kernel.gateway.forward(message);
kernel.status();                      // 唯讀的狀態摘要:階段、計數、識別碼與時間(沒有訊息內容)—— 給宿主與監控判讀健康用
await kernel.drain();                // 等所有已受理工作靜止(連續兩輪接入計數不變);錯誤彙整成 AggregateError
await kernel.stop('done');           // 停接輸入(不含 close) → quiesce → 排空(管線／統計／端點／落盤) → drainExternal → 再排空 → 解除監聽 → 插件 teardown → 落盤 → 服務逆序釋放 → 最後 close 接入層
```

狀態摘要的欄位、怎麼判讀「還沒就緒 / 局部故障 / 落盤失敗」,以及各項設定的取捨,見 [docs/deployment.md](docs/deployment.md) §9;插件可以經 `ctx.provideStatus` 把自己的狀態加進去(下方「寫一個插件」)。
`createKernel` 名單以外的選項鍵不會有任何作用:建立時記一行警告(只有鍵名、不含值)。錯誤類別 `Up70Error` 帶著機器可讀的 `code`(例:`ERR_UP70_STOP_TIMEOUT`、`ERR_UP70_PERSIST_TIMEOUT`、`ERR_UP70_STATE`),由 `src/core/errors.js` 定義。

**以套件名稱使用**:別的專案把 repo 放進 `node_modules/up70`(git 相依、路徑相依或目錄連結)之後,
`import { createKernel, MemoryTopicStore } from 'up70'` 拿到的就是上面這些成員。入口是 `src/public.js`
(`package.json` 的 `main` / `exports`),只做轉匯出:匯入不會建立核心、不讀 `.env`、不碰檔案系統。

```js
import { createKernel, MemoryTopicStore } from 'up70';              // 以套件名稱(repo 在 node_modules 裡)
import { createKernel, MemoryTopicStore } from './src/public.js';   // 或以相對路徑(同一個 repo 裡的專案)
```

- **公開的成員**:建立核心(`createKernel`、`ServiceRegistry`)、儲存層(`FileTopicStore` / `MemoryTopicStore`)、
  內建的分群策略與工具箱(`DefaultRoutingStrategy`、`ROUTING_KIT` …)、傳輸層的協議函式庫(與 `ctx.transport` 同一份)、
  `createLogger`、`SettingsError`、`Up70Error` 與版本常數;另有宿主與接入層共用的資料形狀:
  `MessageCatch`、`PlatformEndpoint`、`ACTIVITY_KIND`、`atomicWrite`、`ContextBoxFile`、`EndpointsHub`、`MockCliCatch`。
  名單以外的路徑(`up70/src/…`)封裝在套件裡;終端機入口 `index.js` 是執行檔,不是模組
- **TypeScript**:`types/index.d.ts` 是公開介面的型別宣告(手寫、零依賴):`KernelOptions`、`Kernel`、`Plugin` / `PluginContext`、
  `EndpointSpec`、`GatePeek`、`StandardMessage`、`Entry`、`TopicStore`、`RoutingStrategy` …… 以 `interface` 定義,匯入就帶得到型別
- **兩道把關**:成員的**名稱**由 `node tools/gen-docs.mjs --check` 與程式雙向核對(少一個或多一個都不同步);
  成員的**型別**由 `node tools/types-check.mjs` 以一份型別消費者範例實際編譯(向機器上既有的 `typescript.js` 借編譯器,不安裝任何東西)。
  改了公開介面 → 先改程式,再改 `types/index.d.ts`,並依 [docs/versioning.md](docs/versioning.md)(版本與相容)走完「變更時的義務」

八個預設服務裡,`logger` / `store` / `hub` / `userService` / `gates` / `gateway` / `plugins` 各有同名選項可以替換,
`demuxer` 由 `gateway` 建立並持有(以 `demuxerOptions` 調整,或隨 `gateway` 一起替換);`createKernel({ services })` 另能覆寫或追加任何服務;
`createKernel({ dataDir })` 讓同行程的多顆內核各自擁有獨立的資料目錄。

宿主契約(可選):`createKernel({ beforeMessage })` 是線上訊息的前處理回呼 `(message) => message | null`,先於 `isBot`、閘門、歸檔執行,回 `null` 丟棄該則;歷史重播不呼叫。`createKernel({ stopHooks })` 接受 `{ quiesce(context), drainExternal(context) }`,在 `kernel.stop()` 的固定位置被呼叫(`context = { reason, deadline }`);接入層可提供 `pauseIncoming()` 在關機時立即停止接收新輸入,`close()` 會保留到所有排空與卸載之後才呼叫。`kernel.drain()` 可單獨等待所有已受理工作靜止。

分群與邊界的可調項(`createKernel({ demuxerOptions })`):`joinThreshold`(預設 0 = 重疊即歸屬)、
`spawnThreshold`(0.1)、`coverageWindow`(長訊息的覆蓋率窗口,預設 24 詞;0 = 關閉)、
`metaMaxBytes`(每則 entry 的 `meta` 上限,預設 4096 位元組)、`historyFilter`(冷啟動重播的收錄判準);
閘門的期限:`peek` 預設 500 毫秒(與冷啟動重播同一個上限),`handle` 預設不限時;
`createKernel({ gateTimeoutMs })` 兩段一起設(0 = 不限時),`gatePeekTimeoutMs` / `gateHandleTimeoutMs` 可單獨設定。

分群政策本身也可替換(`createKernel({ demuxerOptions: { strategy } })`):內建規則是 `DefaultRoutingStrategy`
(reply 鏈 → tag 信號 → 問答無中斷 → 詞彙覆蓋率 → 全新話題)。自訂策略只回答兩件事 ——
「這則訊息該落在哪裡」(`decide`)與「這個話題該怎麼拆」(`planSplit`)—— 不寫任何狀態;
決定可以是 Promise,同頻道的訊息仍依抵達順序落檔。契約見 [docs/architecture.md §3.8](docs/architecture.md)。
非同步策略的決定有期限(`strategyTimeoutMs`,預設 5000 毫秒;0 = 不限時):逾時退回內建規則當下的決定、
遲來的決定略過,次數在 `kernel.status().guards.strategyTimeouts`。
改了策略或參數之後,以重放工具比較同一個頻道的前後結構(見下方「開發腳本」):

```js
import { DefaultRoutingStrategy } from './src/core/context/RoutingStrategy.js';

// 例:以內建規則為底,只放寬細分門檻(工廠形式 —— 收到完整的路由參數,回傳策略物件)
const kernel = createKernel({
    demuxerOptions: { strategy: params => new DefaultRoutingStrategy({ ...params, spawnThreshold: 0.2 }) }
});
```

## 跨進程傳輸層

另一個進程 —— 本機子進程或網路對端、任何語言 —— 可以成為內核的**一等端點**:
對它註冊的每個端點,內核建立一個代理端點掛進 `EndpointsHub`;話題的新內容照常派發過去,
它寫回的內容照常歸檔、回到平台。核心不知道對方跑在同一個記憶體空間還是另一台機器。

- **協議在核心、I/O 在插件**:幀編解碼與連線階段(`src/core/transport/`:純資料、無 I/O)隨內核進 bundle,
  經 `ctx.transport` 交給插件;位元組流的來源與連線監督在第一方插件 `plugins.d/transport/`
  (`stdio.js` 子進程 · `net.js` TCP / Unix socket / Named Pipe · `http.js` POST + SSE 橋 ·
  `proxy.js` 遠端端點的本地代理 · `supervisor.js` 退避重連)。wire 格式的唯一依據是
  [docs/ancp.md §8](docs/ancp.md)。
- **未設定 = 待命**:零連結、零端點、零計時器。設定來自環境變數(完整列表見 `.env.example`):

  ```bash
  UP70_TRANSPORT_WORKERS="echo=node workers/echo.mjs"      # stdio:核心端以子進程拉起
  UP70_TRANSPORT_CONNECT=tcp://127.0.0.1:7000              # 或:核心端撥號
  UP70_TRANSPORT_LISTEN=tcp://0                            # 或:核心端監聽,等對端連進來
  UP70_TRANSPORT_HTTP=server UP70_TRANSPORT_HTTP_PORT=7080 # 或:HTTP 橋(server / client)
  UP70_TRANSPORT_TOKEN=<共用密鑰>                           # 網路傳輸必填;stdio 子進程受信任,不必設
  ```

- **信任邊界**:stdio 子進程由核心端以 `spawn`(不經 shell)拉起,視為受信任;
  網路傳輸必須設 `UP70_TRANSPORT_TOKEN`,交握時以常數時間比對,不符即拒絕。
- **送達語意 at-most-once**:`DLVR` 等 `ACKN`;期限到(預設 30 秒)、對端回報錯誤、連線中斷 →
  該次派發以失敗結案並記錄,**不重播**(重播可能讓非冪等的服務重複執行)。
  入向以 `id` 去重:遠端平台的訊息(`INGT` → `ctx.forward`,走完整管線、同樣受閘門管轄)
  與寫回的 entry(`APND`)。
- **斷線與重連**:指數退避(200 毫秒 → 10 秒上限),連續失敗達上限(預設 5 次)即停;
  斷線時代理端點立即摘除,重連後由對端重新註冊。乾跑(`UP70_DRY_RUN=1`)下傳輸層一律不啟動。

參考實作與「用其他語言寫一支 worker」的最小步驟見 [workers/README.md](workers/README.md)
(`workers/echo.mjs` 與只靠規格、只用標準庫的 `workers/echo.py` 在 wire 上逐位元組相同)。
部署這一側 —— 怎麼接、註冊完成的判準、斷線後的結果與對帳、排障 —— 見 [docs/deployment.md](docs/deployment.md) §8;
可重跑的隔離演練是 `node tools/transport-drill.mjs`(stdio Node / Python、TCP 本機迴圈、派送中斷線、回執逾時、重連上限)。

## 快速開始

```cmd
node index.js        # 或 sh startservice.sh
```

從 repo 根目錄執行(預設的路徑都相對於工作目錄)。乾淨簽出沒有 `node_modules/`:`sh startservice.sh` 會先連網執行 `npm install`(裝的是打包工具,運行用不到)—— 不想裝任何東西就直接 `node index.js`。

接入層為終端機(`src/adapters/mock-cli/`):

```
!ping                        → 🏓 Pong!
!hel                         → 👋 你好!(模糊比對)
#general admin:;sudo purge 5 → 管理指令(終端機內建 user / admin 兩種身分)
#general alice:想架一台伺服器  → 對話:歸檔進話題,分發給已載入的端點
#general bob:>>我也是         → 回覆上一則(reply 鏈 = 最強話題信號)
#general bob:@alice 一起嗎?   → tag 信號:歸入 alice 最近訊息的話題
/join #tech                   → 切換目前頻道(發出 join 活動事件)
/pin                          → 釘選該頻道最後一則(活動事件:留在話題裡當上下文,不影響歸屬)
/quit                         → 離開(觸發優雅關機與完整落盤)
```

### 指令來自第一方指令插件(plugins.d/commands.mjs)

指令不是內建於內核 —— 內核不含任何分流政策,上面這些指令由第一方指令插件
`plugins.d/commands.mjs`(進版控、隨內核發布)以**閘門**提供,是閘門的參考實作:

- **一般指令**(前綴預設 `!`):`ping` → `🏓 Pong!`;`hello`(別名 `hi`、`你好`)→ `👋 你好!`;
  `kiss`(別名 `kissme`、`親親`)→ `💋`;`tracert`(別名 `路由追蹤`、`路由追踪`、`traceroute`,
  需 `ADMINISTRATOR`)→ `🔍 路由追蹤功能未實作`。
  查找順序:精確(name 或任一別名)→ 依表序模糊比對(子字串或拼音聲母);未命中回 `❌ 系統錯誤`,
  權限不足回 `❌ 權限不足`
- **管理指令**(前綴預設 `;`):只有 `sudo` —— `exec` 回報系統指令、`purge N` 以活動事件
  讓平台清除最近 N 則(非數字回 10、上限 100)。需 `ADMINISTRATOR`(否則回 `❌ 需要管理員權限`),
  5 秒冷卻(以作者為鍵),並保留 50 筆稽核日誌
- **回覆不歸檔**:指令的即時回覆走 `ctx.reply`(對應架構規格 §4.2 的 `RPLY` 控制幀,見 [docs/architecture.md](docs/architecture.md)),直接送達平台、不進話題
- **前綴可設定**:環境變數 `UP70_COMMAND_PREFIX`(預設 `!`)與 `UP70_ADMIN_PREFIX`(預設 `;`)

`plugins/` 是空的也有指令(第一方插件隨內核載入);對話訊息(非指令)一律**靜默歸檔**。
把 `plugins.d/` 一併移除(或以 `UP70_PLUGINS_D_DIR` 指向空目錄),才是純粹的「話題結構化機器」。

### 第一方助手插件(plugins.d/agent.mjs)

**預設停用。** 它是一個對等端點:被擁有者 `@名字` 點名才回話,回覆寫進話題、送回原平台。
點名靠內核既有的 tag 信號歸類,寫回靠 `ctx.appendTopicEntry` —— 內核對它零認知,
啟動清單上多一支 `agent`、不註冊任何端點,其餘一切照舊。

- **啟用**:`AGENT_ENABLED=1` 與 `AGENT_OWNER_IDS=<擁有者的作者 id>`(名單外的人點名:靜默並計數)
- **模型從哪裡來是介面卡的事**:內建的劇本介面卡(`AGENT_ADAPTER=script`,離線、確定),
  或一支外掛模組(`AGENT_ADAPTER=module`、`AGENT_ADAPTER_MODULE=<路徑>`,預設匯出
  `complete(請求, { signal, timeoutMs }) → { text, calls, usage }`)。
  這支插件只含機制 —— 觸發、預算、工具、任務日誌;特定模型服務的知識留在外掛模組那一邊(版控之外)
- **有界**:每個任務有步數、總期限、每小時的模型呼叫數與每話題任務數的上限;日誌只有 id、次數與錯誤類別
- **體驗它**:`sh play.sh`(軟體在環模擬台 —— 同一顆內核、同一條接入路徑,模型是模擬的,不必設定任何金鑰;
  `sh play.sh web` 是網頁儀表板)。見 [tools/sitl/README.md](tools/sitl/README.md)

插件只含機制;要接真實的模型服務,把介面卡模組放在版控外的目錄並以環境變數指定 —— 欄位見 `.env.example` 的 `AGENT_*` 段。

## 設定

設定來自環境變數,慣例上放在 repo 根目錄的 `.env`(首次啟動自動建立範本;永不進版控)。**每一項都有預設值 —— 不設定就能跑。**

```cmd
node tools/check-settings.mjs      # 設定檢查:只讀、不印值(sh doctor.sh 也會跑)
```

<!-- settings-table:start(由 tools/gen-docs.mjs 產生,不要手改) -->
### 內核設定

每一項都有預設值。優先序:明確的 `createKernel` 選項 > 環境變數 > 預設(空字串視為未設);值不合規時擋在啟動之前,逐項指出變數與規則。

| 環境變數 | 預設 | 說明 | 對應的選項 |
|---|---|---|---|
| `UP70_LOG_LEVEL` | `info` | 內核日誌的等級(debug / info / warn / error / silent;log 同 info) | `createKernel({ logLevel })` |
| `UP70_DATA_DIR` | `./tempjson` | 運行期資料目錄(生產資料與話題容器) | `createKernel({ dataDir })` |
| `UP70_PLUGINS_D_DIR` | `./plugins.d` | 第一方插件目錄(隨內核發佈的插件,先於使用者插件載入) | `createKernel({ firstPartyDir })` |
| `UP70_PLUGINS_DIR` | `./plugins` | 使用者插件目錄(啟動時掃描、動態載入) | `createKernel({ pluginsDir })` |
| `UP70_GATE_TIMEOUT_MS` | (未設) | 閘門 peek 與 handle 的時限,兩段一起設(毫秒;0 = 不限時);沒設時兩段各用下面的預設 | `createKernel({ gateTimeoutMs })` |
| `UP70_GATE_PEEK_TIMEOUT_MS` | `500` | 閘門 peek 的時限(毫秒;0 = 不限時);也是冷啟動重播詢問的上限 | `createKernel({ gatePeekTimeoutMs })` |
| `UP70_GATE_HANDLE_TIMEOUT_MS` | `0` | 閘門 handle 的時限(毫秒;0 = 不限時) | `createKernel({ gateHandleTimeoutMs })` |
| `UP70_DELIVER_TIMEOUT_MS` | `30000` | 端點單次 deliver 的時限(毫秒;0 = 不限時):逾時記一次 timedOut 與一行錯誤、釋放該端點的序列(不取消背景工作,之後要對帳) | `createKernel({ deliverTimeoutMs })` |
| `UP70_MAX_QUEUE_DEPTH` | `0` | 單一端點待處理佇列的上限,達上限後略過並回報(0 = 無上限) | `createKernel({ maxQueueDepth })` |
| `UP70_BREAKER_LIMIT` | `64` | 熔斷門檻:單一話題在時間窗內的端點回覆上限 | `createKernel({ breakerLimit })` |
| `UP70_BREAKER_WINDOW_MS` | `10000` | 熔斷的時間窗(毫秒) | `createKernel({ breakerWindowMs })` |
| `UP70_REPLAY_DEPTH` | `100` | 冷啟動時向接入層索取的歷史則數(0 = 不重建);接入層給多少由它決定 | `createKernel({ demuxerOptions: { replayDepth } })` |
| `UP70_JOIN_THRESHOLD` | `0` | 詞彙覆蓋率要多高才蓋過開放中的問答鏈(0 = 有重疊就蓋過) | `createKernel({ demuxerOptions: { joinThreshold } })` |
| `UP70_SPAWN_THRESHOLD` | `0.1` | 弱重疊的門檻:覆蓋率低於它而命中頂層話題時,誕生子話題 | `createKernel({ demuxerOptions: { spawnThreshold } })` |
| `UP70_ARCHIVE_TTL_MS` | `600000` | 話題閒置多久後歸檔(毫秒);歸檔後不再參與計分,強信號可喚醒 | `createKernel({ demuxerOptions: { archiveTtlMs } })` |
| `UP70_MAX_DEPTH` | `2` | 話題層級的上限(1 = 不產生子話題) | `createKernel({ demuxerOptions: { maxDepth } })` |
| `UP70_SPLIT_WINDOW` | `4` | 拆分檢查的尾窗大小(最近幾則對話) | `createKernel({ demuxerOptions: { splitWindow } })` |
| `UP70_COVERAGE_WINDOW` | `24` | 長訊息的覆蓋率窗口(詞數;0 = 整則計算) | `createKernel({ demuxerOptions: { coverageWindow } })` |
| `UP70_COVERAGE_NORMALIZE` | `0` | 候選:詞彙覆蓋率依話題大小常態化 —— 1 = 分數本身常態化(同樣的命中,詞彙愈多的話題分數愈低);2 = 只在平手時以常態化分數決勝 | `createKernel({ demuxerOptions: { coverageNormalize } })` |
| `UP70_TERM_COUNT_WEIGHTING` | `1` | 覆蓋率以次數加權(1 = 話題裡含這個詞的訊息愈多,證據力愈高;0 = 每個詞等重) | `createKernel({ demuxerOptions: { termCountWeighting } })` |
| `UP70_KEYWORD_HALF_LIFE_MS` | `0` | 候選:關鍵字的證據力隨時間衰減的半衰期(毫秒;0 = 不衰減) | `createKernel({ demuxerOptions: { keywordHalfLifeMs } })` |
| `UP70_CHILD_VOCABULARY_REBUILD` | `1` | 拆分之後子話題的詞彙由遷入的訊息整個重建(0 = 只有新詞,各計 1) | `createKernel({ demuxerOptions: { childVocabularyRebuild } })` |
| `UP70_SPLIT_MIN_SIZE` | `3` | 拆分一次至少要遷走幾則帶著新詞的訊息才拆(2 = 兩則就拆) | `createKernel({ demuxerOptions: { splitMinSize } })` |
| `UP70_HUMAN_ONLY_KEYWORDS` | `1` | 路由詞彙只取人類訊息(1 = 端點寫進話題的回覆不進詞彙、也不參與拆分;0 = 回覆也算) | `createKernel({ demuxerOptions: { humanOnlyKeywords } })` |
| `UP70_MIN_SHARED_TERMS` | `1` | 候選:詞彙歸併至少要共用幾個詞;不足時視為沒有重疊 | `createKernel({ demuxerOptions: { minSharedTerms } })` |
| `UP70_STRATEGY_TIMEOUT_MS` | `5000` | 非同步分群策略的 decide 時限(毫秒;0 = 不限時):逾時計數並退回內建規則當下的決定,遲來的決定略過;內建策略是同步的,不受影響 | `createKernel({ demuxerOptions: { strategyTimeoutMs } })` |
| `UP70_PERSIST_DELAY_MS` | `300` | 背景落盤的防抖延遲(毫秒) | `createKernel({ demuxerOptions: { persistDelayMs } })` |
| `UP70_PERSIST_RETRY_MAX` | `3` | 背景落盤失敗時的退避重試次數 | `createKernel({ demuxerOptions: { persistRetryMax } })` |
| `UP70_PERSIST_RETRY_BASE_MS` | `200` | 退避重試的基準間隔(毫秒;逐次加倍) | `createKernel({ demuxerOptions: { persistRetryBaseMs } })` |
| `UP70_CONTEXT_LIMIT` | `10` | 讀取話題上下文的預設則數 | `createKernel({ demuxerOptions: { contextLimit } })` |
| `UP70_META_MAX_BYTES` | `4096` | 每則 entry 的 meta 上限(位元組) | `createKernel({ demuxerOptions: { metaMaxBytes } })` |
| `UP70_MAX_MEMORY_ENTRIES` | `0` | 記憶體上界:已歸檔話題的 entry 內容在超過這個總數時從記憶體釋放(索引與則數保留;需要時由磁碟讀回或喚醒;0 = 不啟用) | `createKernel({ demuxerOptions: { maxMemoryEntries } })` |
| `UP70_STOP_TIMEOUT_MS` | `8000` | 關機的總期限(毫秒;0 = 不限時):每個收尾步驟以剩餘期限為界,逾時的就記下並跳過、其餘照做;每個插件回呼與服務釋放另以 1 秒為限 | `createKernel({ stopTimeoutMs })` |

### 第一方插件的設定

由各插件自己讀取與驗證(核心不認識這些值):

| 環境變數 | 預設 | 說明 | 讀取者 |
|---|---|---|---|
| `UP70_COMMAND_PREFIX` | `!` | 一般指令前綴 | `plugins.d/commands.mjs` |
| `UP70_ADMIN_PREFIX` | `;` | 管理指令前綴 | `plugins.d/commands.mjs` |
| `UP70_TRANSPORT_WORKERS` | (無) | 本機子進程 worker:「名稱=指令 參數…」,多個以分號分隔 | `plugins.d/transport.mjs` |
| `UP70_TRANSPORT_LISTEN` | (無) | 核心端監聽、等待對端連入:`tcp://127.0.0.1:7070` 或 `pipe:<名稱>` | `plugins.d/transport.mjs` |
| `UP70_TRANSPORT_CONNECT` | (無) | 核心端主動連出:`tcp://127.0.0.1:7070` 或 `pipe:<名稱>` | `plugins.d/transport.mjs` |
| `UP70_TRANSPORT_HTTP` | (無) | HTTP 橋接:server(核心端監聽)或 client(核心端連出) | `plugins.d/transport.mjs` |
| `UP70_TRANSPORT_HTTP_HOST` | `127.0.0.1` | HTTP 橋接 server 模式的監聽位址 | `plugins.d/transport.mjs` |
| `UP70_TRANSPORT_HTTP_PORT` | `7080` | HTTP 橋接 server 模式的埠 | `plugins.d/transport.mjs` |
| `UP70_TRANSPORT_HTTP_URL` | (無) | HTTP 橋接 client 模式的對端位址,例 `http://127.0.0.1:7080` | `plugins.d/transport.mjs` |
| `UP70_TRANSPORT_TOKEN` | (無) | 網路傳輸的共用密鑰(LISTEN / CONNECT / HTTP 必填;stdio 子進程受信任,不需要) | `plugins.d/transport.mjs` |
| `UP70_TRANSPORT_HEARTBEAT_MS` | `10000` | 心跳間隔(毫秒;0 = 關閉) | `plugins.d/transport.mjs` |
| `UP70_TRANSPORT_ACK_TIMEOUT_MS` | `30000` | 派送回執的期限(毫秒) | `plugins.d/transport.mjs` |
| `UP70_TRANSPORT_RESTART_MAX` | `5` | 連線失敗後的重連上限(次) | `plugins.d/transport.mjs` |
| `AGENT_ENABLED` | (無) | 設為 1 才啟用 | `plugins.d/agent.mjs` |
| `AGENT_OWNER_IDS` | (無) | 擁有者的作者 id,多個以逗號、分號或空白分隔(啟用時必填:只有名單上的人點名才回話) | `plugins.d/agent.mjs` |
| `AGENT_NAME` | `agent` | 助手的名字,點名時用(1~32 個英數字元、底線或連字號) | `plugins.d/agent.mjs` |
| `AGENT_ADAPTER` | `script` | 介面卡:script(內建劇本,離線)或 module(外掛模組) | `plugins.d/agent.mjs` |
| `AGENT_ADAPTER_MODULE` | (無) | 外掛模組的路徑(AGENT_ADAPTER=module 時必填) | `plugins.d/agent.mjs` |
| `AGENT_DEADLINE_MS` | `6000` | 每個任務的總期限(毫秒;200~600000) | `plugins.d/agent.mjs` |
| `AGENT_MAX_STEPS` | `4` | 每個任務的步數上限(1~16) | `plugins.d/agent.mjs` |
| `AGENT_MAX_CALLS_PER_HOUR` | `30` | 每小時的模型呼叫上限 | `plugins.d/agent.mjs` |
| `AGENT_MAX_TASKS_PER_TOPIC` | `5` | 每個話題的任務上限 | `plugins.d/agent.mjs` |
| `AGENT_CONTEXT_LIMIT` | `20` | 帶給模型的上下文則數(2~200) | `plugins.d/agent.mjs` |
| `AGENT_SETTLE_MS` | `300` | 起動前的合併窗口(毫秒):短時間內的連續點名併成一個任務 | `plugins.d/agent.mjs` |
| `AGENT_MAX_CHUNK_CHARS` | `2000` | 寫回時每段的上限(字元;80~20000) | `plugins.d/agent.mjs` |
| `AGENT_THIRD_PARTY_CONTEXT` | (無) | 設為 1 才把第三人的訊息也帶給模型(預設只帶擁有者點名的那一句) | `plugins.d/agent.mjs` |
| `AGENT_PERSONA` | (內建) | 助手的人設 | `plugins.d/agent.mjs` |
| `AGENT_STATE_DIR` | (資料目錄)/agent-state | 任務日誌(journal.jsonl)的目錄 | `plugins.d/agent.mjs` |
| `UP70_DRY_RUN` | (無) | 設為 1 = 乾跑(彩排):傳輸層不啟動,插件據此改成唯讀行為 | `plugins.d/transport.mjs、plugins.d/agent.mjs` |

### 腳本、工具與 worker 的環境變數

不經 `.env`(它們不載入 `.env`),只能由外部注入:

| 環境變數 | 預設 | 用途 | 讀取者 |
|---|---|---|---|
| `UP70_BACKUP_DIR` | `backups` | 備份檔的存放目錄 | `backup-data.sh` |
| `UP70_SITL_PORT` | `7789` | 體驗台網頁儀表板的埠(0 = 系統挑一個) | `tools/sitl/front-web.mjs` |
| `UP70_NET_GUARD_REPORT` | (無) | 唯讀守衛的報告檔(設了才寫) | `test/_net-readonly.mjs(dryrun.sh 帶上)` |
| `UP70_WORKER_TOKEN` | (無) | 參考 worker 的 token(--token 未給時才用) | `workers/echo.mjs、workers/echo.py` |
| `UP70_TYPESCRIPT_JS` | (無) | 型別檢查借用的 typescript.js 路徑(--typescript 未給時才用;省略時找倉庫的 node_modules,都沒有就以結束碼 2 結束) | `tools/types-check.mjs` |
<!-- settings-table:end -->

```cmd
# .env 的填法:複製範本裡的該一行、拿掉開頭的 #、填上值
UP70_LOG_LEVEL=debug
UP70_JOIN_THRESHOLD=0.2
```

**日誌看得到什麼。**核心的診斷一律經內核的日誌器:寫到 stderr、帶時間戳與等級(例:`2026-12-13 10:32:59 [INFO] [kernel] 已載入 3 個插件:…`)。預設的 `info` 看得到事件 —— 已載入的插件、冷啟動的歷史重建、話題拆分、損壞通報、落盤失敗;逐則訊息的追蹤是 `debug`、預設不印,想看就照上面設 `UP70_LOG_LEVEL=debug`,而且它只記頻道 id 與長度(作者名、頻道名與訊息內容都不進日誌)。終端機上給人看的輸出 —— 對話的呈現、回覆、開場說明 —— 走 stdout,不受等級影響。

核心設定的值不合規時**擋在啟動之前**:一次列出所有問題,逐項指出變數與規則(不印出值),結束碼 1。外部環境變數優先於 `.env`(測試隔離、監督器、呼叫端 `export` 蓋過設定檔);`.env` 內容損壞時,程式先備份為 `.env.old` 再重建範本。

## 寫一個插件

丟進 `plugins/` 就生效,不用改內核;程式內呼叫 `PluginLoader.reload()` 即可熱重載(無頭宿主:監督程式 `examples/headless/supervise.mjs` 或 IPC 訊息 `reload`;安裝、熱重載、停用與信任邊界見 [docs/plugins.md](docs/plugins.md))。本機輔助面板與外部平台接入層亦放於 git 外的 `log/`,不進版控:

```js
// plugins/echo.mjs
export default {
    id: 'echo',            // 唯一
    ancp: '1.0',           // 支援的 ANCP 主版本
    // 以下三個欄位選填:只用於插件清冊與文件,核心不據此限制插件
    version: '1.0.0',
    description: '回應人類訊息的範例插件',
    capabilities: ['endpoints', 'topics'],   // 宣告用到的能力(詞彙見 src/core/plugins/PluginContext.js)
    async setup(ctx) {
        ctx.registerEndpoint({
            id: 'main',
            kind: 'echo',                        // 自由標籤,內核不解讀
            deliver: (channelId, topicId, entries) => {
                // 只回應「人類」訊息(無作者端點者)——
                // 不回應其他端點的回覆,避免插件之間互相回應(見下方「插件作者的責任」)
                const human = entries.filter(e => e.authorEndpoint === undefined);
                if (human.length === 0) return;
                const last = human[human.length - 1];
                ctx.appendTopicEntry(channelId, topicId, {   // 寫回同一話題
                    authorId: 'echo',
                    content: `回:${last.content}`,
                    origin: last.origin                       // 沿用原訊息的來源 → 平台會認領送達
                });
            }
        });
    }
};
```

`capabilities` 的詞彙:`endpoints` / `gates` / `reply` / `forward` / `ingest` / `activity` / `topics` / `transport` / `services`
(未知的名稱只記一行、照樣載入)。內核服務、第一方插件與參考 worker 的清冊見 [docs/services.md](docs/services.md) ——
它與下表都由 `node tools/gen-docs.mjs` 產生,與程式同步。

`ctx` 提供的能力(下表由 `node tools/gen-docs.mjs` 產生,與程式同步;完整說明見 `src/core/plugins/PluginContext.js`):

<!-- api-table:start(由 tools/gen-docs.mjs 產生,不要手改) -->
| 成員 | 用途 |
|---|---|
| `ctx.registerEndpoint({ id, kind, deliver, dispose, activities, direct })` | 註冊端點;`deliver` 收到的 entries 已排除自己產生的。`activities: true` 才會收到活動事件(預設不訂閱);`direct: true` 的端點另接受直接回覆(`deliver` 以 `topicId = null` 收到);`dispose` 是選填的清理回呼,端點自 hub 註銷時呼叫 —— 用來關閉該端點自己的資源(計時器、子進程等) |
| `ctx.getTopicContext(channelId, topicId, limit)` | 讀取該話題的近期 entry |
| `ctx.appendTopicEntry(channelId, topicId, entry)` | 寫一則 entry(自動標記作者端點;在 `deliver` 之外沒帶標記的寫入記為 `<插件 id>:plugin`,`id` 已存在就略過、回 `false`);`entry` 可帶 `meta`(不透明的 JSON 物件)、`kind: 'activity'`,或 `audience`(完整端點 id 的陣列:這則只派給名單上的端點) |
| `ctx.activitiesSince(channelId, sinceTs, sinceId)` | 游標之後的資訊活動(4.8 的遠端回補):回 [{ topicId, entry }],依 (timestamp, id) 排序;只含資訊活動(接入層觀察到、不帶作者端點標記;端點產生的執行請求不回補);唯讀、不寫日誌(插件 API 1.9) |
| `ctx.emitActivity(channelId, { activity, target, topicId, origin, meta })` | 發出活動事件(`join` / `pin` / `purge`……):留在話題裡當上下文,對歸屬靜默;帶上該平台的 `origin` 即「讓平台做一件事」(平台端點認領後執行),`meta` 攜帶參數(如 `count`) |
| `ctx.serializeTopic(channelId, topicId)` | 話題子樹 → ANCP bytes(轉發用) |
| `ctx.deserializeTopic(bytes)` / `ctx.importTopic(channelId, bytes, opts)` | ANCP bytes → 子樹 / 套娃收納(支援 `{ source, as }`) |
| `ctx.ingest(channelId, msg)` | 對稱入向:純資料訊息 → 冪等分群(同 `id` 重送回到原話題)並計入使用者統計;`msg` 可帶 `meta` |
| `ctx.listTopics(channelId)` | 該頻道的話題摘要清單 `[{ topicId, depth, parentId, archived, msgCount, participants, lastActiveAt, tags }]`;`tags` 是由高頻詞推導的標籤(至少出現在兩則訊息裡的詞,次數多的在前、最多 5 個;只供顯示、不入持久化) |
| `ctx.listChannels()` | 頻道清單 `[{ channelId, loaded }]`:已載入的,與儲存層看得到而還沒載入的都在;只列表、不載入 |
| `ctx.searchTopics({ keyword, author, since, channelId, limit })` | 在已載入的頻道裡搜尋:關鍵字(內容的子字串、不分大小寫)、作者 id、時間(`since` 之後),條件同時成立才算;以話題為單位回傳命中(最近活動的在前),每個話題帶最近的幾則命中的 entry |
| `ctx.exportTopic(channelId, topicId, { format })` | 話題子樹(含子話題)→ 文字:`markdown`(給人讀的逐字稿)或 `json`(純資料);話題不存在回傳 `null` |
| `ctx.moveTopicEntry(channelId, entryId, targetTopicId)` | 手動歸屬修正(回 `Promise`):把一則訊息搬到同一頻道的另一個話題,話題的詞彙與頻道的衍生狀態由訊息重算;不通知端點、不觸發拆分。回 `{ channelId, entryId, from, to }`;訊息或目標話題不存在回 `null` |
| `ctx.forward(message)` | 平台訊息的入口:遠端平台的使用者訊息走完整管線(與行程內接入層同一條路 —— isBot 過濾 → 空內容略過 → 閘門 → 歸檔 → 派發 → 統計);`message` 為 `StandardMessage` 的形狀。`ctx.ingest` 是純資料面(直接分群、略過閘門),兩者的分工就在這裡 |
| `ctx.transport` | ANCP §8 的協議函式庫(幀編解碼 `encodeFrame` / `decodeFrame`、連線階段 `AncpSession`、`StandardMessage`):跨進程傳輸插件據此與核心說同一種語言,打包後的部署也拿得到 |
| `ctx.registerGate({ id, peek, handle })` / `ctx.unregisterGate(id)` | 閘門:歸檔前認領訊息(見下方「閘門」) |
| `ctx.reply(target, text, { replyToId })` | 直接回覆:不經話題,只送到平台(`target` = 閘門收到的訊息,或 `{ platform, channelId }`) |
| `ctx.unregisterEndpoint(id)` | 註銷本插件的單一端點 |
| `ctx.onTeardown(fn)` / `teardown(ctx)` | 熱重載與關機時的清理(關 server、清 timer) |
| `ctx.onStopping(fn)` | 關機預告:`kernel.stop()` 一開始就執行(帶著停止的原因),在排空與落盤之前 —— 慢端點據此收手,不必等到期限。回呼應該很快返回;只在關機時執行,熱重載不執行 |
| `ctx.provideStatus(fn)` | 向部署端公開這支插件的狀態:`fn()` 回傳一個普通物件(只放狀態、計數、識別碼與時間 —— 不放訊息內容、作者、頻道名、設定值與錯誤訊息),放進唯讀的狀態摘要 `kernel.status().components[pluginId]`;核心每次取摘要時呼叫它。回傳的不是普通物件、太大(上限 16 KiB)或 `fn` 拋錯時,這一部分只留一個標記。每支插件一個,後登記的取代先前的 |
| `ctx.provideStrategy(strategy)` | 提供分群策略(插件 API 1.10):換掉「這則訊息該落在哪裡、這個話題該怎麼拆」的答案來源;狀態機(頻道、索引、落檔、遷移、持久化)不換。`strategy` 給物件就直接用,給函式視為工廠 —— 以(完整的路由參數,工具箱)呼叫,回傳 `{ params, coverage, decide, planSplit }` 的策略物件(`decide` 可為非同步);工具箱是核心的預設策略與詞彙層的純函數。一顆內核同時只有一個策略:已有別支插件提供時 `setup` 拋錯(這支因此載入失敗,先載入的留著);形狀不合格也拋錯。只影響之後的判定;這支插件卸載(含熱重載)時退回原本的策略。契約見 [architecture.md §3.8](docs/architecture.md) |
| `ctx.services` | 白名單內核服務的只讀視圖(預設僅 `logger`;`createKernel({ publicServices })` 可擴充) |
| `ctx.api` / `ctx.ancp` | 插件 API 次版本(`1.10`)/ ANCP 主版本 |
| `ctx.config` | 環境變數(插件自己讀自己的金鑰);第一方指令插件以此設定指令與管理前綴(`UP70_COMMAND_PREFIX` / `UP70_ADMIN_PREFIX`);dry run 彩排會帶 `UP70_DRY_RUN=1`,插件可據此自行決定唯讀行為 |
| `ctx.log(line, level)` | 日誌(經內核的日誌器:等級 `debug` / `info` / `warn` / `error`,預設 `info`;輸出到 stderr、帶時間戳)。逐則訊息的追蹤請用 `debug` —— 預設不印,也不該帶作者名、頻道名與內容 |
| `ctx.pluginId` | 本插件在內核的唯一 id;端點與閘門的完整 id 以它為前綴(`pluginId:name`) |
<!-- api-table:end -->

**插件作者的責任**:內核平等派發,所以每個端點都會收到其他端點的回覆。
兩個「對任何輸入都回應」的端點訂閱同一批話題會互相回應 —— 熔斷器保證這種誤用有界,
但避免它發生是插件的責任(例如:只回應人類訊息,即 `entry.authorEndpoint === undefined` 者)。
人類訊息沒有 `authorEndpoint`;插件自己寫進話題的 entry 一律帶作者標記 —— 在 `deliver` 之外沒帶的,記為 `<插件 id>:plugin`(插件 API 1.8)。
同一個 `id` 不會寫進同一個頻道兩次。要把人類的訊息送進內核,走 `ctx.forward` 或 `ctx.ingest`。

### 閘門:在歸檔前攔下訊息

```js
// plugins/ask.mjs — ? 開頭的訊息不進話題,由這裡直接回覆
export default {
    id: 'ask', ancp: '1.0',
    async setup(ctx) {
        ctx.registerGate({
            peek: message => message.content.startsWith('?'),   // 純函數(原因見下)
            handle: message => ctx.reply(message, `你問的是:${message.content.slice(1)}`)
        });
    }
};
```

- **順序**:依登記順序詢問,第一個認領者勝;沒人認領才對話歸檔。第一方指令插件(`!` / `;`)的閘門先於使用者插件載入、先登記,與其餘閘門同場運作
- **認領**:`peek` 回傳真值即認領 —— 該則不歸檔、不派發給任何端點,交給 `handle`(仍計入使用者統計)
- **fail-open**:`peek` 拋錯或逾時 → 記錄、視為放行,繼續問後面的閘門(壞掉的規則不讓頻道靜默);
  `handle` 拋錯或逾時 → 記錄,訊息維持不歸檔
- **`peek` 必須是純函數**:冷啟動重播也會拿頻道歷史詢問它 —— 線上會被認領的舊內容,重播時同樣不進話題。
  歷史訊息只有基本形狀(作者、頻道、內容、時間),沒有權限、身分群等平台細節
- **`ctx.reply`**:不進話題、不派給其他端點,只送到該平台的端點;以被認領訊息的 id 作為引用

### 活動事件:不是誰說的話,卻是話題的上下文

成員加入、釘選、刪除……以 `kind: 'activity'` 的 entry 留在話題裡。它對歸屬完全靜默 ——
不貢獻詞彙、不打斷問答鏈、不參與拆分 —— 所以端點讀到的是上下文,分群結果不受影響。
只有 `activities: true` 的端點收得到(平台端點預設訂閱:平台是活動的執行者):

```js
ctx.registerEndpoint({ id: 'mod', activities: true, deliver(channelId, topicId, entries) {
    for (const e of entries) if (e.kind === 'activity' && e.activity === 'join') { /* 新成員加入了 */ }
} });
// 以活動表達「讓平台做一件事」:帶上該平台的 origin,平台端點會認領執行
ctx.emitActivity(channelId, { activity: 'purge', target: last.id, origin: last.origin, meta: { count: 2 } });
```

**purge 是「以活動表達平台動作」的範例**:第一方指令插件的管理指令 `;sudo purge N`
不呼叫任何刪除函式 —— 它發出這樣的 purge 活動,歸檔進話題(對歸屬靜默)、派給訂閱活動的端點,
`origin` 所屬的平台端點認領後,由自己的 `send` 執行實際刪除。內核不認識「刪除」這個概念。

## 開發腳本

| 腳本 | 用途 |
|---|---|
| `sh startservice.sh` | 啟動(自動補裝依賴) |
| `sh test.sh` | 單元套件(離線守衛 + 資料隔離;每個測試預設 60 秒逾時 —— 卡住的測試會轉紅,不會吊著)+ E2E 煙霧 + 跨進程傳輸端到端(真實內核 + 另一個進程的 worker:stdio Node、stdio Python、TCP、崩潰重啟;只走 127.0.0.1 迴圈) |
| `sh build.sh` | ncc 打包 + bundle 冒煙(`dist/index.js` 單檔部署、無頭宿主 `dist/headless/index.mjs`,以及套件的公開入口 `dist/kernel/index.js`;冒煙斷言第一方指令插件隨 bundle 於執行期載入、無頭宿主在 bundle 裡能收訊、停機落盤、重啟讀回、公開入口的匯出與原始碼相同而且能用,且 dist 不含 `tempjson/`、`plugins/`、`plugins.d/`) |
| `sh dryrun.sh` | 真實環境彩排:真 `.env`＋真插件(整個插件目錄複製到暫存後執行,含子目錄;真實目錄不動);守衛保證**對外部只讀**(GET/HEAD/OPTIONS、本機 bind 放行,寫入意圖一律攔下並計數)、資料目錄隔離;探針插件確認守衛有武裝。乾跑下傳輸層一律不啟動 —— 唯讀守衛看不到子進程與原生 socket 內的對外行為。提交前的第三道關卡:`sh test.sh && sh build.sh && sh dryrun.sh` |
| `sh doctor.sh [--verify]` | 環境體檢(執行環境、產物、插件、資料清點),最後一段是設定檢查 —— 只讀、不印值;設定有問題時結束碼 1。`--verify` 多做一段「容器檔驗證」:逐一檢查資料目錄裡的 `.cbox`(檔尾總和檢查對不對、結構讀不讀得到,唯讀),有檔案驗不過時結束碼 1 |
| `node tools/check-settings.mjs` | 設定檢查:以設定表驗證 `.env` 與環境變數(與啟動時同一套規則),並指出沒有任何程式讀的 `UP70_*` / `AGENT_*`(多半是拼字打錯) |
| `sh backup-data.sh` / `sh clean-cache.sh --yes` | 備份生產資料(含 `.cbox` 與保留的容器檔原檔 `*.cbox.damaged-*`、`*.cbox.unreadable-*`)/ 先備份再重設 `.cbox`(保留的原檔不刪) |
| `node tools/verify-cbox.mjs [資料目錄]` | 容器檔驗證:`sh doctor.sh --verify` 背後的工具。以內核載入的同一套讀取逐一檢查 `.cbox`,每檔回報 完好 / 未驗證(還沒有總和檢查的舊檔)/ 有損壞 / 讀不到 —— 說明只有型別、位址與計數,不含訊息內容;有檔案驗不過時結束碼 1 |
| `node tools/replay.mjs <頻道檔.cbox>` | 重放工具:讀 `.cbox` 頻道、以指定參數重跑分群(隔離的記憶體儲存,來源檔唯讀),輸出統計與結構摘要;`--compare` 比較兩份結構 —— 分群實作重構的回歸工具。輸出只有統計,不印內容;容器檔有損壞時會先說明只涵蓋讀得到的內容,來源檔還沒有總和檢查時也會提醒;`--strategy <策略.mjs>` 換上在核心之外寫的分群策略(與插件同一條採用規則) |
| `node tools/strategy-check.mjs <策略.mjs>` | 策略契約檢查:以真正的解複用器跑一支在核心之外寫的分群策略,核對它守不守契約 —— 載入、形狀、完整跑一遍、決定、拆分計畫、覆蓋率、可重現(合成語料、只有統計與規則)。結束碼 0 才算通過;契約見 [docs/architecture.md](docs/architecture.md) §3.8 |
| `node tools/gen-docs.mjs [--check]` | 文件產生器:README 的 ctx 表與設定表、`docs/services.md`、`.env.example` 由程式產生(文件表與 `PluginContext` 的公開成員雙向核對;設定表讀 `src/core/settings.js`);`--check` 不寫檔,不同步即結束碼 1 —— 手寫的型別宣告 `types/index.d.ts` 只核對、不產生(`Kernel`、`PluginContext`、`KernelOptions`、`DemuxerOptions` 等介面的成員名稱,以及入口 `src/public.js` 的每一個匯出)。改了 `PluginContext`、第一方插件的 manifest、設定表或範本之後執行一次 |
| `node tools/types-check.mjs [--typescript <typescript.js>]` | 型別宣告的檢查:以一份型別消費者範例(`tools/types/consumer.mts`)在嚴格模式下編譯 `types/index.d.ts` —— 公開介面的型別用得起來,不該過的用法(未知的選項、錯的參數型別)被擋下。核心不依賴 TypeScript:向機器上既有的 `typescript.js` 借編譯器(編輯器內附的那一份就可以;路徑用 `--typescript` 或環境變數 `UP70_TYPESCRIPT_JS` 給),不安裝任何東西。型別錯誤結束碼 1,找不到編譯器結束碼 2。改了 `types/index.d.ts` 或它所描述的程式之後跑一次 |
| `node tools/agent-mutate.mjs` | 第一方助手插件的變異檢查:逐項弄壞 `plugins.d/agent.mjs`,確認測試會轉紅(每次都會還原;引擎與 `core-mutate.mjs` 共用,在 `tools/mutate-lib.mjs`)。改了該插件之後跑一次;有變異體存活,表示那一行沒有測試把關 |
| `node tools/core-mutate.mjs` | 內核閘門與傳輸層的變異檢查:逐項弄壞閘門登記表、協議與連線階段、第一方傳輸插件的一個地方,確認單元測試會轉紅(每次都會還原)。改了這些地方之後跑一次;有變異體存活即結束碼 1。變異是就地改工作區的檔案 —— 執行期間不要同時跑其他測試;`--dry-run` 只確認每一項都改得到,不動工作區 |
| `node tools/loop-gate.mjs [--tier quick／strong／release]` | 一條命令跑完回歸門檻,stdout 只有一行機器可讀的 JSON(各步驟的結束碼、耗時、測試數、變異檢查的合計),各步驟的輸出留在 `.logs/loop-gate/`。`quick` = `gen-docs --check` + 助手插件的測試檔;`strong`(預設)= 單元套件 → 文件 → 型別 → `agent-mutate` → `git diff --check`;`release` 再加 `core-mutate` 與 `sh test.sh`。前面失敗後面略過;卡住的步驟連同行程樹一起結束;變異檢查之後工作區被弄髒即失敗。`--typescript` 指定 `typescript.js`;`--allow-survived` 放寬變異體的存活數 |
| `node tools/coverage.mjs [--floor 行/分支]` | 單元測試的覆蓋率:跑整套,把 lcov 逐段合併後列出各目錄與偏低的檔 —— node 內建的文字總表不會跨行程合併,同一個檔只呈現其中一段,數字不能直接用。`--floor 98/92` 時 `src/` 的行 / 分支覆蓋率低於門檻即結束碼 1 |
| `sh play.sh` | 軟體在環模擬台(SITL)的入口:不帶參數是終端機體驗台 —— 生產同一條接入路徑,不載 `.env`、只載第一方目錄、模型是模擬的、資料在自清的暫存目錄。`sh play.sh web` 網頁儀表板(只綁本機) |
| `sh play.sh run --all --check` | 一鍵跑十個情境並出報表(七個 JS 情境、三個資料情境),與基線(行為的指紋)比對,不同即結束碼 1;`sh play.sh run --data <檔.json>` 臨時跑一份資料情境(訊息腳本 + 期望的歸屬寫在 JSON 裡,不必寫 JS);`sh play.sh test` 只跑模擬台自己的測試(也在 `sh test.sh` 之內)。改了分群或助手插件之後跑一次。說明見 [tools/sitl/README.md](tools/sitl/README.md) |

推送與合併請求會觸發 GitHub Actions(`ubuntu-latest` 與 `windows-latest`、Node.js 24):`npm ci` → 單元套件 → `gen-docs --check` → `types-check` → `sh test.sh`。設定檔在 `.github/workflows/ci.yml`。兩份變異檢查與 `loop-gate` 的發布層不在 CI 上 —— 改了相關程式之後在本機跑。

### 打包與部署:`dist/index.js` 不含任何插件

`sh build.sh` 以 ncc 產出單檔 `dist/index.js`,**bundle 裡沒有任何插件**:
`plugins/`(使用者)與 `plugins.d/`(第一方)都是執行期動態載入。單檔部署時必須
一併帶上 `plugins.d/`(含 `plugins.d/transport/`;插件只經 `ctx.transport` 取得協議與連線階段,
不以相對路徑引用 `src/` —— 有結構測試釘住這件事),並從能以相對路徑 `./plugins.d` 解析得到它的工作目錄啟動
(兩個插件目錄的預設值都相對於**行程的工作目錄**);工作目錄放不下時,
以 `UP70_PLUGINS_D_DIR` 指定絕對路徑。缺了它,內核照樣啟動,只是沒有指令。

同一支腳本也把**無頭宿主**(`examples/headless/host.mjs` —— 沒有終端機時的入口:不讀標準輸入,以停止訊號關機)
打包成 `dist/headless/index.mjs`,並把**套件的公開入口**(`src/public.js`)打包成 `dist/kernel/index.js`
(`dist/package.json` 的 `main` / `exports` 指向它,型別宣告複製到 `dist/types/`):以套件名稱嵌入的專案,
打包形式同樣帶得到入口與型別,不必帶 `src/`。兩種部署清單(原始碼 / 打包)、固定工作目錄與絕對路徑、啟動與停止的方式,
見 [docs/deployment.md](docs/deployment.md) §3。

## 目錄

```
src/core/
  微內核:      Kernel(createKernel · ServiceRegistry)· Logger · settings(設定表:預設值的唯一來源)
  ancp 的實作: box/            HeaderParser · BoxReader · BoxWriter · StreamBoxFramer · ContextBoxFile · entryFields · atomicWrite · RandomReader · checksum(落盤檔的 CRC-32)
  結構化:      context/        TopicDemuxer(狀態機:索引 · 落檔 · 遷移 · 持久化 · 序列化 · 匯入)· RoutingStrategy(分群政策,可替換)· terms(取詞)· TopicStore(File / Memory)
  分發:        endpoints/      Endpoint · EndpointsHub · PlatformEndpoint
  歸檔前的詢問: gates/          GateRegistry
  承載:        plugins/        PluginLoader · PluginContext
  跨進程協議:  transport/      protocol(控制幀編解碼)· session(連線階段:交握 · 請求配對 · 期限 · 心跳租約)
  預設服務:    Gateway(接收 → 閘門 → 歸檔)· handlers/(TalkHandler=純路由)· UserService
  契約與維運:  StandardMessage · MessageCatch · dataDir · envFile · envBootstrap
src/adapters/mock-cli/         終端機平台 adapter(MockCliCatch · MockCliHistory)
src/public.js                 套件的公開入口(package.json 的 main / exports):只做轉匯出 —— 建立核心、儲存層、內建分群策略與工具箱、傳輸層函式庫、日誌器、錯誤與版本常數
types/index.d.ts               公開介面的型別宣告(手寫、零依賴;成員名稱由 gen-docs --check 核對,型別由 types-check.mjs 編譯)
plugins.d/agent.mjs            第一方助手插件(進版控;預設停用 —— 被點名才回的對等端點,模型介面卡是外掛模組)
plugins.d/commands.mjs         第一方指令插件(進版控;閘門的參考實作)
plugins.d/transport.mjs        第一方傳輸插件(進版控;設定解析 · 組裝)
plugins.d/transport/           contract(契約)· proxy(遠端端點的本地代理)· supervisor(退避重連)· stdio · net · http
workers/                       ANCP 參考 worker:echo.mjs(Node)· echo.py(純標準庫)—— 進版控、不自動載入
examples/headless/             無頭宿主(背景服務的範例入口):host.mjs(宿主)· line-server.mjs(接入層:列通道)· say.mjs(用戶端)· supervise.mjs(最小監督程式:reload / status / stop)· status-file.mjs(狀態檔)
examples/plugins/              最小的插件範例(端點 hello.mjs、閘門 ask.mjs、分群策略 strategy.mjs)—— 操作見 docs/plugins.md
examples/workers/              會出狀況的範例 worker:flaky.mjs(演練派送中斷線與回執逾時)—— 見部署手冊 §8.4
examples/deploy/               部署用的範例檔(未實測):up70.service · up70.env · Dockerfile
tools/                         開發工具與維運工具(不進 bundle;部署時可一併帶上,見部署手冊 §3.1):replay.mjs(重放工具)· gen-docs.mjs(文件產生器)· check-settings.mjs(設定檢查)· verify-cbox.mjs(容器檔驗證)· backup-drill.mjs(備份、還原與回退的隔離演練)· transport-drill.mjs(跨進程端點的隔離演練)· health-drill.mjs(健康狀態的隔離演練)· env-names.mjs(環境變數名稱的盤點)· agent-mutate.mjs(助手插件的變異檢查)· core-mutate.mjs(閘門與傳輸層的變異檢查)· mutate-lib.mjs(兩支變異檢查共用的引擎)· coverage.mjs(單元測試的覆蓋率)· cluster-eval.mjs(分群調整的量測)· perf-bench.mjs(效能基準)· capability-audit.mjs(能力對照)· strategy-check.mjs(策略契約檢查)· strategy-module.mjs(外部策略模組的載入)· types-check.mjs(型別宣告的檢查)· loop-gate.mjs(一條命令的回歸門檻)
tools/sitl/                    軟體在環模擬台(體驗台):時鐘 · 模擬平台 · 模擬模型 · 觀測 · bench · 七個 JS 情境、三個資料情境(JSON)與基線 · 終端機與網頁兩個介面
play.sh                        體驗台的入口(terminal 終端機 · web 網頁 · run 情境 · test)
plugins/                       (git 外)插件放這裡
docs/                          architecture.md(架構)· ancp.md(協議)· services.md(服務與插件清冊,由程式產出)· deployment.md(部署手冊)· plugins.md(插件的安裝、熱重載、停用與信任邊界)· versioning.md(版本與相容)
```

## 資料分類

| 類別 | 位置 | 處置 |
|---|---|---|
| 生產資料 | `tempjson/*.cbox`、`tempjson/userlist.json`、`tempjson/*_cab.json`;保留的容器檔原檔 `*.cbox.damaged-*`、`*.cbox.unreadable-*`(載入時發現有損壞或讀不到,核心改名保留、不再載入) | 搬遷必帶、定期備份(`sh backup-data.sh`,保留的原檔一併備份;做法、還原與版本回退見部署手冊 §7);目錄可由 `UP70_DATA_DIR` 覆寫 |
| 狀態資料 | `log/`(本機執行紀錄與輔助工具)、寫入暫存檔 | 可重建、留在 git 外;重設話題檔須 `sh clean-cache.sh --yes`(自動先備份) |
| 環境資料 | `.env`(機密)/ `.env.old*`(修復備份) | 首次啟動自動產生範本,永不進版控 |

## 授權

**保留所有權利。** 本專案的原始碼、文件、範例與隨內核發布的第一方插件,均為著作權人所有;
未經事先書面同意,不得使用、複製、修改或散布 —— 完整條款見 [LICENSE](LICENSE)。
`package.json` 因此標示 `"license": "UNLICENSED"` 與 `"private": true`(不會被發布到套件 registry)。

- **給其他專案使用**:著作權人將本軟體用於自己的專案,由著作權人自行決定;提供給第三人的專案使用時,
  先取得著作權人的書面授權。
- **隨內核發布的部分**:`plugins.d/`(第一方插件)、`workers/`(參考 worker)與 `examples/`(範例)和內核同一份授權。
