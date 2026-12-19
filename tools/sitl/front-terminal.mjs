// front-terminal.mjs — 終端機體驗台
//
// 你用到的是生產同一條接入路徑:終端機接入層(MockCliCatch)→ 內核 → 第一方插件 → 回覆回到終端機。
// 差別只有三件:不載 .env、只載第一方目錄、模型是模擬的;另外多了幾個模擬台的指令(見 /help)。
//
// 用法:node tools/sitl/front-terminal.mjs        (或 sh play.sh)
// 輸入格式與終端機接入層相同:#頻道 使用者:內容 · >>內容 回覆上一則 · @名字 點名 · /join /pin /quit
// 結束碼與 index.js 同一條契約:0 = 正常停止,1 = 非預期錯誤

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import MockCliCatch from '../../src/adapters/mock-cli/MockCliCatch.js';
import { createBench } from './bench.mjs';
import { parseCommand, runCommand } from './commands.mjs';
import { formatTime } from './clock.mjs';

const write = text => process.stdout.write(`${text}\n`);

// 體驗台的終端機接入層:只攔模擬台的指令,其餘交回原本的處理。
// 每一行輸入排在同一條佇列上 —— 上一則處理完(含助手的回覆)、上一個指令跑完,下一行才進來:
// 點名之後先看到回覆,接下來的輸入才生效
export class BenchCliCatch extends MockCliCatch {
    constructor() {
        super();
        this.bench = null;
        this.speaker = 'owner';      // 目前以誰的身分發言(/as 切換)
        this.showCore = true;        // 核心的逐則追蹤(debug)要不要印(/corelog 切換)
        this.queue = Promise.resolve();
    }

    // 讓 bench.say / bench.activity 也能驅動這個接入層(倒人群)
    say({ who, channel, content }) {
        this.receiveMessage({ id: channel, name: channel }, this.getUser(who), content);
    }

    activity({ who, channel, activity, target = null }) {
        this.receiveActivity({ id: channel, name: channel }, this.getUser(who), activity, target);
    }

    handleLine(line) {
        if (!line) return;
        this.queue = this.queue
            .then(() => this.handle(line))
            .catch(error => write(`〔體驗台〕這一行處理失敗:${error?.message ?? error}`));
    }

    async handle(line) {
        const command = parseCommand(line);
        if (!command) {
            // 沒寫「#頻道 使用者:」的輸入,以目前的身分(/as)在目前的頻道發言
            if (!/^#\S+\s+\S+?\s*:/.test(line)) this.defaultUserId = this.speaker;
            super.handleLine(line);
            await this.bench.idle();
            return;
        }
        const lines = await runCommand(this.bench, command, {
            speaker: this.speaker,
            setSpeaker: who => { this.speaker = who; },
            channel: this.currentChannel.id,
            coreLog: { get: () => this.showCore, set: value => { this.showCore = value; } }
        });
        if (lines === null) return super.handleLine(line);       // /join、/pin、/quit 是接入層自己的指令
        for (const text of lines) write(`» ${text}`);
        if (['as', 'time', 'model'].includes(command.name)) this.status();
    }

    // 一行狀態:現在是誰、在哪個頻道、模擬時間、模型的行為
    status() {
        write(`» ${this.speaker} @ #${this.currentChannel.id} · ${formatTime(Date.now())} · 模型 ${this.bench.model.behavior}`);
    }
}

async function main() {
    const adapter = new BenchCliCatch();
    const bench = await createBench({
        adapter,
        clockMode: 'real',           // 時間跟著真實時間走;/time 可以瞬間跳到一小時後
        start: Date.now(),           // 起點就是現在(要在時鐘接管之前取)
        // 主控台輸出(console)只剩接入層給人看的呈現:對話、指令的回應 —— 一律印
        sink: (_level, line) => write(line),
        onLog: ({ level, source, line }) => {
            if (source !== 'kernel' || level === 'info') return;   // 其餘的核心日誌不印(同以往)
            if (level === 'debug') { if (adapter.showCore) write(line); return; }   // 逐則追蹤:/corelog 切換
            write(`  〔核心〕${line}`);                                // 警告與錯誤
        }
    });
    adapter.bench = bench;

    write(`〔軟體在環模擬台〕已載入:${bench.plugins.join('、')}(只載第一方目錄)· 不載 .env · 模型是模擬的`);
    adapter.status();
    await adapter.connect();        // 接入層自己的開場說明(輸入格式)

    let stopping = false;
    async function shutdown(signal) {
        if (stopping) return;
        stopping = true;
        try {
            await bench.close();     // 確定性關機:停接輸入 → 排空 → 卸載插件 → 還原接管的一切
            process.exit(0);
        } catch {
            write('〔體驗台〕關機收尾失敗');
            process.exit(1);
        }
    }
    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    // 接入層發出 close(/quit 或輸入結束)時,佇列裡的指令可能還在跑:等它們跑完再關機
    adapter.on('close', () => void adapter.queue.then(() => shutdown('/quit')));
}

// 直接執行時才啟動(被測試匯入時不動作);Windows 的磁碟機代號不分大小寫
const norm = url => (process.platform === 'win32' ? url.toLowerCase() : url);
if (process.argv[1] && norm(import.meta.url) === norm(pathToFileURL(path.resolve(process.argv[1])).href)) {
    main().catch(error => {
        process.stderr.write(`〔體驗台〕啟動失敗:${error?.message ?? error}\n`);
        process.exitCode = 1;
    });
}
