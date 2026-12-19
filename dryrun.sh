#!/usr/bin/env bash
# dryrun.sh — 真實環境彩排:真實 .env、真實插件目錄,但「對外部只讀」,生產資料零接觸
# 政策:GET/HEAD/OPTIONS 與本機 bind 放行;凡把資料送出去的動作(送訊息、POST API)一律攔下並計數
# 插件目錄整個複製到暫存(含子目錄)後執行,真實的目錄一個位元組都不動
# 用法: sh dryrun.sh        (第三道關卡: sh test.sh && sh build.sh && sh dryrun.sh)
#
# 注意:插件若在 .env 指定了固定 port(如 FORWARD_INGEST_PORT),該 port 被其他行程佔用時
# 插件綁定會失敗 —— 彩排請避免與真實服務同時運行。彩排環境會帶 UP70_DRY_RUN=1,
# 插件可由 ctx.config 讀到,自行決定唯讀行為
set -e
cd "$(dirname "$0")"

# 插件目錄:與 PluginLoader._scan 同規則(頂層、.mjs/.js,不遞迴)。
# 彩排主角是使用者插件(git 外,才可能有對外行為);第一方插件(plugins.d/,進版控)隨內核
# 載入、不對外,但同樣計數 —— 載入數對不上就是問題
plug_dir="${UP70_PLUGINS_DIR:-./plugins}"
first_dir="${UP70_PLUGINS_D_DIR:-./plugins.d}"
scan(){ find "$1" -maxdepth 1 \( -name '*.mjs' -o -name '*.js' \) 2>/dev/null | wc -l; }
count=$(scan "$plug_dir")
first=$(scan "$first_dir")
if [ "$count" -eq 0 ]; then
    echo "[dryrun] 使用者插件目錄不存在或為空($plug_dir):沒有可彩排的外部行為,略過"
    exit 0
fi

work=$(mktemp -d)
plugcopy="$work/plugins"
mkdir -p "$plugcopy" "$work/data"
trap 'rm -rf "$work"' EXIT
# 連子目錄一起複製:多檔的私有插件以相對路徑載入子模組,只複製頂層會載不到。
# 內核只掃頂層(與上面的 scan 同規則);子目錄裡的檔案只被插件自己用到
cp -R "$plug_dir"/. "$plugcopy"/

# 彩排探針(只存在於複本,不碰真實插件目錄):deliver 對保留頂級域 .invalid 發 POST ——
# 註定 DNS 失敗,零外洩可能。守衛有武裝 → 攔下並記錄;守衛失效 → 攔截數為 0 → 彩排 FAIL。
# 同名衝突只發生在複本裡(覆蓋),真實目錄不受影響
cat > "$plugcopy/zz-dryrun-probe.mjs" <<'PROBE'
export default {
    id: 'dryrun-probe', ancp: '1.0',
    async setup(ctx) {
        ctx.registerEndpoint({ id: 'probe', kind: 'guard-self-check', deliver: async () => {
            await fetch('https://up70-dryrun-probe.invalid/post', { method: 'POST' }).catch(() => {});
        } });
    }
};
PROBE

echo "[dryrun] 彩排:真實 .env + 使用者插件 $count 支 + 探針 1 支(複本執行),第一方插件 $first 支隨內核載入;資料目錄隔離;守衛 = 對外部只讀"
code=0
out=$(printf '#general dryrun:你好\n/quit\n' \
    | UP70_DATA_DIR="$work/data" UP70_PLUGINS_DIR="$plugcopy" UP70_PLUGINS_D_DIR="$first_dir" UP70_DRY_RUN=1 \
      UP70_NET_GUARD_REPORT="$work/net-report.json" \
      node --import ./test/_net-readonly.mjs index.js 2>&1) || code=$?

fail=0

# 複本必須是來源的完整複製(多出來的只有探針):子目錄漏了,多檔的插件在彩排裡就載不到
srcn=$(find "$plug_dir" -type f | wc -l)
cpn=$(find "$plugcopy" -type f | wc -l)
if [ "$cpn" -eq $((srcn + 1)) ]; then
    echo "  PASS  插件目錄完整複製($srcn 個檔,含子目錄;另加探針 1 支)"
else
    echo "  FAIL  複本與來源的檔數不符(來源 $srcn、複本 $((cpn - 1)))"; fail=1
fi

check(){ if echo "$out" | grep -q -- "$2"; then echo "  PASS  $1"; else echo "  FAIL  $1"; fail=1; fi; }

if [ "$code" -eq 0 ]; then echo "  PASS  優雅關機(exit 0)"; else echo "  FAIL  結束碼 $code"; fail=1; fi
check "插件全數載入(使用者 $count 支 + 探針 + 第一方 $first 支)" "已載入 $((count + first + 1)) 個插件"

if echo "$out" | grep -q "unhandledRejection"; then
    echo "  FAIL  出現 unhandledRejection"; fail=1
else
    echo "  PASS  零 unhandledRejection"
fi

archived=$(UP70_DATA_DIR="$work/data" node --input-type=module -e "
import ContextBoxFile from './src/core/box/ContextBoxFile.js';
const { topics } = await ContextBoxFile.loadTopics('general', { dataDir: process.env.UP70_DATA_DIR });
const hit = topics.some(t => t.msgs.some(m => String(m.content) === '你好'));
console.log(hit ? 'ARCHIVED' : 'MISSING(' + topics.length + ' topics)');
" 2>&1)
if echo "$archived" | grep -q "^ARCHIVED"; then echo "  PASS  彩排輸入已歸檔(隔離目錄)"; else echo "  FAIL  歸檔檢查: $archived"; fail=1; fi

if [ -f "$work/net-report.json" ]; then
    node -e "
const r = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'));
const hosts = [...new Set(r.blocked.map(b => b.host))];
console.log('[dryrun] 攔下 ' + r.blocked.length + ' 次外部寫入意圖(' + (hosts.join(', ') || '無') + ');放行唯讀請求 ' + r.reads + ' 次');
if (r.blocked.some(b => b.host === 'up70-dryrun-probe.invalid')) {
    console.log('  PASS  探針寫入意圖已被攔(守衛武裝確認)');
} else {
    console.log('  FAIL  探針的寫入意圖未被攔 —— 守衛失效');
    process.exit(1);
}
" "$work/net-report.json" || fail=1
else
    echo "  FAIL  守衛報告不存在"; fail=1
fi

if [ "$fail" -eq 0 ]; then
    echo "[dryrun] 彩排 PASS ✓"
else
    echo "[dryrun] 彩排 FAIL ✗"; echo "$out" | tail -15; exit 1
fi
