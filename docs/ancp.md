# ANCP — ANCRAFT Content Protocol(v1)

up70 內核的內容協議。內核立場:**不依賴任何 LLM、任何通訊平台**。
人、LLM、微服務、其他 up70 實例,一律是**對等端點(endpoint)**;
話題(TOPC)是匯流容器;本協議定義它們之間交換內容的格式與規則。

ANCP 同時是三種東西:
1. **內部資料結構** —— 內核記憶體與磁碟上的形狀
2. **持久化格式** —— `tempjson/{channelId}.cbox`
3. **wire protocol** —— 微服務/實例之間傳輸的位元組

跨進程、跨語言都只靠這份格式溝通;核心對內容的**語義零認知**。

## 1. wire format

一切內容皆為 box:`[4B size BE][4B type][con]`

| 欄位 | 說明 |
|---|---|
| size | big-endian,含 header 本身。`1` = 64-bit extended(下一個 8B 為真實 size);`0` = 延伸至來源結尾 |
| type | 4 個可列印 ASCII 字元(4CC,`0x20`–`0x7E`),**必須剛好 4 bytes**,大小寫敏感 |
| con | 內容;容器 box 的 con = 子 box 串接 |

防禦規則(實作必須拒絕):size < header 長度、box 超出來源範圍、子 box 越過父容器邊界、size 超過 JS safe integer、4CC 非 4 個可列印 ASCII 字元。

寫入端(`BoxWriter`)在大小超過 32-bit 時自動改用 64-bit extended size。
連續位元組流(stdio / socket)以 `StreamBoxFramer` 增量切幀:僅接受明確長度(`size` 不可為 0),單幀受 `maxFrameBytes` 上限保護。

## 2. 容器分類

| 4CC | 形態 | con 佈局 |
|---|---|---|
| `CBOX` | 根容器 | `META` + `TOPC` × N |
| `META` | leaf | v2:`[1B ver=2][8B lastUpdated][2B channelIdLen][channelId]` |
| `TOPC` | 容器(**可嵌套**) | `TINF` + `TMSG` × N(子話題以巢狀 `TOPC` 表達) |
| `TINF` | leaf | `[1B depth][8B createdAt][8B lastActiveAt][2B topicIdLen][2B parentIdLen][2B participantsLen]` + `topicId` + `parentId` + `participants(逗號串)` |
| `TMSG` | 容器 | 版次 2:`TMDH` + `TEXT` + 選填 `MSID` / `RETO` / `AEND` / `ORGN` / `ACTV` / `PMET` / `AUDI`;版次 1(仍讀):`TMDH` + `TMDT`(選填)
| `TMDH` | leaf | `[8B timestamp][1B roleCode][2B speakerLen]` + `speaker`(版次 1 內容也在這裡;版次 2 起 content 移到 `TEXT`)
| `TEXT` | leaf | entry 的內容(UTF-8;最大、最可變 —— 靠表頭就能跳過)
| `MSID` | leaf | 訊息 ID(UTF-8);有才出現
| `RETO` | leaf | 回覆對象的訊息 ID(UTF-8);有才出現
| `AEND` | leaf | 產生此則的端點 ID(UTF-8);有才出現(人類訊息沒有)
| `ORGN` | leaf | origin(JSON;核心原樣攜帶、不看內容);有才出現
| `ACTV` | leaf | 活動事件:`[1B activityLen][activity][1B hasTarget][2B targetLen][target]`(target 一律存成字串);出現即 `kind = 'activity'`
| `PMET` | leaf | 插件自帶的 `meta`(JSON;核心原樣攜帶、不看內容);有才出現
| `AUDI` | leaf | 受眾(K-c):`[1B 個數]` + 每個 `[2B len][端點 ID(UTF-8)]`;有才出現 —— 這則 entry 只派給名單上的端點(見 §3)
| `TMDT` | leaf | 版次 1 的擴充欄位(JSON:`{ origin, replyToId, authorEndpoint, id, meta?, kind?, activity?, target? }`;版次 2 起只讀不寫)|
| `JSON` | leaf | 版次 1 控制幀的中繼資料:UTF-8 的 JSON 物件(見 §8;版次 2 起只讀不寫) |
| `FIXD` | leaf | 版次 2 控制幀的固定版面欄位(該幀必填的欄位,依 §8.2 形狀表的順序)
| `OPTX` | leaf | 版次 2 控制幀的選填欄位:UTF-8 的 JSON 物件(有才出現;見 §8) |
| `IMPX` | leaf | 版次 2 控制幀:增量回補的游標(服務端重連後自報「收到過哪裡」,見 §8.2) |
| `CHKS` | leaf(只在落盤檔的最上層、根容器之後) | `[1B alg][4B CRC-32 BE]`;alg = 1:CRC-32,涵蓋這個 box 之前的全部檔案位元組 |

`roleCode`:0 = user,1 = assistant,2 = system。
寫入規則:活動事件(`kind = 'activity'`,見 §3)為 2;其餘視 `authorEndpoint` 存在與否為 1 或 0。
版本判別:META 首位元組 `0x02` = v2;否則為 v1(無版本位元組,平面 `TMSG`),載入時自動遷移為單一 `general` 話題。

**落盤檔的檔尾總和檢查**(`CHKS`;2026-12-13 起,wire 幀不帶):一份 v2 檔案 = `CBOX` 根容器 + 一個 13 個位元組的 `CHKS`。
CRC-32 用 IEEE 802.3 多項式(反射式 `0xEDB88320`、初值 `0xFFFFFFFF`、結果再 XOR 一次,與 zlib 的 `crc32()` 相同),
涵蓋 `CHKS` 之前的全部位元組。放在最上層而不放進根容器裡:`CHKS` 自己被改到時,型別變了就是「根容器之後多出位元組」、
值變了就是「對不上」,都瞞不過。這是「位元組有沒有壞」的檢查,不是防竄改的簽章。
讀取規則:沒有 `CHKS` 的舊檔照常載入(未驗證,下一次落盤自動補上);有 `CHKS` 就必須驗得起來 ——
對不上、演算法代號不認得、內容過短、它之前或之後多出位元組、有兩個、不在根容器之後,一律算損壞
(讀得到的照常載入,原檔先保留再寫新的)。`sh doctor.sh --verify` 可逐一驗證資料目錄裡的容器檔。

**JSON 的序列化慣例**(版次 2 的 `ORGN` / `PMET` / `OPTX`,與版次 1 的 `TMDT` / `JSON` leaf 共用):緊湊形式(沒有空白)、UTF-8 原樣;
鍵序取「插入序」(兩端的參考實作以相同順序建物件)。讀取端只看鍵、不看順序;固定順序是為了讓不同語言的實作
產生**逐位元組相同**的幀(§8.7 的固定範例、跨語言的位元組比對)。

## 3. entry schema

話題內每一則訊息的邏輯形狀(即 `TMSG` 所承載者):

```js
{
  id: String | null,                       // 訊息 ID;reply 鏈定位與冪等去重的依據
  authorId: String,                       // 說話者:人或機器
  content: String,
  timestamp: Number,                      // epoch ms
  origin: { platform: String, channelId: String },  // 訊息來源;跨平台認領送達的依據
  replyToId: String | null,               // 回覆的訊息 ID;話題歸屬的最強信號
  authorEndpoint: String | undefined,     // 產生此則的端點 ID;人類訊息無此欄位
  meta: Object | undefined,               // 選填:不透明的 JSON 物件,核心原樣攜帶
  kind: 'activity' | undefined,           // 選填:活動事件(見下)
  activity: String | undefined,           // 活動名稱(動詞):join / pin / purge……
  target: String | undefined,             // 活動對象:訊息 ID、成員 ID……
  audience: String[] | undefined          // 選填:受眾 —— 這則 entry 只派給名單上的端點(完整的端點 ID)
}
```

`origin` 讓內核在**不知道平台是誰**的前提下,仍能讓回覆回到它該去的地方。
`authorEndpoint` 是遞歸防護的依據(見 §5)。
冷啟動以頻道歷史重建話題時,機器人自己先前的回覆留作上下文,其 `authorEndpoint` 標記為
`platform:<platform>`(原始產生端點不明,以該平台端點代表)—— 端點據此將它視為非人類訊息。

**選填擴充欄位**(`meta`、`kind` / `activity` / `target`、`audience`)在 wire 上有固定的箱子(2026-12-16 起,4.7(b) 的版次 2):
`id` = `MSID`、`replyToId` = `RETO`、`authorEndpoint` = `AEND`、`origin` = `ORGN`、
活動事件 = `ACTV`(出現即 `kind = 'activity'`)、`meta` = `PMET`、`audience` = `AUDI`;白名單只有一份(`src/core/box/entryFields.js`),
未實作這些箱的舊讀取器依「未知 4CC 略過」只會少這些欄位。內容指紋(匯入去重,見 §6)只看
`authorId + timestamp + content` —— 擴充欄位是攜帶的屬性,不是身份。

- **`meta`**:必須是 JSON 可序列化的純物件,每則上限由 `metaMaxBytes` 決定(預設 4096 位元組)。
  本地 API 不合格即拒(錯誤回到呼叫端);入向與 wire 上不合格則放下 `meta`、保留 entry ——
  一則內容不因一個選填欄位而遺失
- **`audience`(受眾,K-c)**:非空字串的陣列(至多 16 個、每個 ≤ 256 字元),元素是完整的端點 ID ——
  這則 entry 只派給名單上的端點,其餘端點(含平台端點)收不到;遞迴防護與活動的訂閱規則不變。
  它是本地派發的提示,照樣落盤與傳輸(不實作 `AUDI` 箱的讀取器略過它,所以遠端不能依賴它被過濾)。
  本地 API 不合格即拒(錯誤回到呼叫端);入向與 wire 上不合格則整組放下、保留 entry
- **活動事件**(`kind: 'activity'`):不是誰說的話(成員加入、釘選、刪除……),卻是話題的上下文。
  落點依序:指定的話題 → `target` 是訊息 ID → `target` 是發過言的作者 → 頻道最後落點 →
  (頻道還沒有任何話語時)前一則活動的落點 → 新話題。
  **回補**(4.8):冷啟動的磁碟載入之後,容器裡的**資訊活動**(接入層觀察到、已經在平台上發生的 join、pin 之類;不帶 `authorEndpoint`)
  逐話題派發一次給訂閱活動的端點(不設上限);端點產生的活動(帶 `authorEndpoint` —— 平台端點只執行這一種)是
  「讓平台做一件事」的執行請求,照既有規則不回補 —— 重複派發等於重新執行。判準是作者端點標記、不是 `origin`
  (接入層轉進來的活動一律帶 `origin`;2026-12-17 修正)。遠端端點:重連後以 `IMPX` 自報游標,
  核心把其後的資訊活動以 DLVR 分批送回(尾批 `backfill: true`);對端以活動 id 去重。
  對歸屬**完全靜默**:不更新關鍵字、作者落點、頻道最後落點、問答鏈、參與者、活躍時間,也不參與拆分 ——
  一則「成員加入了」不會讓之後聊到相同字眼的訊息被歸到這裡。只派給訂閱活動的端點(見 §5)

## 4. 話題語義

- **分群**:reply 鏈(最強)→ tag 信號(`@某人`)→ 問答無中斷 → 詞彙覆蓋率 argmax(次數加權;弱重疊誕生子話題)→ 全新頂層話題
- **取詞**:CJK 雙字 bigram + 英數 token;取詞前剔除網址、`@` 提及、角括號平台標記、電子郵件與純數字 ——
  它們是管道而非語意,兩則帶連結的無關訊息不該因此「重疊」
- **覆蓋率窗口**:詞數超過 `coverageWindow`(預設 24 詞)的長訊息,取滑動窗口內的最大覆蓋率 ——
  同一句主題句,單獨說是歸屬,包進長文不該被鋪陳稀釋到另起子話題
- **階層拆分**:頂層話題尾窗出現「窗前從未出現的新詞群」、而且至少三則帶著新詞 → 誕生子話題並遷移訊息;子話題的詞彙由遷入的訊息重建(2026-12-16 起的預設)
- **活動事件**:`kind = 'activity'` 的 entry 留在話題裡當上下文,對歸屬靜默(見 §3);帶作者端點標記的回覆同樣不進路由詞彙、不參與拆分
- **序列模型**:同一頻道的分類依序串行(`TopicDemuxer._chains`),出向分發則為每端點一條序列鏈、端點之間平行(`EndpointsHub.chains`)
- **歸檔**:閒置超過 TTL 的話題不再參與計分,但保留於容器(強信號歸屬可喚醒)

取詞見 `src/core/context/terms.js`,預設的分群策略見 `RoutingStrategy.js`(可替換:策略只讀頻道狀態的
唯讀視圖、把決定交回解複用器,所以同一個接縫容得下純函數,也容得下委託遠端分群的非同步實作),
狀態機見 `TopicDemuxer.js`;本協議只約定**容器與 entry 的形狀**,不約定分群策略(策略可替換,格式不變)。

## 5. 端點語義

端點是對等的外部參與者,透過 `EndpointsHub` 訂閱話題:

- 話題有新 entry → hub 依序 `deliver(channelId, topicId, entries)` 給每個訂閱端點
- **每端點序列保證**:同一端點的 deliver 不並發
- **遞迴防護**:entry 的 `authorEndpoint` 等於端點自身 → 該端點略過此則。
  (端點不對自己說話;轉發器不回吃自己轉出的內容)
- **錯誤隔離**:端點拋錯只影響自己,內核與其他端點不受影響
- **熔斷器**:單一話題在時間窗內的端點回覆數超過額度即停止派發。
  這是遞迴防護之外的結構性保險 —— 即便防護因實作疏失而失效,循環也是**有界**的
- **活動訂閱**:`kind = 'activity'` 的 entry 只派給宣告訂閱的端點。平台端點預設訂閱
  (平台是活動的執行者:插件以活動表達「刪除這幾則」「釘選」,平台端點認領後執行),
  其餘端點預設不訂閱 —— 只回應人類話語的端點不被加入、釘選這類事件打擾
- **以活動表達平台動作**:第一方指令插件(`plugins.d/commands.mjs`)的管理指令
  `;sudo purge N` 即為範例 —— 插件發出
  `ctx.emitActivity(channelId, { activity: 'purge', target: <觸發指令的訊息 id>, origin: { platform, channelId }, meta: { count } })`,
  活動歸檔進話題(對歸屬靜默)並派給訂閱活動的端點;`origin` 所屬的平台端點認領後,
  由自己的 `send` 執行實際刪除。內核對「刪除」零認知,訊息上也不存在刪除閉包
- **直接回覆**:不經話題的回覆(閘門的 `ctx.reply`;跨進程時為 §8.2 的 `RPLY` 控制幀)只送到平台端點,
  不觸發其他端點、不進話題;第一方指令插件對指令的即時回覆就走這條路徑
  (指令回覆不歸檔)。熔斷器以 `direct:<channelId>` 為鍵,不波及話題派發

> **對等架構的必然後果**:每個端點都會收到「每一則非自己的 entry」,包括其他端點的回覆。
> 因此兩個「對任何輸入都回應」的端點訂閱同一批話題時,會互相回應直到熔斷。
> 這不是缺陷,是插件作者的責任範圍;內核的責任是保證這種誤用有界。

## 6. 轉發語義(分片轉發)

1. `serializeTopic(channelId, topicId)` → 單一 `TOPC` 子樹的 ANCP bytes
2. 傳輸方式由端點自選(HTTP / 檔案 / 佇列皆可)
3. 接收端 `deserializeTopic` → 以 `imp:{來源}-{原topicId}` 收納為本地話題(冪等:重複匯入不重複建立)
4. 收納後的話題可**再次**轉發 —— 遞迴;provenance 由 topicId 鏈累積
   (例:`imp:C-imp:B-t1` = 源自 t1、經 B、再到 C)

### 已知議題:遞迴防護 vs. 中繼傳播

透過 `ctx.importTopic(channelId, bytes, { source, as })` 匯入時,`authorEndpoint` 會標記為執行匯入的**完整端點 ID**(`{pluginId}:{endpointId}`):

- 在某端點的 `deliver()` 內呼叫:內核自動解析為該端點 ID
- 在 `deliver()` 之外呼叫(如 HTTP 接收端、排程器):本插件僅有單一端點時自動採用該端點 ID;多端點插件以 `{ as: '<endpointId>' }` 明確指定

此設計與 §5 的端點比對值完全對齊,保證執行匯入的端點不會收到自己匯入的 entry(A→B 零回流)。
副作用是:**中繼節點**若以「同一個端點」既匯入又轉發,其後續更新不會往下游傳播(被自己的遞迴防護擋下)。

需要中繼傳播的插件應以**兩個端點**實作(`in` 負責匯入、`out` 負責轉發),匯入時以 `{ as: 'in' }` 標記作者為 `in`:`in` 受遞迴防護保護而不重收,`out` 則會收到 `in` 匯入的 entry 並轉發出去 —— A→B→C 鏈成立,且熔斷器保證誤用有界。

### 已知議題:快照式轉發的頻寬

參考實作於「每則新 entry」時重傳**整個話題子樹**。話題越大,重複傳輸的位元組越多。
只傳增量(而不是整個子樹)是尚未實作的改進項。原本為它保留的 `IMPX` 自 4.8 起用於**活動事件的回補**(服務端重連後自報游標,§8.2);子樹的增量同步目前沒有為它保留容器。

## 7. 插件要求

- default export 須宣告 `ancp: '1.x'`(主版本須與內核一致)與唯一的 `id`
- 選填的中繼資料:`version`(字串)、`description`(字串)、`capabilities`(字串陣列,取自
  `PLUGIN_CAPABILITIES` 的詞彙:`endpoints` / `gates` / `reply` / `forward` / `ingest` / `activity` /
  `topics` / `transport` / `services` / `status` / `strategy`)。形狀不對即拒載(且不執行 `setup`);未知的能力名只記一行、照樣載入。
  只用於插件清冊與文件,核心不據此限制插件
- 須實作 `setup(ctx)`;透過 `ctx.registerEndpoint()` 註冊端點
- 插件產生的 entry 必須符合 §3
- 插件亦可發出活動事件(`ctx.emitActivity`)、登記閘門在歸檔前認領訊息(`ctx.registerGate`)、
  直接回覆平台(`ctx.reply`)—— 閘門是內核不認識任何分流政策仍能執行它的方式
- 以 ANCP box 序列化為最佳實踐 —— 使內容可在系統間搬遷
- 內核對插件的內部行為(LLM、翻譯、轉發、通知……)**零認知、零依賴**
- ctx 的 API 表與服務清冊由程式產出(`node tools/gen-docs.mjs`):README「寫一個插件」的表、
  [services.md](services.md) —— 改了程式而沒有重新產生,`test/docs-sync.test.js` 會轉紅

## 8. 控制面(跨進程傳輸)

內核與另一個進程 —— 本機子進程或網路對端、任何語言 —— 之間,以 §1 的 box 表頭承載「控制幀」。
本節是跨語言實作者的**唯一依據**;參考實作在 `src/core/transport/protocol.js`,固定的 wire 範例見 §8.7。
角色記號:**K** = 核心端,**S** = 服務端(對端進程)。雙方地位對等,差別只在誰先送出 `HELO`。

### 8.1 共同規則

```
控制幀(版次 2)= [4B size BE][4B 型別][ FIXD + OPTX? + 資料箱 + CHKS ]

[size][PING][ [size][FIXD]u64 seq、u64 sentAt ][size][CHKS] ]
[size][DLVR][ [size][FIXD]{c-1, echo, ch1, topicId=null} ][size][TMSG]… ][size][CHKS] ]
```

- **版面原則**(4.7(b),2026-12-16 起):需要被單獨跳到、跳過,或可有可無的部分才用 box;
  一律一起讀的小欄位併成一塊固定版面。**`FIXD`**:該幀必填欄位,依 §8.2 形狀表的順序排列、
  內容不帶鍵名 —— 編碼:非負整數與時間戳 = 8B BE;識別字串 = `[2B 長][UTF-8]`;
  布林 = 1B(1 = 真);`String | null` = `[1B 有無][2B 長][UTF-8]`(null 只有旗標)。
  列舉(`role`、`op`)與字串同編碼。**`OPTX`**:FIXD 以外的全部鍵(選填欄位與未知的鍵,
  前向相容與版次 1 一樣原樣保留),UTF-8 的 JSON **物件**;上限 **64 KiB**;有才出現
- **幀的完整性**:`CHKS` leaf([1B alg=1][4B CRC-32 BE],與落盤檔同一演算法),
  涵蓋幀內 `CHKS` 之前的全部位元組;有就必須驗得起來,內容長度必須恰好 5 個位元組
- **版次協商**:`HELO` 帶 `layout`(本端會寫的版次;缺 = 1)。雙方**兩種版次都讀**;
  之後的幀依「對端宣告的版次」寫 —— 舊對端收到的幀與舊格式同形,不會收到它讀不懂的新式
- **版次 1**(仍然會讀,不再寫給宣告版次 2 的對端):中繼資料裝在 `JSON` leaf(UTF-8 的 JSON 物件,上限 64 KiB)
- **資料箱**:`TMSG`(§2 / §3 的 entry,與檔案格式是同一套位元組佈局)、`TOPC`(§2 的話題容器,整箱原樣裝載)
- **單幀上限 16 MiB**(沿用串流解幀器的上限);連續位元組流以 `StreamBoxFramer` 的規則切幀(§1)
- **向下相容**(三條略過規則):
  1. 未知的**幀型別**(4CC)→ 整幀略過
  2. 未知的 **JSON 鍵** → 略過
  3. 未知的**子箱 4CC** → 略過

  已知型別的資料箱(`FIXD` / `OPTX` / `JSON` / `TMSG` / `TOPC`)有語義:出現在 §8.2 未定義它的位置即 `BAD_FRAME`。
  要為既有幀型別新增攜帶內容,請開新的幀型別
- **拒絕為 `BAD_FRAME`** 的情形:缺少中繼資料(FIXD 與 JSON leaf 都沒有)、FIXD 與 JSON leaf 並存、
  FIXD / OPTX / JSON leaf 多於一個、JSON 非法或非物件、FIXD 內容讀不出(過短或宣告長度超出)、子箱越界 / 截斷 /
  長度小於表頭 / 4CC 非法、必填欄位缺失或型別不符、列舉值不在表內、資料箱數量不符、CHKS 內容不是 5 個位元組或驗不過、
  超過上述上限。一個壞幀只使它自己被拒,後面的幀仍然對齊
- **欄位慣例**:識別字串(`correlationId`、`endpointId`、`channelId`、`topicId`、`serviceId`、`instanceId`、
  `gateId`、`platform`)為 1–256 字元;`error.message`、`token` 至多 4096 字元;
  毫秒數與序號為非負整數;`sentAt` 為 epoch 毫秒。`?` 表選填;其餘欄位必填(可為 `null` 者於表中註記)

### 8.2 幀一覽

| 4CC | 方向 | JSON leaf | 資料箱 | 用途 |
|---|---|---|---|---|
| `HELO` | 雙向(發起方先送) | `{ role, serviceId, ancp, instanceId, heartbeatMs, token? }` | — | 交握 |
| `REGP` | S→K | `{ endpointId, kind?, activities?, direct?, platform? }` | — | 註冊遠端端點 |
| `UNRG` | S→K | `{ endpointId }` | — | 註銷遠端端點 |
| `DLVR` | K→S | `{ correlationId, endpointId, channelId, topicId }` | `TMSG` × N(N ≥ 1) | 派發;`topicId` 為 `null` 即直接回覆 |
| `ACKN` | S→K | `{ correlationId }` 或 `{ correlationId, error: { code, message? } }` | — | 派送回執 |
| `INGT` | S→K | `{ author? }` | `TMSG` × 1 | 遠端平台的入向訊息 |
| `APND` | S→K | `{ endpointId, channelId, topicId }` | `TMSG` × N(N ≥ 1) | 遠端端點寫回話題 |
| `RPLY` | S→K | `{ platform, channelId, replyToId }` | `TMSG` × 1 | 直接回覆平台 |
| `GATE` | 雙向(本輪僅定義格式) | `{ correlationId, gateId, deadlineMs, replay }` | `TMSG` × 1 | 歸檔前的閘門詢問 |
| `GDEC` | 雙向(本輪僅定義格式) | `{ correlationId, claimed, hit? }` | — | 閘門裁決;`hit` 為任意 JSON |
| `QURY` | 雙向 | `{ correlationId, op, channelId, topicId?, limit? }` | — | 話題查詢 |
| `QRES` | 雙向 | `{ correlationId, …結果 }` 或 `{ correlationId, error }` | `TOPC` × ≤ 1 | 查詢結果;結果與 `error` 互斥 |
| `PING` / `PONG` | 雙向 | `{ seq, sentAt }` | — | 心跳 |
| `SHUT` | 雙向 | `{ reason? }` | — | 優雅關閉;`reason` 為錯誤碼或說明文字 |
| `IMPX` | 服務 → 核心 | `FIXD`:`[8B sinceTs][1B has][2B len][sinceId]`;`OPTX`:`{ channelId? }`(游標限定頻道)| 核心 → 服務:DLVR 分批送回其後的資訊活動(尾批 `backfill: true`);4.8 |

欄位細節:

- `HELO`:`role` ∈ `kernel` / `service`;`ancp` 為版本字串(`'1.x'`、`'1.0'` 皆可,主版本取首個數字段);
  `heartbeatMs` 為心跳間隔(0 = 關閉);`token` 為共用密鑰(§8.6)
- `REGP`:`kind` 預設 `service`;`activities`(預設 `false`)= 訂閱活動事件;`direct` + `platform` = 遠端平台(§8.5)
- `RPLY.replyToId`:被回覆的訊息 id,沒有引用對象時為 `null`
- `INGT.author`:`{ id?, tag?, isBot?, permissions?: string[], roles?: string[] }`(§8.5)
- `QURY.op` ∈ `listTopics` / `getTopicContext` / `serializeTopic`(§8.5)

### 8.3 錯誤碼

| code | 意義 | 出現處 |
|---|---|---|
| `INCOMPAT` | ANCP 主版本不符 | `SHUT.reason` |
| `UNAUTHORIZED` | 交握的 token 不符 | `SHUT.reason` |
| `BAD_FRAME` | 幀結構或欄位不合格(§8.1) | 本地拒絕;`ACKN.error`;`QRES.error`;`SHUT.reason` |
| `NO_ENDPOINT` | 派發目標端點已不存在 | `ACKN.error` |
| `TIMEOUT` | 期限內未完成 | `ACKN.error`;`QRES.error` |
| `INTERNAL` | 對端內部錯誤 | `ACKN.error`;`QRES.error`;`SHUT.reason` |

### 8.4 連線階段

1. **交握**:雙方各送 `HELO`(發起方先送)。`ancp` 主版本必須為 1,否則送 `SHUT{ reason: 'INCOMPAT' }` 後斷線;
   網路傳輸同時比對 `token`(§8.6)。對端的第一個幀必須是 `HELO`:交握完成前收到 `HELO` 以外的已定義幀 →
   `BAD_FRAME`(未定義的幀型別照舊整幀略過)。本端亦同:**交握完成前不送出 `HELO` 以外的幀**;對端的 `HELO`
   之後搶先抵達的幀(與 `HELO` 同一批送來者),等本端交握完成才依序處理 —— 本端的 `HELO` 因此一定在
   任何回應之前上線
2. **註冊**:服務以 `REGP` 註冊端點,之後可隨時 `REGP` / `UNRG`。核心為每個遠端端點建立一個代理端點掛進
   `EndpointsHub`(§5),完整 id = **`transport:<serviceId>/<endpointId>`**
3. **心跳**:每 `heartbeatMs`(預設 10,000)送 `PING`,對端回 `PONG`。連續 `3 × heartbeatMs` 未收到任何幀
   即視為斷線
4. **請求配對**:`DLVR` 等 `ACKN`、`PING` 等 `PONG`、`QURY` 等 `QRES`、`GATE` 等 `GDEC`,以 `correlationId`
   配對,回應可亂序。單一連線同時在途的請求至多 256 筆(額度滿了即拒絕新請求 = 背壓)
5. **斷線**:代理端點立即自 hub 摘除;在途的 `DLVR` 以 `TIMEOUT` 結案;重連成功後重新交握,由服務重新註冊
6. **關閉**:送出 `SHUT` 後停止寫入並關閉(交握未完成的連線直接收線,不送 `SHUT` —— 線上還沒有 `HELO`)
7. **半關閉**:對端先關閉它的寫入側(可讀側結束)時,本端先讓同一批輸入所觸發的回應寫出,再結束連線 ——
   「最後一批幀與 EOF 同時抵達」時,最後的回應不會被關門吃掉。實作因此須讓本端的寫入側在收到 FIN 之後
   仍然可寫(TCP socket 設 `allowHalfOpen`;stdio 的管道本身就是兩條獨立的單向管道)

### 8.5 語義

- **端點身分與遞迴防護**:`APND` 寫回的 entry 以 `transport:<serviceId>/<endpointId>` 為 `authorEndpoint`(§5)——
  服務自己寫回的 entry 不會再派回給它
- **遠端平台**:`REGP` 帶 `direct: true` 與 `platform` 的端點比照平台端點 —— 只認領 `origin.platform` 相符的 entry、
  略過人類訊息;直接回覆以 `DLVR{ topicId: null }` 送出
- **入向 `INGT`**:該平台使用者的訊息,走完整管線(閘門 → 歸檔 → 統計)。`TMSG` 的 `id` 即冪等鍵:重送不重複歸檔。
  `author` 省略時,以 entry 的 `authorId` 同時作為 `id` 與 `tag`
- **寫回 `APND`**:遠端端點對既有話題追加 entry,`authorEndpoint` 記為該代理端點。核心端以每端點 4096 筆的
  LRU 依 entry `id` 去重(重連後重送不重複寫入)。同一則 `DLVR` 的多則回覆,建議**逐則一幀 `APND`**
  (依 `DLVR` 內的順序)、`ACKN` 最後送出:與併成一幀語義等價(核心端逐則去重),但跨語言的實作最容易對齊。2026-12-16 起核心端的寫入本身也依 `id` 冪等(`ctx.appendTopicEntry` 遇到頻道裡已有的 `id` 就略過),LRU 之外多一道保險
- **直接回覆 `RPLY`**:不進話題,只送到認領該平台的端點(§5)
- **送達語意 at-most-once**:`DLVR` 等待 `ACKN`。逾時(`ackTimeoutMs`,預設 30 秒)、對端回報 `error`、
  連線中斷 → 該次派發以失敗結案並觸發 `onError`。核心**不重播** `DLVR` —— 重播可能讓非冪等的服務重複執行
  (計費的模型呼叫、`purge` 這類活動)。對端以 at-least-once 送出的 `INGT` / `APND` 則靠上述冪等鍵去重
- **查詢 `QURY`**:

  | `op` | 請求欄位 | 成功的 `QRES` |
  |---|---|---|
  | `listTopics` | `channelId` | `{ correlationId, topics: [{ topicId, depth, parentId, archived, msgCount, participants, lastActiveAt }] }` |
  | `getTopicContext` | `channelId`、`topicId`、`limit?` | `{ correlationId, entries: [entry…] }` |
  | `serializeTopic` | `channelId`、`topicId` | `{ correlationId }` + `TOPC` × 1(§6 的 `serializeTopic` 位元組) |

  失敗時 `{ correlationId, error }`,且不帶 `TOPC`
- **閘門 `GATE` / `GDEC`(本輪僅格式)**:`GATE` 是歸檔前的詢問(`replay: true` = 冷啟動重播的歷史訊息),
  `GDEC` 是裁決(`claimed` = 是否認領,`hit` 為外掛資料),語義與行程內的 `GateRegistry` 一致
  ([architecture.md](architecture.md) §3.7)。核心端的代理行為待後續設計:冷啟動重播會對每則歷史各問遠端一次,
  期限與信任需要單獨規劃

### 8.6 信任邊界

- **stdio 子進程**由核心端拉起(不經 shell),視為受信任,`HELO` 可省略 `token`
- **網路傳輸(socket / HTTP)**必須設定共用密鑰:`HELO` 帶 `token`,核心端以常數時間比較;
  不符 → `SHUT{ reason: 'UNAUTHORIZED' }` 後斷線。未設定密鑰時網路傳輸拒絕啟動並說明原因
- **乾跑**(`UP70_DRY_RUN=1`)下傳輸層完全不啟動:唯讀守衛看不到子進程與原生 socket 內的對外行為

### 8.7 固定的 wire 範例

以下位元組(十六進位;版次 2)由 `test/transport-protocol.test.js` 與 `test/transport-workers.test.js` 凍結;
其他語言的實作對這幾串位元組做逐位元組比對。

`PING`(45 位元組):`[00 00 00 2d][PING][00 00 00 18][FIXD]u64 seq=1、u64 sentAt[00 00 00 0d][CHKS]`

```
0000002d50494e47000000184649584400000000000000010000018bcfe568000000000d43484b530174441612
```

`DLVR`(92 位元組):直接回覆(`topicId: null`)+ 一則人類訊息

```
0000005c 444c5652                                      幀:92 位元組,DLVR
  00000019 46495844                                    FIXD:25 位元組
  0003632d31 00046563686f 0003636831 00                correlationId "c-1"、endpointId "echo"、
                                                       channelId "ch1"、topicId = null(有無旗標 0)
  0000002e 544d5347                                    TMSG:46 位元組(版次 2 的 entry)
    00000018 544d4448                                  TMDH:24 位元組(去內容)
    0000018bcfe568 00 0005 616c696365                  時間戳 1700000000000、role 0(user)、speaker 長度 5、alice
    0000000e 54455854                                  TEXT:e4bda0e5a5bd(「你好」)
  0000000d 43484b53                                    CHKS:演算法 1、CRC-32(涵蓋幀內 CHKS 之前的全部位元組)
```

完整的位元組串:

```
0000005c444c565200000019464958440003632d3100046563686f0003636831000000002e544d534700000018544d44480000018bcfe56800000005616c6963650000000e54455854e4bda0e5a5bd0000000d43484b53016d8eacf6
```
`APND`(190 位元組):echo worker 對上述 `DLVR` 的寫回(topicId = "t1";worker 的 entry 版面兩端逐位元組相同)

```
000000be41504e44000000174649584400046563686f00036368310002743100000092544d534700000017544d44480000018bcfe568010000046563686f00000014544558546563686f3a20e4bda0e5a5bd000000104d5349446563686f3a6d2d310000000b5245544f6d2d310000002d4f52474e7b22706c6174666f726d223a226d6f636b222c226368616e6e656c4964223a22636831227d00000017504d45547b22766961223a22737464696f227d0000000d43484b5301cdd60b62
```

## 相容性

- 這裡只列**資料形狀與 wire** 的規則。插件 API、`createKernel` 的選項、設定表、`kernel.status()` 等其他介面的相容規則,以及版本怎麼升、變更時要做什麼,見 [versioning.md](versioning.md)
- 主版本(ANCP 1.x)內:新增容器型別、新增 entry 選填欄位 = 向下相容
- 破壞既有欄位語義 = 主版本升級
- 未知的 4CC 一律**略過不報錯**(前向相容)
- 落盤檔的檔尾總和檢查(`CHKS`,見 §2)是新增的最上層 box:不認得它的讀取端依上一條照常載入;
  新的讀取端遇到沒有它的舊檔,標為「未驗證」、照常載入,下一次落盤補上。
  新的演算法以新的 `alg` 代號表達 —— 讀取端不認得的代號視同損壞(原檔保留),所以換演算法時讀取端要一起換
- 控制幀(§8):新增幀型別、新增 JSON 鍵、新增子箱型別 = 向下相容;
  為既有幀型別**新增資料箱**請改開新的幀型別(已知型別的資料箱有語義,出現在未定義它的幀裡即拒)
