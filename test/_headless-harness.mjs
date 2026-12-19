// _headless-harness.mjs — 無頭宿主(examples/headless/host.mjs)的測試駕駛員:拉起子程序、走列通道送行、以 IPC 停機
// test/headless-host.test.js 以它的成員寫斷言;直接執行時是一段冒煙:
//   node test/_headless-harness.mjs <宿主入口>     → 印 HEADLESS_OK,或 HEADLESS_FAIL <原因>(結束碼 1)
//   build.sh 以打包後的 dist/headless/index.mjs 當入口,驗 bundle 裡的無頭宿主一樣能收訊、停機、讀回
// 隔離:工作目錄、資料目錄、使用者插件目錄都在暫存;只載 repo 的第一方目錄;不讀 repo 的 .env、不載使用者插件。
// 單元套件掃到本檔時(沒帶參數)只匯出成員,不啟動任何東西。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import ContextBoxFile from '../src/core/box/ContextBoxFile.js';

export const REPO = fileURLToPath(new URL('..', import.meta.url));
export const HOST_ENTRY = fileURLToPath(new URL('../examples/headless/host.mjs', import.meta.url));
const READY = /列通道已就緒 \| 位址: tcp:\/\/127\.0\.0\.1:(\d+)/;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 一次測試的工作區:系統暫存下的 up70-test-headless-*;remove() 清掉
export function workspace(label) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `up70-test-headless-${label}-`));
    const dataDir = path.join(root, 'data');
    const pluginsDir = path.join(root, 'plugins');       // 使用者插件:空的(這些測試只載第一方目錄)
    fs.mkdirSync(dataDir);
    fs.mkdirSync(pluginsDir);
    return {
        root, dataDir, pluginsDir,
        remove: () => fs.rmSync(root, { recursive: true, force: true })
    };
}

// 子程序的環境:不帶測試行程自己的 UP70_* / AGENT_*(資料隔離用的那些對宿主沒有意義)
const childEnv = extra => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^UP70_|^AGENT_/.test(key)) delete env[key];
    return { ...env, ...extra };
};

// 拉起宿主:工作目錄是暫存裡的一個空目錄(.env 的範本會在那裡建立),第一方目錄指向 repo 的 plugins.d。
// args 是宿主自己的選項(例:'--require-endpoint', 'transport:echo/echo'),接在 --port 之後。
// 回傳 { child, port, exited, stderr(), stdout() };就緒前就結束(設錯的設定、埠被占用)時拋出,帶著結束碼與 stderr
export async function startHost({ entry = HOST_ENTRY, dataDir, pluginsDir, firstPartyDir = path.join(REPO, 'plugins.d'), port = 0, env = {}, ipc = true, args = [] } = {}) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-headless-work-'));
    const child = spawn(process.execPath, [entry, '--port', String(port), ...args], {
        cwd: work,
        env: childEnv({ UP70_DATA_DIR: dataDir, UP70_PLUGINS_DIR: pluginsDir, UP70_PLUGINS_D_DIR: firstPartyDir, ...env }),
        stdio: ['pipe', 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])]
    });
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', d => { stderr += d; });
    child.stdout.on('data', d => { stdout += d; });
    // exited:行程結束之後,再等 stdout / stderr 收齊(上限 2 秒)—— 斷言最後幾行日誌才不會漏。
    // 不用子程序的 close 事件:父程序主動斷開 IPC 頻道之後,它不一定會來
    const ended = stream => (stream.readableEnded || stream.destroyed
        ? Promise.resolve()
        : new Promise(resolve => { stream.once('end', resolve); stream.once('close', resolve); }));
    const exited = (async () => {
        const result = await new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
        await Promise.race([Promise.all([ended(child.stdout), ended(child.stderr)]), sleep(2000)]);
        return result;
    })();
    const cleanup = () => fs.rmSync(work, { recursive: true, force: true });

    const t0 = Date.now();
    while (!READY.test(stderr)) {
        if (child.exitCode !== null || child.signalCode !== null) {
            cleanup();
            throw Object.assign(new Error('宿主在就緒之前就結束了'), { exit: await exited, stderr });
        }
        if (Date.now() - t0 > 20000) {
            child.kill();
            cleanup();
            throw new Error('等不到「列通道已就緒」');
        }
        await sleep(20);
    }
    return {
        child,
        port: Number(READY.exec(stderr)[1]),
        exited,
        stderr: () => stderr,
        stdout: () => stdout,
        cleanup
    };
}

// 以 IPC 訊息停機,回傳 { code, signal }
export async function stopHost(host, message = 'stop') {
    host.child.send(message);
    return host.exited;
}

// 以 IPC 訊息 "reload" 整批熱重載插件,等到 stderr 出現「插件重載完成」或「插件重載失敗」的整行為止。
// 回傳 { ok, since }:since 是送出訊息之後新增的日誌(去掉時間戳的行)
export async function reloadHost(host, { timeout = 20000 } = {}) {
    const from = host.stderr().length;
    const DONE = /插件重載(完成:\d+ 個插件:[^\n]*|失敗\([^\n)]*\))\r?\n/;
    host.child.send('reload');
    const t0 = Date.now();
    while (!DONE.test(host.stderr().slice(from))) {
        if (host.child.exitCode !== null || host.child.signalCode !== null) {
            throw Object.assign(new Error('宿主在重載完成之前就結束了'), { exit: await host.exited });
        }
        if (Date.now() - t0 > timeout) throw new Error('等不到「插件重載完成」');
        await sleep(20);
    }
    const since = host.stderr().slice(from);
    return {
        ok: /插件重載完成/.test(since),
        since: since.split(/\r?\n/).map(l => l.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /, '')).filter(Boolean)
    };
}

// 以 IPC 訊息 "status" 取無頭宿主的狀態摘要:等到 stderr 出現「狀態摘要 | {…}」那一行為止,回傳解析後的物件
export async function statusHost(host, { timeout = 10000 } = {}) {
    const from = host.stderr().length;
    const LINE = /狀態摘要 \| (\{[^\n]*\})\r?\n/;
    host.child.send('status');
    const t0 = Date.now();
    while (!LINE.test(host.stderr().slice(from))) {
        if (host.child.exitCode !== null || host.child.signalCode !== null) {
            throw Object.assign(new Error('宿主在回覆狀態摘要之前就結束了'), { exit: await host.exited });
        }
        if (Date.now() - t0 > timeout) throw new Error('等不到「狀態摘要」');
        await sleep(20);
    }
    return JSON.parse(LINE.exec(host.stderr().slice(from))[1]);
}

// 走列通道送幾行,收集送回來的行:wait 毫秒裡沒有新的一行就結束。
// readline 在連上之後才接(它會把輸入串流的錯誤轉發到介面自己身上,介面也要有人聽)
export function say(port, lines, { wait = 600 } = {}) {
    return new Promise((resolve, reject) => {
        const received = [];
        const socket = net.createConnection({ host: '127.0.0.1', port });
        let idle = null;
        const finish = () => { clearTimeout(idle); socket.destroy(); resolve(received); };
        socket.on('error', reject);
        socket.once('connect', () => {
            readline.createInterface({ input: socket, crlfDelay: Infinity, terminal: false })
                .on('line', line => {
                    received.push(line);
                    clearTimeout(idle);
                    idle = setTimeout(finish, wait);
                })
                .on('error', reject);
            socket.write(lines.join('\n') + '\n');
            idle = setTimeout(finish, wait);
        });
    });
}

// 資料目錄裡某個頻道的訊息內容(依序);測試用的都是合成訊息
export async function contentsOnDisk(channelId, dataDir) {
    const { topics, damage } = await ContextBoxFile.loadTopics(channelId, { dataDir });
    if (damage !== null) throw new Error('容器檔有損壞或讀不到');
    return topics.flatMap(t => t.msgs.map(m => String(m.content)));
}

// 冒煙:收訊(!ping 有回覆)→ 靜默歸檔 → 整批熱重載(IPC)→ 停機後落盤 → 重啟讀回(舊的在、新的也在、沒有冷啟動)。
// 回傳 { ok, lines }:lines 是逐項的結果,給呼叫端印出來
export async function smoke(entry) {
    const lines = [];
    let ok = true;
    const check = (name, pass) => { lines.push(`${pass ? 'PASS' : 'FAIL'}  ${name}`); if (!pass) ok = false; };
    const work = workspace('smoke');
    try {
        const first = await startHost({ entry, dataDir: work.dataDir, pluginsDir: work.pluginsDir });
        const pong = await say(first.port, ['!ping']);
        check('!ping 得到回覆', pong.some(line => line.includes('🏓 Pong!')));
        const quiet = await say(first.port, ['想在陽台種薄荷']);
        check('一般訊息靜默歸檔(沒有回覆)', quiet.length === 0);
        const reloaded = await reloadHost(first);
        check('整批熱重載(IPC)完成,其後 !ping 仍有回覆', reloaded.ok
            && reloaded.since.some(l => l.includes('插件重載完成:3 個插件:agent, commands, transport'))
            && (await say(first.port, ['!ping'])).some(line => line.includes('🏓 Pong!')));
        const stopped = await stopHost(first);
        check('停機(IPC)結束碼 0', stopped.code === 0);
        check('停機後最後一則已在磁碟上', JSON.stringify(await contentsOnDisk('general', work.dataDir)) === JSON.stringify(['想在陽台種薄荷']));
        first.cleanup();

        const second = await startHost({ entry, dataDir: work.dataDir, pluginsDir: work.pluginsDir });
        check('重啟:頻道從容器檔載入(沒有冷啟動)', !second.stderr().includes('冷啟動'));
        await say(second.port, ['薄荷需要多少陽光']);
        const again = await stopHost(second);
        check('再次停機結束碼 0', again.code === 0);
        check('重啟後新舊內容都在', JSON.stringify(await contentsOnDisk('general', work.dataDir)) === JSON.stringify(['想在陽台種薄荷', '薄荷需要多少陽光']));
        check('全程沒有寫 stdout(對話內容不進標準輸出)', first.stdout() === '' && second.stdout() === '');
        second.cleanup();
    } catch (error) {
        check(`執行到一半出錯:${error.code ?? error.message}`, false);
    } finally {
        work.remove();
    }
    return { ok, lines };
}

// 直接執行(帶了宿主入口)時才跑冒煙
const [entry] = process.argv.slice(2);
if (entry && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { ok, lines } = await smoke(path.resolve(entry));
    for (const line of lines) console.log(`  ${line}`);
    console.log(ok ? 'HEADLESS_OK' : 'HEADLESS_FAIL');
    process.exitCode = ok ? 0 : 1;
}
