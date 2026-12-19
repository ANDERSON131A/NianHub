#!/usr/bin/env bash
# backup-data.sh — 備份「生產資料」(搬遷必帶、核心產物)
# 備份內容:userlist.json(使用者統計)+ *.cbox(話題容器)+ *_cab.json(舊版歷史檔案)
#          + 保留的容器檔原檔(*.cbox.damaged-*、*.cbox.unreadable-*:載入時發現有損壞或讀不到,核心改名保留、不再載入)
# 支援 UP70_DATA_DIR 覆寫資料目錄(預設 tempjson)、UP70_BACKUP_DIR 覆寫備份目錄(預設 backups)
# 用法: sh backup-data.sh
set -e
cd "$(dirname "$0")"

datadir="${UP70_DATA_DIR:-tempjson}"
backup_root="${UP70_BACKUP_DIR:-backups}"
dest="$backup_root/$(date +%Y%m%d_%H%M%S)"
mkdir -p "$dest"

copied=0
if [ -f "$datadir/userlist.json" ]; then
    cp "$datadir/userlist.json" "$dest/"
    copied=$((copied+1))
fi
for f in "$datadir"/*.cbox "$datadir"/*.cbox.damaged-* "$datadir"/*.cbox.unreadable-*; do
    [ -f "$f" ] && cp "$f" "$dest/" && copied=$((copied+1))
done
for f in "$datadir"/*_cab.json; do
    [ -f "$f" ] && cp "$f" "$dest/" && copied=$((copied+1))
done

if [ "$copied" -eq 0 ]; then
    rmdir "$dest" 2>/dev/null || true
    echo "[backup] 資料目錄($datadir)沒有可備份的生產資料"
    exit 0
fi
echo "[backup] 完成:$copied 個檔案($datadir) → $dest/"
