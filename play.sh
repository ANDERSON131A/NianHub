#!/usr/bin/env bash
# play.sh — 軟體在環模擬台(SITL):在隔離的核心上體驗與測試
# 不載 .env、不載使用者插件、只用合成資料、模型只用模擬的;內核零改動
# 用法:
#   sh play.sh                       終端機體驗台(生產同一條接入路徑;/help 列出模擬台的指令)
#   sh play.sh web                   網頁儀表板(只綁 127.0.0.1;埠由 UP70_SITL_PORT 決定,預設 7789;Ctrl+C 關機)
#   sh play.sh run <情境>|--all …    一鍵跑情境並出報表(--check 比對基線、--update 覆寫基線、--quiet、--json)
#                                    (--data <檔.json>:臨時跑一份資料情境,不比對基線)
#   sh play.sh test                  只跑模擬台自己的測試
#   sh play.sh list                  列出情境
set -e
cd "$(dirname "$0")"
mode="${1:-terminal}"
if [ $# -gt 0 ]; then shift; fi      # 沒帶參數時 shift 會失敗(set -e 之下會直接結束)
case "$mode" in
  terminal)
    node tools/sitl/front-terminal.mjs "$@" ;;
  web)
    node tools/sitl/front-web.mjs ;;
  run)
    node tools/sitl/run.mjs "${@:---all}" ;;
  test)
    node --test test/sitl.test.js test/sitl-scenarios.test.js test/sitl-data.test.js test/sitl-terminal.test.js test/sitl-web.test.js ;;
  list)
    node tools/sitl/run.mjs --list ;;
  help|-h|--help)
    grep '^# ' "$0" | sed 's/^# //' ;;
  *)
    echo "用法: sh play.sh [terminal|web|run|test|list]"; exit 2 ;;
esac
