// bench.mjs — 模擬台的本體:一顆隔離的內核 + 模擬平台 + 模擬模型 + 觀測,全部在記憶體與暫存目錄裡
//
// 隔離的三件事(有測試釘住):
//   1. 不載 .env:設定是這裡自備的乾淨物件,不展開 process.env —— 插件只看得到模擬台給的設定
//   2. 只載入 repo 的第一方目錄 plugins.d/(agent、commands、transport);使用者插件目錄不載入
//   3. 不碰 tempjson/:記憶體儲存;資料目錄與任務日誌在暫存目錄,close() 時刪除
//
// 用法:
//   const bench = await createBench({ agent: true });
//   await bench.say('想在陽台種薄荷', { who: 'alice' });
//   await bench.advance('11m');              // 先等管線閒置,再推進模擬時間
//   const snap = await bench.snapshot();
//   await bench.close();

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { fileURLToPath } from 'node:url';

import { createKernel } from '../../src/core/Kernel.js';
import { createLogger } from '../../src/core/Logger.js';
import { MemoryTopicStore } from '../../src/core/context/TopicStore.js';
import { createClock, parseDuration } from './clock.mjs';
import { SimPlatform } from './sim-platform.mjs';
import * as model from './sim-model.mjs';
import { createObserver } from './observer.mjs';
import { structureOf, digestOf } from '../replay.mjs';

export { T0 } from './clock.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SIM_MODEL = path.join(HERE, 'sim-model.mjs');
export const FIRST_PARTY_DIR = path.resolve(HERE, '..', '..', 'plugins.d');

const CONSOLE_SLOTS = ['log', 'info', 'warn', 'error'];

// 接管主控台:核心與插件的輸出改送給 sink(前端要顯示就印,不要就只收進事件環)。回傳的函數負責還原
function tapConsole(sink) {
    const saved = Object.fromEntries(CONSOLE_SLOTS.map(slot => [slot, console[slot]]));
    for (const slot of CONSOLE_SLOTS) {
        console[slot] = (...args) => sink(slot, args.map(arg => (typeof arg === 'string' ? arg : inspect(arg))).join(' '));
    }
    return () => { for (const slot of CONSOLE_SLOTS) console[slot] = saved[slot]; };
}

// 模擬台給插件的設定:從零開始列舉,一行都來自環境
function benchConfig({ agent, agentConfig, extraConfig, stateDir }) {
    return {
        AGENT_SETTLE_MS: '20',
        AGENT_DEADLINE_MS: '800',
        AGENT_TEST_HOOKS: '1',
        ...(agent
            ? {
                AGENT_ENABLED: '1',
                AGENT_NAME: 'agent',
                AGENT_OWNER_IDS: 'owner',
                AGENT_ADAPTER: 'module',
                AGENT_ADAPTER_MODULE: SIM_MODEL,
                AGENT_STATE_DIR: stateDir
            }
            : { AGENT_ENABLED: '0' }),
        ...agentConfig,
        ...extraConfig
    };
}

// 結構摘要比的是「行為有沒有變」。助手的回覆 entry 帶著隨機的任務 id,同一份劇本跑兩次會不同 ——
// 換成依出現順序的佔位名;其餘 id、話題層級與時間戳原樣保留
export function normalizeStructure(structure) {
    let n = 0;
    return {
        topics: structure.topics.map(topic => ({
            ...topic,
            msgIds: topic.msgIds.map(id => (typeof id === 'string' && id.startsWith('agent-') ? `agent@${++n}` : id))
        }))
    };
}

export async function createBench({
    agent = true,              // 啟用第一方助手插件,模型是模擬模型
    adapter = null,            // 自訂的接入層(終端機體驗台傳入);預設是零 I/O 的模擬平台
    clockMode = 'manual',      // manual:情境用(時間只由 advance 推進);real:互動介面用
    start,                     // 模擬時鐘的起點(預設 T0)
    agentConfig = {},          // 覆寫 AGENT_* 設定
    config: extraConfig = {},  // 其他要給插件的設定
    sink = null,               // (等級, 文字):主控台輸出的去處(前端要顯示就印)
    onLog = null,              // ({ 等級, 來源: console | kernel, 文字 }):每一行日誌都經過這裡
    demuxerOptions = {},
    tempRoot = os.tmpdir()     // 暫存目錄的根(測試傳入自己的目錄,就能確定沒有留下任何東西)
} = {}) {
    if (!fs.existsSync(tempRoot) || !fs.statSync(tempRoot).isDirectory()) throw new Error(`暫存根目錄不存在:${tempRoot}`);
    const clock = createClock(start === undefined ? { mode: clockMode } : { start, mode: clockMode });
    clock.install();
    model.reset();
    const dir = fs.mkdtempSync(path.join(tempRoot, 'up70-sitl-'));
    const observer = createObserver({ clock });

    // 每一行日誌的去處:事件環(管線日誌)→ 前端(onLog)→ 主控台輸出另外送到 sink。
    // 內核日誌全收(等級開到 debug),每一行帶著等級 —— 顯不顯示由前端決定:逐則追蹤是 debug,
    // 終端機體驗台以 /corelog 切換、網頁儀表板以「核心逐則訊息」勾選
    const logLine = (level, line, source) => {
        observer.log(line, level, source);
        onLog?.({ level, source, line: String(line).replace(/\s+$/, '') });
    };
    const untap = tapConsole((slot, line) => { logLine(slot, line, 'console'); sink?.(slot, line); });
    const kernelLogger = createLogger({
        level: 'debug', prefix: 'kernel', stream: { write() {} },
        onWrite: (level, line) => logLine(level, line, 'kernel')
    });

    // 啟動失敗也要把接管的一切還回去
    const release = () => {
        untap();
        clock.restore();
        model.reset();
        fs.rmSync(dir, { recursive: true, force: true });
    };

    const platform = adapter ?? new SimPlatform(clock);
    const config = benchConfig({ agent, agentConfig, extraConfig, stateDir: path.join(dir, 'state') });
    let kernel;
    let loaded;
    try {
        kernel = createKernel({
            store: new MemoryTopicStore(),
            dataDir: path.join(dir, 'data'),
            historyProvider: typeof platform.getHistoryProvider === 'function' ? platform.getHistoryProvider() : null,
            botId: platform.botId,
            pluginsDirs: [FIRST_PARTY_DIR],
            config,
            demuxerOptions: { ...observer.demuxerOptions, ...demuxerOptions },
            logger: kernelLogger
        });
        kernel.attachAdapter(platform);
        loaded = await kernel.start();
    } catch (error) {
        release();
        throw error;
    }

    const channels = new Set();
    const agentHook = () => globalThis.__up70AgentPlugin ?? null;

    // 等管線與端點序列鏈靜止。助手的任務整個在 deliver 裡進行,所以排空就等於任務已經結束
    async function idle() {
        await kernel.gateway.whenIdle();
        await kernel.hub.drain();
    }

    const bench = {
        clock, kernel, platform, observer, config, dir,
        plugins: loaded.plugins.map(p => p.id),

        // 以 who 的身分在 channel 說一句話,並等管線處理完(含助手的回覆)
        async say(content, { who = 'owner', channel = 'general', replyToId = null, id = null } = {}) {
            if (typeof platform.say !== 'function') throw new Error('這個接入層不支援 say()');
            channels.add(channel);
            platform.say({ who, channel, content, replyToId, id });
            await idle();
        },

        // 平台觀察到的活動(加入、釘選……)
        async activity(options = {}) {
            if (typeof platform.activity !== 'function') throw new Error('這個接入層不支援 activity()');
            channels.add(options.channel ?? 'general');
            platform.activity(options);
            await idle();
        },

        idle,

        // 推進模擬時間。先等管線閒置:進行中的工作不會被時間跳過,時間也永遠不會倒退
        async advance(duration) {
            const ms = typeof duration === 'number' ? duration : parseDuration(duration);
            if (ms === null || ms < 0) throw new Error(`看不懂的時間長度:${duration}`);
            await idle();
            return clock.advance(ms);
        },

        // 模擬模型:行為、指定的回覆、呼叫紀錄
        model: {
            set: model.setBehavior,
            get behavior() { return model.behavior(); },
            delay: model.delay,
            queue: model.queue,
            calls: model.calls,
            configKeys: model.configKeys
        },

        agentHook,

        // 此刻的全貌:每個頻道的話題清單與結構、各種計數。結構摘要可用來比對基線
        async snapshot() {
            const out = {};
            for (const channelId of [...channels].sort()) {
                const structure = await structureOf(kernel.demuxer, channelId);
                out[channelId] = {
                    topics: kernel.demuxer.listTopics(channelId),
                    structure,
                    digest: digestOf(normalizeStructure(structure))
                };
            }
            const hook = agentHook();
            return {
                now: clock.now(),
                plugins: loaded.plugins.map(p => p.id),
                endpoints: kernel.hub.list().map(e => e.id),
                channels: out,
                tally: observer.tally(),
                counters: {
                    hub: {
                        delivered: kernel.hub.deliveredCount,
                        dropped: kernel.hub.droppedCount,
                        timedOut: kernel.hub.timedOutCount,
                        circuitBroken: kernel.hub.circuitBroken,
                        errors: kernel.hub.errors.length
                    },
                    gates: {
                        asked: kernel.gates.askedCount,
                        claimed: kernel.gates.claimedCount,
                        timedOut: kernel.gates.timedOutCount
                    }
                },
                agent: hook ? { ...hook.stats, busy: hook.state.current !== null, calls: hook.requests.length } : null,
                model: { behavior: model.behavior(), calls: model.calls().length }
            };
        },

        // 關閉:確定性關機,還原接管的一切,刪掉暫存目錄
        async close() {
            try {
                delete globalThis.__up70AgentPlugin;
                await kernel.stop('sitl');
            } finally {
                release();
            }
        }
    };
    return bench;
}
