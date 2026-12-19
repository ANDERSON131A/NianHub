// line-server.mjs — 無頭宿主的接入層:終端機那一條輸入格式的「列通道」
//
// 子類化生產的終端機接入層(MockCliCatch),只把 I/O 換掉 —— 分群、歸檔、插件、回覆回到平台,
// 走的都是同一條管線:
//   · 不讀標準輸入,改聽本機迴圈上的 TCP;每一條連線送來的一行,就是終端機裡打的一行
//     (「#頻道 使用者:內容」、「>>內容」回覆上一則、「@名字」點名,格式都相同)
//   · 送回平台的每一行(present)廣播給當時連著的所有連線 —— 像多人共用一個終端機;
//     不寫 stdout:背景服務的 stdout 多半進日誌,對話內容不該跟著進去。
//     核心的診斷照常由內核的日誌器寫到 stderr
//
// 與終端機不同的三件事:
//   /quit          只結束這一條連線 —— 列通道上沒有「關掉服務」這個動作(停機靠停止訊號)
//   /join、/pin    不支援 ——「目前的頻道」是整個服務共用的狀態,多條連線時說不清是誰的
//   沒寫開頭的一行  一律以 user 在 #general 說(理由同上:不共用「目前的頻道」)
//
// 信任邊界與終端機相同:只綁 127.0.0.1、沒有驗證 —— 連得上這個埠的人,就能以任何使用者
// (含 admin)發言,同一台機器上的其他帳號也連得到。需要隔開時,由部署環境處理(例如容器的網路)。

import net from 'node:net';
import readline from 'node:readline';
import MockCliCatch from '../../src/adapters/mock-cli/MockCliCatch.js';

const HOST = '127.0.0.1';                      // 只綁本機
const DEFAULT_CHANNEL = 'general';
const WITH_CHANNEL = /^#\S+\s+\S+?\s*:/;      // 「#頻道 使用者:」開頭的一行

export default class LineServerCatch extends MockCliCatch {
    constructor({ port = 7788 } = {}) {
        super();
        this.port = port;
        this.server = null;
        this.clients = new Set();
        this.url = null;                       // 實際的位址(tcp://127.0.0.1:<埠>);connect() 之後才有
    }

    // 呈現:終端機是寫到 stdout,這裡是廣播給所有連線
    present(line) {
        const text = line + '\n';
        for (const socket of this.clients) socket.write(text);
    }

    // 平台「登入」:開始聽列通道。port = 0 由系統挑,實際的埠存在 this.port 與 this.url
    async connect() {
        this.server = net.createServer(socket => {
            socket.setNoDelay(true);
            this.clients.add(socket);
            socket.on('close', () => this.clients.delete(socket));
            socket.on('error', () => { /* 單一連線的錯誤(對端重設之類)不影響服務 */ });
            readline.createInterface({ input: socket, crlfDelay: Infinity, terminal: false })
                .on('line', line => this.onLine(socket, line.trim()));
        });
        await new Promise((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(this.port, HOST, () => { this.server.off('error', reject); resolve(); });
        });
        this.port = this.server.address().port;
        this.url = `tcp://${HOST}:${this.port}`;
        this.connected = true;
    }

    onLine(socket, line) {
        if (!line) return;
        if (line === '/quit') { socket.end(); return; }
        this.handleLine(line);
    }

    handleLine(line) {
        if (line === '/join' || line.startsWith('/join ') || line === '/pin') {
            this.present('[headless] 這裡不支援 /join 與 /pin:頻道請寫在開頭(#頻道 使用者:內容)');
            return;
        }
        if (!line.startsWith('/') && !WITH_CHANNEL.test(line)) line = `#${DEFAULT_CHANNEL} ${this.defaultUserId}:${line}`;
        super.handleLine(line);
    }

    // 關閉:kernel.stop() 停接輸入時呼叫 —— 結束所有連線、關掉監聽
    async close() {
        for (const socket of this.clients) socket.end();
        if (this.server) await new Promise(resolve => this.server.close(resolve));
        this.connected = false;
    }
}
