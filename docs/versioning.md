# 版本與相容

> 這一頁回答兩件事:**核心有哪幾個版本、各自怎麼變**;以及**對用核心的人的相容承諾** —— 部署者、插件作者、
> 以套件名稱嵌入核心的專案:什麼算相容新增、什麼算破壞變更、破壞變更怎麼進行。
> 資料形狀本身的相容規則在 [ancp.md](ancp.md)〈相容性〉;這一頁把它和其他介面放在同一張表上。
> 怎麼讀版本、相容表與回退的做法在 [deployment.md](deployment.md) §7.5。

## 1. 四個版本,各管各的

| 版本 | 目前的值 | 定義處 | 誰在乎 |
|---|---|---|---|
| **套件版本** | `package.json` 的 `version` | `package.json` | 部署者;以套件名稱嵌入的專案 |
| **ANCP** | `1.0`(主版本 `1`) | `src/core/endpoints/Endpoint.js`(`ANCP_VERSION`)、`src/core/transport/protocol.js`(`ANCP_MAJOR`) | 插件 manifest 的 `ancp`、跨進程的交握 |
| **版次(layout)** | `2` | `src/core/transport/protocol.js`(`LAYOUT_VERSION`);落盤檔的版次在 `src/core/box/ContextBoxFile.js` | 部署者(備份、回退)、對端 |
| **插件 API** | `1.10` | `src/core/plugins/PluginContext.js`(`PLUGIN_API_VERSION`) | 插件作者 |

- 四個版本互不綁定:插件 API 加一個成員,ANCP 不動;版次升級,插件 API 不動。
- 執行中的核心在哪幾個版本上,`kernel.status().versions` 一次看全(`ancp`、`ancpMajor`、`pluginApi`、`layout`、`frames`);
  彙集在 `src/core/versions.js`,以套件名稱匯入時是 `VERSIONS`。
- 套件版本遵循語意化版本(主.次.修),每一批變更照 §2 的判定升級;其餘三個只在各自的規則被觸發時才動。

## 2. 各介面的相容規則

**相容**:使用者不必改程式、改設定或改資料,就能換上新版。**破壞**:使用者必須改其中一樣。

| 介面 | 相容(該介面的次版本或修訂版本 +1) | 破壞(該介面的主版本 +1;套件的主版本跟著 +1) |
|---|---|---|
| **ANCP 1.x**(資料形狀與 wire) | 新增容器型別、entry 的選填欄位、控制幀的型別、幀裡的 JSON 鍵;新的總和檢查演算法以新的代號表達 | 改變既有欄位的語義;為既有的幀型別新增資料箱(請改開新的幀型別);收回「未知的一律略過」 |
| **版次**(落盤檔與 wire 幀) | 新版讀舊式(兩式都讀);wire 依交握協商,對舊對端仍寫舊式;舊檔下一次落盤自然轉換 | 舊版程式不讀新式 —— 降級 = 還原備份(deployment.md §7.5) |
| **插件 API 1.x**(`ctx`) | 新增 `ctx` 成員;成員新增**選填**參數;放寬驗證(原本拒絕的寫法變成接受);新增 entry 的選填欄位 | 移除或更名成員;改參數的語義;收緊驗證(原本接受的寫法變成拒絕);改變失敗的型態(§3) |
| **`createKernel` 的選項**(嵌入式) | 新增選項鍵;選項接受更大的值域 | 移除或更名選項鍵;選項變成必填;縮小值域 |
| **設定表**(`UP70_*` 環境變數) | 新增設定;放寬範圍。**改預設值不算破壞,但它是行為變更**:必須記進你的變更紀錄,並寫明怎麼回到原本的行為 | 移除或更名設定;縮小範圍 |
| **`kernel.status()`** | 新增欄位;`components` 的內容隨插件 | 移除或更名欄位;改既有欄位的語義 |
| **結束碼契約**(`index.js`、無頭宿主) | 新增結束碼的值(目前 0 / 1 / 2) | 改變既有結束碼的意義 |
| **`UP70_` 的命名規則**(選項名轉大寫蛇形) | —— | 前綴或規則改變 |
| **Node.js 的下限**(`engines.node`) | 宣告的範圍內新增實測過的版本 | 提高下限;並在 deployment.md §1.1 更新已實測的版本 |

**沒有相容承諾的部分**(可以隨時改):`src/` 裡不在套件入口名單上的內部模組;`kernel.hub`、`kernel.demuxer`、`kernel.gateway`
等服務物件本身的方法(有承諾的是它們在 `createKernel` 選項裡的**替換契約**,例:`TopicStore`);`tools/` 的輸出格式;
測試用的環境變數掛鉤;`plugins.d/` 以外、版控之外的任何東西。

## 3. 失敗的型態是契約

外掛經 `ctx` 呼叫核心時,「怎麼失敗」也是介面的一部分:把同步拋錯改成拒絕的 Promise(或反過來)是破壞變更 ——
外掛若以同步的 `try / catch` 處理它,改成拒絕之後錯誤會變成無人處理的拒絕。現行的規則與例外:

| 成員 | 失敗時 |
|---|---|
| `ctx.registerEndpoint`、`ctx.registerGate`、`ctx.reply`、`ctx.emitActivity`、`ctx.activitiesSince`、`ctx.exportTopic`、`ctx.searchTopics`、`ctx.provideStatus`、`ctx.provideStrategy`、`ctx.onTeardown`、`ctx.onStopping` | 參數不合格 → **同步拋錯** |
| `ctx.forward` | 參數不合格 → **同步拋錯**(它回傳的是管線的 Promise);管線內部的錯誤由管線自行記錄,不會拒絕 |
| `ctx.appendTopicEntry` | 欄位(含受眾、`meta`)不合格 → **同步拋錯**;頻道或話題不存在、`id` 已存在 → 回 `false`(不拋錯) |
| `ctx.ingest`、`ctx.moveTopicEntry`、`ctx.importTopic` | 參數不合格(`importTopic` 是 `as` 指定的端點不屬於本插件)→ **拒絕的 Promise**。`importTopic` 的位元組讀不出話題子樹時解析為 `null`(不拒絕) |
| `ctx.deserializeTopic` | 位元組讀不出話題子樹 → 解析為 `null`(不拋錯、不拒絕) |
| `ctx.unregisterEndpoint` | 不在本插件的端點清單 → 解析為 `false`(不拋錯、不拒絕) |

核心那一側的責任:外掛的 `deliver`、`peek` / `handle`、`teardown`、`onStopping` 拋錯或逾時,一律由核心接住、記成該端點或閘門的錯誤,
不波及其他端點,也不會成為無人處理的拒絕。外掛那側的責任:**回傳 Promise 的成員要 `await`**;同步拋錯的成員在 `deliver` 之外呼叫時自己 `try / catch`。

## 4. 行為修正

有時為了修缺陷,必須改變看得到、量得到的行為 —— 這不是相容新增,也不是刻意的破壞。已經發生的例子:插件 API 1.8
(`ctx.appendTopicEntry` 依 `id` 冪等、在 `deliver` 之外沒帶作者標記的寫入一律標記 `<插件 id>:plugin`)。程序:

1. **先盤點**:版控內有沒有呼叫端依賴現狀(沒有,才繼續;有的話先改呼叫端)。
2. **以次版本提出**:在 `PluginContext.js` 檔頭的歷程寫明**受影響的用法**與**怎麼回到原本的行為**。
3. 能以設定回到原本行為的,提供那個設定(例:分群調整的每一項都能設回採用前的值)。

## 5. 棄用

成員不說刪就刪。要移除一個公開成員之前:先在文件(README 的 ctx 表、`types/index.d.ts` 的註解)標示「棄用」,
**至少保留兩個次版本**;移除它是破壞變更(主版本 +1)。目前沒有任何棄用中的成員。

## 6. 變更時的義務

改了任何一節 §2 列出的介面,依序做完:

1. 改程式。
2. 改 `types/index.d.ts`:成員的**名稱**由 `node tools/gen-docs.mjs --check` 與程式雙向核對;**型別**由 `node tools/types-check.mjs` 實際編譯。
3. 版本常數跟著動:插件 API 加了成員或改了語義 → 次版本 +1(`PLUGIN_API_VERSION` 與 `PluginContext.js` 檔頭的歷程一行);
   ANCP 或版次 → `ancp.md` 同步;套件版本照 §2 的判定(相容新增 = 次版本 +1、破壞 = 主版本 +1、不改介面的修正 = 修訂版本 +1)。
4. 把這次變更記進你的變更紀錄:相容新增或破壞變更、受影響的用法、怎麼回到原本的行為。
5. 涉及落盤版次、wire 或插件 API 的語義時,更新 `deployment.md` §7.5 的相容表。
6. `node tools/gen-docs.mjs` 重新產生文件;五道關卡全綠。

`test/versioning.test.js` 把這一頁的「目前的值」釘住:版本常數動了而這一頁沒跟著,測試轉紅。

## 7. 尚未實測的組合(照實列)

- **新舊對端的跨版本通信**(ANCP):兩邊都是主版本 `1`,但跨版本的實際通信沒有驗證過(deployment.md §7.5)。
- **版次 1 的寫入路徑**:對舊對端仍寫版次 1,這條路由協定層的測試與凍結的 wire 範例釘住,沒有對真實的舊版對端實連過。
- **Node.js 20 到 25**:宣告支援,只在 26.13.0 實測過;24.22.0 在 Windows 上只跑過回歸門檻(deployment.md §1.1)。
- **Linux 主機與容器**:宣告可用,未實測。

## 8. 相容窗

對舊對端仍寫版次 1 的窗,在 ANCP 主版本升級時一併收掉,或由擁有者決定提前收。
收掉它是破壞變更:只讀版次 1 的對端從此接不上 —— 部署前要先確認對端都已更新。
