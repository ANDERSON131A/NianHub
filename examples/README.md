# examples/ — 範例:無頭宿主、插件,與部署用的小檔
#
# headless/  背景服務的範例入口:host.mjs(宿主)、line-server.mjs(接入層:列通道)、say.mjs(用戶端)、
#            supervise.mjs(最小監督程式:標準輸入的 reload / status / stop 轉成 IPC 訊息)、
#            status-file.mjs(宿主的狀態檔:原子寫入、內容變動就寫、每 5 秒心跳一次)
# plugins/   最小的插件範例:hello.mjs(端點)、ask.mjs(閘門)—— 檔頭列著每支插件都該說明的五件事
# workers/   會出狀況的範例 worker:flaky.mjs(行為比照 workers/echo.mjs,多了 --ack-after 與 --exit-on)——
#            演練「派送中斷線」與回執逾時用,見 docs/deployment.md 的「跨進程端點」一章與 tools/transport-drill.mjs
# deploy/    部署用的小檔:up70.service(服務管理器的單元)、up70.env(路徑設定)、Dockerfile(容器映像)
#
# 這些是範例,不是部署成品:怎麼用、應該看到什麼、哪些環境實測過,都在 docs/deployment.md 的
# 「安裝、啟動與停止」、「跨進程端點」與「健康狀態與長期運行」三章,以及 docs/plugins.md。
# headless/、plugins/ 與 workers/ 有測試釘住(test/headless-host.test.js、test/plugin-install.test.js、
# test/transport-drill.test.js、test/health.test.js);host.mjs 隨 `sh build.sh` 打包成 dist/headless/index.mjs。
# deploy/ 下的三個檔在撰寫時沒有可用的 Linux 與容器環境,尚未實測。
