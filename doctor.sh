#!/usr/bin/env bash
# doctor.sh — 環境體檢:執行環境/依賴/產物/插件/三類資料清點/設定檢查
# 支援 UP70_DATA_DIR(預設 tempjson)、UP70_PLUGINS_DIR(預設 ./plugins)與 UP70_PLUGINS_D_DIR(預設 ./plugins.d)
# 用法: sh doctor.sh [--verify]      --verify 多做一段「容器檔驗證」:逐一檢查 *.cbox 的檔尾總和檢查與結構(唯讀)
# 結束碼:0 體檢完成;1 設定檢查發現問題(不合規的值、設定檔損壞、沒有人讀的鍵),或 --verify 有容器檔驗不過;2 用法錯誤
cd "$(dirname "$0")"

verify=0
for arg in "$@"; do
    case "$arg" in
        --verify) verify=1 ;;
        *) echo "用法: sh doctor.sh [--verify]"; exit 2 ;;
    esac
done

doctor_fail=0

echo "== 執行環境 =="
echo "  node : $(node --version 2>/dev/null || echo '未安裝!')"
echo "  分支 : $(git branch --show-current 2>/dev/null || echo '非 git 環境')"
up=$(git rev-list --count @{u}..HEAD 2>/dev/null); echo "  未推送 commit: ${up:-n/a(無上游)}"

echo "== 依賴與產物 =="
[ -d node_modules ] && echo "  node_modules ✓" || echo "  node_modules 缺失 → sh startservice.sh 會自動補裝,或 npm install"
[ -f dist/index.js ] && echo "  dist/index.js ✓(可 node dist/index.js)" || echo "  尚未打包 → sh build.sh"

echo "== 第一方插件(plugins.d/,進版控;先於使用者插件載入)=="
firstdir="${UP70_PLUGINS_D_DIR:-./plugins.d}"
if [ -d "$firstdir" ]; then
    fn=$(ls "$firstdir"/*.mjs "$firstdir"/*.js 2>/dev/null | wc -l)
    if [ "$fn" -eq 0 ]; then
        echo "  $firstdir 存在但為空 → 內核不含分流政策,沒有任何指令會被回應"
    else
        echo "  $fn 個插件檔:"; ls "$firstdir"/*.mjs "$firstdir"/*.js 2>/dev/null | sed 's/^/    /'
    fi
else
    echo "  缺少 $firstdir → 沒有第一方插件,指令不會被回應(repo 內建 plugins.d/,請確認工作目錄)"
fi

echo "== 使用者插件(class loader 式,git 外)=="
plugdir="${UP70_PLUGINS_DIR:-./plugins}"
if [ -d "$plugdir" ]; then
    n=$(ls "$plugdir"/*.mjs "$plugdir"/*.js 2>/dev/null | wc -l)
    if [ "$n" -eq 0 ]; then
        echo "  $plugdir 存在但為空 → 只有第一方插件(指令),其餘只分群、歸檔"
    else
        echo "  $n 個插件檔:"; ls "$plugdir"/*.mjs "$plugdir"/*.js 2>/dev/null | sed 's/^/    /'
    fi
else
    echo "  尚無 $plugdir → 只有第一方插件(指令);建立後丟入 *.mjs 即生效(見 README「寫一個插件」)"
fi

datadir="${UP70_DATA_DIR:-tempjson}"
echo "== 資料檔清點(三類資料,目錄:$datadir)=="
[ -f "$datadir/userlist.json" ] && echo "  生產:userlist.json ✓(備份 → sh backup-data.sh)" || echo "  生產:userlist.json 尚未生成"
cbox=0; for f in "$datadir"/*.cbox; do [ -f "$f" ] && cbox=$((cbox+1)); done
echo "  生產:*.cbox × $cbox(話題容器,備份 → sh backup-data.sh;重設 → sh clean-cache.sh --yes)"
# 載入時發現有損壞或讀不到的容器檔:原檔已改名保留,新的檔案接手(見 src/core/context/TopicStore.js)
kept=0; for f in "$datadir"/*.cbox.damaged-* "$datadir"/*.cbox.unreadable-*; do [ -f "$f" ] && kept=$((kept+1)); done
if [ "$kept" -gt 0 ]; then
    echo "  注意:保留的容器檔原檔 × $kept(*.cbox.damaged-* 有損壞、*.cbox.unreadable-* 讀不到;核心不載入,隨 backup-data.sh 備份)"
    echo "        內核啟動時的日誌說明哪裡讀不到;確認要的內容已經救回之後,可以自行刪除"
fi
legacy=0; for f in "$datadir"/*_cab.json; do [ -f "$f" ] && legacy=$((legacy+1)); done
echo "  舊版:*_cab.json × $legacy(相容讀取,隨 backup-data.sh 備份)"
logn=0; for f in log/*; do [ -e "$f" ] && logn=$((logn+1)); done
echo "  狀態:log/ × $logn 項(本機暫態與輔助工具,git 外)"
[ -f .env ] && echo "  環境:.env 存在(永不進 git)" || echo "  環境:.env 無(首次啟動時自動建立範本)"
envold=0; for f in .env.old*; do [ -f "$f" ] && envold=$((envold+1)); done
if [ "$envold" -gt 0 ]; then
    echo "  修復史:.env 備份 × $envold(曾發生設定修復;備份含機密,永不進 git,確認後可刪)"
fi

# --verify:逐一驗證容器檔(唯讀)。有檔案驗不過時結束碼 1,其餘段落照常做完
if [ "$verify" -eq 1 ]; then
    echo "== 容器檔驗證(唯讀;逐一檢查 *.cbox 的檔尾總和檢查與結構)=="
    node tools/verify-cbox.mjs "$datadir" || doctor_fail=1
fi

echo "== 設定檢查(.env 與環境變數;只讀,不印值)=="
# 核心設定以設定表驗證,與啟動時同一套規則 —— 這裡查得到的錯,啟動時一定擋下
node tools/check-settings.mjs || doctor_fail=1

# ── 能力對照(7.7;只讀、只提醒,不擋啟動)──────────────────
# 每支插件「宣告了但沒用、用了但沒宣告」的能力差集;宣告只是文件,核心不限制
echo "== 能力對照(宣告 vs 實際使用;差集只是提醒)=="
node tools/capability-audit.mjs || true
if [ "$doctor_fail" -ne 0 ]; then
    echo "  → 修正後再啟動(各設定的規則見 README「設定」)"
fi
exit $doctor_fail
