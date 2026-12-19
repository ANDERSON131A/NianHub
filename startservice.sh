#!/usr/bin/env bash
# startservice.sh — 啟動 up70 信息機場(前景執行,輸入 /quit 優雅離開)
# 用法: sh startservice.sh
#
# Exit code 契約(index.js 慣例):
#   exit 0 = 正常停止 → 監督器視為正常,重啟與否由部署策略決定(首次建立 .env 範本、設定修復完成時行程不結束,照常啟動)
#   exit 1 = 非預期錯誤(環境問題、設定的值不合規、啟動失敗、關機保險絲)→ 監督器延遲數秒後重啟
# 長期部署建議交給程序監督器(pm2 / systemd / tmux 迴圈),依上述契約設定重啟規則
set -e
cd "$(dirname "$0")"

# 環境前置檢查
if ! command -v node >/dev/null 2>&1; then
    echo "[start] 找不到 node,請先安裝 Node.js"; exit 1
fi
if [ ! -d node_modules ]; then
    echo "[start] 依賴未安裝,自動執行 npm install ..."
    npm install
fi

echo "[start] 啟動中(node index.js)— 在終端機輸入 /quit 離開"
node index.js
