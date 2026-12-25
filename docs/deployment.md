# 部署手冊

> 給要把「一念之間(up70)」跑在自己環境裡的部署者:只靠版控內的文件,從第一次啟動、長期運行、備份還原與版本回退(§7),到接上跨進程的 worker(§8),以及判讀健康狀態與故障復原(§9)。
> 每一個步驟都附上**應該看到的結果**;哪些環境實跑過、哪些只是宣告,§1 分開記 —— 沒實測的,這裡不會寫成可用。

## 1. 支援範圍

### 1.1 已實測與宣告可用

| 項目 | 狀態 | 依據與限制 |
|---|---|---|
| Node.js 26.13.0 | **已實測** | §2 的全部步驟在這個版本上跑過 |
| Node.js 24.22.0(Windows) | **已實測,只限回歸門檻** | 單元套件、`node tools/gen-docs.mjs --check`、`node tools/types-check.mjs`、兩份變異檢查與 `sh test.sh` 在 Git Bash 裡跑過(2026-12-25,`node tools/loop-gate.mjs --tier release`);§2 的部署步驟、`sh build.sh` 與 `sh dryrun.sh` 沒有在這個版本上實跑。這個版本把 `node --test <目錄>` 的目錄引數當成檔案去執行,所以指令稿一律由 shell 展開測試檔 |
| Node.js 20 以上 | 宣告可用 | [package.json](../package.json) 的 `engines.node` 是 `>=20.0.0`。靜態掃描(以關鍵字比對,不是執行期的驗證)沒有發現 Node.js 20 之後才加入的 API;執行期只 import Node.js 的內建模組,沒有任何外部套件。20 到 26 之間只實跑過 24.22.0 的回歸門檻(見上) |
| Windows(NT 10.0.26200) | **已實測** | 純 Node.js 的入口、`sh` 腳本、打包形式、無頭宿主(§3)與備份、還原、回退的演練(§7)都在 Git Bash 裡跑過;無頭宿主在這裡是以 IPC 停機測的 —— **停止訊號(SIGTERM / SIGINT)的路徑沒有在 Windows 上測過**(有測試,只在 POSIX 上執行)。`cmd.exe` 與 PowerShell 的互動操作沒有實測 |
| Linux 主機 | 宣告可用,**未實測** | 同樣沒有外部套件。核心(`src/`)沒有平台分支;與平台有關的只有工具程式裡檔案網址的大小寫比較(Windows 的磁碟機代號不分大小寫)與第一方傳輸插件的具名管道路徑。腳本是 bash。**這份手冊的步驟還沒有在任何 Linux 環境實跑過**,§3.5 的服務管理器單元也是**未實測**的範例 |
| 容器 | 宣告可用,**未實測** | 同 Linux 主機。容器的範例在 §3.6,**未實測** |
| macOS | 未實測,也沒有宣告 | 沒有與 macOS 有關的程式碼,但從沒在上面跑過 |
| Python 3.12.10 | **已實測** | 只用在下述「Python 什麼時候需要」的兩處;參考 worker 只用標準庫。別的 3.x 版本沒有實跑過 |

### 1.2 哪些命令需要什麼

| 命令 | Bash | 連網 | Python |
|---|---|---|---|
| `node index.js`、`node examples/headless/host.mjs`(無頭宿主)與 `node examples/headless/say.mjs`(它的用戶端)、`node examples/headless/supervise.mjs`(它的監督程式)、`node tools/sitl/*.mjs`(終端機體驗台、網頁儀表板、跑情境)、`node tools/check-settings.mjs`、`node tools/verify-cbox.mjs`、`node tools/replay.mjs`、`node tools/gen-docs.mjs` | 不需要 | 不需要 | 不需要 |
| `sh play.sh`(含 `web`、`run`、`test`、`list`) | 需要 | 不需要 | 不需要 |
| `sh startservice.sh` | 需要 | **乾淨簽出的第一次需要**(見下方第一點) | 不需要 |
| `sh doctor.sh`、`sh backup-data.sh`、`sh clean-cache.sh` | 需要(腳本裡另用到 `git`、`ls`、`cp` 等一般工具) | 不需要 | 不需要 |
| `node tools/backup-drill.mjs`(備份、還原與回退的隔離演練,§7.6) | 需要(它會執行 `sh backup-data.sh`) | 不需要 | 不需要 |
| `node tools/transport-drill.mjs`(跨進程端點的隔離演練,§8.6) | 不需要 | 不需要(只用本機迴圈) | 選擇:Python 那一幕沒有就略過 |
| `node tools/health-drill.mjs`(健康狀態的隔離演練,§9.5) | 不需要 | 不需要(不起子進程、不開連線) | 不需要 |
| 接上 worker:`workers/echo.mjs`、`workers/echo.py`(§8) | 不需要 | 不需要(跨機器時才連外) | Python 版需要 |
| `sh test.sh`、`sh build.sh`、`sh dryrun.sh` | 需要 | `sh build.sh` **一定需要** | `sh test.sh` 沒有也可以 |

- **乾淨簽出沒有 `node_modules/`。**內核運行用不到它(`dependencies` 是空的);`npm install` 裝的是 `package.json` 的開發期依賴 —— 只有打包工具 ncc,`sh build.sh`(產出 `dist/index.js` 與 `dist/headless/index.mjs`)才需要。所以 `sh startservice.sh` 在乾淨簽出上第一次會先連網執行 `npm install`,**離線試用、或不想裝任何東西,直接 `node index.js`**;`sh build.sh` 則一定要先裝。
- **沒有 Bash 時的等價命令**(在 Windows 上跑 `sh` 腳本,需要 Git Bash 之類的環境):

| 需要 Bash 的命令 | 等價的純 Node.js 命令 |
|---|---|
| `sh startservice.sh` | `node index.js` |
| `sh play.sh` | `node tools/sitl/front-terminal.mjs` |
| `sh play.sh web` | `node tools/sitl/front-web.mjs` |
| `sh play.sh run --all --check` | `node tools/sitl/run.mjs --all --check` |
| `sh play.sh test` | `node --test test/sitl.test.js test/sitl-scenarios.test.js test/sitl-data.test.js test/sitl-terminal.test.js test/sitl-web.test.js` |
| `sh doctor.sh` 的設定檢查 | `node tools/check-settings.mjs` |
| `sh doctor.sh --verify` 的容器檔驗證 | `node tools/verify-cbox.mjs <資料目錄>` |
| `sh test.sh`、`sh build.sh`、`sh dryrun.sh`、`sh backup-data.sh`、`sh clean-cache.sh` | 沒有等價的單一命令(`sh test.sh` 的第一段是 `node --test test/*.test.js`) |

- **Python 什麼時候需要。**只有兩處:執行 Python 版的參考 worker(`workers/echo.py`,接到傳輸層的跨語言範例,見 [workers/README.md](../workers/README.md));以及測試裡的 Python 項目 —— `sh test.sh` 的「stdio Python worker」一段,與 `test/transport-workers.test.js` 的 4 項。找不到名稱是 `python` 的指令時,這些項目自動標成 SKIP,其餘照常;只裝了 `python3` 而沒有 `python` 的系統,看到 SKIP 就是這個緣故。

### 1.3 一律從 repo 根目錄啟動

`.env`、資料目錄與兩個插件目錄的預設位置都相對於**行程的工作目錄**(`.env` 與資料目錄的預設分別是工作目錄下的 `.env`、`tempjson/`;插件目錄的預設見 [README 的設定表](../README.md#設定))。
在別的目錄裡以路徑啟動 `node 〈某處〉/index.js`,後果是(已實測):`.env` 與 `tempjson/` 被建立在當時的目錄,而且找不到 `plugins.d/` —— 日誌是 `已載入 0 個插件:(無 — 純結構化模式)`,`!ping` 沒有回應。
背景服務怎麼固定工作目錄、怎麼給絕對路徑,見 §3.2。

## 2. 最短體驗(乾淨簽出)

前提:Node.js 20 以上;從 repo 根目錄執行;不需要 `.env`、不需要插件、不需要連網。
下面每一個「應該看到」都是實跑的照錄 —— 只有時間戳與毫秒數每次不同。

### 第 1 步:確認這一份原始碼是完好的

```cmd
node tools/sitl/run.mjs --all --check
```

七個情境各跑一遍,並與基線(`tools/sitl/baselines/`,行為的指紋)比對。成功的證據是最後三行,結束碼 0:

```
情境 7 個:7 個通過
基線:7 個相同
全部通過 ✓
```

結束碼 1 = 有期望不符,或與基線不同(這一份原始碼的行為和留下基線時不一樣,先別部署);2 = 用法錯誤。
查結束碼:Git Bash、Linux 與 macOS 的 shell 是 `echo $?`,PowerShell 是 `$LASTEXITCODE`,`cmd.exe` 是 `echo %ERRORLEVEL%`。
這一步不會在 repo 目錄裡寫入任何東西。

### 第 2 步:開網頁,看兩則訊息怎麼落進同一個話題

```cmd
node tools/sitl/front-web.mjs
```

應該看到:

```
〔軟體在環模擬台〕網頁儀表板 → http://127.0.0.1:7789
  已載入:agent、commands、transport(只載第一方目錄)· 不載 .env · 模型是模擬的 · 只綁本機 · Ctrl+C 關機
```

1. 瀏覽器開 `http://127.0.0.1:7789`(服務只綁本機,別的機器連不進來)。頁面三欄:左邊對話、中間判定與話題森林、右邊管線日誌與統計。
2. 在左下角的輸入框打 `想在陽台種薄荷`,按 Enter。以預設的身分 `owner` 在 `#general` 說話;中欄出現 **新話題誕生 → t1 · #general**,話題容器森林裡多出 `t1`,裡面 1 則。
3. 再打 `薄荷需要多少陽光`,按 Enter。中欄出現 **歸屬話題 → t1 · #general**(憑詞彙「薄荷」的覆蓋率,判定歷史裡看得到 `t1 14%`);`t1` 變成 2 則,帶標籤「薄荷」。兩則相關的訊息就在同一個話題裡。
4. 按中欄的「重放」分頁,再按「重放一次」。應該看到 **重放了 2 則訊息、0 則活動、0 則回覆**,以及 **#general 與即時相同** —— 同一份輸入在目前的參數下重新分群,結果與線上一樣;下方的「話題容器森林(重放)」也是 `t1` 的 2 則。
5. 回到終端機按 Ctrl+C 關閉。

這一步同樣不會在 repo 目錄裡寫入任何東西:體驗台不讀 `.env`、只載第一方插件目錄、資料放在系統暫存目錄的 `up70-sitl-*`,正常關閉時自己刪掉。

### 第 3 步:終端機,收對話並落盤

```cmd
node index.js
```

第一次啟動會在工作目錄建立 `.env` 範本(全部是註解,每一項都有預設值)。畫面上依序是:

```
[mock-cli] 機器人已上線,準備接收消息!
啟動時間: 11 毫秒
[mock-cli] 開始輸入訊息 | 格式: #頻道 使用者:內容 | >>內容 回覆上一則 | @名字 指定對象 | /join #頻道 切頻道 | /pin 釘選最後一則 | /quit 離開
[mock-cli] 內建使用者: user(一般) admin(ADMINISTRATOR) 其他名字視為一般使用者
```

然後照著打。沒寫「`#頻道 使用者:`」開頭的一行,是以內建的使用者 `user` 在 `#general` 說:

| 你打的 | 畫面上的 |
|---|---|
| `!ping` | `[general] ancraftbot: 🏓 Pong!` |
| `想在陽台種薄荷` | **沒有新的一行** —— 對話一律靜默歸檔 |
| `薄荷需要多少陽光` | 同上 |
| `/quit` | `[mock-cli] 連線關閉,等管線收尾後結束…`,然後回到提示符(結束碼 0) |

核心的診斷不走畫面,寫到 stderr(每行開頭是時間戳與等級,這裡省略)。第一次啟動是這 9 行:

```
[INFO] [env] 首次啟動:已建立 .env 範本,內核以預設值運行;需要自訂時開啟 .env 填寫
[INFO] [kernel] [PluginLoader] 已載入 agent(ancp 1.0,0 個端點)
[INFO] [kernel] [commands] 已註冊閘門 commands:gate
[INFO] [kernel] [PluginLoader] 已載入 commands(ancp 1.0,0 個端點,1 個閘門)
[INFO] [kernel] [transport] 未設定傳輸(UP70_TRANSPORT_WORKERS / CONNECT / LISTEN / HTTP):傳輸層待命
[INFO] [kernel] [PluginLoader] 已載入 transport(ancp 1.0,0 個端點)
[INFO] [kernel] 已載入 3 個插件:agent, commands, transport
[INFO] [kernel:gateway:demuxer] 頻道 general 冷啟動:歷史重建 0 則 → 0 個話題
[INFO] [kernel] 收到 /quit,關閉中…
```

`已載入 3 個插件:agent, commands, transport` 是「指令可用」的證據;「冷啟動」那一行在第一則訊息進入一個還沒有容器檔的頻道時出現。

結束後,工作目錄多出 `.env` 與資料目錄:

```
tempjson/
  general.cbox          #general 的話題容器 —— 生產資料
  userlist.json         使用者統計
```

確認容器檔讀得回來(結束碼 0):

```cmd
node tools/verify-cbox.mjs tempjson
```

```
  ✓ general.cbox: 完好(1 個話題)
  小結:1 個檔案 —— 完好 1、未驗證 0、有損壞 0、讀不到 0
```

再啟動一次,stderr 是上面那 9 行扣掉第一行(「首次啟動」)與倒數第二行(「冷啟動」):沒有冷啟動,表示頻道直接從容器檔載入 —— 這就是「重啟後讀回」在終端機上看得到的樣子。要確定內容在,用上面的 `verify-cbox.mjs`。

## 3. 安裝、啟動與停止

這一章回答三件事:帶哪些檔案(§3.1)、從哪裡啟動(§3.2)、前景與背景各怎麼啟動與停止(§3.3、§3.4)。
§3.1–§3.4 的每一個「應該看到」都在 Windows 上實跑過(停止訊號那一條例外,見 §3.4)。
§3.5(服務管理器)與 §3.6(容器)是 Linux 的範例,**撰寫時沒有可用的環境,尚未實測**(§1.1)。

### 3.1 兩種部署清單

兩種發布形式的差別只在入口檔。**插件都不在打包檔裡**:`plugins.d/` 是執行期載入的,兩種形式都要一併帶上,含 `transport/` 子目錄。

| | 原始碼形式 | 打包形式 |
|---|---|---|
| 怎麼來 | 乾淨簽出,或版控的封存檔 | `sh build.sh` 的產出(需要 Bash,並先連網 `npm install` 裝打包工具 —— §1.2) |
| 必帶 | `index.js`、`package.json`、`src/`、`plugins.d/` | `dist/` **整個目錄**(`index.js`、`package.json`、`kernel/index.js`、`types/`、`headless/index.mjs`)、`plugins.d/`、`examples/headless/say.mjs`(列通道的用戶端,§3.4) |
| 終端機入口 | `node index.js` | `node dist/index.js` |
| 無頭宿主(§3.4) | `node examples/headless/host.mjs` | `node dist/headless/index.mjs` |
| 以套件名稱嵌入(README「無頭內核」) | 入口 `src/public.js`;型別在 `types/` | 入口 `dist/kernel/index.js`(`dist/package.json` 的 `main` / `exports` 指向它);型別在 `dist/types/` |
| 維運工具(設定檢查、容器檔驗證、重放) | `tools/` 直接可用 | `tools/` 下的工具都以相對路徑引用 `src/`:**把 `src/` 與 `tools/` 一起帶上**(兩者合計不到 1 MB);少了 `src/`,工具以 `ERR_MODULE_NOT_FOUND` 結束(結束碼 1) |

- **`package.json`**:原始碼形式的 `.js` 靠它的 `"type": "module"` 才是 ESM。Node.js 22.7 之後會自動偵測 ESM 語法,少了它也跑得起來(26.13.0 已實測);宣告支援的是 20 以上,所以照帶。它同時宣告套件的入口(`main` / `exports` 指向 `src/public.js`)。打包形式的 `dist/package.json` 由 `sh build.sh` 產生,作用相同(入口指向 `kernel/index.js`)。
- **選帶**:`types/`(公開介面的型別宣告:以套件名稱嵌入、而且宿主是 TypeScript 專案時才需要;打包形式已經在 `dist/types/`)、`workers/`(參考 worker)、`tools/sitl/`(體驗台)、`examples/deploy/`(§3.5、§3.6 的範例檔)、`*.sh`(需要 Bash)、`docs/`、`.env.example`。
- **開發才需要**:`test/`、`package-lock.json`、`node_modules/`。

### 3.2 固定工作目錄與絕對路徑

四樣東西的位置。預設都相對於**行程的工作目錄**(§1.3);長期運行請改成絕對路徑 —— 下表是這份手冊在 Linux 主機上用的例子:

| 東西 | 預設 | 範例裡的位置 |
|---|---|---|
| 工作目錄 | 你啟動時所在的目錄 | `/opt/up70`(程式放這裡) |
| `.env` | `<工作目錄>/.env`,第一次啟動自動建立範本 | `/opt/up70/.env` —— 只是範本;這個部署的設定不放這裡 |
| `UP70_DATA_DIR` | `./tempjson` | `/var/lib/up70` |
| `UP70_PLUGINS_D_DIR` | `./plugins.d` | `/opt/up70/plugins.d` |
| `UP70_PLUGINS_DIR` | `./plugins` | `/etc/up70/plugins` |

```
/opt/up70/                  程式與工作目錄:服務與手動操作都從這裡啟動
  .env                      第一次啟動自動建立的範本(全部是註解)
  plugins.d/                第一方插件      ← UP70_PLUGINS_D_DIR
/etc/up70/up70.env          這個部署的路徑設定(絕對路徑;服務與維運命令共用這一份)
/etc/up70/plugins/          使用者插件      ← UP70_PLUGINS_DIR
/var/lib/up70/              資料目錄        ← UP70_DATA_DIR:*.cbox、userlist.json(生產資料)
```

三條規則:

1. **一律從固定的工作目錄啟動。**相對路徑從它算起;第一次啟動要在那裡寫入 `.env` 範本,所以工作目錄要讓服務的使用者**寫得到**(寫不進去時,行程以 `讀取 .env 失敗(EACCES)` 結束,結束碼 1;程式目錄唯讀的部署,請先放好 `.env`)。服務管理器用 `WorkingDirectory=`,容器用 `WORKDIR`,手動操作先 `cd`。
2. **服務與維運命令共用同一組絕對路徑**,只寫一份:`/etc/up70/up70.env`(範例:[examples/deploy/up70.env](../examples/deploy/up70.env))。服務經 `EnvironmentFile=` 讀它;手動操作先載入同一份:

   ```bash
   set -a; . /etc/up70/up70.env; set +a
   ```

3. **外部環境變數優先於工作目錄的 `.env`。**服務管理器、容器的 `ENV`、shell 裡 `export` 的值,都蓋過 `.env`(已實測:`.env` 寫 `UP70_LOG_LEVEL=error`、外部給 `debug`,逐則追蹤照樣印出;反過來只靠 `.env` 也讀得到)。兩邊不一致時以外部為準 —— 所以設定只寫一處。

設定檢查、容器檔驗證與重放工具都讀 `UP70_DATA_DIR`:載入過 `up70.env` 之後不必再給參數(例如 `node tools/verify-cbox.mjs` 沒帶參數時,檢查的就是它)。

目錄不存在也啟動得了(已實測):資料目錄在第一次寫入時自動建立,連上層目錄也一併建立;`UP70_PLUGINS_DIR` 指到不存在的目錄,就當成沒有使用者插件。但以服務帳號執行時,自動建立的前提是它對上層目錄寫得到 —— 所以 §3.5 仍然先建好目錄、交給服務帳號。

### 3.3 前景操作:終端機入口

給人用的入口(§2 第 3 步就是它)。部署到固定目錄之後,一次完整的操作是:

1. **進到工作目錄、載入路徑設定、預檢。**預檢要**把設定檔的路徑當參數**給它:

   ```bash
   cd /opt/up70
   set -a; . /etc/up70/up70.env; set +a
   node tools/check-settings.mjs /etc/up70/up70.env
   ```

   應該看到 `✓ 核心設定 3 項合規`(路徑三項),結束碼 0。有問題時是 `✗ 核心設定 3 項合規、1 項不合規` 加上逐項的規則(不含值),結束碼 1;名稱沒有任何程式讀取時(多半是拼錯)多一行 `? UP70_… 沒有任何程式讀取這個鍵`。
   不帶參數時,它檢查的是工作目錄的 `.env` —— 第一次啟動之前那個檔案還不存在,它只回一行 `· 沒有 .env:全部使用預設值(首次啟動時會自動建立範本)`、結束碼 0,**不會檢查環境變數**。所以全新部署的預檢一定要給路徑。
2. **啟動:`node index.js`**(打包形式 `node dist/index.js`),然後看兩件事:
   - **載入清單**(stderr):`已載入 3 個插件:agent, commands, transport` —— 指令插件在;
   - **實際回應**:打 `!ping`,看到 `[general] ancraftbot: 🏓 Pong!`。

   兩個都要看:清單對、回應不對,或反過來,都表示部署不完整(§3.7)。
3. **收訊:聊兩句,`/quit` 離開。**一般訊息沒有回應(靜默歸檔)。
4. **驗證與讀回。**重啟之後再聊一句相關的,`/quit`,然後:

   ```bash
   node tools/verify-cbox.mjs            # ✓ general.cbox: 完好(1 個話題)
   node tools/replay.mjs general         # 檔案裡有什麼:只有統計,不印內容
   ```

   `replay.mjs` 應該看到 `entry        2 則;重放 2 則`、`話題         1 個(頂層 1、子話題 0);已歸檔 0`、`判定         new 1 · join 1`:兩則都在檔案裡,第二則歸入了第一則的話題。這就是「重啟後讀回」在畫面之外的證據 —— 重啟後的第二則能靠詞彙歸入,表示第一則的話題是從容器檔載入的;stderr 裡也**沒有**「冷啟動」那一行(§2 第 3 步)。

### 3.4 長期在背景運行:無頭宿主

終端機入口在標準輸入結束時關機(§4),服務管理器底下的標準輸入多半是關著的。所以背景運行用另一個入口 —— **無頭宿主**:[examples/headless/host.mjs](../examples/headless/host.mjs)(打包形式 `dist/headless/index.mjs`)。它做三件事:

- **掛一個能實際收資料的接入層**:「列通道」([line-server.mjs](../examples/headless/line-server.mjs))—— 本機迴圈上的 TCP(預設 `127.0.0.1:7788`),每一行就是終端機裡的一行,格式相同;送回平台的每一行廣播給當時連著的所有連線。對話內容**不寫 stdout**(背景服務的 stdout 多半進日誌);核心的診斷照常寫到 stderr。
- **不讀標準輸入**:關著、送 EOF,都不關機。
- **收到停止訊號才關機,而且等 `kernel.stop()` 走完才退出**:在途的訊息歸檔、落盤,插件卸載 —— 停機前最後一則一定在磁碟上。

啟動、收訊、停止(先在前景試一次;交給服務管理器見 §3.5):

```bash
cd /opt/up70
set -a; . /etc/up70/up70.env; set +a
node examples/headless/host.mjs --port 7788
```

就緒的判準是 stderr 的這一行(埠給 0 時由系統挑,這一行會印出實際的埠):

```
<時間戳> [INFO] [kernel] 列通道已就緒 | 位址: tcp://127.0.0.1:7788
```

另開一個終端機,用戶端 [say.mjs](../examples/headless/say.mjs) 把命令列上的每一行送進去、印出送回來的行:

```bash
node examples/headless/say.mjs '!ping'                       # → [general] ancraftbot: 🏓 Pong!
node examples/headless/say.mjs '想在陽台種薄荷'               # 沒有回覆:靜默歸檔
node examples/headless/say.mjs '#tech alice:想在陽台種薄荷'   # 指定頻道與身分
```

回到宿主那一個終端機按 **Ctrl+C**(SIGINT):日誌是 `<時間戳> [INFO] [kernel] 收到 SIGINT,關閉中…`,結束碼 0。之後用 §3.3 第 4 步的兩支工具驗證與讀回。
(停止訊號的路徑有測試,但只在 POSIX 上執行 —— **在 Windows 上沒有測到這一條**;Windows 上實測的是另一條停止的路,見本節最後。)

與終端機不同的三件事:`/quit` 只結束那一條連線(列通道上沒有「關掉服務」這個動作);`/join`、`/pin` 不支援;沒寫「`#頻道 使用者:`」開頭的一行,一律以 `user` 在 `#general` 說。

**信任邊界與終端機相同**:只綁 `127.0.0.1`、沒有驗證 —— 連得上這個埠的人,就能以任何使用者(含 admin)發言,同一台機器上的其他帳號也連得到。需要隔開時,由部署環境處理(例如容器的網路)。

**停止與退出的契約**(服務管理器據此設定重啟規則):

| 情況 | 宿主的行為 | 服務管理器該怎麼看 |
|---|---|---|
| 收到 SIGTERM 或 SIGINT | `收到 SIGTERM,關閉中…` → `kernel.stop()` 走完 → **結束碼 0** | 正常停止,不重啟 |
| 設定的值不合規、環境問題(含列通道的埠被占用)、啟動或關機失敗 | 日誌說明原因(`設定錯誤:…`、`啟動失敗(…)`)→ **結束碼 1** | 失敗:延遲幾秒後重啟 |
| 必要項逾時未就緒(給了 `--ready-timeout`,§9.2) | `必要項在 <N> 毫秒內沒有就緒 | 插件: … | 端點: …` → 走同一條關機流程 → **結束碼 1** | 失敗:重啟;一直重啟就是對端一直沒起來 —— 先看 §9.1 |
| 被 SIGKILL 強制終結(停止逾時之後) | 來不及收:還在防抖裡的最後幾則可能還沒落盤 | 失敗:重啟;重啟後以 `verify-cbox.mjs` 確認資料完好 |
| 參數錯誤 | 用法一行 → **結束碼 2** | 命令寫錯了,修好再啟動 |

另有一條給測試與監督程式用的路:以 node 的 IPC 頻道拉起宿主時,收到訊息 `stop`、或頻道斷開,同樣關機(日誌 `收到 ipc:stop,關閉中…`,結束碼 0)—— 走的是同一個 `kernel.stop()`。同一條頻道也接受訊息 `reload`:整批熱重載插件([plugins.md](plugins.md) §3;隨 repo 附了最小的監督程式 `examples/headless/supervise.mjs`),以及訊息 `status`:把狀態摘要以一行 JSON 印到 stderr。Windows 上的自動測試走的就是這一條,因為 Windows 的 `kill` 不經過 SIGTERM 的處理常式。

宿主另外有四個與健康狀態有關的選項 —— `--require-plugin`、`--require-endpoint`(哪些插件與端點是必要的)、`--ready-timeout`(逾時未就緒就以結束碼 1 結束)、`--status-file`(把狀態摘要寫成檔)。狀態摘要的欄位、故障判讀表與復原的步驟在 §9。

### 3.5 Linux 服務管理器(systemd)—— 未實測

範例檔:[examples/deploy/up70.service](../examples/deploy/up70.service)、[examples/deploy/up70.env](../examples/deploy/up70.env)。**撰寫時沒有可用的 Linux 環境,以下步驟尚未實跑**;實跑過之後,這一節會附上應該看到的結果。

單元裡與這份手冊對應的四件事:`WorkingDirectory=/opt/up70`(§3.2 規則 1)、`EnvironmentFile=/etc/up70/up70.env`(規則 2)、`ExecStart=… node examples/headless/host.mjs --port 7788`(§3.4)、`KillSignal=SIGTERM` 與 `TimeoutStopSec=30`(停止訊號)。退出策略是 `Restart=on-failure`:結束碼 0 不重啟,結束碼 1 或被訊號終結才重啟(§3.4 的表)。

```bash
sudo useradd --system --home-dir /var/lib/up70 --shell /usr/sbin/nologin up70
sudo mkdir -p /opt/up70 /etc/up70/plugins /var/lib/up70
# 程式(§3.1 原始碼形式的清單)放到 /opt/up70;examples/deploy/up70.env 複製到 /etc/up70/up70.env,視需要修改
sudo chown -R up70:up70 /opt/up70 /etc/up70/plugins /var/lib/up70
# 預檢:以服務帳號、同一組路徑、同一份設定檔(§3.3 第 1 步)
sudo -u up70 sh -c 'cd /opt/up70 && set -a && . /etc/up70/up70.env && set +a && node tools/check-settings.mjs /etc/up70/up70.env'
sudo cp /opt/up70/examples/deploy/up70.service /etc/systemd/system/up70.service
sudo systemctl daemon-reload
sudo systemctl enable --now up70
systemctl status up70
journalctl -u up70 -n 20 --no-pager          # 預期有「已載入 3 個插件:agent, commands, transport」與「列通道已就緒」
sudo -u up70 sh -c 'cd /opt/up70 && node examples/headless/say.mjs "!ping"'
sudo systemctl stop up70                     # 預期日誌:「收到 SIGTERM,關閉中…」
```

node 要在服務的 `PATH` 裡(`/usr/bin` 或 `/usr/local/bin`);以 nvm 之類裝在自家目錄的,把 `ExecStart` 改成 node 的絕對路徑。

三個範例檔在版控裡固定為 LF 換行(`.gitattributes`),git 簽出來就是 Linux 要的樣子。若是用別的方式搬過去(例如從 Windows 的視窗複製),放好之後以 `file examples/deploy/up70.service` 看一眼:說明裡出現 `CRLF` 就表示換行被改掉了,先轉回 LF 再安裝。

### 3.6 容器 —— 未實測

範例檔:[examples/deploy/Dockerfile](../examples/deploy/Dockerfile)(原始碼形式 + 無頭宿主,以實測過的 Node.js 26 為底)。**撰寫時沒有可用的容器環境,尚未實跑。**基底映像的標籤 `node:26-bookworm-slim` 已對照公開的映像清單,確認它存在(2026-12-14)。

- **建置內容**:在 repo 根目錄建置。Dockerfile 以明確的 `COPY` 挑檔案,`.env`、`plugins/`、`tempjson/` 不會進映像;保險起見在 repo 根目錄放一份 `.dockerignore`,至少列出 `.env`、`.env.*`、`plugins/`、`tempjson/`、`log/`、`backups/`、`node_modules/`、`.git/`。
- **固定工作目錄與絕對路徑**:`WORKDIR /app`;三個路徑設定以 `ENV` 給絕對路徑 —— `UP70_DATA_DIR=/var/lib/up70`、`UP70_PLUGINS_D_DIR=/app/plugins.d`、`UP70_PLUGINS_DIR=/etc/up70/plugins`。容器的 `ENV` 是外部環境變數,優先於 `/app/.env`(§3.2 規則 3)。
- **資料目錄的持久化**:`VOLUME /var/lib/up70`。執行時以具名磁碟區掛上(`-v up70-data:/var/lib/up70`)。資料寫在磁碟區裡,**容器刪掉重建,資料還在**;`docker volume rm up70-data` 才會刪。
- **沒有終端機,跑無頭宿主**(`CMD`)。`docker stop` 送 SIGTERM,10 秒後還沒退出才強制終結(預設值);宿主正常時在這之前就收完。
- **列通道只綁容器裡的 `127.0.0.1`**,不對外開埠;要跟它說話就 `docker exec` 進去。別的進程要接上來,走 ANCP 的傳輸層或插件。

```bash
docker build -t up70 -f examples/deploy/Dockerfile .
docker run -d --name up70 -v up70-data:/var/lib/up70 up70
docker exec up70 node examples/headless/say.mjs '!ping'
docker exec up70 node examples/headless/say.mjs '想在陽台種薄荷'
docker stop up70                                              # 正常停機
docker rm -f up70                                             # 刪掉容器
docker run -d --name up70 -v up70-data:/var/lib/up70 up70     # 重建
docker exec up70 node tools/replay.mjs general                # 預期:entry 1 則、話題 1 個
docker exec up70 node tools/verify-cbox.mjs                   # 預期:✓ general.cbox: 完好(1 個話題)
```

### 3.7 刻意缺少第一方插件時

指令不在內核裡,在第一方指令插件(`plugins.d/commands.mjs`)。少了它,內核照樣運行 —— 要從**載入清單**與**實際回應**辨認(下表都是實測):

| 情況 | 載入清單(stderr) | `!ping` | 一般訊息 |
|---|---|---|---|
| 部署完整 | `已載入 3 個插件:agent, commands, transport` | `🏓 Pong!` | 靜默歸檔 |
| 第一方插件目錄不存在或是空的(`UP70_PLUGINS_D_DIR` 指錯、打包部署沒帶 `plugins.d/`、工作目錄不對) | `已載入 0 個插件:(無 — 純結構化模式)` | **沒有回應**,而且被當成一般對話**歸檔** —— 沒有閘門認領,「指令」也只是普通訊息 | 照常歸檔 |
| 目錄不完整(例如少了 `transport/` 子目錄) | `[ERROR] [kernel] [PluginLoader] 載入失敗 <插件檔>: import 失敗: …`;其餘插件照常 | `🏓 Pong!`(指令插件沒受影響) | 照常歸檔 |

「內核在跑,但指令不可用」就是第二列:日誌沒有任何錯誤、訊息也進了話題,只有清單上寫著 0 個插件。所以 §3.3 第 2 步的兩件事要一起看。

## 4. 第一次啟動會遇到的狀況

| 看到什麼 | 原因 | 怎麼處理 |
|---|---|---|
| 好幾行 `設定錯誤:UP70_〈變數名〉 〈規則〉`(例:`設定錯誤:UP70_BREAKER_LIMIT 必須是 1 以上的整數`),最後一行 `啟動失敗(ERR_UP70_SETTINGS)`;結束碼 1 | 環境變數或 `.env` 裡有值不合規。訊息只有變數名與規則,不含值 | `node tools/check-settings.mjs` 以同一套規則檢查;改對再啟動 |
| `!ping` 沒有回應;stderr 是 `已載入 0 個插件:(無 — 純結構化模式)` | 找不到第一方插件目錄 —— 多半是沒有從 repo 根目錄啟動(§1.3) | 換到 repo 根目錄,或以 `UP70_PLUGINS_D_DIR` 指定它的絕對路徑 |
| 一行 `[WARN] [kernel] createKernel:不認得的選項(<鍵名>)—— 已忽略;認得的選項見 KERNEL_OPTIONS`(嵌入用法;終端機入口只讀環境變數,不會有這一行) | 傳給 `createKernel` 的選項裡有不在名單上的鍵(例:拼錯) | 改成 `KERNEL_OPTIONS` 裡的名字(README 的選項與設定表);不影響啟動,那一個鍵沒有作用 |
| 網頁:`〔體驗台〕啟動失敗:無法綁 127.0.0.1:7789(可能已經有一個儀表板在跑)`;結束碼 1 | 埠被占用 | 關掉占用它的行程,或以 `UP70_SITL_PORT` 指定別的埠(0 = 系統挑一個,實際的網址會印出來) |
| 才啟動就結束:四行開場之後 `[mock-cli] 連線關閉,等管線收尾後結束…`;結束碼 0 | 終端機入口在標準輸入結束時關機。以 `node index.js < /dev/null` 啟動,或掛在沒有互動輸入的服務管理器底下,都會這樣 | 終端機入口是給人用的;長期在背景運行用無頭宿主(§3.4) |
| 系統暫存目錄裡多了一個 `up70-sitl-*` | 體驗台被強制結束(關掉視窗、`kill`),來不及收 | 只有合成資料,可以放心刪 |
| 維運工具報 `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '…/src/core/…'`;結束碼 1 | 打包形式只帶了 `tools/`、沒帶 `src/`(§3.1) | 把 `src/` 一併帶上,或到另一份原始碼簽出上對資料目錄執行工具 |
| 日誌有 `[ERROR] [kernel] [PluginLoader] 載入失敗 <插件檔>: <原因>` | 插件本身壞了,或第一方插件目錄不完整(§3.7);各種原因與對應的行見 [plugins.md](plugins.md) §4 | 修好或先停用那一支(plugins.md §3),其餘插件照常 |
| 無頭宿主:`啟動失敗(EADDRINUSE)`;結束碼 1 | 列通道的埠被占用 | `--port` 換一個(0 = 系統挑,實際的位址記在「列通道已就緒」那一行) |
| 無頭宿主:`[WARN] [kernel] [transport] <連結>:連線失敗:…` 一直出現,最後 `重連已達上限 5 次,停止重連` | 對端沒有在監聽:啟動順序顛倒、位址或埠寫錯、對端掛了 | 先把對端起好,再熱重載或重啟(§8.5);要自動重啟就給宿主 `--require-endpoint` 與 `--ready-timeout`(§9.2) |
| 無頭宿主:`[ERROR] [kernel] 必要項在 <N> 毫秒內沒有就緒 | 插件: … | 端點: …`,結束碼 1 | 給了 `--ready-timeout`,時限內必要的插件或端點沒有全部上線;日誌說明缺的是哪些 | 照 §9.1「還沒就緒」那一列處理 |

## 5. 設定

設定的**唯一清單**在 README 的「設定」一節:那裡的表由 `node tools/gen-docs.mjs` 從設定表(`src/core/settings.js`)產生,這裡不抄第二份 ——
每一個環境變數的預設值、規則與對應的 `createKernel` 選項,都看 [README.md#設定](../README.md#設定)。部署時要知道的是行為:

- **不設定就能跑。**第一次 `node index.js` 在工作目錄建立 `.env` 範本(全部是註解);要改哪一項,複製該行、拿掉開頭的 `#`、填上值。
- **優先序**:明確的 `createKernel` 選項 > 外部環境變數 > `.env` > 預設值。
- **設錯擋在啟動之前**,結束碼 1(§4)。
- **啟動前先檢查**:`node tools/check-settings.mjs` —— 只讀、不印值;`sh doctor.sh` 的最後一段就是它。不帶參數時檢查工作目錄的 `.env`,什麼都沒設時輸出是 `✓ 核心設定 0 項合規`,結束碼 0;也可以把別的設定檔的路徑當參數(部署的預檢就是這樣做,§3.3)。
- **路徑類的三個設定**(`UP70_DATA_DIR`、`UP70_PLUGINS_D_DIR`、`UP70_PLUGINS_DIR`):相對路徑從工作目錄算起(§1.3)。長期運行請給絕對路徑,服務與維運命令共用同一份(§3.2)。

## 6. 工作目錄會多出什麼

| 路徑 | 什麼時候出現 | 性質 |
|---|---|---|
| `.env` | 第一次 `node index.js` | 環境資料:機密。永不進版控(已列入 `.gitignore`) |
| `tempjson/` | 第一則訊息歸檔時 | **生產資料**:`*.cbox`(話題容器)、`userlist.json`(使用者統計)。搬遷必帶、要備份(見 §7) |
| `plugins/` | 放入插件時 | 使用者插件,git 外 |
| `node_modules/`、`dist/` | `npm install`、`sh build.sh` 之後 | 可重建 |
| `backups/` | `sh backup-data.sh` 或 `sh clean-cache.sh --yes` 之後 | 生產資料的複本 |
| 系統暫存目錄下的 `up70-sitl-*` | 體驗台運行中;正常關閉即刪 | 合成資料 |

前五列都在 `.gitignore` 裡,不會進版控。

## 7. 備份、還原與版本回退

首版是**停機備份**:核心不鎖住資料目錄,備份腳本也不檢查有沒有寫入者,所以順序固定是「停機 → 備份 → 啟動」。
這一章的命令照 §3.2 的 Linux 路徑書寫,並照 §3.5 的做法以服務帳號 `up70`、從工作目錄 `/opt/up70` 執行。**這些命令還沒有在 Linux 上實跑**;
同樣的步驟在 Windows(Git Bash)上由演練工具與驗收各跑過一次(§7.6),每一個「應該看到」都是那裡的照錄,只有路徑與時間戳換成這裡的例子。

### 7.1 要保住的東西

| 類別 | 內容 | 怎麼保 |
|---|---|---|
| **生產資料** | 資料目錄(`UP70_DATA_DIR`;§3.2 的例子是 `/var/lib/up70`)裡的 `*.cbox`(話題容器)、`userlist.json`(使用者統計)、舊式的 `*_cab.json`,以及被保留下來的原檔 `*.cbox.damaged-*`、`*.cbox.unreadable-*` | `sh backup-data.sh`(§7.2)。話題只存在這裡:別類都可以重建,這一類不行 |
| 插件的日誌與狀態 | 第一方插件只有助手會寫檔:啟用時(`AGENT_ENABLED=1`)在資料目錄下建立 `agent-state/`,任務開始時寫入裡面的 `journal.jsonl` —— 只記任務的識別碼、狀態、次數與時間,不含對話內容。指令、傳輸層兩支不寫任何檔。使用者插件寫什麼,看它自己的說明(說明要列什麼,見 [plugins.md](plugins.md) §6) | 不在備份腳本的清單裡;少了它照樣運行,只是沒有舊任務的紀錄。要留著,就連子目錄一起複製 |
| **部署材料** | 程式(哪一個提交,或哪一份 `dist/`)與 `plugins.d/`(隨程式);使用者插件目錄(`UP70_PLUGINS_DIR`) | 記下版本。程式從版控或封存檔重新取得,使用者插件自行保管 |
| **環境資料(機密)** | `/etc/up70/up70.env`、工作目錄的 `.env`(有在用時)、設定修復時留下的 `.env.old*`、插件的金鑰 | 放在機密保管處。不進版控、不進映像,也**不在資料目錄裡** —— 還原到新的機器時要自己帶上 |
| 可重建 | `node_modules/`、`dist/`、日誌 | 不必備份 |

「被保留下來的原檔」:核心載入時發現容器檔有損壞或讀不到,會先把原檔改名成 `<頻道>.cbox.damaged-〈時間戳〉` 或 `.unreadable-〈時間戳〉`,再寫新的;`sh doctor.sh` 會列出有幾個。它們是生產資料,備份會帶上;確認要的內容救回來之後,由人刪除。

### 7.2 備份(停機)

```bash
sudo systemctl stop up70                                       # ① 停機:備份期間不能有寫入者
systemctl is-active up70                                       # 預期:inactive
sudo install -d -o up70 -g up70 /var/backups/up70              # ② 備份放資料目錄之外(另一顆磁碟更好)
sudo -u up70 sh -c 'cd /opt/up70 && set -a && . /etc/up70/up70.env && set +a && UP70_BACKUP_DIR=/var/backups/up70 sh backup-data.sh'     # ③
```

③ 應該看到(檔案數隨頻道數而定):

```
[backup] 完成:3 個檔案(/var/lib/up70) → /var/backups/up70/<時間戳>/
```

備份份次的名稱是當時的時間戳(`ls /var/backups/up70` 看得到)。接著驗備份本身:

```bash
sudo -u up70 sh -c 'cd /opt/up70 && set -a && . /etc/up70/up70.env && set +a && node tools/verify-cbox.mjs /var/backups/up70/<時間戳>'
```

應該看到(以 §7.6 演練的兩個頻道為例;話題數隨資料而定):

```
  ✓ general.cbox: 完好(1 個話題)
  ✓ tech.cbox: 完好(3 個話題)
  小結:2 個檔案 —— 完好 2、未驗證 0、有損壞 0、讀不到 0
```

都對之後才 `sudo systemctl start up70`。關於這支腳本,要知道的六件事:

- **它只讀環境變數。**來源是 `UP70_DATA_DIR`、目的地是 `UP70_BACKUP_DIR`;只寫在 `.env` 裡沒有用,腳本不載入 `.env`。上面的來源來自 `up70.env`(③ 先載入它),目的地直接寫在命令上。
- **兩個都沒給時**:來源是程式目錄下的 `tempjson/`、目的地是程式目錄下的 `backups/`。腳本一律先切到自己所在的目錄,相對路徑從那裡算起 —— 所以兩個都給絕對路徑。
- **「沒有可備份的生產資料」不是成功。**來源指錯、或還沒有任何頻道落盤時,輸出是 `[backup] 資料目錄(/var/lib/up70)沒有可備份的生產資料`,結束碼 0,不留下備份份次(目的地目錄原本不存在時,會多出一個空的)。已知有資料卻看到這一行,先查 `UP70_DATA_DIR`。
- **它不會幫你停機。**落盤是先寫暫存檔再改名,所以單一檔案不會被複製到一半;但服務還在跑的時候,各檔案可能來自不同時刻 —— 話題容器與 `userlist.json` 對不上,備份裡也少了停機前最後幾則。所以一律先停機。
- **複製不是原子的。**中途中斷會留下不完整的份次;一份備份能不能用,以 §7.3 的清單、摘要與驗證為準。份次的名稱只到秒,同一秒內跑兩次會寫進同一個目錄。
- **`sh clean-cache.sh --yes` 不是備份。**它先強制備份,然後刪掉資料目錄裡所有的 `*.cbox`(重設話題);不帶參數會拒絕執行,`--dry-run` 只列清單。

想把 `agent-state/` 一起帶走,或不想要時間戳目錄:停機之後直接複製整個資料目錄(`sudo cp -a /var/lib/up70 /var/backups/up70-<日期>`),再照 §7.3 驗證。

### 7.3 還原到新的目錄並核對

還原一律先到**新的、空的目錄**(例:`/var/lib/up70-restored`),核對無誤之後才切換(§7.4)。原目錄與備份在這個過程裡都不被改動。

```bash
sudo install -d -o up70 -g up70 /var/lib/up70-restored                                    # ① 空目錄
sudo -u up70 cp -a /var/backups/up70/<時間戳>/. /var/lib/up70-restored/                  # ② 複製備份
(cd /var/backups/up70/<時間戳> && sha256sum *) | sudo tee /tmp/up70-restored.sha256 > /dev/null     # ③ 記下備份的清單與 SHA-256
sudo -u up70 sh -c 'cd /var/lib/up70-restored && sha256sum -c /tmp/up70-restored.sha256'   # ④ 新目錄逐檔比對
```

④ 應該看到:

```
general.cbox: OK
tech.cbox: OK
userlist.json: OK
```

再驗證容器檔(與 §7.2 的第二個命令相同,物件換成新目錄):

```bash
sudo -u up70 sh -c 'cd /opt/up70 && set -a && . /etc/up70/up70.env && set +a && node tools/verify-cbox.mjs /var/lib/up70-restored'
```

應該看到與 §7.2 相同的三行。兩條規則:

- **已知有幾個頻道,小結的檔案數就必須是那個數。**驗證工具在三種情況下也以結束碼 0 結束,都不代表還原成功:目錄不存在(`· 資料目錄不存在,沒有容器檔可驗:…`)、裡面沒有 `*.cbox`(`· 資料目錄裡沒有 *.cbox`)、沒有總和檢查的舊檔(標「未驗證」)。所以先做 ③④ 的清單與摘要比對,再看小結的檔案數。
- **`userlist.json` 工具不檢查**,只靠 ④ 的摘要比對。

### 7.4 只用新目錄啟動、讀回、切換

以新目錄啟動終端機入口一次 —— `UP70_DATA_DIR` 直接給在命令上,蓋過 `up70.env` 裡的值(§3.2 規則 3):

```bash
sudo -u up70 sh -c 'cd /opt/up70 && set -a && . /etc/up70/up70.env && set +a && UP70_DATA_DIR=/var/lib/up70-restored node index.js'
```

依序確認:

1. **載入清單**是 `已載入 3 個插件:agent, commands, transport`,`!ping` 有回覆(§3.3 第 2 步)。
2. 在**備份裡已經有檔案的頻道**各說一句話(例:`#general alice:薄荷要每天澆水嗎`、`#tech frank:記得設定磁碟空間警示`):stderr **沒有**「冷啟動」那一行 —— 話題是從新目錄的檔案載入的。
3. `/quit` 之後,以重放工具讀回:

   ```bash
   sudo -u up70 sh -c 'cd /opt/up70 && set -a && . /etc/up70/up70.env && set +a && UP70_DATA_DIR=/var/lib/up70-restored node tools/replay.mjs general'
   ```

   以 §7.6 演練的資料為例(備份時 `general` 有 4 則,剛剛說了 1 句),應該看到:

   ```
     entry        5 則;重放 5 則
   ```

4. 再啟動一次(同一個命令)、再說一句,再讀回:新舊都在(`general` 變 6 則)。
5. **原目錄與備份都沒有被動到。**以 ③ 記下的清單回頭核對兩者:

   ```bash
   for d in /var/lib/up70 /var/backups/up70/<時間戳>; do sudo -u up70 sh -c "cd '$d' && sha256sum -c /tmp/up70-restored.sha256"; done
   ```

   每一行都是 `OK`。

都無誤才切換 —— 舊的資料目錄留著,不要刪:

```bash
sudo mv /var/lib/up70 /var/lib/up70.before-<日期>
sudo mv /var/lib/up70-restored /var/lib/up70
sudo systemctl start up70
```

`up70.env` 不必改(路徑還是 `/var/lib/up70`),服務用的就是剛剛核對過的那一份。兩條規則:

- **同一份資料同時間只能有一個寫入者。**舊目錄留著只是為了保險,**不要再對它啟動**;要查看,複製一份出來看。
- **任何一步不符,就不要切換。**兩份資料都保留,先查原因(`sh doctor.sh --verify`、§4)。

### 7.5 版本升級、回退與相容表

**升級**(資料目錄不動):

1. 停機、備份(§7.2),並記下升級前的程式版本 —— 原始碼形式是提交的雜湊:`git -C /opt/up70 rev-parse HEAD`;封存檔或打包形式記下檔案的 SHA-256。
2. 換程式:原始碼形式換到新的提交;打包形式把 `dist/` 與 `plugins.d/` **整個目錄**換新(§3.1)。
3. 啟動,看載入清單與 `!ping`(§3.3 第 2 步)。從還沒有總和檢查的版本升上來時,`node tools/verify-cbox.mjs` 會把還沒落盤過的頻道標成「未驗證」—— 各頻道下一次落盤後就變「完好」,不是損壞。

**回退**:停機 → 換回原版的程式與 `plugins.d/` → 資料用**升級前的備份**,照 §7.3、§7.4 還原到新的目錄、核對、切換。

升級之後如果已經收了新資料,先別急著回退。停機,把當時的資料目錄整個保留一份,核對它與升級前備份的差額,再決定 ——
把備份還原回去,升級之後收到的訊息就不在線上的資料裡了(它們還在你保留的那一份裡)。差額用重放工具看:

```bash
sudo cp -a /var/lib/up70 /var/lib/up70.after-upgrade-<日期>
sudo -u up70 sh -c 'cd /opt/up70 && set -a && . /etc/up70/up70.env && set +a && UP70_DATA_DIR=/var/lib/up70 node tools/replay.mjs general'
sudo -u up70 sh -c 'cd /opt/up70 && set -a && . /etc/up70/up70.env && set +a && UP70_DATA_DIR=/var/backups/up70/<時間戳> node tools/replay.mjs general'
```

兩個 `entry` 的差,就是升級之後新增的則數。

**相容表**(資料檔 `*.cbox` 與 `userlist.json`;以合成對話實跑,Windows、Node.js 26.13.0)。四個版本各管什麼、每個介面的相容規則,見 [versioning.md](versioning.md);下表是實跑的結果:

| 版本組合 | 結果 | 依據 |
|---|---|---|
| **新版讀舊檔**:現行版本讀前一個推送點(`bdf4229`,2026-12-12)寫的檔 | **讀得到。**`verify-cbox` 先標「未驗證」,各頻道下一次落盤後變「完好」 | 演練 `--old` 的第 5 步,實跑 |
| **舊版讀新檔**:`bdf4229` 讀現行版本寫的檔 | **讀得到。**但 `bdf4229` 重寫過的頻道會失去總和檢查(檔案變回舊式,現行版本再讀到時標「未驗證」) | 同上,實跑 |
| 介於其間的版本(`5525c38` 到 `d97513e`;2026-12-18 隨 `c6fec71` 一起推送)讀現行版本寫的檔 | **會誤判。**話題讀得到、照常運作,但日誌出現「容器檔有損壞或讀不到:根容器之後還有 13 個位元組」,原檔被改名成 `<頻道>.cbox.damaged-〈時間戳〉` 保留 | 實跑一次(2026-12-15) |
| `bdf4229` 之前的版本,或上表以外的版本 | **未驗證** | — |
| 插件 API(`ctx.api`) | `bdf4229` 是 `1.3`,現行版本是 `1.10`:1.3 到 1.7 之間只新增成員;1.8 沒有新成員,改的是 `ctx.appendTopicEntry` 的兩條規則(依 `id` 冪等;在 `deliver` 之外沒帶作者標記的寫入一律標記 `<插件 id>:plugin`)—— 依賴「同一個 `id` 寫兩次」或「未標記的寫入被當成人類訊息」的插件要改;1.9 新增 `ctx.activitiesSince`、1.10 新增 `ctx.provideStrategy`,都是相容新增。內核不檢查插件看到的 API 次版本,由插件自己比對 `ctx.api` | 讀程式([architecture.md](architecture.md) 的版本宣告;規則見 [versioning.md](versioning.md)) |
| 新舊對端通信(ANCP) | 兩邊都是主版本 `1.0`,內核只檢查插件宣告的主版本;**跨版本的實際通信未驗證** | — |
| `userlist.json` | 兩個版本寫出的結構相同 | 實跑 |

### 7.6 演練:可重跑的隔離測試

```bash
node tools/backup-drill.mjs
```

它把 §7.1–§7.4 的步驟在系統暫存的目錄裡整套跑一次:以合成對話建立目錄 A(兩個頻道、回覆鏈、加入與釘選),停機後備份、還原到空的目錄 B、只用 B 讀回與重啟,並確認 A 與備份的摘要不變。
需要 Bash(它會執行 `sh backup-data.sh`),不需要連網、`node_modules/` 或任何設定;約 2 秒。**不碰 repo 的 `.env`、`tempjson/`、`backups/` 與 `plugins/`**;報表只有計數、識別碼與摘要。結束碼:0 全部通過;1 有步驟失敗;2 用法錯誤。

應該看到(照錄;每一個步驟下面是它的 `PASS` 行,共 13 行):

```
備份、還原與版本回退的隔離演練(演練目錄:<系統暫存>/up70-test-drill-〈隨機〉)
[1] 目錄 A:終端機入口收一段合成對話(兩個頻道、回覆鏈、加入與釘選),正常停止後記錄
[2] 備份:以環境變數指定來源與目的地,執行 sh backup-data.sh
[3] 還原到空的目錄 B:先比對清單與 SHA-256,再驗證
[4] 只用 B 啟動:讀回、再送一則、停機、重啟
[5] 跨版本:略過(沒有給 --old <舊版程式的目錄>)
演練通過 ✓(13 項)
```

要連 §7.5 的前兩列一起演練,另外給一份舊版的程式(要有 `index.js` 與 `plugins.d/`,而且吃得到 `UP70_DATA_DIR` 等路徑設定):

```bash
mkdir /tmp/up70-old && git archive bdf4229 | tar -x -C /tmp/up70-old     # 取回最後一次推送的版本
node tools/backup-drill.mjs --old /tmp/up70-old
```

第 5 步多出五項(舊版寫、現行讀;現行寫、舊版讀),最後一行變成 `演練通過 ✓(18 項)`。第一次部署之後、每次升級之後、改過備份方式之後,各跑一次;`--keep` 會留著演練目錄讓你看細節。

## 8. 跨進程端點:接上 worker、斷線與對帳

> 給要讓**另一個行程**成為內核一等端點的部署者:任何語言的程式經 ANCP([ancp.md](ancp.md) §8)接上來,收到話題裡的新訊息、寫回話題。怎麼寫一支 worker 看 [workers/README.md](../workers/README.md);這裡講部署 —— 怎麼接、怎麼確認接上了、斷線會怎樣、怎麼對帳。
> 每一個「應該看到」都以隨 repo 的參考 worker 實跑過:Windows(Git Bash)、Node.js 26.13.0、Python 3.12.10、**只在本機迴圈上**。以 Linux 路徑書寫的命令未在 Linux 上實跑;**跨機器的連線沒有實測**(§8.1)。

### 8.1 四種接法與連線圖

| | 同行程插件 | stdio 子進程 | TCP / 本機 socket | HTTP 橋 |
|---|---|---|---|---|
| 對端 | `plugins/` 裡的一支插件([plugins.md](plugins.md)) | 核心端拉起的子進程,任何語言 | 先監聽的服務(核心端撥過去);或核心端監聽、對端連入 | 以 HTTP 承載 ANCP 幀的對端 |
| 設定 | `UP70_PLUGINS_DIR` | `UP70_TRANSPORT_WORKERS="名稱=指令 參數…"` | `UP70_TRANSPORT_CONNECT=<位址>` 或 `UP70_TRANSPORT_LISTEN=<位址>` | `UP70_TRANSPORT_HTTP=client` 加 `UP70_TRANSPORT_HTTP_URL`,或 `=server` |
| 連線方向 | 同一個行程 | 核心端 → 子進程的 stdin / stdout | `CONNECT`:核心端撥出;`LISTEN`:核心端監聽 | `client`:核心端連出;`server`:核心端監聽 |
| 密鑰 | 不需要 | 不需要(子進程由本端拉起,視為受信任) | **必須**設 `UP70_TRANSPORT_TOKEN`,兩端相符 | **必須**(每個請求帶 Bearer token) |
| 跨機器 | 不適用 | 不適用 | 可以。幀不加密、`HELO` 帶著 token —— **要另走加密通道**,而且只對核心端的主機開放 | 可以,同樣要加密通道 |
| 斷線後 | — | 退避重連:每一次重連就是重新拉起子進程 | 退避重連 | 退避重連 |
| 隨 repo 的對端 | [examples/plugins/](../examples/plugins/) | `workers/echo.mjs`(Node)、`workers/echo.py`(Python) | `workers/echo.mjs --listen`(**只支援 TCP**;`LISTEN` 方向沒有會撥過來的對端) | 沒有(只有測試裡手搭的假對端) |
| 本節的實測 | — | **已實測** | TCP 本機迴圈**已實測**;具名管線(Windows)與 Unix socket:核心端有測試、沒有對端可演練 —— **未實測** | 核心端有 15 項測試,**沒有做成部署步驟** |

位址的寫法:`tcp://127.0.0.1:7000`、`tcp://7000`(主機省略時是 127.0.0.1)、`tcp://0`(只在 `LISTEN`:由系統挑埠)、`unix:///絕對路徑`(非 Windows)、`pipe:<名稱>`(Windows 的具名管線)。HTTP 橋的幀由 SSE(核心端 → 對端)與 POST(對端 → 核心端)承載,細節見 [plugins.d/transport/http.js](../plugins.d/transport/http.js) 的檔頭。

```text
你的程式(worker)                         任何語言、自己的行程
   HELO(service)→ REGP → DLVR ⇄(APND、ACKN)
     │  ANCP 幀 = 一條位元組流(ancp.md §8)
     │  位元組流從哪裡來,擇一:stdio(子進程的 stdin / stdout)| net(TCP socket、unix、pipe)| http(SSE 下行 + POST 上行)
     ▼
傳輸插件 plugins.d/transport.mjs(第一方;打包形式要連 transport/ 子目錄一起帶,§3.1)
   ├ 連線監督者:建立串流 → 交握 → 上線 → 等斷線 → 退避重連
   └ 傳輸連結:對端註冊的每個端點,在本地建立一個代理端點 transport:<serviceId>/<endpointId>
     ▼
內核的 EndpointsHub:話題裡有新的人類訊息 → 派發給所有端點(含代理端點)→ 回覆寫回話題
```

一次正常的往返:連線成立 → 核心端送 `HELO` → worker 回 `HELO`(帶 `serviceId`)→ worker 送 `REGP` → 日誌 `已註冊端點 transport:<serviceId>/<endpointId>` → 之後話題裡每則新的人類訊息以 `DLVR` 送過線,worker 以 `APND` 寫回、以 `ACKN` 回執。關機時核心端送 `SHUT`,worker 應隨即結束。

### 8.2 接上 worker:stdio 與 TCP

延續 §3.4 的無頭宿主與監督程式(用監督程式,是因為 §8.4 要熱重載)。**worker 的路徑一律給絕對路徑**:子進程的工作目錄是內核的工作目錄,而 `UP70_TRANSPORT_WORKERS` 的參數以空白分隔 —— **路徑裡不能有空白**。

**Node 版的參考 worker 直接 import 核心的原始檔**(實際用到 `src/core/` 的 16 個檔:`transport/` 3、`box/` 9、根目錄 4),所以**只在原始碼部署上跑得動**。打包形式(§3.1)沒有 `src/` —— 要用 Node 版的 worker,部署時把 `src/` 一起帶上(§3.1 的清單要自己加這一項);Python 版不依賴任何東西。兩支都不進 bundle。

**stdio(Node 版的參考 worker)。**終端機 A:

```bash
cd /opt/up70
set -a; . /etc/up70/up70.env; set +a
UP70_TRANSPORT_WORKERS="echo=node /opt/up70/workers/echo.mjs" node examples/headless/supervise.mjs --port 7788
```

應該看到(stderr;時間戳略;第一次啟動時最前面多一行 `.env` 範本的提示):

```
[INFO] [kernel] [transport] 傳輸連結 stdio:echo:stdio:echo
[INFO] [kernel] [PluginLoader] 已載入 transport(ancp 1.0,0 個端點)
[INFO] [kernel] 已載入 3 個插件:agent, commands, transport
[INFO] [kernel] 列通道已就緒 | 位址: tcp://127.0.0.1:7788
[INFO] [kernel] [worker echo] [echo] stdio 模式啟動(pid <pid>)
[INFO] [kernel] [transport] 已註冊端點 transport:echo/echo
```

最後兩行是重點:`[worker echo]` 開頭的是 **worker 自己的 stderr**(核心端轉進自己的日誌,前綴是 `worker <名稱>`);`已註冊端點 …` 是**註冊完成的判準**(§8.3)。終端機 B:

```bash
cd /opt/up70
set -a; . /etc/up70/up70.env; set +a
node examples/headless/say.mjs '#general alice:你好'       # → [general] echo: echo: 你好
node examples/headless/say.mjs '想在陽台種薄荷'            # → [general] echo: echo: 想在陽台種薄荷
node examples/headless/say.mjs '!ping'                    # → [general] ancraftbot: 🏓 Pong!(沒有 echo:指令由閘門先認領,不派發)
```

終端機 A 按 Ctrl+C(或打 `stop` + Enter)關機。終端機入口 `node index.js` 帶同樣的環境變數也可以(單元套件的端到端測試以同一顆內核跑過 stdio Node、stdio Python、TCP 與崩潰重啟);手冊的步驟以無頭宿主實跑。**不要把輸入用管線一次灌進終端機入口來測 worker**:開頭的行會在 worker 註冊之前送到,沒有回應(已實測)—— 要測就用互動輸入或無頭宿主。

**stdio(Python 版;只用標準庫)。**只換一行:

```bash
UP70_TRANSPORT_WORKERS="py=python -X utf8 -I /opt/up70/workers/echo.py" node examples/headless/supervise.mjs --port 7788
```

看到的行相同(`stdio:py`、`[worker py]`;端點仍是 `transport:echo/echo` —— 端點的名稱來自 worker 的宣告,與設定裡的名稱無關),回應也相同。`-I` 是參考 worker 的建議執行方式(隔離模式);`-X utf8` 讓 worker 的中文診斷在日誌裡是完好的(Windows 上不加會變亂碼)。只裝了 `python3` 的系統把 `python` 換成 `python3`。

**兩支參考 worker 都宣告 `echo` 這個服務**,同時接上(`…;py=…`)時第二支會被拒 —— `[WARN] [kernel] [transport] stdio:py:註冊遠端端點 transport:echo/echo 失敗:Hub.register: 端點 id 重複 "transport:echo/echo"`。一次接一支;自己的 worker 取自己的 `serviceId`。

**TCP(本機迴圈)。**worker 先監聽、核心端撥過去。終端機 A:

```bash
cd /opt/up70
node workers/echo.mjs --listen tcp://127.0.0.1:7000 --token my-secret
```

應該看到一行 `LISTENING 7000`(核心端連上時多一行 `[echo] 連線進入:127.0.0.1:<埠>`)。終端機 B:

```bash
cd /opt/up70
set -a; . /etc/up70/up70.env; set +a
UP70_TRANSPORT_CONNECT=tcp://127.0.0.1:7000 UP70_TRANSPORT_TOKEN=my-secret node examples/headless/supervise.mjs --port 7788
```

第一行換成 `[INFO] [kernel] [transport] 傳輸連結 connect:tcp://127.0.0.1:7000:tcp://127.0.0.1:7000`,其後同 stdio(沒有 `[worker …]` 的行:這一顆 worker 不是子進程,它的 stderr 在終端機 A)。終端機 C 以 `say.mjs` 送一句,回應相同。

- **網路傳輸必須設 token**,兩端相符;沒設的話傳輸插件整支不載入(§8.5 第 1 列)。token 用夠長的隨機字串。
- **參考 worker 的 `--listen` 只服務第一條連線**:核心端重連時它已經關掉監聽,重連會失敗。它是示範、不是部署成品 —— 自己的服務要一直接受連線。
- **跨機器(未實測)**:把 `127.0.0.1` 換成對端的位址,並做到兩件事 —— 幀不加密、`HELO` 帶著 token,所以機器之間要走加密通道;防火牆只對核心端的主機開放那個埠。對端在另一台機器時的網路與服務設定,不在這份手冊的範圍。
- **核心端監聽、對端連入**(`UP70_TRANSPORT_LISTEN=tcp://127.0.0.1:7070`):隨 repo 沒有會撥過來的對端,對端要自己寫 —— 連上後先送 `HELO`([ancp.md](ancp.md) §8.4)。未實測。

### 8.3 註冊完成的判準、查詢範圍與信任

- **註冊完成的判準是 `[transport] 已註冊端點 transport:<serviceId>/<endpointId>`** —— 預設的日誌等級就看得到。`已載入 3 個插件:…` 只說傳輸插件在,不代表 worker 接上了。`UP70_LOG_LEVEL=debug` 另外看得到交握(`交握完成:service …`)、上線(`已上線`)、斷線(`已斷線(<原因>)`)與 `已註冊遠端端點 …`。
- **註冊之前送出的訊息不補送。**派發只針對註冊之後話題裡的新訊息(已實測:啟動後立刻送的一句沒有回應,之後的都有)。拉起子進程、交握、註冊需要時間,本機一兩百毫秒。
- **查詢範圍沒有限制。**連上的對端可以用 `QURY` 讀**任何頻道**裡已載入的話題(列話題、取內容、序列化;[ancp.md](ancp.md) §8.5)。兩支參考 worker 不提供查詢,但核心端對任何對端都會應答 —— 接上一個網路對端,等於把全部對話的讀取權交給它;token 就是那把鑰匙。
- **stdio 子進程繼承內核的整份環境變數**,包含從 `.env` 載進來的值(其他插件的金鑰也在裡面)。子進程是可信程式,與同行程插件同一個信任等級([plugins.md](plugins.md) §5)。
- **worker 寫回話題的回應是對話的一部分**(`echo: …` 那一則留在容器檔裡);worker 自己寫的檔案與狀態,備份時另外處理(§7.1)。

### 8.4 斷線、重連與對帳

**送達語意是 at-most-once:**核心端送出 `DLVR`、等 `ACKN`;逾時(`UP70_TRANSPORT_ACK_TIMEOUT_MS`,預設 30 秒)、對端回報錯誤、連線中斷 → 這一次派發以失敗結案,**核心端不重播**。所以三種結果要分清楚:

| 日誌(預設等級就看得到) | 發生了什麼 | 遠端做了沒有 | 怎麼對帳 |
|---|---|---|---|
| `[ERROR] [kernel] 端點異常 transport:<serviceId>/<endpointId>: [INTERNAL] 串流錯誤:worker <名稱> 已結束(exit code 1)` | stdio 子進程在派送途中結束 | **不一定** —— 看它結束前做到哪 | 話題裡有沒有它的回覆;你的系統那邊有沒有留下紀錄 |
| `[ERROR] [kernel] 端點異常 transport:<serviceId>/<endpointId>: [TIMEOUT] DLVR <連結>-<序號> 未在 <N>ms 內收到 ACKN` | 回執逾時 | **可能已經做了**(實測:worker 先寫回、慢回執 —— 回應在話題裡,這一行照記) | 同上 |
| (沒有任何一行) | 訊息在端點註冊之前送出,或在斷線期間送出 | 沒做 —— 根本沒派發 | 需要的話自己重送 |

日誌**不含訊息內容**,所以對帳靠時間與順序:`端點異常` 那一行的時間戳,對應話題裡那個時刻前後的訊息;`<連結>-<序號>` 是這條連結的第幾次派發。`[TIMEOUT]` 那一種連線不會斷,遲到的回執不影響之後的派發(已實測)。

**重連是自動的、有上限的。**斷線時代理端點立即摘除 —— 這段期間的訊息照常歸檔、不派發,也沒有任何一行日誌。監督者以指數退避重連(200 毫秒起、最長 10 秒),**連續失敗 `UP70_TRANSPORT_RESTART_MAX` 次(預設 5)就停止**:每失敗一行 `[WARN] [kernel] [transport] <連結>:連線失敗:<原因>`,最後一行 `重連已達上限 5 次,停止重連`。連線曾穩定 30 秒,額度重新計算。**停止之後不會自己再試** —— 對端修好了,要熱重載(§3.4:監督程式打 `reload`)或重啟核心才會再接上(已實測)。

**心跳:**每 `UP70_TRANSPORT_HEARTBEAT_MS`(預設 10 秒)送 `PING`,連續三倍時間沒收到任何幀就視為斷線;設 0 關閉。

**演練「派送中斷線」**,用隨 repo 的 [examples/workers/flaky.mjs](../examples/workers/flaky.mjs)(行為與參考 worker 相同,多了兩個演練用的旗標)。終端機 A:

```bash
cd /opt/up70
set -a; . /etc/up70/up70.env; set +a
UP70_TRANSPORT_WORKERS="flaky=node /opt/up70/examples/workers/flaky.mjs --exit-on drop" node examples/headless/supervise.mjs --port 7788
```

終端機 B(先確認 A 有 `已註冊端點 transport:flaky/flaky`):

```bash
cd /opt/up70
set -a; . /etc/up70/up70.env; set +a
node examples/headless/say.mjs '#general alice:drop'       # 內容正好是 drop 的那一則:flaky 不寫回、不回執,直接以結束碼 1 離開
node examples/headless/say.mjs '#general alice:你好'       # → [general] flaky: flaky: 你好(自動拉起、重新註冊之後)
```

A 依序是(stderr;時間戳略):

```
[INFO] [kernel] [worker flaky] [flaky] --exit-on 命中:不寫回、不回執,以結束碼 1 離開
[ERROR] [kernel] 端點異常 transport:flaky/flaky: [INTERNAL] 串流錯誤:worker flaky 已結束(exit code 1)
[INFO] [kernel] [worker flaky] [flaky] stdio 模式啟動(pid <pid>;--ack-after 0;--exit-on 已設定)
[INFO] [kernel] [transport] 已註冊端點 transport:flaky/flaky
```

`drop` 那一則:已歸檔(容器檔裡有它)、沒有回應、重連後**沒有補送** —— 話題裡不會有 `flaky: drop`。另一種結果用 `--ack-after 2500` 搭配 `UP70_TRANSPORT_ACK_TIMEOUT_MS=800` 演練:回應 `flaky: …` 出現了,A 卻記一行 `[TIMEOUT]`。這兩種就是上表的前兩列;整個流程有測試釘住(§8.6 的第 5、6 幕)。

### 8.5 排障

| 看到什麼 | 原因 | 怎麼處理 |
|---|---|---|
| `[ERROR] [kernel] [PluginLoader] 載入失敗 transport.mjs: setup 拋錯: 網路傳輸必須設定 UP70_TRANSPORT_TOKEN(共用密鑰)—— 未設定即拒絕啟動`,其後 `已載入 2 個插件:agent, commands` | 設了 `CONNECT` / `LISTEN` / `HTTP`,卻沒設 token。傳輸插件整支不載入;內核與指令照常,訊息靜默歸檔 | 設 `UP70_TRANSPORT_TOKEN`,重啟 |
| `[WARN] [kernel] [transport] <位址>:連線失敗:交握 token 不符` | 兩端的 token 不同 | 核對兩端 |
| `[WARN] [kernel] [transport] <位址>:連線失敗:<位址>: 連線失敗(connect ECONNREFUSED <位址>)`,重複幾次後 `重連已達上限 <N> 次,停止重連` | 對端沒有在監聽:啟動順序顛倒、位址或埠寫錯、對端掛了 | 先把對端起好,再熱重載或重啟核心(停止重連之後不會自己再試) |
| `[WARN] [kernel] [transport] <位址>:連線失敗:交握逾時:10000ms 內未收到 HELO` | 連上了,但對端不是 ANCP 的 worker,或還沒準備好 | 確認對端的程式與啟動順序 |
| `[WARN] [kernel] [transport] stdio:<名稱>:連線失敗:stdio:<名稱>:無法啟動子進程(command: <指令>):spawn <指令> ENOENT` | 指令不存在(服務帳號的 PATH 上找不到) | 給指令的絕對路徑 |
| `[WARN] [kernel] [transport] stdio:<名稱>:連線失敗:串流錯誤:worker <名稱> 已結束(exit code 1)` | worker 一啟動就結束:路徑錯、程式錯 | 往上找 `[worker <名稱>]` 開頭的行 —— 那是 worker 自己的 stderr |
| `[WARN] [kernel] [transport] <連結>:註冊遠端端點 transport:<服務>/<端點> 失敗:Hub.register: 端點 id 重複 "transport:<服務>/<端點>"` | 兩個對端宣告了相同的服務與端點(兩支參考 worker 都叫 `echo`) | 一次接一支,或改 worker 的宣告 |
| 有 `傳輸連結 …` 也有 `已註冊端點 …`,但某一則沒有回應、也沒有錯誤 | 那一則在註冊之前送出;或是指令(閘門先認領);或是 worker 的條件沒成立(參考 worker 只回應人類訊息) | 對照時間;換一句一般訊息試 |
| `[ERROR] [kernel] 端點異常 transport:<服務>/<端點>: [TIMEOUT] DLVR <連結>-<序號> 未在 30000ms 內收到 ACKN` | worker 處理得比回執期限久 | worker 早一點回 `ACKN`,或調高 `UP70_TRANSPORT_ACK_TIMEOUT_MS`;並且對帳(§8.4) |
| `[INFO] [kernel] [transport] 乾跑模式:傳輸層不啟動` | `UP70_DRY_RUN=1`(彩排) | 彩排結束、拿掉旗標就恢復 |
| `[INFO] [kernel] [transport] 未設定傳輸(UP70_TRANSPORT_WORKERS / CONNECT / LISTEN / HTTP):傳輸層待命` | 沒有任何傳輸設定 | 正常;要接 worker 就加設定 |

### 8.6 演練:可重跑的隔離測試

```bash
node tools/transport-drill.mjs
```

它以無頭宿主、參考 worker 與 `flaky.mjs`,在系統暫存的目錄裡把這一章的步驟整套跑一次,九幕:待命、stdio(Node)、stdio(Python)、TCP 本機迴圈、派送中斷線、回執逾時、重連已達上限之後熱重載、三種設錯、關機與重啟。只用本機迴圈,不連外;不需要 Bash、`node_modules/` 或任何設定,約 30 秒;找不到 `python` 時那一幕略過。**不碰 repo 的 `.env`、`tempjson/` 與 `plugins/`**;報表只有計數與識別碼。結束碼:0 全部通過;1 有步驟失敗;2 用法錯誤。

應該看到(照錄;每一幕下面是它的 `PASS` 行):

```
跨進程端點的隔離演練(演練目錄:<系統暫存>/up70-test-drill-transport-〈隨機〉)
[1] 沒有設定傳輸:傳輸層待命
  PASS  日誌寫著「傳輸層待命」,沒有任何傳輸連結
  PASS  一般訊息靜默歸檔、沒有回應  — {"歸檔":1,"回應":0}
[2] stdio(Node):核心端拉起 workers/echo.mjs
  PASS  註冊完成的判準:預設等級的日誌出現「已註冊端點 transport:echo/echo」
  PASS  worker 的 stderr 轉進內核的日誌(前綴 [worker echo])
  PASS  一則輸入只收到一次回應  — {"回應":1}
  PASS  指令由閘門先認領:只有 Pong,不派發給 worker
  PASS  話題裡是「原句 + 回應」兩則
[3] stdio(Python):核心端拉起 workers/echo.py(只用標準庫)
  PASS  註冊完成的判準:「已註冊端點 transport:echo/echo」
  PASS  worker 的 stderr 轉進內核的日誌,中文完好(UTF-8)
  PASS  一則輸入只收到一次回應,寫回的與 Node 版相同
[4] TCP(本機迴圈):worker 先監聽,核心端帶著 token 撥過去
  PASS  註冊完成的判準:「已註冊端點 transport:echo/echo」
  PASS  一次往返:一則輸入、一次回應  — {"回應":1}
  PASS  對端消失:連線失敗之後停止重連(這一幕把上限定為 1 次)
  PASS  端點已摘除:訊息照常歸檔、沒有回應、沒有失敗紀錄(根本沒派發)  — {"回應":0,"失敗紀錄":0}
[5] 派送中斷線:worker 做到一半以結束碼 1 離開
  PASS  開始前已註冊
  PASS  核心端記一次失敗:「端點異常 transport:flaky/flaky: … worker flaky 已結束(exit code 1)」  — {"回應":0,"失敗紀錄":1}
  PASS  自動拉起、重新交握並重新註冊
  PASS  新的訊息照常往返  — {"回應":1}
  PASS  沒有補送:斷線的那一則已歸檔,話題裡沒有它的回應
[6] 回執逾時:worker 先寫回、慢回執(回執期限 800 毫秒,回執在第 2500 毫秒才到)
  PASS  開始前已註冊
  PASS  回應已經寫進話題,核心端仍記了一次逾時(記成失敗、實際上做了)  — {"回應":1,"逾時紀錄":1}
  PASS  連線沒有斷:遲到的回執不影響端點(註冊仍是一次、沒有別的異常)
  PASS  之後的訊息照常往返;每次逾時各記一行(待對帳 2 筆)  — {"回應":1,"逾時紀錄":2}
  PASS  話題裡兩則都有回應
[7] 重連已達上限:對端不在 → 停止重連;對端起來了也不會自己再試
  PASS  連線失敗之後停止重連
  PASS  沒有端點:訊息靜默歸檔(沒有失敗紀錄)
  PASS  對端起來了,核心端不會自己再試(沒有註冊)
  PASS  熱重載(IPC)之後重新連上並註冊
  PASS  新的訊息往返;之前那一則沒有補送  — {"回應":2}
[8] 設定錯了:沒設 token、token 不符、指令不存在
  PASS  沒設 token:傳輸插件載入失敗,日誌說明原因
  PASS  其餘照常:指令有回應、一般訊息歸檔
  PASS  token 不符:「連線失敗:交握 token 不符」,沒有註冊任何端點
  PASS  指令不存在:「無法啟動子進程」之後停止重連
  PASS  內核照常:指令有回應
[9] 關機與重啟:接回第 2 幕的資料目錄
  PASS  重啟:頻道從容器檔載入(沒有冷啟動),而且重新註冊
  PASS  關機:worker 收到 SHUT、正常退場,宿主結束碼 0  — {"結束碼":0}
  PASS  新舊內容都在
演練通過 ✓(37 項)
```

只跑其中幾幕:`node tools/transport-drill.mjs --only 5,6`;`--keep` 留著演練目錄。第一次接上 worker 之後、換過 worker 或網路設定之後、升級之後,各跑一次。

## 9. 健康狀態與長期運行

內核有一份**唯讀的狀態摘要**(`kernel.status()`):階段、計數、識別碼與時間 —— 沒有訊息內容、作者、頻道名,也沒有錯誤訊息本身(那些只在日誌裡)。無頭宿主把它變成部署端用的三樣東西:**必要項的就緒**(日誌行與結束碼)、**狀態檔**、以及 IPC 訊息 `status`。哪些插件與端點是「必要的」由部署端宣告(§9.2);核心只給中立的數字,不替你定義什麼叫健康。

要分得開的是三種情況:**還沒就緒**(啟動階段)、**局部故障**(變慢或派送缺漏)、**落盤失敗**;其餘是正常運行。先照 §9.1 判讀是哪一種,再照那一列處理。

### 9.1 故障判讀表

| 判讀 | 狀態摘要裡的樣子 | 日誌裡的樣子 | 怎麼處理 |
|---|---|---|---|
| **正常運行** | `phase: running`、`ready: true`;`endpoints.pending` 在 0 附近,`persist.dirty` 在訊息進來後半秒內回到 0;每條傳輸連結 `state: online`;失敗的計數不增加 | 沒有新的 `[WARN]` / `[ERROR]` | 不必處理 |
| **還沒就緒**(行程在跑,必要的還沒上線) | `phase: running` 但 `ready: false`,`missing` 列出缺的插件或端點;或 `plugins.failed` 大於 0;傳輸連結的 `state` 是 `connecting`、`backoff`,或 `down` | 對端還沒起來:`[WARN] [kernel] [transport] <連結>:連線失敗:…`,重複幾次後 `重連已達上限 5 次,停止重連`。插件壞了:`[ERROR] [kernel] [PluginLoader] 載入失敗 …`(§4) | 對端晚幾秒起來是常態:傳輸層自己重連(第一次等 200 毫秒,逐次加倍,最長 10 秒,連續 5 次為上限 —— 啟動後約 6 秒就用完;連線穩定 30 秒後額度重算),上線時印 `必要項已就緒`。看到 `重連已達上限`(`state: down`)就不會再試:先把對端起好,再熱重載或重啟(§8.5)。**要讓「一直沒就緒」自己變成重試**,給宿主 `--ready-timeout` 並讓服務管理器重啟(§9.2):每一次重啟,額度都重新計算 |
| **局部故障:變慢或缺漏**(必要的都在,但某個端點或連結出狀況) | `ready: true`,可是 `endpoints.items[]` 裡某一個的 `pending` 持續上升;`endpoints.timedOut`、`dropped`、`circuitBroken`、`suppressed`、`errors` 在增加;連結的 `state` 是 `offline` / `backoff` / `down`,`restarts`、`closes` 在增加,`rttMs`、`maxRttMs` 變大 | `[ERROR] [kernel] 端點異常 <端點>: …`(丟出例外、逾時、略過、熔斷各一行);`[WARN] [kernel] [transport] <連結>:已斷線(<原因>)` | **積壓**:輸入停止後 `pending` 下降就是恢復中,等它排完(§9.4 有量測);一直不降就是端點卡住 —— 派發期限預設 30 秒(`UP70_DELIVER_TIMEOUT_MS`):卡住超過期限的 `deliver` 會被記一次 `timedOut` 並釋放該端點的序列(慢於 30 秒的端點要調高);積壓要不要有上限是 `UP70_MAX_QUEUE_DEPTH`(§9.4)。**逾時**(`timedOut`)不代表對方沒做:**要對帳**(§8.4)。**略過**(`dropped`)與熔斷期間略過的批次(`suppressed`)**沒有補送**。連結 `down`:修好對端之後熱重載或重啟 |
| **落盤失敗**(畫面有訊息,磁碟上沒有) | `persist.dirty` 不降;`retrying` 大於 0(還在退避重試),或 `exhausted` 在增加而 `retrying` 回到 0(已經用盡);`lastErrorCode` 是類別;`lastOkAt` 停在故障開始之前 | `[ERROR] [kernel:gateway:demuxer] 頻道 <頻道> 落盤失敗(第 <N> 次,將退避重試): <類別>`;用盡時是 `(第 4 次,已達重試上限): <類別>` | 看 `lastErrorCode` 排除原因:`ENOSPC` 磁碟滿、`EACCES` / `EPERM` 權限、`EROFS` 檔案系統是唯讀的。**這段期間不要強制終結(SIGKILL)**:還沒寫成功的訊息只在記憶體裡。原因排除之後,下一次落盤就寫出去 —— 由下一則訊息觸發,或是關機時的落盤;確認 `dirty` 回到 0、`lastOkAt` 前進,再以 `verify-cbox.mjs` 驗證 |

三件事要知道:

- **重試用盡之後,核心不會自己再試。**預設退避重試 3 次(200、400、800 毫秒),第 4 次還是失敗就記「已達重試上限」;頻道維持待寫入(`dirty`),直到下一則訊息或關機再觸發 —— 用盡之後的每一次觸發只試一次,不再退避。原因排除後如果一直沒有新訊息進來,安排一次正常重啟(停止訊號)就會寫出去(§9.5 第 6 幕)。
- **狀態檔分得出「正常收尾」與「沒收完」。**正常停機之後 `phase: stopped`、`persist.dirty: 0`;關機時還是寫不進去是 `phase: stopping` 加上沒能落盤的頻道數(宿主以結束碼 1 結束,日誌 `關機收尾失敗(<類別>)`);被強制終結則停在 `running`。後兩種在重啟之後都要以 `verify-cbox.mjs` 確認資料(§3.4 的表)。
- **關機有期限,卡住不會讓行程永不結束。**`kernel.stop()` 的總期限是 `UP70_STOP_TIMEOUT_MS`(預設 8000 毫秒;0 = 不限時):每個步驟以剩餘期限為界,逾時的就記下並跳過、其餘收尾照做(插件照樣卸載、服務照樣釋放);每個插件回呼與服務 `dispose()` 另以 1 秒為限。全部乾淨才進 `stopped`;有逾時時階段停在 `stopping`,日誌 `收尾步驟逾時(<步驟名>,…)`,宿主以 `ERR_UP70_STOP_TIMEOUT` 收尾(結束碼 1、`關機收尾失敗(ERR_UP70_STOP_TIMEOUT)`),`guards.lastStop` 記下原因、逾時的步驟與耗時。落盤、清理與接入層關閉失敗不再中斷後續收尾 —— 全部收尾做完之後以 `AggregateError` 拒絕,`.code` 依序取第一個落盤錯誤碼、`ERR_UP70_STOP_TIMEOUT`、否則 `ERR_UP70_STOP_FAILED`(逾時時 `.details = { steps, timeoutMs }`;§9.3 `guards.lastStop`)
- **插件自己的狀態**在 `components.<插件 id>`。第一方傳輸插件公開每一條連結的現況(§9.3);使用者插件要不要公開、公開什麼,看它自己的說明([plugins.md](plugins.md) §6)。

### 9.2 狀態摘要怎麼拿

必要的插件與端點在啟動無頭宿主時宣告。先試一次「對端晚起來」:終端機 A 先起宿主(§8.2 的 TCP 接法,順序顛倒)。`UP70_TRANSPORT_RESTART_MAX=30` 是給手動操作多一點時間 —— 預設的重連額度啟動後約 6 秒就用完(§9.1):

```bash
cd /opt/up70
set -a; . /etc/up70/up70.env; set +a
UP70_TRANSPORT_CONNECT=tcp://127.0.0.1:7000 UP70_TRANSPORT_TOKEN=my-secret UP70_TRANSPORT_RESTART_MAX=30 \
  node examples/headless/supervise.mjs --port 7788 \
    --require-plugin commands --require-endpoint transport:echo/echo \
    --ready-timeout 60000 --status-file /var/lib/up70/status.json
```

對端還沒起來,所以接入層就緒了、必要的端點還沒有(時間戳略;`連線失敗` 每隔久一點再一行,最多 5 次):

```
[INFO] [kernel] 已載入 3 個插件:agent, commands, transport
[INFO] [kernel] 列通道已就緒 | 位址: tcp://127.0.0.1:7788
[WARN] [kernel] [transport] tcp://127.0.0.1:7000:連線失敗:tcp://127.0.0.1:7000: 連線失敗(connect ECONNREFUSED 127.0.0.1:7000)
[WARN] [kernel] [transport] tcp://127.0.0.1:7000:連線失敗:tcp://127.0.0.1:7000: 連線失敗(connect ECONNREFUSED 127.0.0.1:7000)
```

這時狀態檔已經有了,關鍵的幾個欄位是 `"ready": false`、`"missing": {"plugins": [], "endpoints": ["transport:echo/echo"]}`,連結是 `"state": "backoff"`。終端機 B 把對端起來(§8.2):

```bash
cd /opt/up70
node workers/echo.mjs --listen tcp://127.0.0.1:7000 --token my-secret
```

核心端在下一次重連時接上 —— 要等當時的退避間隔(終端機 B 愈晚起、等愈久,最長 10 秒),終端機 A 多出兩行,狀態檔變成 `"ready": true`:

```
[INFO] [kernel] [transport] 已註冊端點 transport:echo/echo
[INFO] [kernel] 必要項已就緒 | 插件: commands | 端點: transport:echo/echo
```

終端機 B 按 Ctrl+C 結束 worker:約 60 毫秒後終端機 A 印 `[WARN] [kernel] 必要項離線 | 插件: (無) | 端點: transport:echo/echo`,`ready` 回到 `false`。**必要項離線不會讓宿主結束** —— 服務照常收訊與歸檔,只是必要的端點不在(這段期間的訊息不補送,§8.4)。`必要項離線` 只在曾經就緒之後才印,連回來會再印一次已就緒;啟動時還沒就緒不印。

把 `--ready-timeout` 改成 `1500`、不要起終端機 B:1.5 秒之後宿主自己收掉,結束碼是 1(`echo $?`):

```
[ERROR] [kernel] 必要項在 1500 毫秒內沒有就緒 | 插件: (無) | 端點: transport:echo/echo
[INFO] [kernel] 收到 ready-timeout,關閉中…
```

| 選項 | 意思 |
|---|---|
| `--require-plugin <id>` | 必要的插件;可多個(逗號分隔,或重複給)。id 是載入清單那一行(`已載入 3 個插件:agent, commands, transport`)裡的名字 |
| `--require-endpoint <id>` | 必要的端點;可多個。要寫**完整 id**:跨進程的是 `transport:<服務>/<端點>`(日誌 `已註冊端點 transport:echo/echo`),平台端點是 `platform:<平台>`。拿不準時看狀態摘要的 `endpoints.items[]` |
| `--ready-timeout <毫秒>` | 啟動後這段時間內必要項還沒有全部就緒,就關機並以**結束碼 1** 結束(服務管理器據此重啟,§3.4)。預設 0 = 不限。沒有宣告必要項時不作用 |
| `--status-file <路徑>` | 把狀態摘要寫成一份 JSON 檔:原子寫入;內容變動時立刻寫(最多晚 300 毫秒),沒變動時每 5 秒寫一次;關機時留下最後的樣子 |

狀態檔運行中的樣子(照錄,只把幾個短陣列排在同一行;只收過一句話與一個指令,所以計數都很小;時間以保留字取代):

```json
{
  "phase": "running",
  "uptimeMs": <毫秒>,
  "versions": { "ancp": "1.0", "ancpMajor": 1, "pluginApi": "1.10", "layout": 2, "frames": 16 },
  "plugins": {
    "loaded": ["agent", "commands", "transport"],
    "failed": 0
  },
  "endpoints": {
    "registered": 2,
    "pending": 0,
    "delivered": 4,
    "dropped": 0,
    "timedOut": 0,
    "circuitBroken": 0,
    "suppressed": 0,
    "errors": 0,
    "items": [
      { "id": "platform:mock-cli", "kind": "platform", "pending": 0 },
      { "id": "transport:echo/echo", "kind": "echo", "pending": 0 }
    ]
  },
  "gates": {
    "registered": 1,
    "asked": 2,
    "claimed": 1,
    "timedOut": 0,
    "replayAskFaults": 0,
    "errors": 0
  },
  "persist": {
    "channels": 1,
    "dirty": 0,
    "retrying": 0,
    "failures": 0,
    "exhausted": 0,
    "lastOkAt": <毫秒時間戳>,
    "lastErrorCode": null,
    "duplicateAppends": 0
  },
  "guards": {
    "strategyTimeouts": 0,
    "lastStop": null
  },
  "components": {
    "transport": {
      "mode": "active",
      "links": [
        {
          "name": "connect:tcp://127.0.0.1:7000",
          "state": "online",
          "restarts": 4,
          "reason": null,
          "serviceId": "echo",
          "closes": 4,
          "rttMs": 1,
          "maxRttMs": 1
        }
      ]
    }
  },
  "ready": true,
  "required": {
    "plugins": ["commands"],
    "endpoints": ["transport:echo/echo"]
  },
  "missing": {
    "plugins": [],
    "endpoints": []
  },
  "updatedAt": <毫秒時間戳>
}
```

`restarts` 與 `closes` 是 4:對端起來之前失敗的那四次還記著(連線穩定 30 秒之後的斷線才會讓它歸零)。停機之後同一個檔案留下最後的樣子(只列有變動的部分):`"phase": "stopped"`、`"plugins": {"loaded": [], "failed": 0}`、`"components": {}`,計數留著(例如 `"delivered": 4`),而 `ready` 是 `false`、`missing` 列出兩個必要項 —— 插件已經卸載、端點已經摘除,這是正常的;`guards.lastStop` 這時才有內容(例:`{"reason": "SIGTERM", "clean": true, "timedOutSteps": [], "durationMs": 12}`)。

只有狀態檔才有的四個欄位:`ready`(必要項是否都在;沒有宣告必要項時是 `null`)、`required`(宣告的清單)、`missing`(還缺哪些)、`updatedAt`(最後一次寫入的時間)。一行檢查:

```bash
node -e "const s=JSON.parse(require('fs').readFileSync('/var/lib/up70/status.json','utf8'));console.log(s.phase, s.ready, 'dirty', s.persist.dirty, 'updated', Math.round((Date.now()-s.updatedAt)/1000)+'s ago')"
# → running true dirty 0 updated 2s ago
```

監控腳本看四個地方就夠:`phase`、`ready`、`persist.dirty`,以及 `updatedAt` —— 超過 10 秒沒有前進,就是行程卡住或已經不在。

另外兩種拿法,內容是同一份摘要:

- **向宿主要一行**:以 node 的 IPC 頻道拉起宿主時送訊息 `status`,stderr 多一行 `[INFO] [kernel] 狀態摘要 | {"phase":"running","uptimeMs":41230,"plugins":{"loaded":["agent","commands","transport"],"failed":0},…}`(壓成一行)。監督程式 [supervise.mjs](../examples/headless/supervise.mjs) 把它變成在標準輸入打 `status`。
- **嵌入用法**:自己的程式裡呼叫 `kernel.status()`,回傳同一份物件(README「無頭內核」)。

### 9.3 欄位說明

除了 `pending`、`dirty`、`retrying`、`restarts`(目前的狀態),計數都是**從啟動以來的累計**,不歸零(熱重載插件也不歸零)。

| 欄位 | 意思 |
|---|---|
| `phase` | `created` → `starting` → `running` → `stopping` → `stopped`。關機失敗時停在 `stopping` |
| `uptimeMs` | 進入 `running` 以來的毫秒數(其他階段是 0)。狀態檔裡的是最後一次寫入當時的值 |
| `versions` | 執行中這顆核心的版本:`ancp`、`ancpMajor`、`pluginApi`、`layout`、`frames`。各版本的意義與相容規則見 [versioning.md](versioning.md) |
| `plugins.loaded`、`plugins.failed` | 載入成功的插件 id(載入順序);載入失敗的數量(原因在日誌) |
| `endpoints.registered` | 已註冊的端點數(平台端點也算) |
| `endpoints.pending` | 所有端點佇列裡等著派送的批次總數 —— **積壓** |
| `endpoints.items[]` | 每個端點的 `id`、`kind` 與自己的 `pending` |
| `endpoints.delivered` | 派送成功的次數(每個端點各算一次) |
| `endpoints.dropped` | 佇列已滿(`UP70_MAX_QUEUE_DEPTH`)被略過的派送次數;**不補送** |
| `endpoints.timedOut` | 超過派發期限(`UP70_DELIVER_TIMEOUT_MS`)的次數;對方可能已經做完 |
| `endpoints.circuitBroken`、`endpoints.suppressed` | 熔斷的次數;熔斷期間被略過的批次數(一批 = 一次派給所有端點的端點回覆)。**不補送** |
| `endpoints.errors` | 派送錯誤的總次數:丟出例外、略過、逾時、熔斷各算一次 |
| `gates.registered`、`asked`、`claimed` | 閘門的數量;詢問閘門的次數(每一則訊息問過幾個閘門就算幾次);被認領的訊息數 |
| `gates.timedOut`、`replayAskFaults`、`errors` | peek / handle 逾時的次數(沒有設期限就不會有);冷啟動重播時詢問失敗的次數;錯誤的總次數 |
| `persist.channels` | 已載入的頻道數 |
| `persist.dirty` | 有變動、還沒寫成功的頻道數 —— **待寫入** |
| `persist.retrying` | 落盤失敗過、還在退避重試(還沒用盡)的頻道數 |
| `persist.failures`、`persist.exhausted` | 落盤失敗的總次數;重試用盡的次數 |
| `persist.lastOkAt` | 最近一次寫成功的時間(毫秒時間戳;從未成功是 `null`) |
| `persist.lastErrorCode` | 最近一次失敗的類別:作業系統的錯誤碼(`ENOSPC` …),其次錯誤的類型名稱;訊息本身只在日誌裡 |
| `persist.duplicateAppends` | `ctx.appendTopicEntry` 因 `id` 已存在而略過的次數(累計)。重送造成的略過是正常的;持續上升代表某支插件重複使用 `id` —— 之後的寫入都被略過了 |
| `guards.strategyTimeouts` | 非同步分群策略的 `decide` 超過 `UP70_STRATEGY_TIMEOUT_MS`、退回內建規則的次數(累計)。內建策略是同步的,所以這個數字平常是 0;持續上升代表某支策略太慢或掛了 |
| `guards.lastStop` | 最近一次關機的紀錄(還沒關過機是 `null`):`reason`(呼叫 `kernel.stop()` 的原因,例如 `SIGTERM`)、`clean`(全部步驟都在期限內完成而且落盤成功)、`timedOutSteps`(逾時的步驟名,空陣列 = 沒有逾時;名稱:先等進行中的 `start` 是 `start`,其餘見 §9.2 的收尾順序:`notifyStopping`、`pauseIncoming`、`quiesce`、`flush`、`gateway`、`userService`、`endpoints`、`drainExternal`、`detach`、`unload`、`dispose`、`adapters`)、`durationMs`(這次關機花的毫秒數) |
| `components.<插件 id>` | 插件經 `ctx.provideStatus` 公開的部分([plugins.md](plugins.md) §6)。不是普通物件 → `{"invalid": true}`;超過 16 KiB → `{"oversized": true}`;取的時候拋錯 → `{"unavailable": true}` |
| `components.transport.mode` | 第一方傳輸插件:`standby`(沒有任何傳輸設定)、`dry-run`(`UP70_DRY_RUN=1`)、`active` |
| `components.transport.links[]` | 每條連結的現況,見下表 |

| 連結的欄位 | 意思 |
|---|---|
| `name` | 連結的名稱:`stdio:<名稱>`、`connect:<位址>`、`listen:<位址>`、`http:<模式>` |
| `state` | `idle`(還沒開始)、`connecting`、`online`、`offline`(剛斷線或連線失敗)、`backoff`(等著重連)、`down`(重連已達上限,不再試)、`stopped`(關機) |
| `restarts` | 這一輪連上之前重連了幾次(連線穩定超過 30 秒之後的斷線會讓它歸零) |
| `closes` | 斷線與連線失敗的累計次數 |
| `reason` | 最近一次斷線的原因或連線失敗的成因(與日誌裡是同一段文字;上線時是 `null`) |
| `serviceId` | 對端宣告的服務(還沒交握時是 `null`) |
| `rttMs`、`maxRttMs` | 最近一次心跳的來回時間;這條連線量到的最大值(毫秒)。心跳預設每 10 秒一次(`UP70_TRANSPORT_HEARTBEAT_MS`),所以 `rttMs` 不會比它更新;還沒量到時是 `null` 與 `0` |

### 9.4 現在的設定取捨

預設值偏向「不漏、不打斷」,而三個基本期限預設都開(派發 30 秒、非同步分群策略 5 秒、關機 8 秒):慢或卡住的東西最多等到期限、超過才切斷並留下記錄。各項如下(設定表的全貌見 [README](../README.md#設定)):

| 設定 | 預設 | 現在的行為 | 代價;要改的話 |
|---|---|---|---|
| `UP70_GATE_PEEK_TIMEOUT_MS` | 500 | 閘門的 peek 超過 500 毫秒就**放行**:訊息繼續往下走,記一次 `gates.timedOut` 與一行錯誤 | 慢的閘門來不及認領的指令,被當成一般訊息歸檔(不補認領) |
| `UP70_GATE_HANDLE_TIMEOUT_MS` | 0(不限時) | 認領之後的處理愛做多久就多久 | 閘門卡住時那一則永遠沒有回應,而且**沒有任何計數**(沒有期限就沒有逾時)。設了期限,逾時只記計數與一行錯誤,那一則維持不歸檔 |
| `UP70_DELIVER_TIMEOUT_MS` | 30000(30 秒) | 端點的 deliver 超過 30 秒就記一次 `timedOut` 與一行錯誤,並釋放該端點的序列(後續派送照常) | 慢於 30 秒的端點(合法的長工作)會被當成逾時—— 要自己調高,或設 `0` 回到不限時。**逾時不保證取消**:背景的工作照樣做完、回應照樣寫進話題(§9.5 第 4 幕),所以逾時之後要對帳(§8.4) |
| `UP70_STRATEGY_TIMEOUT_MS` | 5000(5 秒) | 非同步的策略 `decide` 超過 5 秒就計數(`guards.strategyTimeouts`)、記一行,由內建規則當下決定這一則;遲來的決定略過 | 很慢的策略會有一部分訊息走內建規則;要給它更多時間就調高,或設 `0` 回到不限時。內建策略是同步的,不受影響 |
| `UP70_MAX_QUEUE_DEPTH` | 0(無上限) | 慢端點的積壓沒有上限:不會漏,記憶體隨積壓上升 | 設了上限,佇列滿了就略過那一次派送(`dropped`,各記一行錯誤),**不補送** |
| `UP70_BREAKER_LIMIT`、`UP70_BREAKER_WINDOW_MS` | 64、10000 | 單一話題 10 秒內超過 64 則端點回覆就熔斷:記一次 `circuitBroken`,那個話題在這個時間窗內剩下的批次全部略過(`suppressed`) | 防止端點互相回覆的結構性保險;被略過的批次**不補送**。正常的對話離這個門檻很遠 |
| `UP70_PERSIST_DELAY_MS` | 300 | 訊息進來後 300 毫秒才落盤(防抖) | 這半秒內 `persist.dirty` 大於 0 是正常的 |
| `UP70_PERSIST_RETRY_MAX`、`UP70_PERSIST_RETRY_BASE_MS` | 3、200 | 落盤失敗退避重試 3 次(200、400、800 毫秒);第 4 次還是失敗就放棄,等下一次觸發 | 用盡之後不會自己再試(§9.1) |
| `UP70_STOP_TIMEOUT_MS` | 8000 | 關機的總期限:每個步驟以剩餘期限為界,逾時的就記下並跳過、其餘收尾照做;每個插件回呼與服務釋放另以 1 秒為限。全部乾淨才 `stopped`,否則停在 `stopping` 並以 `ERR_UP70_STOP_TIMEOUT` 拒絕(`guards.lastStop` 記下逾時的步驟) | 預設對正常的關機(數十毫秒到數秒)而言很寬鬆;端點卡在 `deliver`、插件回呼不返回這類「關不掉」的情況,以前會讓行程永遠等下去,現在最多等到期限。**代價**:比 1 秒慢的 `teardown` / `onTeardown` / `onStopping` 或服務 `dispose()` 會被切斷(記一次逾時;要更長沒有旋鈕 —— 收尾回呼應該很快返回,慢的工作放進端點並在關機預告時收手)。真的需要無限長時間的收尾,把 `UP70_STOP_TIMEOUT_MS` 設成 `0`,但 1 秒的單一回呼上限仍然在 |

**合成負載的記錄。**底下是 §9.5 的演練在這一台開發機上(Windows、Node.js 26.13、單執行緒)的數字:每一則都走完接收、閘門、分群、歸檔、派發與落盤,端點是假的(只有指定的延遲)。**這是量級,不是保證** —— 換機器、換訊息長度、換端點都會不同。

| 情境 | 輸入 | 最大積壓 | 排空 | 失敗 | 記憶體峰值 |
|---|---|---|---|---|---|
| 兩個立刻回覆的端點,各 1000 則 | 約 295 則/秒,3.4 秒 | 0 | 0 | 0 | +55 MB |
| 一個慢端點(每則 5 毫秒)+ 一個快端點,佇列無上限 | 約 295 則/秒,3.4 秒 | 999 | 約 7 秒 | 0 | +1.5 ~ 2 MB |
| 同上,佇列上限 100 | 同上 | 99 | —— | 略過 926(送達 1074) | —— |
| 一個卡住的端點(每則 1.5 秒),派發期限 300 毫秒 | 6 則 | —— | —— | 逾時 6;快的端點照常送達 6 | —— |
| 兩個互相回覆的端點 | 1 則 | 0 | 0 | 熔斷 1 次,略過 2 個批次(跳開前已回覆 66 則) | —— |
| 落盤失敗(測試儲存層,磁碟滿) | 1 則 | —— | —— | 失敗 3 次後寫成功,1.4 秒 | —— |

- **輸入速率是演練灌訊息的速率**:每一則約 3.4 毫秒,是「接收 → 閘門 → 分群 → 歸檔 → 排入派發」這一整段在這台機器上的成本(落盤在背景)。同一個話題越大越慢(量到的一例:3000 則時約 4.3 毫秒)。**輸入長期高於這個速率,積壓就必然上升。**
- **記憶體**:第一幕的 +55 MB 大多是引擎自己的(強制回收之後 JS 堆積只有約 8 MB),而且留著不還給系統;之後同樣的負載各輪再上升 1 ~ 19 MB 不等。積壓本身很便宜:1000 則約 2 MB。
- **慢端點不影響別人**:慢端點的積壓堆到 999 時,快端點的最大積壓是 0(每個端點各有一條佇列)。

**情境建議。**

| 你的情境 | 建議 |
|---|---|
| 個人或小團隊;訊息量遠低於每秒兩百則;端點都在本機或近端 | 全部維持預設。積壓時只需要等;以狀態檔盯 `ready` 與 `persist.dirty` |
| 端點會呼叫外部服務(模型、資料庫、別的機器),可能變慢或卡住 | 派發期限預設 30 秒:超過就記一次 `timedOut`、後續不堵,要對帳(§8.4)。常態慢於 30 秒的端點把 `UP70_DELIVER_TIMEOUT_MS` 調高(或設 0 不限時)。端點自己要在關機預告時收手([plugins.md](plugins.md) 的 `ctx.onStopping`) |
| 分群策略委託給外部服務(非同步的策略) | 策略期限預設 5 秒:超過時這一則由內建規則接手;盯 `guards.strategyTimeouts`(持續上升 = 策略太慢或掛了)。要給它更多時間就調高 `UP70_STRATEGY_TIMEOUT_MS`,0 = 不限時 |
| 記憶體有上限的環境(小容器),或訊息會突然大量湧入 | 設 `UP70_MAX_QUEUE_DEPTH`(例:`1000`):記憶體有上界,代價是超額略過不補送 —— 盯 `dropped`,別讓它長期大於 0 |
| 輸入長期高於處理速率 | 預設下不漏,但記憶體會隨積壓上升。先在自己的機器上以 `node tools/health-drill.mjs --scale 3` 量一次(約一分鐘),再考慮多實例 |
| 資料落在空間緊的磁碟、網路磁碟或容器的磁碟區 | 盯磁碟空間與 `persist.exhausted`:它大於 0 之後核心不再自動重試,要人排除原因 |

### 9.5 演練:可重跑的隔離測試

```bash
node tools/health-drill.mjs
```

它把這一章的三種情況以合成負載跑一遍,六幕:基準、慢端點積壓、佇列上限、卡住的端點與逾時、熔斷、落盤失敗。不連網、不起子進程,只用嵌在這個行程裡的內核與假端點;資料目錄在系統暫存,跑完自己收掉。不需要 Bash、`node_modules/` 或任何設定,約 25 秒。**不碰 repo 的 `.env`、`tempjson/` 與 `plugins/`**;報表只有計數、時間與識別字。結束碼:0 全部通過;1 有步驟失敗;2 用法錯誤。

應該看到(照錄;**數字每次不同,看的是量級與趨勢** —— 這裡的數字就是 §9.4 那一張表的來源):

```
健康狀態的隔離演練(合成負載;數字每次不同,看的是量級與趨勢)
[1] 基準:兩個立刻回覆的端點
  PASS  快的端點幾乎不積壓、沒有失敗、全部送達  — {"訊息":1000,"輸入":"295 則/秒","輸入歷時":"3386 毫秒","記憶體峰值":"+54.8 MB","最大積壓":0,"排空":"0 毫秒","失敗":0}
[2] 一個慢端點(每則 5 毫秒),佇列沒有上限(預設)
  PASS  積壓看得到(最大積壓至少是訊息數的三成),慢端點的那一份最後全部送達、沒有失敗  — {"訊息":1000,"輸入":"295 則/秒","輸入歷時":"3391 毫秒","記憶體峰值":"+1.5 MB","最大積壓":999,"排空":"6955 毫秒","失敗":0}
  INFO  記憶體峰值(積壓的成本;行程的 RSS,每次不同)  — {"訊息":1000,"峰值":"+1.5 MB"}
[3] 同一個慢端點,佇列上限 100(UP70_MAX_QUEUE_DEPTH)
  PASS  積壓不超過上限 100  — {"最大積壓":99}
  PASS  超額的派發被略過並計數:略過大於 0、錯誤數 = 略過數、略過 + 送達 = 兩份  — {"略過":926,"送達":1074,"逾時":0}
[4] 一個卡住的端點(每則 1.5 秒),派發期限 300 毫秒(UP70_DELIVER_TIMEOUT_MS)
  PASS  每一次都記成逾時(6 次),錯誤數也是 6;快的端點照常送達 6 則  — {"逾時":6,"錯誤":6,"送達":6}
  PASS  逾時不保證取消:背景的工作照樣做完(6 次)  — {"做完":6}
[5] 兩個互相回覆的端點:熔斷跳開、循環停下來
  PASS  熔斷跳開 1 次,循環在時間窗的額度用完時停下來(積壓歸零);之後的批次被略過並計數  — {"熔斷":1,"略過批次":2}
  INFO  熔斷前的端點回覆(上限 64 則 / 10 秒)  — {"回覆":66}
[6] 落盤失敗(測試儲存層:磁碟滿 ENOSPC;退避間隔是預設的 200 / 400 / 800 毫秒)
  PASS  失敗 3 次之後寫成功:告警 3 行(都說將退避重試)、失敗計數 3、類別 ENOSPC、待寫入回到 0、磁碟上讀得到  — {"告警":3,"失敗":3,"類別":"ENOSPC","待寫入":0,"讀回":1}
  PASS  一直失敗到重試用盡(第 4 次):告警說明已達重試上限、待寫入維持 1、沒有排定中的重試  — {"失敗":4,"用盡":1,"待寫入":1,"重試中":0}
  PASS  恢復之後,下一則訊息的落盤把兩則一起寫出去,重新讀回(計數是累計的,不歸零)  — {"讀回":2}
演練通過 ✓(10 項)
```

「還沒就緒」不在演練裡(它要一個真的晚起來的對端):§9.2 的「試一次」就是它的演練,自動測試釘在 `test/health.test.js`。`--scale <倍率>`(0.1 ~ 10)調整第 1–3 幕的訊息數。第一次部署之後、換過端點或機器之後、懷疑變慢或漏送時,各跑一次。

## 10. 還沒寫進手冊的

- **Linux 主機與容器的實測**:§3.5、§3.6 的範例,以及 §7 以 Linux 路徑書寫的命令,都還沒有實跑(§1.1)。
- **跨版本的對端通信**(新舊版本的核心、worker 或插件互通)沒有實測;§7.5 的相容表只涵蓋資料檔。
- **跨機器的 ANCP 連線**沒有實測:§8 只在本機迴圈上跑過。具名管線、Unix socket、核心端監聽的方向、HTTP 橋都沒有做成部署步驟(§8.1)。
- **長期運行沒有實測**:狀態摘要在合成負載下量過(§9.4),但沒有連續跑過數天以上 —— 記憶體的長期走勢、日誌的累積與輪替、磁碟空間的成長都沒有量過。連線的現況(上線、退避中、已放棄、重連次數、心跳的來回時間)已經在狀態摘要裡(§9.3);斷線期間的訊息仍然不逐則記日誌(不補送是設計,§8.4)。
- **接上服務管理器或容器本身的健康檢查**(系統的看門狗、映像的 `HEALTHCHECK`)沒有做成範例:狀態檔已經夠用(§9.2 的一行檢查),但接上去的步驟未實測。
- **個別使用者插件**的日誌與狀態怎麼備份,看它自己的說明 —— [plugins.md](plugins.md) §6 要求每支插件列出讀寫目錄與停用後殘留。

嵌入式用法(自己的程式掛一顆內核)見 README 的「無頭內核」與 [architecture.md](architecture.md);跨進程接入的部署見 §8,寫 worker 見 [workers/README.md](../workers/README.md);健康狀態與長期運行見 §9。
