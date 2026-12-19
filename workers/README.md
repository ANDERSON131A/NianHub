# workers/ — ANCP 參考 worker(Node 與 Python)

這兩支程式是「任何語言如何成為 up70 一等端點」的參考實作,示範而**非**部署成品:
進版控、不自動載入、不進 bundle。兩支行為完全一致 —— 在相同的輸入位元組下,
兩者送出的 `REGP` / `APND` / `ACKN` / `QRES` 逐位元組相同(`PONG` 只差 `sentAt`、
`HELO` 只差 `instanceId`),由 `test/transport-workers.test.js` 凍結驗證。

| 檔案 | 實作方式 |
|---|---|
| `echo.mjs` | `import { AncpSession, FRAME, AERR } from '../src/core/transport/index.js'` —— 與核心端共用同一個連線階段(開發期的參考實作;stdio 以自訂 Duplex 接起,背壓契約同 `plugins.d/transport/contract.js`) |
| `echo.py`  | 只用 Python 標準庫(`sys` / `struct` / `json` / `os` / `time`),自行實作 §1 表頭與 §2 / §3 的 TMSG —— 這一份就是「只靠 `docs/ancp.md` 也能接入」的證據 |

## 怎麼跑

```bash
# stdio 模式:從 stdin / stdout 讀寫 ANCP 幀(核心端以子進程拉起)
node workers/echo.mjs
python -I workers/echo.py

# listen 模式(僅 echo.mjs):監聽並服務第一條 TCP 連線;port 0 時把實際埠
# 以一行「LISTENING <port>」印到 stderr
node workers/echo.mjs --listen tcp://127.0.0.1:0

# 交握帶共用密鑰(§8.6;stdio 依規格視為受信任,可省略)
node workers/echo.mjs --token <t>
python -I workers/echo.py --token <t>
```

環境變數 `UP70_WORKER_TOKEN`:兩支都認;`--token` 旗標優先於環境變數。
Python 版不支援 `--listen`(stdio 為主用形態)。

## 接到內核

內核端由第一方傳輸插件(`plugins.d/transport.mjs`)負責拉起、交握與監督,設定來自環境變數:

```bash
# stdio:核心端以子進程拉起 worker(受信任,不必設 token)。
# 訊息歸檔進話題後派發給遠端端點,它的回覆出現在終端機上
UP70_TRANSPORT_WORKERS="echo=node workers/echo.mjs" node index.js
UP70_TRANSPORT_WORKERS="echo=python -I workers/echo.py" node index.js

# TCP:worker 先監聽,核心端撥過去。網路傳輸必須設共用密鑰,兩端必須相符
node workers/echo.mjs --listen tcp://127.0.0.1:7000 --token my-secret &
UP70_TRANSPORT_CONNECT=tcp://127.0.0.1:7000 UP70_TRANSPORT_TOKEN=my-secret node index.js
```

兩支都宣告 `echo` 這個服務,一次接一支:同時接上時,第二支以 `端點 id 重複` 被拒(已實測)。
部署這一側 —— 註冊完成的判準、查詢範圍、斷線後的結果與對帳、排障表,以及可重跑的隔離演練
`node tools/transport-drill.mjs` —— 見[部署手冊 §8](../docs/deployment.md);演練斷線用的範例 worker 在
`examples/workers/flaky.mjs`。Node 版 `echo.mjs` 直接 import 核心的原始檔(連同它們 import 的,實際用到 `src/core/` 的 16 個檔),
**只在原始碼部署上跑得動**;Python 版 `echo.py` 不依賴任何東西。

拉起子進程、交握、註冊端點都需要時間:訊息要等遠端端點註冊完成才會派發給它
(`UP70_LOG_LEVEL=debug` 看得到 `已註冊遠端端點`)。worker 崩潰時連線監督者退避重連、端點重新註冊;
斷線期間的派發以失敗結案、不重播。`sh test.sh` 的最後一段就是這四種情境(stdio Node、stdio Python、
TCP、崩潰重啟)的端到端測試。其餘設定(監聽模式、HTTP 橋、心跳與重連參數)見 `.env.example`。

行為規則:**stdout 上只有幀**;診斷一律走 stderr。離開碼:0 = 正常(SHUT / EOF)、
1 = 協議錯誤(以 `SHUT{reason:'BAD_FRAME'}` 或 `INTERNAL` 告知對端)、2 = 用法錯誤。

## 啟動與交握(§8.4)

1. 等核心端先送 `HELO`(服務端不先發話);主版本非 1 → 回 `SHUT{reason:'INCOMPAT'}` 後離開。
2. 回自己的 `HELO`:`{ role: 'service', serviceId: 'echo', ancp: '1.x', instanceId: 'echo-<pid>', heartbeatMs: 0, token? }`
3. 隨即註冊:`REGP { endpointId: 'echo', kind: 'echo', activities: false }`

## 行為表(每種幀怎麼回應)

| 收到 | 回應 |
|---|---|
| `DLVR`(topicId 非 null) | 對每一則**人類訊息**(`authorEndpoint` 沒有值、且不是活動事件)先送 `APND { endpointId: 'echo', channelId, topicId }` 寫回一則 entry,最後回 `ACKN { correlationId }` |
| `DLVR`(topicId 為 null,直接回覆) | 只回 `ACKN { correlationId }`,不寫回 |
| `PING` | `PONG { seq: <相同>, sentAt: <當前時間> }` |
| `QURY` | `QRES { correlationId, error: { code: 'INTERNAL', message: 'echo worker 不提供查詢' } }` |
| `GATE` | `GDEC { correlationId, claimed: false }`(不認領;fail-open,與核心端 session 的預設一致) |
| `SHUT` | 優雅結束(exit 0) |
| 輸入串流結束(EOF) | 優雅結束(exit 0) |
| 其餘(`REGP` / `UNRG` / `INGT` / `APND` / `RPLY` / `PONG` / `QRES` / `GDEC` / 重複的 `HELO` / 未定義的 4CC) | 略過,連線不受影響(§8.1 的向下相容規則) |
| 壞幀(結構或欄位不合格) | `SHUT{reason:'BAD_FRAME'}` 後離開(exit 1) |

寫回的 echo entry 完全確定(測試跨語言逐位元組比對):

| 欄位 | 值 |
|---|---|
| `id` | `echo:<原 entry.id>`;原 id 為 null 時 `echo:anonymous` |
| `authorId` | `echo` |
| `content` | `echo: <原 content>` |
| `timestamp` | 原 entry 的 timestamp + 1 |
| `replyToId` | 原 entry 的 id(沒有則 null,TMDT 省略) |
| `origin` | 原 entry 的 origin(沒有則 TMDT 省略) |
| `meta` | `{ via: 'stdio' }`(listen 模式為 `{ via: 'tcp' }`) |

`authorEndpoint` 不帶 —— 核心端記錄 `transport:<serviceId>/<endpointId>` 為其值
(§8.5 的遞迴防護),因此寫回 entry 的 roleCode 為 0(user)。

## echo.py 對應的規格章節

| 實作內容 | 依據 |
|---|---|
| box 表頭 `[4B size BE][4B type][con]`、size = 1 的 64-bit extended、防禦規則 | §1 |
| `TMSG` = `TMDH` + 選填 `TMDT`;`TMDH` 的 `[8B timestamp][1B roleCode][2B speakerLen]…`;roleCode 0/1/2 與寫入規則 | §2 |
| entry 的欄位形狀、人類訊息的判別(`authorEndpoint` / `kind`) | §3 |
| JSON leaf 的緊湊序列化(與 `JSON.stringify` 同形:無空白、非 ASCII 原樣 UTF-8)與 64 KiB 上限 | §8.1 |
| 幀型別、JSON leaf 與資料箱的佈局 | §8.2 |
| `INTERNAL` 錯誤碼 | §8.3 |
| 交握順序(發起方先送 HELO)、註冊、關閉(SHUT 後停止寫入並關閉) | §8.4 |
| 寫回 entry 不帶 `authorEndpoint` 的理由(核心端記 `transport:<serviceId>/<endpointId>`) | §8.5 |
| stdio 子進程受信任、token 可省略 | §8.6 |
| 編解碼以兩組固定 byte(`PING` 48 位元組、`DLVR` 197 位元組)驗證過逐位元組相同 | §8.7 |

`TMDT` 的鍵序固定為 `origin`、`replyToId`、`authorEndpoint`、`id`,再接 `meta`
(有值才放;`replyToId` 為 null 時省略),與 Node 端 `ContextBoxFile.entryBox` 一致 ——
鍵序不同就換來不同的位元組,`APND` 幀便無法逐位元組相同。

## 如何用其他語言寫自己的 worker(最小步驟)

1. **讀 §1**:box = `[4B size BE][4B 4CC][con]`;size 含表頭;size32 = 1 時下一個 8B 是
   真實長度;連續串流拒絕 size = 0;size < 表頭、子箱越界、4CC 非可列印 ASCII 一律拒絕。
2. **讀 §8.1–8.2**:控制幀 = 幀型別 box,內容 = 一個 `JSON` leaf + 零或多個資料箱;
   認得 `HELO` / `DLVR` / `ACKN` / `APND` / `PING` / `PONG` / `QURY` / `QRES` / `SHUT` 即可開工,
   其餘型別整幀略過。
3. **讀 §2 / §3**:以 `TMDH` + `TMDT` 編解 TMSG;`TMDT` 鍵序照上面的固定順序。
   用 §8.7 的兩組固定 byte 對自己的編解碼做逐位元組驗證(`test/transport-protocol.test.js`
   有同樣的登記值可對照)。
4. **照 `workers/echo.py` 的骨架**:`read_frame()` → 交握(等 HELO、回 HELO)→ `REGP` →
   逐幀依「行為表」回應;stderr 之外不要寫任何東西到 stdout。
5. **跑 `test/transport-workers.test.js` 的跨語言一致性測試**:把你的 worker 加進
   `collectFrames` 的比對名單 —— 相同輸入位元組下,你的 `REGP` / `APND` / `ACKN` / `QRES`
   必須與兩支參考實作逐位元組相同。
6. **核心端怎麼驅動你**:以子進程(stdio,`spawn(command, args, { shell: false })`)或
   TCP(`--listen` 形態的服務)接上 `AncpSession`;心跳可為 0(`heartbeatMs: 0`),
   `DLVR` 以 `ACKN` 回執(at-most-once:逾時不重播,你的服務最好是冪等的)。

## 測試

```bash
timeout 300 node --test test/transport-workers.test.js
```

涵蓋:兩支的基本流程、跨語言一致性(相同輸入位元組 + APND 逐位元組凍結)、
冪等與多則(機器人 / 活動事件不寫回)、`SHUT` 後 exit 0、`--token` 進 HELO、
以及 `--listen` 的 TCP 迴圈往返。找不到 `python` 時,Python 相關測試以 SKIP 標記。

## 最小步驟(自己寫一支)

1. 交握(§8.4):等核心端的 HELO → 回 HELO(宣告 role: service、layout: 2)
2. 註冊:REGP { endpointId, kind, activities }(端點 id 全局唯一)
3. 派發:DLVR → 處理 → APND(寫回)+ ACKN(回執)
4. 心跳:PING → PONG(自動);SHUT → 優雅結束(exit 0)
5. 重連:IMPX 自報游標 → 核心分批回補其後的資訊活動(尾批 backfill: true)

最小的骨架看 `examples/workers/echo-min.mjs`(Node)與 `echo-min.py`(純標準庫 Python);
完整的參考實作(含冪等、回寫、直接回覆、查詢)是上面的兩支 echo。
