#!/usr/bin/env bash
# test.sh — 完整測試:單元套件(node:test,離線守衛+資料隔離)+ E2E 煙霧
# 用法: sh test.sh
set -e
cd "$(dirname "$0")"

# 暫存目錄與測試 worker:中途中止也收乾淨。這些變數只會是 mktemp -d 的產物,還沒輪到時是空的
cleanup(){
    for d in "$tmpdata" "$e2edata" "$e2eplug" "$batchdata" "$actdata" "$gatedata" "$gateplug" "$dmgdata" "$verdata" "$te2e"; do
        if [ -n "$d" ]; then rm -rf "$d"; fi
    done
    if [ -n "${wpid:-}" ]; then kill "$wpid" 2>/dev/null || true; fi
}
trap cleanup EXIT

echo "[test] 單元套件(node:test,離線守衛開啟,資料目錄隔離)..."
tmpdata=$(mktemp -d)
# 測試檔由 shell 展開,不把目錄交給 node --test:Node.js 24.22(Windows)把目錄引數當成檔案去執行
# (Cannot find module '…\test'),整個指令稿在第一段就中止
UP70_DATA_DIR="$tmpdata" node --test test/*.test.js
rm -rf "$tmpdata"

echo "[test] E2E 煙霧(內核 + 第一方指令插件:終端機流程;資料目錄隔離,不動真實 tempjson)..."
# 使用者插件目錄指向空目錄:E2E 不受本機 plugins/ 內容影響;
# 第一方目錄明確指向 repo 的 plugins.d —— 內核 + 隨附的指令插件就是使用者的預設體驗。
# 核心日誌開到 debug:逐則的追蹤行(歸檔、認領、指令成功)只在 debug 才寫出;第二次啟動用預設等級,
# 對照「預設不印逐則追蹤,終端機給人看的輸出照常」
input='!ping\n!hel\n!你好\n#general admin:;sudo purge 5\n#general user:;sudo purge 5\n你好\n/quit\n'
e2edata=$(mktemp -d); e2eplug=$(mktemp -d)
export UP70_PLUGINS_D_DIR="$PWD/plugins.d"
# 兩次啟動都接住結束碼:sh 之下 $(…) 內的非 0 結束碼會讓整個指令稿靜默中止,看不到任何 FAIL
out=$(UP70_LOG_LEVEL=debug UP70_DATA_DIR="$e2edata" UP70_PLUGINS_DIR="$e2eplug" printf "$input" | UP70_LOG_LEVEL=debug UP70_DATA_DIR="$e2edata" UP70_PLUGINS_DIR="$e2eplug" node index.js 2>&1 || true)
# 第二次啟動同一個資料目錄:驗證重啟後開新話題保留第一次落盤內容且 ID 遞增
out2=$(UP70_DATA_DIR="$e2edata" UP70_PLUGINS_DIR="$e2eplug" printf '跨重啟全新話題驗證\n/quit\n' | UP70_DATA_DIR="$e2edata" UP70_PLUGINS_DIR="$e2eplug" node index.js 2>&1 || true)
restart_ok=$(UP70_DATA_DIR="$e2edata" node --input-type=module -e "
import ContextBoxFile from './src/core/box/ContextBoxFile.js';
const { topics } = await ContextBoxFile.loadTopics('general');
const texts = topics.flatMap(t => t.msgs.map(m => m.content));
const ids = new Set(topics.map(t => t.topicId));
if (topics.length >= 2 && ids.size === topics.length && texts.includes('你好') && texts.includes('跨重啟全新話題驗證')) {
    console.log('RESTART_OK');
} else {
    console.error('RESTART_FAIL', topics.length, [...ids], texts);
}
" 2>&1)
# 冷啟動重播比照線上路徑:線上會判為指令的內容(與其機器人回覆)不進話題
cmd_ok=$(UP70_DATA_DIR="$e2edata" node --input-type=module -e "
import ContextBoxFile from './src/core/box/ContextBoxFile.js';
const { topics } = await ContextBoxFile.loadTopics('general');
const texts = topics.flatMap(t => t.msgs.map(m => String(m.content)));
console.log(texts.some(t => t.startsWith('!') || t.startsWith(';') || t.includes('Pong')) ? 'CMD_ARCHIVED ' + JSON.stringify(texts) : 'NO_CMD');
" 2>&1 || true)
# 整批輸入(同一 tick 抵達):回覆鏈落在被回覆訊息的話題
batchdata=$(mktemp -d)
printf '#general alice:想在陽台種薄荷\n#general bob:無人機圖傳訊號斷線\n#general alice:薄荷需要多少陽光\n#general bob:>>我也遇到斷線\n/quit\n' | UP70_DATA_DIR="$batchdata" UP70_PLUGINS_DIR="$e2eplug" node index.js >/dev/null 2>&1 || true
batch_ok=$(UP70_DATA_DIR="$batchdata" node --input-type=module -e "
import ContextBoxFile from './src/core/box/ContextBoxFile.js';
const { topics } = await ContextBoxFile.loadTopics('general');
const groups = topics.map(t => t.msgs.map(m => String(m.content)));
const mint = groups.find(msgs => msgs.includes('想在陽台種薄荷')) ?? [];
console.log(mint.includes('薄荷需要多少陽光') && mint.includes('我也遇到斷線') && groups.some(msgs => msgs.length === 1 && msgs[0] === '無人機圖傳訊號斷線') ? 'BATCH_OK' : 'BATCH_FAIL ' + JSON.stringify(groups));
" 2>&1 || true)
# 活動事件:/join 與 /pin 以 kind = 'activity' 歸檔進話題(對歸屬靜默),重啟後還在。
# 判型的追蹤行是 debug:這一段把核心日誌開到 debug
actdata=$(mktemp -d)
out3=$(printf '#general alice:想在陽台種薄荷\n/join #general\n/pin\n#general bob:薄荷需要多少陽光\n/quit\n' | UP70_LOG_LEVEL=debug UP70_DATA_DIR="$actdata" UP70_PLUGINS_DIR="$e2eplug" node index.js 2>&1 || true)
printf '跨重啟後的新訊息\n/pin\n/quit\n' | UP70_DATA_DIR="$actdata" UP70_PLUGINS_DIR="$e2eplug" node index.js >/dev/null 2>&1 || true
act_ok=$(UP70_DATA_DIR="$actdata" node --input-type=module -e "
import ContextBoxFile from './src/core/box/ContextBoxFile.js';
const { topics } = await ContextBoxFile.loadTopics('general');
const msgs = topics.flatMap(t => t.msgs);
const acts = msgs.filter(m => m.kind === 'activity');
const mint = topics.find(t => t.msgs.some(m => m.content === '想在陽台種薄荷'));
const kinds = mint ? mint.msgs.map(m => m.kind === 'activity' ? 'A' : 'M').join('') : '';
const human = msgs.filter(m => m.kind !== 'activity').length;
console.log(acts.length === 3 && new Set(acts.map(a => a.activity)).size === 2 && kinds === 'MAAM' && human === 3 ? 'ACT_OK' : 'ACT_FAIL ' + JSON.stringify(topics.map(t => t.msgs.map(m => [m.kind, m.activity]))));
" 2>&1 || true)
# 閘門:插件在歸檔前認領訊息(? 開頭)→ 不歸檔、不派發,ctx.reply 不經話題直接回到平台
gatedata=$(mktemp -d); gateplug=$(mktemp -d)
cat > "$gateplug/gate-demo.mjs" <<'PLUGINSRC'
export default {
    id: 'gate-demo', ancp: '1.0',
    async setup(ctx) {
        ctx.registerGate({
            id: 'ask',
            peek: message => message.content.startsWith('?'),
            handle: message => ctx.reply(message, '閘門回覆:' + message.content.slice(1))
        });
    }
};
PLUGINSRC
# 認領的追蹤行是 debug:這一段同樣把核心日誌開到 debug
out4=$(printf '?今天星期幾\n#general alice:這是一般對話\n/quit\n' | UP70_LOG_LEVEL=debug UP70_DATA_DIR="$gatedata" UP70_PLUGINS_DIR="$gateplug" node index.js 2>&1 || true)
# 設錯的環境變數:擋在啟動之前(結束碼 1),逐項指出變數與規則,訊息不含值(見 src/core/settings.js)
# 子殼層裡先 set +e:sh(POSIX 模式)之下 $(…) 會繼承 set -e,非 0 的結束碼會讓整個指令稿靜默中止
out5=$(set +e; UP70_DATA_DIR="$gatedata" UP70_PLUGINS_DIR="$gateplug" UP70_JOIN_THRESHOLD=not-a-number UP70_BREAKER_LIMIT=0 node index.js 2>&1; echo "exit=$?")
gate_ok=$(UP70_DATA_DIR="$gatedata" node --input-type=module -e "
import ContextBoxFile from './src/core/box/ContextBoxFile.js';
const { topics } = await ContextBoxFile.loadTopics('general');
const msgs = topics.flatMap(t => t.msgs);
console.log(msgs.length === 1 && msgs[0].content === '這是一般對話' ? 'GATE_OK' : 'GATE_FAIL ' + msgs.length);
" 2>&1 || true)
# 損壞的容器檔:先放一份被截斷的 .cbox 再啟動 —— 啟動時通報原因與原檔的去處,原檔改名保留(位元組相同),新的檔案是完好的
dmgdata=$(mktemp -d)
printf '#general alice:截斷之前的舊內容\n/quit\n' | UP70_DATA_DIR="$dmgdata" UP70_PLUGINS_DIR="$e2eplug" node index.js >/dev/null 2>&1 || true
node --input-type=module -e "
import fs from 'node:fs';
const file = process.argv[1] + '/general.cbox';
const bytes = fs.readFileSync(file);
fs.writeFileSync(file, bytes.subarray(0, bytes.length - 20));     // 檔尾被切掉:根容器宣告的長度超出檔案
fs.writeFileSync(process.argv[1] + '/planted.bin', bytes.subarray(0, bytes.length - 20));
" "$dmgdata"
out6=$(printf '#general bob:損壞之後的新內容\n/quit\n' | UP70_DATA_DIR="$dmgdata" UP70_PLUGINS_DIR="$e2eplug" node index.js 2>&1 || true)
dmg_ok=$(UP70_DATA_DIR="$dmgdata" node --input-type=module -e "
import fs from 'node:fs';
import ContextBoxFile from './src/core/box/ContextBoxFile.js';
const dir = process.env.UP70_DATA_DIR;
const kept = fs.readdirSync(dir).filter(f => /^general\.cbox\.damaged-\d{8}-\d{6}$/.test(f));
const same = kept.length === 1 && fs.readFileSync(dir + '/' + kept[0]).equals(fs.readFileSync(dir + '/planted.bin'));
const { topics, damage } = await ContextBoxFile.loadTopics('general');
const count = topics.reduce((n, t) => n + t.msgs.length, 0);
console.log(same && damage === null && count === 1 ? 'DAMAGE_OK' : 'DAMAGE_FAIL ' + kept.length + ' ' + JSON.stringify(damage) + ' ' + count);
" 2>&1 || true)
# 容器檔驗證:doctor.sh --verify 逐一檢查 *.cbox(唯讀)—— 完好的檔案通過;位元組被改過的檔案擋下(結束碼 1)
verdata=$(mktemp -d)
printf '#general alice:驗證之前的內容\n/quit\n' | UP70_DATA_DIR="$verdata" UP70_PLUGINS_DIR="$e2eplug" node index.js >/dev/null 2>&1 || true
ver_ok=$(set +e; UP70_DATA_DIR="$verdata" sh doctor.sh --verify 2>&1; echo "exit=$?")
node --input-type=module -e "
import fs from 'node:fs';
const file = process.argv[1] + '/general.cbox';
const bytes = fs.readFileSync(file);
bytes[Math.floor(bytes.length / 2)] ^= 0x01;                    // 內容中間改一個位元
fs.writeFileSync(file, bytes);
" "$verdata"
ver_bad=$(set +e; node tools/verify-cbox.mjs "$verdata" 2>&1; echo "exit=$?")
ver_usage=$(set +e; sh doctor.sh --bogus 2>&1; echo "exit=$?")
rm -rf "$e2edata" "$e2eplug" "$batchdata" "$actdata" "$gatedata" "$gateplug" "$dmgdata" "$verdata"
fail=0
check(){ if echo "$out" | grep -q -- "$2"; then echo "  PASS  $1"; else echo "  FAIL  $1"; fail=1; fi; }

check "指令分流: !ping"            "Pong"
check "模糊比對: !hel"             "\[執行成功\] hel"
check "中文別名: !你好"            "\[執行成功\] 你好"
check "管理指令: admin 放行+purge"  "已清除 5 條訊息"
check "權限阻擋: user 被擋"         "需要管理員權限"
check "box head log 輸出"          "box \[TALK\]"
check "第一方插件隨內核載入"        "已載入 3 個插件:agent, commands, transport"
check "傳輸層未設定時待命"          "傳輸層待命"
# 日誌接軌:逐則的追蹤行是 debug —— 第一次啟動開到 debug,追蹤行在,而且只有頻道 id、沒有作者名;
# 第二次啟動是預設等級:不印逐則追蹤,核心日誌帶時間戳與等級,終端機給人看的輸出照常
if echo "$out" | grep -q "作者:"; then echo "  FAIL  逐則日誌出現作者名"; fail=1; else echo "  PASS  逐則日誌沒有作者名(只有頻道 id)"; fi
if echo "$out2" | grep -q "收到訊息"; then echo "  FAIL  預設等級不該印逐則追蹤"; fail=1; else echo "  PASS  預設等級不印逐則追蹤(UP70_LOG_LEVEL=debug 才印)"; fi
if echo "$out2" | grep -qE '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} \[INFO\] \[kernel\] 已載入 3 個插件'; then echo "  PASS  核心日誌帶時間戳與等級"; else echo "  FAIL  核心日誌的格式不對: $out2"; fail=1; fi
if echo "$out2" | grep -q "\[mock-cli\] 開始輸入訊息"; then echo "  PASS  終端機給人看的輸出預設仍然看得到"; else echo "  FAIL  終端機的開場說明不見了: $out2"; fail=1; fi
if echo "$restart_ok" | grep -q "RESTART_OK"; then echo "  PASS  跨重啟話題共存(.cbox 新舊皆在)"; else echo "  FAIL  跨重啟話題共存: $restart_ok"; fail=1; fi
if echo "$cmd_ok" | grep -q "NO_CMD"; then echo "  PASS  冷啟動重播比照線上:指令內容不歸檔"; else echo "  FAIL  指令內容不歸檔: $cmd_ok"; fail=1; fi
if echo "$batch_ok" | grep -q "BATCH_OK"; then echo "  PASS  整批輸入:回覆鏈落在被回覆訊息的話題"; else echo "  FAIL  整批輸入: $batch_ok"; fail=1; fi
if echo "$out3" | grep -q "box \[ACTV\]"; then echo "  PASS  活動事件判型: /join 與 /pin 走 ACTV"; else echo "  FAIL  活動事件判型: 未見 ACTV box"; fail=1; fi
if echo "$act_ok" | grep -q "ACT_OK"; then echo "  PASS  活動事件歸檔: 前後話語的歸屬不變,重啟後活動還在"; else echo "  FAIL  活動事件歸檔: $act_ok"; fail=1; fi
if echo "$out4" | grep -q "閘門認領 | 閘門: gate-demo:ask"; then echo "  PASS  閘門認領: ? 開頭的訊息由使用者插件的閘門處理,不歸檔"; else echo "  FAIL  閘門認領: 未見認領紀錄"; fail=1; fi
if echo "$out4" | grep -q "閘門回覆:今天星期幾"; then echo "  PASS  直接回覆: ctx.reply 不經話題回到平台"; else echo "  FAIL  直接回覆: 平台未收到閘門回覆"; fail=1; fi
if echo "$gate_ok" | grep -q "GATE_OK"; then echo "  PASS  閘門認領的訊息不歸檔,其餘照常"; else echo "  FAIL  閘門歸檔: $gate_ok"; fail=1; fi
if echo "$out5" | grep -q "^exit=1$" && echo "$out5" | grep -q "設定錯誤:UP70_JOIN_THRESHOLD" && echo "$out5" | grep -q "設定錯誤:UP70_BREAKER_LIMIT"; then echo "  PASS  設錯的環境變數:啟動前擋下、結束碼 1,逐項指出變數與規則"; else echo "  FAIL  設錯的環境變數: $out5"; fail=1; fi
if echo "$out5" | grep -q "not-a-number"; then echo "  FAIL  設定錯誤的訊息不該含值: $out5"; fail=1; else echo "  PASS  設定錯誤的訊息不含設定的值"; fi
if echo "$out6" | grep -q "容器檔有損壞或讀不到" && echo "$out6" | grep -q "原檔會在下一次落盤前改名保留"; then echo "  PASS  損壞的容器檔:啟動時通報原因與原檔的去處"; else echo "  FAIL  損壞的容器檔的通報: $out6"; fail=1; fi
if echo "$dmg_ok" | grep -q "DAMAGE_OK"; then echo "  PASS  損壞的容器檔:原檔完整保留、新的檔案是完好的"; else echo "  FAIL  損壞的容器檔的保留: $dmg_ok"; fail=1; fi
if echo "$ver_ok" | grep -q "✓ general.cbox: 完好" && ! echo "$ver_ok" | grep -q "✗"; then echo "  PASS  容器檔驗證:doctor.sh --verify —— 內核寫出的檔案驗得起來"; else echo "  FAIL  容器檔驗證: $ver_ok"; fail=1; fi
if echo "$ver_bad" | grep -q "✗ general.cbox: 有損壞" && echo "$ver_bad" | grep -q "^exit=1$"; then echo "  PASS  容器檔驗證:改過一個位元組就擋下、結束碼 1"; else echo "  FAIL  容器檔驗證(改過的檔案): $ver_bad"; fail=1; fi
if echo "$ver_usage" | grep -q "^exit=2$" && echo "$ver_usage" | grep -q "用法"; then echo "  PASS  doctor.sh:不認得的選項 → 結束碼 2、印出用法"; else echo "  FAIL  doctor.sh 的用法檢查: $ver_usage"; fail=1; fi

# ── 跨進程傳輸(端到端):真實的 node index.js + 另一個進程的 worker ──────────────
# 人類訊息從終端機進 → 內核 → 傳輸層(ANCP §8)→ worker → 寫回話題 → 回覆回到終端機。
# 駕駛員等「遠端端點已註冊」出現指定次數才送訊息(拉起子進程、交握都需要時間),再等預期的回應。
# stdio 子進程受信任(不必 token);TCP 是網路傳輸,必須設 UP70_TRANSPORT_TOKEN(只走 127.0.0.1 迴圈)。
# 資料與使用者插件目錄同樣隔離;核心日誌開到 debug,駕駛員才有「已註冊」可等
echo "[test] 跨進程傳輸 E2E(真實內核 + 另一個進程的 worker:stdio Node、stdio Python、TCP、崩潰重啟)..."
te2e=$(mktemp -d)
cat > "$te2e/drive.mjs" <<'DRIVER'
// drive.mjs — 跨進程傳輸端到端的駕駛員:以子進程執行真實的內核(index.js),
// 逐步送出終端機訊息 —— 每一步都等「就緒樣式」累積出現指定次數才送 —— 最後等預期的輸出出現。
// 用法:node drive.mjs <內核入口> <就緒樣式> <期望輸出樣式> <逾時ms> -- <就緒次數> <訊息列> [<就緒次數> <訊息列> …]
// 結果以一行回報:DRIVE_OK,或 DRIVE_FAIL <診斷>(附內核的完整輸出)。環境變數原樣傳給內核。
import { spawn } from 'node:child_process';
import path from 'node:path';

const sep = process.argv.indexOf('--');
const [entry, readyText, expectText, timeoutText = '30000'] = process.argv.slice(2, sep === -1 ? undefined : sep);
const steps = process.argv.slice(sep + 1);
const readyRe = new RegExp(readyText, 'g');
const expectRe = new RegExp(expectText);
const timeoutMs = Number(timeoutText);
const root = path.dirname(entry);

const child = spawn(process.execPath, [entry], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
let out = '';
child.stdout.on('data', d => { out += d; });
child.stderr.on('data', d => { out += d; });
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitUntil(what, done) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        if (done()) return;
        if (child.exitCode !== null) break;
        await sleep(40);
    }
    throw new Error(`等待「${what}」逾時或內核已結束(exit ${child.exitCode})`);
}

try {
    for (let i = 0; i + 1 < steps.length; i += 2) {
        const want = Number(steps[i]);
        await waitUntil(`傳輸連結就緒 ×${want}`, () => (out.match(readyRe) ?? []).length >= want);
        child.stdin.write(steps[i + 1] + '\n');
    }
    await waitUntil('預期輸出', () => expectRe.test(out));
    console.log('DRIVE_OK');
} catch (error) {
    console.log(`DRIVE_FAIL ${error.message}\n--- 內核輸出 ---\n${out}`);
    process.exitCode = 1;
} finally {
    child.stdin.write('/quit\n');                              // stdin 仍開著:以 /quit 走優雅關機
    const killer = setTimeout(() => child.kill(), 12000);
    await new Promise(resolve => child.once('exit', resolve));
    clearTimeout(killer);
}
DRIVER
TOK="e2e-transport-$(date +%s)"
# 共用的隔離設定(本節是最後一節,export 到指令稿結束為止);每個情境各自的傳輸設定在子殼層裡 export
export UP70_DATA_DIR="$te2e/data" UP70_PLUGINS_DIR="$te2e/plugins" UP70_PLUGINS_D_DIR="$PWD/plugins.d" UP70_LOG_LEVEL=debug
mkdir -p "$te2e/plugins"
drive() {      # drive <期望輸出樣式> <就緒次數> <訊息列> [<就緒次數> <訊息列> …]:執行內核並驅動一段終端機對話
    node "$te2e/drive.mjs" "$PWD/index.js" '已註冊遠端端點' "$1" 20000 -- "${@:2}" 2>&1
}
passcheck() {  # passcheck <輸出> <檢查名>
    if echo "$1" | grep -q "^DRIVE_OK"; then echo "  PASS  $2"; else echo "  FAIL  $2"; echo "$1" | tail -40 | sed 's/^/        /'; fail=1; fi
}

# 1) stdio:Node worker(核心端以子進程拉起)
rm -rf "$te2e/data"
out=$(export UP70_TRANSPORT_WORKERS="echo=node workers/echo.mjs"; drive 'echo: echo: 傳輸層測試' 1 '#general alice:傳輸層測試' || true)
passcheck "$out" "跨進程 stdio(Node worker):訊息進、遠端回覆回到終端機"

# 2) stdio:Python worker(只靠規格、只用標準庫的獨立實作);本機沒有 python 時標記 SKIP
if python -c "import sys" >/dev/null 2>&1; then
    rm -rf "$te2e/data"
    out=$(export UP70_TRANSPORT_WORKERS="echo=python -I workers/echo.py"; drive 'echo: echo: 跨語言測試' 1 '#general alice:跨語言測試' || true)
    passcheck "$out" "跨進程 stdio(Python worker):跨語言的回覆回到終端機"
else
    echo "  SKIP  跨進程 stdio(Python worker):本機沒有 python"
fi

# 3) TCP:worker 先監聽(埠 0 → 系統指派),核心端撥過去;token 兩端必須相符
rm -rf "$te2e/data"
wlog="$te2e/worker.log"
node workers/echo.mjs --listen tcp://127.0.0.1:0 --token "$TOK" 2> "$wlog" &
wpid=$!
for i in $(seq 1 100); do grep -q "LISTENING" "$wlog" && break; sleep 0.1; done
port=$(grep -o "LISTENING [0-9]*" "$wlog" | awk '{print $2}')
if [ -n "$port" ]; then
    out=$(export UP70_TRANSPORT_CONNECT="tcp://127.0.0.1:$port" UP70_TRANSPORT_TOKEN="$TOK"; drive 'echo: echo: TCP 模式測試' 1 '#general alice:TCP 模式測試' || true)
else
    out="DRIVE_FAIL worker 沒有進入監聽:$(cat "$wlog")"
fi
passcheck "$out" "跨進程 TCP(核心端撥號 + token):回覆回到終端機"
# 收尾:worker 在連線結束後自行退場;還活著就收掉
for i in $(seq 1 50); do kill -0 "$wpid" 2>/dev/null || break; sleep 0.1; done
kill "$wpid" 2>/dev/null || true
wait "$wpid" 2>/dev/null || true
wpid=                                   # 已經收尾:trap 不再對這個 PID 動手(避免它已被別的行程重複使用)

# 4) 崩潰重啟:worker 收到第一則訊息即 exit 1 → 連線監督者退避後重連 → 端點重新註冊 → 下一則照常回覆
rm -rf "$te2e/data"
out=$(export UP70_TRANSPORT_WORKERS="echo=node test/fixtures/workers/echo-crash.mjs"; drive 'echo-bot: 回聲:重啟後再回' 1 '#general alice:crash' 2 '#general alice:重啟後再回' || true)
passcheck "$out" "跨進程崩潰重啟:worker 崩潰後重連、端點重新註冊、回覆照常"
rm -rf "$te2e"

if [ "$fail" -eq 0 ]; then echo "[test] 全部通過 ✓"; else echo "[test] 有項目失敗 ✗"; exit 1; fi
