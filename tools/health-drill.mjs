// health-drill.mjs — 健康狀態的隔離演練:以合成負載量「服務變慢或派送缺漏」時看得到的東西 —— 端點的積壓、
// 排空時間、略過與逾時的計數、熔斷、記憶體峰值 —— 把數字逐項列出,給部署手冊「健康狀態」一章當依據;
// 最後一幕以測試儲存層模擬落盤失敗,量「畫面有訊息、落盤失敗」時看得到的東西 —— 告警、退避重試、計數與重新讀回。
// 不讀 repo 的 .env、不載使用者插件、不連網、不起子進程:只用嵌在這個行程裡的內核與假端點,資料目錄在系統暫存。
//
// 六幕(各一顆新的內核、一個頻道、合成的訊息):
//   1. 基準:兩個立刻回覆的端點 —— 幾乎不積壓、沒有失敗
//   2. 一個慢端點(每則 5 毫秒),佇列沒有上限(預設)—— 積壓一路堆到輸入停止,之後排空;沒有失敗,記憶體隨積壓上升
//   3. 同一個慢端點,佇列上限 100(UP70_MAX_QUEUE_DEPTH)—— 超額的派發被略過並計數,積壓不超過上限
//   4. 一個卡住的端點(每則 1.5 秒),派發期限 300 毫秒(UP70_DELIVER_TIMEOUT_MS)—— 記成逾時、後續照常;
//      逾時之後背景的工作照樣做完(期限不保證取消)
//   5. 兩個互相回覆的端點 —— 熔斷在時間窗內 64 則時跳開,循環停下來,之後的批次被略過並計數
//   6. 落盤失敗(測試儲存層:磁碟滿)—— 告警、預設間隔的退避重試、計數、重新讀回;重試用盡之後如實計數
// 第 1–5 幕每一幕記錄:訊息數、輸入速率、輸入歷時、記憶體峰值(行程的 RSS,相對於這一幕開始時)、最大積壓、
// 排空時間、失敗筆數(略過 + 逾時 + 錯誤)。數字每次不同(尤其是記憶體),看的是量級與趨勢。
//
// 用法:
//   node tools/health-drill.mjs [--scale <倍率>]
//     --scale <倍率>  第 1–3 幕訊息數的倍率(0.1 ~ 10;預設 1 = 1000 則)
// 不需要 Bash、連網、node_modules/ 或任何設定;約 25 秒。報表只有計數、時間與識別字。
// 結束碼:0 全部通過;1 有步驟失敗;2 用法錯誤。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKernel } from '../src/core/Kernel.js';
import { createLogger } from '../src/core/Logger.js';
import StandardMessage from '../src/core/StandardMessage.js';
import { FileTopicStore } from '../src/core/context/TopicStore.js';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_MESSAGES = 1000;
const USAGE = `健康狀態的隔離演練:以合成負載量端點的積壓、排空時間、略過與逾時、熔斷與記憶體峰值

用法:
  node tools/health-drill.mjs [--scale <倍率>]
    --scale <倍率>  第 1–3 幕訊息數的倍率(0.1 ~ 10;預設 1 = ${BASE_MESSAGES} 則)
不連網、不起子進程;不需要 Bash、連網、node_modules/ 或任何設定。報表只有計數與時間。
結束碼:0 全部通過;1 有步驟失敗;2 用法錯誤`;

class UsageError extends Error {}

function parseArgs(argv) {
    let scale = 1;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--scale' || arg.startsWith('--scale=')) {
            const value = arg === '--scale' ? argv[++i] : arg.slice('--scale='.length);
            scale = Number(value);
            if (value === undefined || !Number.isFinite(scale) || scale < 0.1 || scale > 10) {
                throw new UsageError(`--scale 要是 0.1 到 10 之間的數字(收到 "${value}")`);
            }
        } else if (arg === '-h' || arg === '--help') return { help: true };
        else throw new UsageError(`無法辨識的選項:${arg}`);
    }
    return { help: false, scale };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (fn, ms) => { const until = Date.now() + ms; while (Date.now() < until) { if (fn()) return true; await sleep(10); } return fn(); };
const cleanEnv = extra => { const env = { ...process.env }; for (const key of Object.keys(env)) if (/^UP70_|^AGENT_/.test(key)) delete env[key]; return Object.assign(env, extra); };
const message = i => new StandardMessage({
    id: `load-${i}`, platform: 'drill',
    author: { id: 'load', tag: 'load', isBot: false, permissions: [], roles: [] },
    channel: { id: 'load', name: 'load' }, content: `合成負載 ${i}`, timestamp: Date.now(), raw: null
});
const kbytes = bytes => (Math.abs(bytes) >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`);

// 一幕:新的內核、掛上指定的端點、灌 N 則、取狀態摘要直到排空(或逾時),回傳紀錄與最後的摘要
async function scenario({ messages: n, env = {}, mount, drainTimeoutMs = 60000 }) {
    const plugDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-health-drill-plugins-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-health-drill-data-'));
    const kernel = createKernel({ dataDir, pluginsDir: plugDir, logLevel: 'silent', config: cleanEnv(env) });
    let peak = { rss: 0, pending: {} };
    let sampler = null;
    try {
        await kernel.start();
        const ids = mount(kernel);
        const rss0 = process.memoryUsage().rss;
        peak.rss = rss0;
        for (const id of ids) peak.pending[id] = 0;
        const item = (status, id) => status.endpoints.items.find(e => e.id === id);
        sampler = setInterval(() => {
            peak.rss = Math.max(peak.rss, process.memoryUsage().rss);
            const status = kernel.status();
            for (const id of ids) peak.pending[id] = Math.max(peak.pending[id], item(status, id)?.pending ?? 0);
        }, 20);
        const startedAt = Date.now();
        const feeds = Array.from({ length: n }, (_, i) => kernel.gateway.forward(message(i)).catch(() => {}));
        await Promise.all(feeds);
        const inputDoneAt = Date.now();
        let drained = false;
        while (Date.now() - inputDoneAt < drainTimeoutMs) {
            if (kernel.status().endpoints.pending === 0) { drained = true; break; }
            await sleep(10);
        }
        const drainedAt = Date.now();
        clearInterval(sampler);
        sampler = null;
        const status = kernel.status();
        return {
            drained, status, peak,
            record: {
                訊息: n,
                輸入: `${Math.round(n / Math.max(inputDoneAt - startedAt, 1) * 1000)} 則/秒`,
                輸入歷時: `${inputDoneAt - startedAt} 毫秒`,
                記憶體峰值: `+${kbytes(peak.rss - rss0)}`,
                最大積壓: Object.values(peak.pending).reduce((a, b) => a + b, 0),
                排空: drained ? `${drainedAt - inputDoneAt} 毫秒` : `超過 ${drainTimeoutMs} 毫秒`,
                失敗: status.endpoints.dropped + status.endpoints.timedOut + status.endpoints.errors
            }
        };
    } finally {
        if (sampler) clearInterval(sampler);
        await kernel.stop('drill').catch(() => {});
        await sleep(30);
        fs.rmSync(plugDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

const endpoint = (id, deliver) => kernel => { kernel.hub.register({ id, kind: 'drill', deliver: (channelId, topicId, entries) => deliver(kernel, channelId, topicId, entries) }); return [id]; };
const slow = ms => async () => { await sleep(ms); };
const immediate = async () => {};

// 落盤失敗的一幕(第 6 幕):測試儲存層包住真的檔案儲存層,前 failures 次寫入丟出 ENOSPC(模擬磁碟滿),之後寫真的;
// 退避間隔是預設的(200 / 400 / 800 毫秒),只把防抖縮短為 20 毫秒。錯誤等級的日誌收進 lines(告警的形狀在這裡核對)
async function diskScenario(failures, body) {
    const plugDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-health-drill-plugins-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-health-drill-data-'));
    const real = new FileTopicStore({ dataDir });
    const state = { remaining: failures };
    const lines = [];
    const kernel = createKernel({
        dataDir, pluginsDir: plugDir, config: cleanEnv({ UP70_PERSIST_DELAY_MS: '20' }),
        logger: createLogger({ level: 'error', prefix: 'kernel', stream: { write: line => lines.push(String(line)) } }),
        store: {
            load: channelId => real.load(channelId),
            channels: () => real.channels(),
            save: async (channelId, topics, ts) => {
                if (state.remaining > 0) { state.remaining--; throw Object.assign(new Error('模擬:磁碟滿'), { code: 'ENOSPC' }); }
                return real.save(channelId, topics, ts);
            }
        }
    });
    try {
        await kernel.start();
        return await body({
            kernel, lines, alerts: () => lines.filter(line => line.includes('落盤失敗')),
            recover: () => { state.remaining = 0; },
            readBack: async () => (await ContextBoxFile.loadTopics('load', { dataDir })).topics.reduce((n, t) => n + t.msgs.length, 0)
        });
    } finally {
        await kernel.stop('drill').catch(() => {});
        await sleep(30);
        fs.rmSync(plugDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

const report = [];
const tally = { pass: 0, fail: 0, info: 0 };
function check(name, ok, detail) {
    tally[ok ? 'pass' : 'fail'] += 1;
    report.push(`  ${ok ? 'PASS' : 'FAIL'}  ${name}  — ${JSON.stringify(detail)}`);
}
function info(name, detail) {
    tally.info += 1;
    report.push(`  INFO  ${name}  — ${JSON.stringify(detail)}`);
}
const failures = r => r.record.失敗;

async function main(scale) {
    const n = Math.round(BASE_MESSAGES * scale);
    // 暖機:第一顆內核會把模組與路徑都載進來,記憶體的峰值因此偏高 —— 先跑一小輪,不列入報表
    await scenario({ messages: 50, mount: kernel => [...endpoint('warm', immediate)(kernel)] });

    report.push('[1] 基準:兩個立刻回覆的端點');
    {
        const r = await scenario({ messages: n, mount: kernel => [...endpoint('a', immediate)(kernel), ...endpoint('b', immediate)(kernel)] });
        check('快的端點幾乎不積壓、沒有失敗、全部送達', r.drained && r.record.最大積壓 <= Math.max(5, n / 100) && failures(r) === 0 && r.status.endpoints.delivered === n * 2, r.record);
    }

    report.push('[2] 一個慢端點(每則 5 毫秒),佇列沒有上限(預設)');
    let memory2 = null;
    {
        const r = await scenario({ messages: n, mount: kernel => [...endpoint('slow', slow(5))(kernel), ...endpoint('fast', immediate)(kernel)] });
        memory2 = r.record.記憶體峰值;
        check('積壓看得到(最大積壓至少是訊息數的三成),慢端點的那一份最後全部送達、沒有失敗', r.drained && r.record.最大積壓 >= n * 0.3 && failures(r) === 0 && r.status.endpoints.delivered === n * 2, r.record);
        info('記憶體峰值(積壓的成本;行程的 RSS,每次不同)', { 訊息: n, 峰值: memory2 });
    }

    report.push('[3] 同一個慢端點,佇列上限 100(UP70_MAX_QUEUE_DEPTH)');
    {
        const r = await scenario({ messages: n, env: { UP70_MAX_QUEUE_DEPTH: '100' }, mount: kernel => [...endpoint('slow', slow(5))(kernel), ...endpoint('fast', immediate)(kernel)] });
        const e = r.status.endpoints;
        check('積壓不超過上限 100', r.drained && r.record.最大積壓 <= 100 + 5, { 最大積壓: r.record.最大積壓 });
        check('超額的派發被略過並計數:略過大於 0、錯誤數 = 略過數、略過 + 送達 = 兩份', e.dropped > 0 && e.errors === e.dropped && e.dropped + e.delivered === n * 2 && e.timedOut === 0, { 略過: e.dropped, 送達: e.delivered, 逾時: e.timedOut });
    }

    report.push('[4] 一個卡住的端點(每則 1.5 秒),派發期限 300 毫秒(UP70_DELIVER_TIMEOUT_MS)');
    {
        const stuck = 6;
        let finished = 0;
        const r = await scenario({
            messages: stuck, env: { UP70_DELIVER_TIMEOUT_MS: '300' },
            mount: kernel => [...endpoint('fast', immediate)(kernel), ...endpoint('stuck', async () => { await sleep(1500); finished++; })(kernel)]
        });
        const e = r.status.endpoints;
        check('每一次都記成逾時(6 次),錯誤數也是 6;快的端點照常送達 6 則', r.drained && e.timedOut === stuck && e.errors === stuck && e.delivered === stuck, { 逾時: e.timedOut, 錯誤: e.errors, 送達: e.delivered });
        await sleep(1700);                                     // 逾時之後背景的工作還在跑:等它做完再數
        check('逾時不保證取消:背景的工作照樣做完(6 次)', finished === stuck, { 做完: finished });
    }

    report.push('[5] 兩個互相回覆的端點:熔斷跳開、循環停下來');
    {
        const reply = id => (kernel, channelId, topicId, entries) => {
            for (const entry of entries) {
                kernel.demuxer.append(channelId, topicId, { id: `${id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, authorId: id, content: `回覆 ${id}`, timestamp: Date.now(), replyToId: entry.id ?? null, authorEndpoint: id });
            }
        };
        const r = await scenario({ messages: 1, mount: kernel => [...endpoint('a', reply('a'))(kernel), ...endpoint('b', reply('b'))(kernel)] });
        const e = r.status.endpoints;
        check('熔斷跳開 1 次,循環在時間窗的額度用完時停下來(積壓歸零);之後的批次被略過並計數', r.drained && e.circuitBroken === 1 && e.registered === 2 && e.suppressed >= 1, { 熔斷: e.circuitBroken, 略過批次: e.suppressed });
        info('熔斷前的端點回覆(上限 64 則 / 10 秒)', { 回覆: e.delivered });
    }

    report.push('[6] 落盤失敗(測試儲存層:磁碟滿 ENOSPC;退避間隔是預設的 200 / 400 / 800 毫秒)');
    await diskScenario(3, async ({ kernel, alerts, readBack }) => {
        await kernel.gateway.forward(message(1));
        await waitFor(() => kernel.status().persist.dirty === 0, 6000);
        const p = kernel.status().persist;
        const n = alerts().length;
        const read = await readBack();
        check('失敗 3 次之後寫成功:告警 3 行(都說將退避重試)、失敗計數 3、類別 ENOSPC、待寫入回到 0、磁碟上讀得到', p.failures === 3 && p.exhausted === 0 && p.lastErrorCode === 'ENOSPC' && typeof p.lastOkAt === 'number' && n === 3 && alerts().every(line => line.includes('將退避重試')) && read === 1, { 告警: n, 失敗: p.failures, 類別: p.lastErrorCode, 待寫入: p.dirty, 讀回: read });
    });
    await diskScenario(4, async ({ kernel, alerts, recover, readBack }) => {
        await kernel.gateway.forward(message(1));
        await waitFor(() => kernel.status().persist.exhausted === 1, 6000);
        const p = kernel.status().persist;
        const last = alerts().at(-1) ?? '';
        check('一直失敗到重試用盡(第 4 次):告警說明已達重試上限、待寫入維持 1、沒有排定中的重試', p.failures === 4 && p.exhausted === 1 && p.dirty === 1 && p.retrying === 0 && last.includes('第 4 次,已達重試上限'), { 失敗: p.failures, 用盡: p.exhausted, 待寫入: p.dirty, 重試中: p.retrying });
        recover();
        await kernel.gateway.forward(message(2));
        await waitFor(() => kernel.status().persist.dirty === 0, 6000);
        const q = kernel.status().persist;
        const read = await readBack();
        check('恢復之後,下一則訊息的落盤把兩則一起寫出去,重新讀回(計數是累計的,不歸零)', q.failures === 4 && q.exhausted === 1 && read === 2, { 讀回: read });
    });
}

let exitCode = 0;
try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        console.log(USAGE);
    } else {
        console.log('健康狀態的隔離演練(合成負載;數字每次不同,看的是量級與趨勢)');
        try {
            await main(args.scale);
        } catch (error) {
            check('執行到一半出錯', false, { error: error?.code ?? error?.name ?? 'Error' });
        }
        for (const line of report) console.log(line);
        console.log(tally.fail === 0 ? `演練通過 ✓(${tally.pass} 項)` : `演練失敗 ✗(${tally.fail} 項失敗)`);
        exitCode = tally.fail === 0 ? 0 : 1;
    }
} catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    exitCode = 2;
}
process.exitCode = exitCode;
