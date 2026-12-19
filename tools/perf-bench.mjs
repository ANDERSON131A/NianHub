//perf-bench.mjs — 大型頻道的效能基準(量測用,不是關卡;roadmap 2.8)
// 用途:頻道長到幾千則之後,每一則落檔要多久、冷啟動重建要多久。數字隨機器與當下的負載而異,
//       看的是量級與走勢(每則的成本有沒有隨著話題變大而上升),不是絕對值。
// 語料:全部是合成的(固定種子);輸出只有時間、則數、話題數與記憶體 —— 沒有訊息內容。
// 隔離:記憶體儲存;冷啟動那一段寫進系統暫存裡自己的目錄,跑完刪掉。
//
// 用法:node tools/perf-bench.mjs [--sizes 1000,3000,10000] [--json]
// 結束碼:0 完成;2 用法錯誤

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { createLogger } from '../src/core/Logger.js';
import { crowdLines } from './sitl/crowd.mjs';

const QUIET = createLogger({ level: 'silent' });
const T0 = 1_700_000_000_000;
const CHANNEL = 'general';
const THEMES = ['garden', 'drone', 'kitchen', 'bus'];
const ANCHOR = '甲題';
const WHEEL = ['一一', '二二', '三三', '四四', '五五', '六六'];       // 輪替的詞:都會再出現,湊不出新詞群
const TAIL = 0.1;                                                   // 「穩態」取最後這個比例

const USAGE = `大型頻道的效能基準(量測用,不是關卡;數字每次不同,看量級與走勢)

用法:
  node tools/perf-bench.mjs [--sizes 1000,3000,10000] [--json]

  --sizes a,b,c   每一種語料的則數(預設 1000,3000,10000;各 100 到 50000 之間,最多 5 個)
  --json          以 JSON 輸出

結束碼:0 完成;2 用法錯誤`;

// 語料一:全部落進同一個頂層話題(拆分檢查的最壞情況:話題越大,每一則落檔都要看整個話題)
const anchorLines = count => Array.from({ length: count }, (_, i) => ({
    id: `a${i}`, authorId: 'u', content: ANCHOR + WHEEL[i % WHEEL.length], timestamp: T0 + i * 1000
}));
// 語料二:四個主題交錯的合成人群(一般情況:會拆分、會有多個話題)
const crowdScript = count => crowdLines({ themes: THEMES, count, seed: 11, channel: CHANNEL })
    .map((l, i) => ({ id: `m${i}`, authorId: l.who, content: l.content, timestamp: T0 + i * 1000 }));

async function measure(lines, { dataDir = null } = {}) {
    const heapBefore = process.memoryUsage().heapUsed;
    const splits = [];
    const demuxer = new TopicDemuxer({
        logger: QUIET, botId: 'ancraftbot', ...(dataDir ? { dataDir } : { store: new MemoryTopicStore() }),
        onSplit: ({ movedMsgIds }) => splits.push(movedMsgIds.length)
    });
    const tailFrom = Math.floor(lines.length * (1 - TAIL));
    let tailMs = 0;
    const started = now();
    for (let i = 0; i < lines.length; i++) {
        const at = now();
        await demuxer.route(CHANNEL, lines[i]);
        if (i >= tailFrom) tailMs += now() - at;
    }
    const elapsed = now() - started;
    await demuxer.flushAll();
    const topics = demuxer.channels.get(CHANNEL).topics.size;
    const heapAfter = process.memoryUsage().heapUsed;
    return {
        messages: lines.length,
        ms: round(elapsed),
        perMessageMs: round3(elapsed / lines.length),
        tailPerMessageMs: round3(tailMs / (lines.length - tailFrom)),
        topics, splits: splits.length,
        heapDeltaMB: round((heapAfter - heapBefore) / 1048576)
    };
}

// 冷啟動:以新的分群器觸及這個頻道 —— 從磁碟載入、重建詞彙、路由第一則
async function coldStart(dir, count) {
    const seed = new TopicDemuxer({ logger: QUIET, botId: 'ancraftbot', dataDir: dir });
    for (const line of anchorLines(count)) await seed.route(CHANNEL, line);
    await seed.flushAll();
    const fresh = new TopicDemuxer({ logger: QUIET, botId: 'ancraftbot', dataDir: dir });
    const at = now();
    await fresh.route(CHANNEL, { id: 'cold', authorId: 'u', content: ANCHOR + WHEEL[0], timestamp: T0 + count * 1000 });
    const ms = now() - at;
    await fresh.flushAll();                               // 收掉延遲落盤的排程:否則目錄刪掉之後它會再把檔案寫回來
    return { messages: count, ms: round(ms) };
}

const now = () => Number(process.hrtime.bigint() / 1000000n);
const round = value => Math.round(value) + 0;                  // + 0:去掉負零(JSON 與 deepEqual 看它與 0 不同)
const round3 = value => Math.round(value * 1000) / 1000 + 0;
const padTo = (text, width) => { const shown = [...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2E7F ? 2 : 1), 0); return text + ' '.repeat(Math.max(1, width - shown)); };
const pad = (text, width) => ' '.repeat(Math.max(0, width - [...String(text)].length)) + text;

export function parseArgs(argv) {
    const opts = { sizes: [1000, 3000, 10000], json: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
        if (arg === '--json') { opts.json = true; continue; }
        if (arg === '--sizes') {
            const sizes = String(argv[++i] ?? '').split(',').map(Number);
            if (sizes.length > 5 || sizes.some(n => !Number.isInteger(n) || n < 100 || n > 50000)) {
                throw new Error('--sizes 需要 100 到 50000 之間的整數,最多 5 個(逗號分隔)');
            }
            opts.sizes = sizes;
            continue;
        }
        throw new Error(`不認得的引數:${arg}`);
    }
    return opts;
}

// sizes:每一種語料的則數;cold:要不要量冷啟動;tmpParent:冷啟動寫入的目錄(預設系統暫存;測試給自己的工作目錄)
export async function runBench({ sizes = [1000, 3000, 10000], cold = true, tmpParent = null } = {}) {
    const rows = [];
    const dir = cold ? fs.mkdtempSync(path.join(tmpParent ?? os.tmpdir(), 'up70-test-bench-')) : null;
    try {
        for (const count of sizes) {
            const one = await measure(anchorLines(count));
            const many = await measure(crowdScript(count));
            const coldRow = cold ? await coldStart(dir, count) : null;
            rows.push(Object.freeze({ count, oneTopic: one, fourThemes: many, coldStart: coldRow }));
        }
    } finally {
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
    return Object.freeze(rows);
}

export function render({ rows }) {
    const out = [
        '大型頻道的效能基準(合成語料;數字每次不同,看量級與走勢)',
        '每則毫秒 = 全部平均;穩態 = 最後 10% 的每一則(話題已經很大的時候)。記憶體是 heapUsed 的差,粗略。',
        '',
        '■ 一個大話題(全部落在同一個頂層話題 —— 拆分檢查的最壞情況)',
        `  ${padTo('則數', 10)}${pad('總毫秒', 9)}  ${pad('每則毫秒', 9)}  ${pad('穩態每則', 9)}  ${pad('話題', 5)}  ${pad('記憶體 MB', 9)}`
    ];
    for (const r of rows) out.push(`  ${padTo(String(r.count), 10)}${pad(String(r.oneTopic.ms), 9)}  ${pad(String(r.oneTopic.perMessageMs), 9)}  ${pad(String(r.oneTopic.tailPerMessageMs), 9)}  ${pad(String(r.oneTopic.topics), 5)}  ${pad(String(r.oneTopic.heapDeltaMB), 9)}`);
    out.push('', '■ 四個主題交錯(一般情況:會拆分)');
    out.push(`  ${padTo('則數', 10)}${pad('總毫秒', 9)}  ${pad('每則毫秒', 9)}  ${pad('穩態每則', 9)}  ${pad('話題', 5)}  ${pad('拆分', 5)}  ${pad('記憶體 MB', 9)}`);
    for (const r of rows) out.push(`  ${padTo(String(r.count), 10)}${pad(String(r.fourThemes.ms), 9)}  ${pad(String(r.fourThemes.perMessageMs), 9)}  ${pad(String(r.fourThemes.tailPerMessageMs), 9)}  ${pad(String(r.fourThemes.topics), 5)}  ${pad(String(r.fourThemes.splits), 5)}  ${pad(String(r.fourThemes.heapDeltaMB), 9)}`);
    if (rows[0].coldStart) {
        out.push('', '■ 冷啟動(以新的分群器觸及這個頻道:從磁碟載入、重建詞彙、路由第一則)');
        out.push(`  ${padTo('則數', 10)}${pad('毫秒', 9)}`);
        for (const r of rows) out.push(`  ${padTo(String(r.count), 10)}${pad(String(r.coldStart.ms), 9)}`);
    }
    out.push('', '怎麼讀:穩態的每則成本如果隨著則數等比例上升,就是平方成長;拆分檢查已經增量化之後,',
        '它應該大致持平。這台機器以外的數字會不同 —— 記錄在 roadmap 2.8 的數字只是一個參考點。');
    return out.join('\n');
}

export default async function main(argv = process.argv.slice(2)) {
    let opts;
    try { opts = parseArgs(argv); }
    catch (error) { console.error(`${error.message}\n\n${USAGE}`); return 2; }
    if (opts.help) { console.log(USAGE); return 0; }
    const rows = await runBench({ sizes: opts.sizes });
    console.log(opts.json ? JSON.stringify({ rows }, null, 2) : render({ rows }));
    return 0;
}

// 直接執行時才跑 CLI(被測試匯入時不動作);Windows 的磁碟機代號不分大小寫
const norm = url => (process.platform === 'win32' ? url.toLowerCase() : url);
if (process.argv[1] && norm(import.meta.url) === norm(pathToFileURL(path.resolve(process.argv[1])).href)) {
    main(process.argv.slice(2)).then(
        code => { process.exitCode = code; },
        error => { console.error(`量測失敗:${error?.message ?? error}`); process.exitCode = 1; }
    );
}
