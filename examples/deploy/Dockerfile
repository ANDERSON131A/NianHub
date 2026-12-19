# Dockerfile — 容器映像(範例,尚未實測):原始碼形式的部署 + 無頭宿主
#
# 映像內的目錄(與 docs/deployment.md 的「兩種部署清單」對照):
#   /app                    工作目錄:package.json、index.js、src/、plugins.d/、examples/headless/、tools/
#                           第一次啟動會在這裡建立 .env 範本,所以這個目錄要讓服務的使用者寫得到
#   /etc/up70/plugins       使用者插件(目前是空的;要掛進來時放到這裡)
#   /var/lib/up70           資料目錄:*.cbox、userlist.json —— 生產資料,以磁碟區保存
# 建置與操作(在 repo 根目錄;先放好 .dockerignore,別把 .env、plugins/、tempjson/ 送進建置內容):
#   docker build -t up70 -f examples/deploy/Dockerfile .
#   docker run -d --name up70 -v up70-data:/var/lib/up70 up70
#   docker exec up70 node examples/headless/say.mjs '!ping'
#   docker stop up70                         # 送 SIGTERM;10 秒後還沒退出才強制終結(預設值)
#   docker rm -f up70                        # 刪掉容器;磁碟區 up70-data 還在
#   docker run -d --name up70 -v up70-data:/var/lib/up70 up70     # 重建:資料目錄原封不動
#
# 列通道只綁容器裡的 127.0.0.1:不對外開埠,要跟它說話就 docker exec 進去(或 -it 互動)。
# 需要別的進程(平台介面卡、其他語言的服務)接上來時,走 ANCP 的傳輸層或插件,不要把列通道曝露出去。

FROM node:26-bookworm-slim

WORKDIR /app
COPY package.json index.js ./
COPY src ./src
COPY plugins.d ./plugins.d
COPY examples/headless ./examples/headless
COPY tools ./tools

# 固定的工作目錄與絕對路徑:與 examples/deploy/up70.env 相同的三個設定,以環境變數指定(優先於工作目錄的 .env)
ENV UP70_DATA_DIR=/var/lib/up70 \
    UP70_PLUGINS_D_DIR=/app/plugins.d \
    UP70_PLUGINS_DIR=/etc/up70/plugins

# 不以 root 運行:工作目錄與資料目錄都交給內建的 node 使用者
RUN mkdir -p /var/lib/up70 /etc/up70/plugins \
    && chown -R node:node /app /var/lib/up70 /etc/up70
USER node
VOLUME /var/lib/up70

# 容器裡沒有終端機:跑無頭宿主。它收到 SIGTERM 就關機,等 kernel.stop() 走完才退出
CMD ["node", "examples/headless/host.mjs", "--port", "7788"]
