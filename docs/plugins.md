# 插件:安裝、熱重載、停用與信任邊界

> 給要在自己的部署裡裝插件的部署者。寫插件的 API 看 README 的[「寫一個插件」](../README.md#寫一個插件)(`ctx` 的表由程式產生);內核服務、第一方插件與參考 worker 的清冊看 [services.md](services.md)。
> 這裡的每一個「應該看到」都以隨 repo 附的兩支範例([examples/plugins](../examples/plugins/))實跑過:Windows(Git Bash)、Node.js 26.13.0。以 Linux 路徑書寫的命令未在 Linux 上實跑,`systemctl`、`journalctl`、`sudo` 的部分未實測([部署手冊 §1.1](deployment.md#1-支援範圍))。

## 1. 插件從哪裡載入

一支插件是一個檔案:`export default { id, ancp, setup(ctx), … }`。載入器看兩個目錄,規則如下(都是載入器的實際行為):

| 事 | 規則 |
|---|---|
| 目錄 | 第一方 `plugins.d/`(隨程式、進版控;`UP70_PLUGINS_D_DIR`)先,使用者插件目錄後(`UP70_PLUGINS_DIR`,預設 `./plugins`;[部署手冊 §3.2](deployment.md#32-固定工作目錄與絕對路徑)的例子是 `/etc/up70/plugins`) |
| 哪些檔案 | 目錄**頂層**的 `*.mjs`、`*.js`。不遞迴 —— 子目錄裡的不載入;其他副檔名不載入 |
| 順序 | 第一方先載入;同一個目錄裡按檔名排序 |
| 名稱 | `id` 必須唯一。相同時後載入的報錯、不覆蓋 —— 使用者插件頂不掉第一方插件 |
| 檢查 | `ancp` 的主版本要與內核相同(目前是 1)、`setup` 要是函數;`version` / `description` / `capabilities` 只驗形狀 |
| 目錄不存在 | 略過,不報錯 |

**什麼時候載入:啟動的時候一次。**之後放進去的檔案不會自動生效 —— 要整批熱重載(§3)或重啟。

## 2. 安裝,以及怎麼確認裝好了

把檔案放進使用者插件目錄的頂層,重載或重啟。以兩支範例為例(服務部署;終端機入口則是把重啟換成 `/quit` 之後再啟動 `node index.js`):

```bash
sudo -u up70 cp /opt/up70/examples/plugins/hello.mjs /opt/up70/examples/plugins/ask.mjs /etc/up70/plugins/
sudo systemctl restart up70            # 或照 §3 熱重載
journalctl -u up70 -n 20 --no-pager
```

**先看載入清單**(stderr;時間戳略):

```
[PluginLoader] 已載入 ask(ancp 1.0,0 個端點,1 個閘門)
[PluginLoader] 已載入 hello(ancp 1.0,1 個端點)
已載入 5 個插件:agent, commands, transport, ask, hello
```

**再看實際回應** —— 以無頭宿主的用戶端送四句(部署手冊 §3.4;終端機入口則直接打同樣的四句,收到的行相同):

```bash
cd /opt/up70
set -a; . /etc/up70/up70.env; set +a
node examples/headless/say.mjs '?現在幾點'                  # 「?」開頭:ask 的閘門直接回覆,不歸檔
node examples/headless/say.mjs '#general alice:哈囉大家'    # 說到「哈囉」:hello 的端點回一句
node examples/headless/say.mjs '想在陽台種薄荷'              # 沒有插件理它:靜默歸檔
node examples/headless/say.mjs '!ping'                       # 第一方指令照常
```

| 送出的 | 收到的 |
|---|---|
| `?現在幾點` | `[general] ancraftbot: 你問的是:現在幾點` |
| `#general alice:哈囉大家` | `[general] hello: 哈囉,alice!` |
| `想在陽台種薄荷` | 沒有回覆 |
| `!ping` | `[general] ancraftbot: 🏓 Pong!` |

「裝好了」的判準是**一則輸入只收到一次預期回應**:

- 沒有回應:多半是沒載入(§4 的錯誤行、清單裡有沒有它),或它的條件沒有成立(例:`ask` 只認 `?` 開頭)。
- 回應兩次:同一件事有兩個東西在做 —— 舊的沒有卸載乾淨,或目錄裡有兩支做同一件事的插件。
- 清單對、回應不對,或反過來,都不算裝好;兩件事要一起看。

## 3. 整批熱重載、停用、移除

### 整批熱重載

熱重載是**整批**的:全部插件卸載,再全部重新載入 —— 包括第一方的指令、傳輸層與助手。沒有「只重載一支」;要換掉的就先照下文停用,再重載。怎麼觸發,看宿主是哪一種:

| 場合 | 做法 | 完成的判準 |
|---|---|---|
| 自己的程式裡掛內核(嵌入式宿主) | `await kernel.plugins.reload()`(回傳值是新的插件清單) | Promise 完成 |
| 無頭宿主,外面包一層監督程式 | 監督程式經 node 的 IPC 頻道送訊息 `reload`。隨 repo 附了最小的監督程式 [examples/headless/supervise.mjs](../examples/headless/supervise.mjs):以 IPC 拉起宿主,在它的標準輸入打 `reload` 按 Enter 就送;打 `status` 宿主把狀態摘要印成一行 JSON(部署手冊 §9.2);打 `stop` 關機 | stderr 依序出現下面三種行 |
| 服務管理器直接跑無頭宿主;終端機入口 `node index.js` | 重啟(`sudo systemctl restart up70`;終端機 `/quit` 之後再啟動)。這兩種宿主沒有重載的入口 | 就緒的那一行(部署手冊 §3.4、§2 第 3 步) |

重載時 stderr 依序是(stderr;時間戳略;後面兩種行各一支插件一行):

```
[INFO] [kernel] 收到 ipc:reload,重載插件…
[INFO] [kernel] [PluginLoader] 已載入 agent(ancp 1.0,0 個端點)
[INFO] [kernel] 插件重載完成:5 個插件:agent, commands, transport, ask, hello(6 毫秒)
```

要知道的四件事:

- **回應仍然只有一次。**舊的端點與閘門在卸載時就註銷了,重載幾次都一樣(實測:連續兩次,每次都只回一次)。重載進行中再送一次 `reload` 會被略過。
- **重載期間指令短暫不在。**從卸載到指令閘門重新註冊之間(本機實測一例 6 毫秒;有插件的 `setup` 慢就更長),這段時間進來的指令**不會被回應,而是當成一般訊息歸檔**(以一支 `setup` 要 400 毫秒的插件把窗口拉長實測:窗口期間送 10 則 `!ping`,0 則回應、10 則被歸檔)。挑低流量的時候做。
- **卸載就是收尾。**每支插件的 `teardown` 與 `ctx.onTeardown` 回呼都會執行(與關機相同);`ctx.onStopping` 不執行(那是關機預告)。插件自己的計時器、連線、進行中的工作要在這裡收掉。關機時每個回呼(`teardown`、`onTeardown`、`onStopping`)各以 1 秒為限:卡住的回呼記一行日誌後被跳過,不擋其他插件與後續收尾 —— 收尾回呼應該很快返回([deployment.md](deployment.md) §9.4 的 `UP70_STOP_TIMEOUT_MS`)。
- **失敗的處理與啟動相同**(§4):失敗的插件各記一行錯誤,其餘照常;完成那一行多一段 `;N 個載入失敗`。

### 停用

沒有啟用清單,也沒有 `enabled` 開關:**載入器看得到就是啟用,看不到就是停用。**讓它看不到,再重載或重啟:

```bash
sudo -u up70 mv /etc/up70/plugins/ask.mjs /etc/up70/plugins/ask.mjs.disabled     # 改副檔名;搬進子目錄也一樣
# 然後重載(上表)或重啟
```

應該看到:清單少了一支(`插件重載完成:4 個插件:agent, commands, transport, hello(…)`;重啟的話是 `已載入 4 個插件:…`),而且 `?現在幾點` 不再有回應 —— 它改為一般訊息歸檔。要重新啟用,改回 `.mjs`(或搬回頂層)再重載。

**停用之後留下什麼:**

- 端點(如 `hello`)寫進話題的回應是對話的一部分,留在容器檔裡;那不是插件的狀態,不必清。
- 閘門(如 `ask`)認領過的訊息本來就沒有歸檔,話題裡不留東西。
- **一個例外**:閘門不在之後,如果有頻道這時才冷啟動(這個行程裡第一次有訊息歸檔到那個頻道),接入層歷史裡**原本被它攔下的舊訊息與回覆會被重建進話題**。頻道的冷啟動會拿歷史重播一遍,以閘門的 `peek` 判斷哪些舊內容不進話題 —— 閘門已經不在,就沒有人認領它們(已實測)。閘門還在的時候先讓頻道載入過(送一句一般訊息),就不會遇到;重啟之後的行程若接入層沒有留歷史(終端機入口的歷史在記憶體裡),也不會。

### 移除

刪掉檔案,重載或重啟。清單少了它,其餘同停用。

```bash
sudo -u up70 rm /etc/up70/plugins/ask.mjs.disabled     # 停用過的檔案帶著 .disabled;沒停用過就是 ask.mjs
# 然後重載或重啟
```

## 4. 載入失敗時看到什麼

一支插件失敗不影響其他插件:錯誤記一行,其餘照常載入,指令照常回應;總結那一行(`已載入 N 個插件:…`)只數載入成功的。所以**清單的數量少於目錄裡的檔案數,就是有插件沒載入**。下表每一行都實際做出來過(stderr;`<…>` 隨插件而異):

| stderr 的行 | 原因 |
|---|---|
| `[ERROR] [kernel] [PluginLoader] 載入失敗 <檔名>: import 失敗: <引擎的訊息>` | 語法錯誤,或 `import` 不到它自己依賴的模組 |
| `… 載入失敗 <檔名>: 缺少 default export` | 沒有 `export default {…}`,或匯出的不是物件 |
| `… 缺少字串 id`、`… 缺少 ancp 版本宣告`、`… 缺少 setup(ctx)` | 必要的欄位少了 |
| `… ANCP 主版本不相容(插件 <版本>)` | 插件宣告的 `ancp` 主版本與內核不同(內核是 1) |
| `… 插件 id 重複 "<id>"` | 與先載入的插件同名 —— 多半是與第一方插件撞名 |
| `… version 須為字串`、`… description 須為字串`、`… capabilities 須為字串陣列` | 選填欄位的形狀不對 |
| `… setup 拋錯: <插件自己拋出的訊息>` | `setup(ctx)` 執行時拋錯 |
| `… setup 拋錯: provideStrategy: 分群策略已由插件 "<id>" 提供(一顆內核同時只有一個策略)` | 兩支策略插件同時在頂層 —— 後載入的那支失敗,先載入的留著(§10) |
| `… setup 拋錯: TopicDemuxer.useStrategy: 策略必須…` | 策略的形狀不合格:缺 `params`,或缺 `coverage` / `decide` / `planSplit`(§10) |
| `[INFO] [kernel] [PluginLoader] <id> 宣告了未知的能力 "<名稱>"(已略過;可用:…)` | `capabilities` 寫了詞彙表以外的名稱 —— 只是記錄,插件照常載入 |

- **`setup` 中途失敗不留半套。**它在拋錯前已經註冊的端點與閘門都會註銷。日誌裡可能先看到 `[<id>] 已註冊閘門 <id>:gate`、接著才是失敗那一行 —— 以失敗那一行為準。
- 錯誤行後半段的文字來自引擎或插件本身,可能帶路徑;貼到別處之前先看一眼。
- 「內核在跑,但插件不可用」從日誌看得出來:有 `[ERROR]` 的 `載入失敗`,總結的數量也少。

## 5. 信任邊界

**插件與內核在同一個行程、以服務帳號的身分運行 —— 插件就是程式。**它能:

- 讀寫服務帳號讀得到的一切:資料目錄、工作目錄的 `.env`、`up70.env`、其他插件的檔案;
- 開任何網路連線、起子進程;
- 讀整個環境變數(`ctx.config` 就是它;`process.env` 也拿得到),包括別的插件的金鑰;
- 呼叫 `process.exit()`。

所以只裝你讀過、或信任來源的插件。相關的三件事:

- **`capabilities` 只是宣告。**它用於清冊與文件;核心不據此限制插件,也不驗證插件真的只做它宣告的事。
- **裝一支插件,等於把對話交給它。**端點會收到話題裡的新訊息(含內容),閘門會看到每一則訊息(含內容、作者、頻道)。插件若把資料送往別處,必須寫在它的說明裡(§6)。
- **隔離由部署環境處理。**核心不提供插件之間的隔離。需要隔開時:以服務帳號與檔案系統權限限制整個行程能碰的東西;把不被信任的部分放到另一個行程或主機,經跨進程端點接上(README 的「跨進程傳輸層」、[workers/README.md](../workers/README.md))—— 兩者的能力不完全等價,遠端是端點,不是同行程插件。容器的資源限制同理。

## 6. 插件說明要列的五件事

每支插件的說明(檔頭或文件)至少要回答這五件事 —— 部署者據此判斷能不能裝、資料往哪去、怎麼備份:

| 項目 | 要回答的問題 |
|---|---|
| 版本需求 | ANCP 主版本(內核會檢查);用到的 `ctx` 成員,以及驗證過的 `ctx.api`。哪些改動算是相容、哪些會讓插件壞掉,見 [versioning.md](versioning.md) |
| 讀寫目錄 | 它自己開啟或寫入的檔案與目錄(經 `ctx` 寫回話題的不算 —— 那由內核落盤) |
| 設定鍵名 | 它讀取的環境變數名稱與預設值;哪些是機密 |
| 送往外部的資料 | 它連到哪裡、送出什麼(對話內容?作者?);「無」也要寫 |
| 停用後殘留狀態 | 留在資料目錄、話題裡或其他地方的東西,以及怎麼清 |

兩支範例的說明:

| | [hello.mjs](../examples/plugins/hello.mjs) —— 端點 | [ask.mjs](../examples/plugins/ask.mjs) —— 閘門 |
|---|---|---|
| 做什麼 | 有人說到「哈囉」,回一句 `哈囉,<作者 id>!` | 「?」開頭的訊息直接回覆 `你問的是:…`,不歸檔 |
| 版本需求 | ANCP 1.0;`ctx.registerEndpoint`、`ctx.appendTopicEntry`(插件 API 1.10 驗證) | ANCP 1.0;`ctx.registerGate`、`ctx.reply`(插件 API 1.10 驗證) |
| 讀寫目錄 | 無 | 無 |
| 設定鍵名 | 無 | 無 |
| 送往外部的資料 | 無(不連網、不開檔) | 無(不連網、不開檔) |
| 停用後殘留 | 它的回應留在話題裡(對話的一部分) | 話題裡不留;冷啟動的例外見 §3 |

**狀態(選擇性,建議有連線或工作在手上的插件都做)。**插件呼叫 `ctx.provideStatus(fn)`(插件 API 1.7;`capabilities` 宣告 `status`):`fn()` 回傳一個普通物件,放進內核的唯讀狀態摘要 `kernel.status().components.<插件 id>` —— 無頭宿主把它寫進狀態檔,IPC 訊息 `status` 也看得到(部署手冊 §9)。**只放狀態、計數、識別碼與時間**:不放訊息內容、作者、頻道名、設定值(尤其是密鑰)與錯誤訊息 —— 那些只在日誌裡。每支插件一個,卸載(含熱重載)之後就不在;`fn` 拋錯、回傳的不是普通物件,或超過 16 KiB 時,這一部分只留一個標記,不影響內核。說明裡列出公開的欄位。第一方傳輸插件公開每一條連結的現況(狀態、重連與斷線次數、心跳的來回時間),可以當範本:`plugins.d/transport.mjs`。

## 7. 演練:十分鐘走一遍

終端機 A —— 監督程式拉起無頭宿主(這裡打 `reload` 按 Enter 就重載,打 `stop` 按 Enter 就關機;Ctrl+C 也是關機):

```bash
cd /opt/up70
set -a; . /etc/up70/up70.env; set +a
cp examples/plugins/hello.mjs examples/plugins/ask.mjs /etc/up70/plugins/
node examples/headless/supervise.mjs --port 7788
```

終端機 B:

```bash
cd /opt/up70
set -a; . /etc/up70/up70.env; set +a
node examples/headless/say.mjs '想在陽台種薄荷'      # 先讓頻道載入(沒有回覆;原因見 §3 的例外)
node examples/headless/say.mjs '?現在幾點'          # [general] ancraftbot: 你問的是:現在幾點
```

依序試:

1. 終端機 A 打 `reload` + Enter → A 出現 §3 的三種行;B 再送一次 `?現在幾點` → 仍然只有一行。
2. 再打一次 `reload` → 仍然只有一行(重載兩次,回應還是一次)。
3. 停用 `ask`:把 `/etc/up70/plugins/ask.mjs` 改名成 `ask.mjs.disabled`,A 打 `reload` → `插件重載完成:4 個插件:agent, commands, transport, hello(…)`;B 送 `?現在幾點` → 沒有回覆。
4. 故意弄壞:在 `hello.mjs` 的 `setup` 裡加一行 `throw new Error('boom');`,A 打 `reload` → A 出現 `[ERROR] [kernel] [PluginLoader] 載入失敗 hello.mjs: setup 拋錯: boom`,完成那一行是 `3 個插件`;B 送 `!ping` → 照常回應。
5. A 打 `stop` + Enter → 關機,結束碼 0。

同樣的流程有測試釘住:`node --test test/plugin-install.test.js`(8 項,約 20 秒;涵蓋安裝、重載兩次、停用、移除、載入失敗與回滾、名稱衝突、監督程式)。

## 8. 能力宣告與權限模型(盤點)

`capabilities` 是插件 manifest 的**自我宣告**——核心不據此限制插件(§5 信任邊界)。宣告的價值:
- **文件**:讓使用者與部署端知道這支插件會做什麼(清冊與 `doctor.sh` 都看得到)
- **對照**:`node tools/capability-audit.mjs`(唯讀)列出「宣告了但沒用、用了但沒宣告」的差集 —— 差集只是提醒,不擋啟動

**權限模型的需求盤點**(留給研究階段;現階段核心不實作任何限制):

| 能力 | 插件能做什麼 | 需要的隔離措施(候選) |
|---|---|---|
| `endpoints` | 註冊端點:收到所有非自己產生的 entry | 內容的可見範圍;活動的訂閱 |
| `gates` | 攔下訊息(不歸檔、直接回覆)| 濫用會讓訊息消失;需要審核機制 |
| `reply` | 以任何目標直接回覆(不進話題)| 頻率與對象;平台的速率限制 |
| `forward` | 把遠端平台的訊息送進內核 | 來源的身分驗證(由接入層負責)|
| `ingest` | 把外部訊息送進分群(略過閘門)| 不受閘門管轄 = 信任等級較高 |
| `activity` | 發出與讀取活動事件 | 活動是「讓平台做一件事」的請求;誤發會觸發執行 |
| `topics` | 寫入 entry、讀取內容、搬移、匯出 | 內容的讀寫範圍;寫入會成為對話的一部分 |
| `transport` | 開連線、撥號、監聽 | 網路的對象與方向;token 的管理 |
| `status` | 向部署端公開自己的狀態 | 只讀;內容由插件自己負責 |
| `services` | 取得內核的白名單服務 | 目前只有 `logger`;擴大需要審核 |
| `strategy` | 提供分群策略:決定每一則訊息的落點與話題的拆分 | 影響所有頻道的分群結果;一顆內核一個策略、卸載即退回 —— 需要的是審核與量測(§10),不是隔離 |

## 9. 從另一個語言接上來(stdio worker)

完整的參考實作在 [workers/echo.mjs](../workers/echo.mjs)(Node)與 [workers/echo.py](../workers/echo.py)(純標準庫 Python),
兩支在相同的輸入位元組下送出逐位元組相同的回覆(凍結 fixture 釘住)。最小的步驟:

1. **交握**:對端的 HELO 先到 → 回自己的 HELO(宣告 `role: service`、`serviceId`、`ancp: 1.x`、`instanceId`、`heartbeatMs`、`layout: 2`)
2. **註冊**:`REGP { endpointId, kind, activities, direct }` —— 端點 id 全局唯一(核心加上 `transport:` 前綴)
3. **收派發**:`DLVR` → 為每則要回的 entry 送 `APND`(寫回話題)→ `ACKN`(回執)
4. **查詢**:`QURY` → `QRES`(話題清單 / 上下文 / 子樹的 ANCP bytes)
5. **心跳**:核心端定期 `PING` → 回 `PONG`;`SHUT` 收到後優雅結束(結束碼 0)

wire 的位元組佈局見 [ancp.md](ancp.md) §1–§3(entry)與 §8(控制幀);
§8.7 有三組凍結的位元組範例(PING、DLVR、APND),可以用來驗證你的實作。

## 10. 提供分群策略

分群的政策可以整個換掉:「這則訊息該落在哪裡、這個話題該怎麼拆」由**策略**回答,核心的狀態機(頻道、索引、落檔、遷移、持久化)不換。策略寫成插件:`setup` 裡呼叫 `ctx.provideStrategy(strategy)`(插件 API 1.10;`capabilities` 宣告 `strategy`)。契約見 [architecture.md](architecture.md) §3.8;範例:[examples/plugins/strategy.mjs](../examples/plugins/strategy.mjs)(以內建規則為底,只把拆分加嚴):

```js
export const strategy = (params, kit) => {          // 工廠:拿到完整的路由參數與工具箱
    const base = new kit.DefaultRoutingStrategy(params);
    return {
        params,                                      // 狀態機從這裡讀 archiveTtlMs 等參數
        coverage: (terms, topic, context) => base.coverage(terms, topic, context),
        decide: (view, msg, terms) => base.decide(view, msg, terms),
        planSplit: (view, topic, index) => base.planSplit(view, topic, index)
    };
};
export default {
    id: 'my-strategy', ancp: '1.0', capabilities: ['strategy'],
    async setup(ctx) { ctx.provideStrategy(strategy); }
};
```

| 事 | 規則 |
|---|---|
| 物件或工廠 | `strategy` 給物件就直接用(`params` 原樣使用:狀態機會讀的 `archiveTtlMs` / `humanOnlyKeywords` / `childVocabularyRebuild` 缺了就等於該項關閉);給函式視為工廠 —— `(params, kit) => 策略物件`,`params` 是完整的路由參數(設定表的值,加上執行期調整過的),`kit` 是核心的預設策略與詞彙層(純函數)。策略因此不必引用核心的原始檔(打包後的部署沒有 `src/`);要沿用核心的設定,就用這一種形式 |
| 一顆內核一個策略 | 已有別支插件提供時 `setup` 拋錯 —— 這支因此載入失敗,先載入的留著(§4)。目錄裡有兩支策略插件時,只留一支在頂層 |
| 形狀 | 四個成員缺一不可:`params`、`coverage()`、`decide()`、`planSplit()`。不合格的 `setup` 拋錯、不採用,內核留在原本的策略 |
| 生效的範圍 | 只影響之後的判定:已載入的頻道不重建、已歸檔的訊息不搬動;策略看得到既有的話題 |
| 停用與重載 | 卸載(含熱重載)時退回原本的策略;熱重載後重新提供 —— 改策略不必重啟 |
| 看得出誰在提供 | 這支插件的 `setup` 記一行 `[<id>] 已提供分群策略`,載入清單那一行多一段 `,提供分群策略`;`sh doctor.sh` 的「能力對照」最後一行是 `分群策略:由插件 <id> 提供`(沒有插件提供時是 `內建規則(沒有插件提供)`) |
| 停用後殘留 | 這段期間照它分群的話題留著(對話的一部分);卸載後的判定退回原本的策略,已經分好的不會重分 |

上線之前先量。三支工具吃同一種模組(策略檔的 `default`,或插件與策略同檔時的具名匯出 `strategy`)、走與插件相同的採用規則 —— 量到的就是線上會做的:

```bash
node tools/strategy-check.mjs examples/plugins/strategy.mjs   # 契約檢查:結束碼 0 才算通過
node tools/replay.mjs <頻道.cbox> --out 內建.json              # 內建規則的結構(只有統計與落點)
node tools/replay.mjs <頻道.cbox> --strategy <策略.mjs> --out 新.json
node tools/replay.mjs --compare 內建.json 新.json             # 與內建規則的結構比較
node tools/cluster-eval.mjs --strategy <策略.mjs>             # 合成語料上的成對 F1,與現況同一張報表
```

契約檢查的項目:載入、形狀、完整跑一遍(合成語料,線上的路徑)、決定、拆分計畫、覆蓋率、可重現(同一份語料跑兩次結構相同 —— 委託遠端或帶隨機的策略在這一項會失敗),另列一行資訊:與內建規則是否相同。以內建規則的原樣包裝(`export default (params, kit) => new kit.DefaultRoutingStrategy(params)`)當研究的起點,它的檢查應該全部通過、數字與現況一字不差。