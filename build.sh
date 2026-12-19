#!/usr/bin/env bash
# build.sh — ncc 打包 + bundle 冒煙測試
# 產出:dist/index.js(單檔,不含 tempjson 等運行期資料、不含 plugins/ 與 plugins.d/)
#       dist/headless/index.mjs(無頭宿主:背景服務的範例入口,同樣不含插件)
#       dist/kernel/index.js(套件的公開入口:別的專案以套件名稱嵌入時的進入點;型別宣告在 dist/types/)
# 第一方插件(plugins.d/)是執行期載入、不進 bundle:部署 dist 時需一併帶上
# 用法: sh build.sh
set -e
cd "$(dirname "$0")"

echo "[build] ncc 打包中..."
npm run build

# 無頭宿主(背景服務的範例入口,examples/headless/host.mjs)同樣打包:終端機入口在標準輸入結束時關機,
# 沒有終端機的部署需要另一個入口。插件一樣是執行期載入、不進 bundle
echo "[build] ncc 打包無頭宿主(examples/headless/host.mjs → dist/headless/index.mjs)..."
npx ncc build examples/headless/host.mjs -o dist/headless

# 套件的公開入口(src/public.js)同樣打包:以套件名稱嵌入的專案,打包形式也帶得到入口,不必帶 src/。
# 打包形式的 package.json 由下面重寫(入口指向它),型別宣告一併複製進 dist/types/
echo "[build] ncc 打包公開入口(src/public.js → dist/kernel/index.js)..."
npx ncc build src/public.js -o dist/kernel
node -e '
const fs = require("node:fs");
const root = JSON.parse(fs.readFileSync("package.json", "utf8"));
fs.writeFileSync("dist/package.json", JSON.stringify({
    name: root.name, version: root.version, private: true, license: root.license, type: "module",
    main: "./kernel/index.js", types: "./types/index.d.ts",
    exports: { ".": { types: "./types/index.d.ts", default: "./kernel/index.js" }, "./package.json": "./package.json" }
}, null, 2) + "\n");
'
rm -rf dist/types
mkdir -p dist/types
cp types/index.d.ts dist/types/index.d.ts

# 冒煙測試用的暫存目錄:不論怎麼結束(含中途失敗)都清掉
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

echo "[build] bundle 冒煙測試(內核 + 第一方指令插件:驗內核本身;資料與使用者插件目錄隔離)..."
# 使用者插件目錄指向空目錄;第一方目錄明確指向 repo 的 plugins.d(從 repo 根執行,相對路徑可達)
# 結束碼先接住再判定:sh 之下 $(…) 內的非 0 結束碼會讓整個指令稿靜默中止,看不到任何 FAIL
data="$work/data"; plug="$work/plugins"; mkdir -p "$data" "$plug"
code=0
out=$(printf '!ping\n你好\n/quit\n' | UP70_DATA_DIR="$data" UP70_PLUGINS_DIR="$plug" UP70_PLUGINS_D_DIR="$PWD/plugins.d" node dist/index.js 2>&1) || code=$?
rm -rf "$data" "$plug"

fail=0
check(){ if echo "$out" | grep -q -- "$2"; then echo "  PASS  $1"; else echo "  FAIL  $1"; fail=1; fi; }
if [ "$code" -ne 0 ]; then echo "  FAIL  bundle 啟動或關機失敗(結束碼 $code)"; fail=1; fi
check "指令路徑(第一方指令插件)"   "Pong"
check "第一方插件隨 bundle 載入"    "已載入 3 個插件:agent, commands, transport"
check "傳輸層隨 bundle 待命"        "傳輸層待命"
# 預設等級不印逐則追蹤(那是 debug);終端機給人看的輸出照常
if echo "$out" | grep -q "收到訊息"; then echo "  FAIL  預設等級不該印逐則追蹤"; fail=1; else echo "  PASS  預設等級不印逐則追蹤(核心日誌有等級)"; fi

# 插件經 ctx 取得傳輸協議(ANCP §8):協議與連線階段隨核心進 bundle,插件不需要 src/
# —— 部署 dist 時一併帶上 plugins.d/ 即可。以一次性的拋棄式插件驗證,不進 repo。
# 這一次把核心日誌開到 debug,順便驗逐則追蹤在 bundle 裡照樣寫得出來
probe="$work/probe"
mkdir -p "$probe"
cat > "$probe/probe.mjs" <<'PROBE'
export default {
    id: 'smoke-probe', ancp: '1.0',
    async setup(ctx) {
        const t = ctx.transport;
        const back = t.decodeFrame(t.encodeFrame(t.FRAME.PING, { seq: 1, sentAt: 1 }));
        console.log(`[smoke-probe] ctx.api=${ctx.api} stopping=${typeof ctx.onStopping} query=${typeof ctx.listChannels}/${typeof ctx.searchTopics}/${typeof ctx.exportTopic} move=${typeof ctx.moveTopicEntry} status=${typeof ctx.provideStatus} strategy=${typeof ctx.provideStrategy} transport=${back.type}:${back.json.seq} session=${typeof t.AncpSession} msg=${typeof t.StandardMessage}`);
    }
};
PROBE
out2=$(printf '你好\n/quit\n' | UP70_LOG_LEVEL=debug UP70_DATA_DIR="$data" UP70_PLUGINS_DIR="$probe" UP70_PLUGINS_D_DIR="$PWD/plugins.d" node dist/index.js 2>&1 || true)
rm -rf "$probe"
check2(){ if echo "$out2" | grep -q -- "$2"; then echo "  PASS  $1"; else echo "  FAIL  $1"; fail=1; fi; }
check2 "插件經 ctx 取得傳輸協議(bundle 內含協議碼)" "ctx.api=1.10 stopping=function query=function/function/function move=function status=function strategy=function transport=PING:1 session=function msg=function"
check2 "對話已歸檔(box log;debug 等級)"  "box \[TALK\]"

# 無頭宿主的冒煙:打包後的 dist/headless/index.mjs 走一遍 —— 收訊(!ping 有回覆)、靜默歸檔、整批熱重載(IPC)、
# 停機後落盤、重啟讀回。駕駛員(test/_headless-harness.mjs)負責隔離:資料、插件目錄、工作目錄都在暫存;不過時印出逐項結果
out3=$(node test/_headless-harness.mjs dist/headless/index.mjs 2>&1 || true)
if echo "$out3" | grep -q -- "^HEADLESS_OK$"; then
    echo "  PASS  無頭宿主(bundle):收訊、熱重載、停機落盤、重啟讀回"
else
    echo "$out3"; echo "  FAIL  無頭宿主(bundle)的冒煙"; fail=1
fi

# 打包後的公開入口(dist/kernel/index.js):匯出的成員與原始碼的入口相同,而且建核心 → 送一則 → 關機跑得通。
# 駕駛員(test/_kernel-entry-smoke.mjs)以記憶體儲存層跑,不載插件、不讀 .env
out4=$(node test/_kernel-entry-smoke.mjs dist/kernel/index.js 2>&1 || true)
if echo "$out4" | grep -q -- "^KERNEL_ENTRY_OK$"; then
    echo "  PASS  公開入口(bundle):匯出與原始碼相同、建核心 → 送一則 → 關機"
else
    echo "$out4"; echo "  FAIL  公開入口(bundle)的冒煙"; fail=1
fi
if [ -f dist/types/index.d.ts ] && grep -q '"default": "./kernel/index.js"' dist/package.json; then
    echo "  PASS  打包形式的 package.json 與型別宣告(入口指向 dist/kernel/index.js)"
else
    echo "  FAIL  打包形式的 package.json 或 dist/types/ 不完整"; fail=1
fi

# dist 不得夾帶運行期資料或插件(外服知識不進部署包);第一方插件同樣是執行期載入
# (PluginLoader 以計算路徑動態 import),不得被打包進 bundle。
# 標記取自插件原始碼;插件改了這句回覆,這裡要跟著改 —— 寧可吵,不要靜默失效
marker='路由追蹤功能未實作'
if ! grep -q -- "$marker" plugins.d/commands.mjs; then
    echo "  FAIL  build.sh 的插件標記字串已不存在於 plugins.d/commands.mjs,請更新標記"; exit 1
fi
if ls dist/tempjson >/dev/null 2>&1 || ls dist/plugins >/dev/null 2>&1 || ls dist/plugins.d >/dev/null 2>&1 || ls dist/headless/plugins.d >/dev/null 2>&1 || ls dist/kernel/plugins.d >/dev/null 2>&1; then
    echo "  FAIL  dist 夾帶了 tempjson/、plugins/ 或 plugins.d/"; fail=1
elif grep -q -- "$marker" dist/index.js || grep -q -- "$marker" dist/headless/index.mjs || grep -q -- "$marker" dist/kernel/index.js; then
    echo "  FAIL  第一方插件被打包進 bundle(應為執行期載入)"; fail=1
else
    echo "  PASS  dist 不含 tempjson/、plugins/、plugins.d/(第一方插件為執行期載入)"
fi

if [ "$fail" -eq 0 ]; then
    echo "[build] bundle 冒煙 PASS ✓"
else
    echo "[build] bundle 冒煙 FAIL ✗"; echo "$out" | tail -10; exit 1
fi
