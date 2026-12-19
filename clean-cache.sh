#!/usr/bin/env bash
# clean-cache.sh — 重設話題容器檔案(*.cbox)
# 注意:*.cbox 屬於「生產資料」(話題容器本身就是核心產物),因此本腳本強制「先備份、需 --yes」
# 使用者統計(userlist.json)與舊版檔案(*_cab.json)一律保留
# 支援 UP70_DATA_DIR 覆寫資料目錄(預設 tempjson)
# 用法: sh clean-cache.sh [--dry-run | --yes]
set -e
cd "$(dirname "$0")"

datadir="${UP70_DATA_DIR:-tempjson}"

if [ "$1" = "--dry-run" ]; then
    echo "[clean] dry-run($datadir):將備份並清除以下 *.cbox 話題容器:"
    ls -la "$datadir"/*.cbox 2>/dev/null || echo "  (目前沒有 .cbox)"
    exit 0
fi

if [ "$1" != "--yes" ]; then
    echo "[clean] 拒絕執行:*.cbox 屬於生產資料(話題容器),清除前必須明確確認"
    echo "[clean] 若確認要備份後清除,請執行: sh clean-cache.sh --yes"
    echo "[clean] 僅預覽清單請執行:           sh clean-cache.sh --dry-run"
    exit 2
fi

count=0
for f in "$datadir"/*.cbox; do
    [ -f "$f" ] && count=$((count+1))
done
if [ "$count" -eq 0 ]; then
    echo "[clean] 資料目錄($datadir)目前沒有 .cbox 可清"
    exit 0
fi

# 清除前強制先做一份完整備份
sh ./backup-data.sh

rm -fv "$datadir"/*.cbox
echo "[clean] 已備份並清除 $count 個 .cbox($datadir);userlist.json 與 *_cab.json 未動"
