// _agent-harness.mjs — 第一方助手插件的測試夾具:只載入 agent 的隔離內核
// 隔離的三件事:插件目錄是暫存目錄裡的一支重新匯出(要連同另外兩支第一方插件時用 firstParty)、
// 資料目錄與任務日誌導向暫存、設定以參數注入(這個行程從不載入 .env)
// 資料目錄隔離(_env.js)在這裡統一做:它給每個測試行程一個暫存目錄,行程結束前由這裡收掉

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';

import './_env.js';
import { createKernel } from '../src/core/Kernel.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import PlatformEndpoint from '../src/core/endpoints/PlatformEndpoint.js';
import { fakeStdMsg, waitFor, FakeHistoryProvider } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

export const REPO = fileURLToPath(new URL('../', import.meta.url));
export const PLUGIN_FILE = new URL('../plugins.d/agent.mjs', import.meta.url).href;
export const FIRST_PARTY_DIR = path.join(REPO, 'plugins.d');
export const ENDPOINT_ID = 'agent:main';

const BASE_CONFIG = {
    AGENT_ENABLED: '1',
    AGENT_NAME: 'agent',
    AGENT_OWNER_IDS: 'owner',
    AGENT_ADAPTER: 'script',
    AGENT_SETTLE_MS: '20',
    AGENT_TEST_HOOKS: '1'
};

// 測試自己要的暫存目錄(任務日誌、外掛的介面卡模組之類):檔案結束時一併清除
const MADE = [TEST_DATA_DIR];
after(() => { for (const dir of MADE) fs.rmSync(dir, { recursive: true, force: true }); });
export function tmpDir(label) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `up70-agent-${label}-`));
    MADE.push(dir);
    return dir;
}

export async function startAgent(overrides = {}, { firstParty = false, history = null, fileStore = false } = {}) {
    // 暫存目錄登記在 tmpDir:測試在 close() 之前就失敗時,檔案結束仍會清掉
    const dir = tmpDir('kernel');
    const plugDir = path.join(dir, 'plugins');
    fs.mkdirSync(plugDir);
    fs.writeFileSync(path.join(plugDir, 'agent.mjs'), `export { default } from ${JSON.stringify(PLUGIN_FILE)};\n`);

    const sent = [];          // 平台端點認領送達的 entry:話題回覆(topicId 有值)與直接回覆(topicId = null)
    const logs = [];          // 內核日誌(ctx.log 的落點)
    const kernel = createKernel({
        // fileStore:真的落盤到暫存目錄(驗證關機時「排空後落盤」);預設是記憶體儲存
        ...(fileStore ? {} : { store: new MemoryTopicStore() }),
        historyProvider: history ? new FakeHistoryProvider(history) : null,
        dataDir: dir,
        // 預設只載入 agent 一支;firstParty:整個第一方目錄(agent、commands、transport)
        pluginsDirs: firstParty ? [FIRST_PARTY_DIR] : [plugDir],
        config: { ...process.env, ...BASE_CONFIG, ...overrides },
        logLevel: 'info',
        logStream: { write: line => logs.push(String(line)) }
    });
    kernel.hub.register(new PlatformEndpoint('test', async (entry, channelId, info) => {
        sent.push({ entry, channelId, ...info });
    }));

    class Adapter extends EventEmitter {}
    const adapter = new Adapter();
    kernel.attachAdapter(adapter);
    const loaded = await kernel.start();

    const harness = {
        kernel, dir, logs, sent, loaded,
        hook: globalThis.__up70AgentPlugin ?? null,
        // 以 who 的身分在 channel 說一句話(id 與 replyToId 可指定)
        say(content, { who = 'owner', channel = 'general', replyToId, id, platform = 'test' } = {}) {
            adapter.emit('newMessage', fakeStdMsg({ content, who, channel, replyToId, id, platform }));
        },
        // Agent 寫進話題的回覆(依時間排序)
        replies(channel = 'general') {
            const demuxer = kernel.demuxer;
            return demuxer.listTopics(channel)
                .flatMap(t => demuxer.getTopicContext(channel, t.topicId, 1e9))
                .filter(e => e.authorEndpoint === ENDPOINT_ID)
                .sort((a, b) => a.timestamp - b.timestamp);
        },
        direct() {
            return sent.filter(s => s.topicId === null).map(s => s.entry);
        },
        // 等 Agent 寫回第 n 則回覆
        async untilReplies(n = 1, timeout = 8000) {
            return waitFor(() => (harness.replies().length >= n ? harness.replies() : null), timeout);
        },
        // ms > 0 才空等(情境自己需要的時間);預設只等管線與序列鏈靜止 —— Agent 的工作都在端點的 deliver 裡,
        // hub.drain() 會等到模型回來、回覆寫進話題、後續的派發也收完
        async settle(ms = 0) {
            if (ms > 0) await new Promise(resolve => setTimeout(resolve, ms));
            await kernel.gateway.whenIdle();
            await kernel.hub.drain();
        },
        async close() {
            delete globalThis.__up70AgentPlugin;
            await kernel.stop('test');
            fs.rmSync(dir, { recursive: true, force: true });
        }
    };
    return harness;
}

// 攔下主控台輸出(日誌隱私測試用):node 的測試跑馬燈走別的通道,不受影響
export function captureConsole() {
    const lines = [];
    const names = ['log', 'info', 'warn', 'error', 'debug'];
    const original = Object.fromEntries(names.map(name => [name, console[name]]));
    for (const name of names) console[name] = (...args) => lines.push(args.map(a => String(a)).join(' '));
    return { lines, stop: () => { for (const name of names) console[name] = original[name]; } };
}

export { waitFor };
