// say.mjs — 列通道的用戶端:把命令列上的每一行送進無頭宿主,印出送回來的行
//
// 用法:node examples/headless/say.mjs [--port 埠] [--wait 毫秒] <行> [<行> …]
//   埠預設 7788(與 host.mjs 相同)。
//   --wait 是「最後收到一行之後再等多久」(預設 800 毫秒):有回覆的訊息(!ping)印出回覆就結束;
//   靜默歸檔的訊息沒有回覆,等完就結束 —— 想確定它進了話題,看資料目錄或宿主的日誌。
// 結束碼:0 = 送達;1 = 連不上,或連上之後中斷;2 = 用法錯誤
//
// 只用 node:net,不 import 內核 —— 打包部署(只帶 dist/ 時)這一支照樣能用。

import net from 'node:net';
import readline from 'node:readline';

const HOST = '127.0.0.1';
const USAGE = '用法: node examples/headless/say.mjs [--port 埠] [--wait 毫秒] <行> [<行> …]';

function parseArgs(argv) {
    const options = { port: 7788, wait: 800, lines: [] };
    const number = (value, name) => {
        if (value == null || !/^\d{1,7}$/.test(value)) throw Object.assign(new Error(USAGE), { usage: true });
        return Number(value);
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--port' || arg === '--wait') options[arg.slice(2)] = number(argv[++i]);
        else if (arg.startsWith('--port=') || arg.startsWith('--wait=')) {
            const [key, value] = arg.split('=');
            options[key.slice(2)] = number(value);
        } else if (arg.startsWith('--')) throw Object.assign(new Error(USAGE), { usage: true });
        else options.lines.push(arg);
    }
    if (options.lines.length === 0 || options.port > 65535) throw Object.assign(new Error(USAGE), { usage: true });
    return options;
}

async function main({ port, wait, lines }) {
    const received = [];
    const socket = net.createConnection({ host: HOST, port });
    let idle = null;
    let done = false;
    // 結束:印出收到的行、關掉連線;之後沒有排程中的工作,行程自然退出
    const finish = code => {
        if (done) return;
        done = true;
        clearTimeout(idle);
        for (const line of received) process.stdout.write(line + '\n');
        socket.destroy();
        process.exitCode = code;
    };
    socket.on('error', error => {
        process.stderr.write(`連不上或已中斷 ${HOST}:${port}(${error.code ?? error.name})\n`);
        finish(1);
    });
    socket.once('connect', () => {
        // 連上之後才接 readline:它會把輸入串流的錯誤轉發到介面自己身上,介面也要有人接
        readline.createInterface({ input: socket, crlfDelay: Infinity, terminal: false })
            .on('line', line => {
                received.push(line);
                clearTimeout(idle);               // 每收到一行就重新計時
                idle = setTimeout(() => finish(0), wait);
            })
            .on('error', () => finish(1));
        socket.write(lines.join('\n') + '\n');
        idle = setTimeout(() => finish(0), wait);
    });
}

try {
    await main(parseArgs(process.argv.slice(2)));
} catch (error) {
    if (!error.usage) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
}
