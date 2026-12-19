// supervise.mjs — 無頭宿主的最小監督程式:以 node 的 IPC 頻道拉起宿主,把標準輸入上的三個指令轉成 IPC 訊息
//
//   reload   整批熱重載插件(全部卸載再全部載入);宿主的 stderr 會出現「插件重載完成」那一行
//   status   把狀態摘要以一行 JSON 印到宿主的 stderr(「狀態摘要 | {…}」;欄位見部署手冊的「健康狀態」)
//   stop     關機(與收到停止訊號相同:等 kernel.stop() 走完才退出)
//
// 用法:node examples/headless/supervise.mjs [宿主的選項]      (參數原樣交給宿主)
// 標準輸入關著或讀完(EOF)只是不再接受指令,宿主照樣運行;要結束請打 stop,或對監督程式送 SIGINT
// (Ctrl+C)/ SIGTERM —— 它轉成 IPC 訊息 stop。宿主退出時,監督程式以相同的結束碼退出。
// 這是給人操作與練習用的小工具(docs/plugins.md §3):正式部署由服務管理器直接跑宿主,重載就是重啟。

import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HOST = fileURLToPath(new URL('./host.mjs', import.meta.url));

const child = spawn(process.execPath, [HOST, ...process.argv.slice(2)], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
let stopping = false;
const send = message => { if (child.connected) child.send(message); };
const stop = () => { if (!stopping) { stopping = true; send('stop'); } };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

// 標準輸入可能關著(服務管理器)或讀到 EOF:都只是不再有指令;讀不到的錯誤不讓監督程式結束
readline.createInterface({ input: process.stdin, terminal: false })
    .on('line', line => {
        const command = line.trim();
        if (command === 'reload') send('reload');
        else if (command === 'status') send('status');
        else if (command === 'stop') stop();
    })
    .on('error', () => {});

child.on('exit', code => { process.exit(code ?? 1); });
