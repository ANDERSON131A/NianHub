//replay.mjs — 重放工具:讀 .cbox 頻道 → 以指定參數重跑分群(隔離的記憶體儲存)→ 輸出 / 比較結構
// 兩個用途:
//   1. 回歸 —— 分群實作重構前後,同一份輸入的話題結構必須一字不差(結構摘要 + --compare)
//   2. 調參 —— 以不同門檻重跑同一個頻道,比較話題數與分佈
// 隱私:輸出只有筆數、分佈、判定直方圖與結構摘要 —— 不印內容、詞彙、作者。
//       重放期間核心日誌靜音、所有 console 輸出一律攔下:工作台的輸出只有它自己的報表
// 隔離:來源檔唯讀;重放寫入 MemoryTopicStore,不落盤、不派發
//
// 用法:
//   node tools/replay.mjs <檔.cbox | 頻道ID> [--data-dir D] [--entries all|human] [--set 鍵=值 …] [--strategy 策略.mjs] [--json] [--out 結構.json]
//   node tools/replay.mjs --compare 基準.json 結構.json
//
// --entries human:略過帶 authorEndpoint 的 entry(端點的回覆),只重放人類訊息與活動
// --set:路由參數,見 ROUTING_PARAMS
// --strategy:在核心之外寫的分群策略模組(策略物件,或 (params, kit) => 策略物件 的工廠;見 tools/strategy-module.mjs)——
//            以外掛的策略重跑同一個頻道,與內建規則比較;採用的規則與插件經 ctx.provideStrategy 提供時相同
// 結束碼:0 成功;1 --compare 的兩份結構不同;2 用法錯誤

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { ROUTING_DEFAULTS } from '../src/core/context/RoutingStrategy.js';
import { checkSetting, settingByOption } from '../src/core/settings.js';
import { createLogger } from '../src/core/Logger.js';
import { StrategyLoadError, loadStrategyModule, strategyLabel } from './strategy-module.mjs';

// 可用 --set 調整的路由參數(其餘選項屬狀態機與持久化,重放不開放)
const ROUTING_PARAMS = Object.keys(ROUTING_DEFAULTS);
const DECISION_ORDER = ['new', 'join', 'join-child', 'spawn-child', 'reply', 'tag', 'answer', 'activity', 'dedup'];
const BUCKETS = ['1', '2', '3', '4–5', '6+'];
const CONSOLE_SLOTS = ['log', 'info', 'warn', 'error'];
// 重放期間核心日誌(分群器、容器檔)一律靜音:工具的輸出只有它自己的報表
const QUIET = createLogger({ level: 'silent' });

const USAGE = `重放工具:讀 .cbox 頻道,以指定參數重跑分群(隔離的記憶體儲存),輸出統計與結構摘要

用法:
  node tools/replay.mjs <檔.cbox | 頻道ID> [--data-dir D] [--entries all|human] [--set 鍵=值 …] [--strategy 策略.mjs] [--json] [--out 結構.json]
  node tools/replay.mjs --compare 基準.json 結構.json

  --data-dir D   頻道ID 所在的資料目錄(預設:內核的資料目錄)
  --entries all|human   human 略過帶 authorEndpoint 的 entry(端點的回覆)
  --set 鍵=值    路由參數:${ROUTING_PARAMS.join(' / ')}
  --strategy 檔  外部的策略模組:策略物件,或 (params, kit) => 策略物件 的工廠(default,或具名匯出 strategy)
  --json         以 JSON 輸出統計
  --out 檔       另存結構(話題、層級、訊息 id 的落點;不含內容)
  --compare A B  比較兩份結構:相同 → 結束碼 0;不同 → 1 並印出差異統計

輸出只有筆數、分佈、判定直方圖與結構摘要 —— 不印內容、詞彙、作者。`;

class UsageError extends Error {}

// 讀一個頻道:攤平所有話題的 entry,依時間舊 → 新(同時間戳維持檔案順序)
export async function loadChannel({ file = null, channelId = null, dataDir = null } = {}) {
    let id = channelId, dir = dataDir;
    if (file) {
        dir = dir ?? path.dirname(file);
        id = id ?? path.basename(file).replace(/\.cbox$/i, '');
    }
    if (!id) throw new UsageError('缺少頻道( .cbox 檔或頻道 ID)');
    const { topics, damage, integrity } = await ContextBoxFile.loadTopics(id, { dataDir: dir, logger: QUIET });
    const flat = [];
    topics.forEach((t, ti) => (t.msgs ?? []).forEach((m, mi) => flat.push({ ...m, _o: ti * 1e6 + mi })));
    flat.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0) || a._o - b._o);
    // damage:容器檔有損壞時的說明(完好時是 null)—— 這時 entries 只涵蓋讀得到的內容,呼叫端要據此提醒
    // integrity:檔尾總和檢查的結果 —— 'ok' 對得上、'unverified' 來源檔還沒有總和檢查(舊檔)、'mismatch' 對不上
    return { channelId: id, entries: flat.map(({ _o, ...m }) => m), damage: damage ?? null, integrity };
}

// 重放期間攔下所有 console 輸出:工作台的輸出只有它自己的報表(核心的日誌走日誌器,另行靜音;
// 測試自行驅動 demuxer 時也以它包住)
export async function hushed(fn) {
    const saved = CONSOLE_SLOTS.map(slot => console[slot]);
    for (const slot of CONSOLE_SLOTS) console[slot] = () => {};
    try { return await fn(); }
    finally { CONSOLE_SLOTS.forEach((slot, i) => { console[slot] = saved[i]; }); }
}

// 話題結構(公開 API 讀取,形狀同落盤與 wire 的 TOPC 子樹):頂層話題依建立順序,子話題緊跟其父。
// 訊息以 entry id 表達;沒有 id 的 entry 以所在話題內的序位 '#n' 表達
export async function structureOf(demuxer, channelId) {
    const summary = demuxer.listTopics(channelId);
    const archived = new Map(summary.map(t => [t.topicId, !!t.archived]));
    const topics = [];
    const walk = async topicId => {
        const tree = await demuxer.deserializeTopic(demuxer.serializeTopic(channelId, topicId));
        if (!tree) return;
        topics.push({
            topicId: tree.topic.topicId, depth: tree.topic.depth, parentId: tree.topic.parentId,
            archived: archived.get(tree.topic.topicId) ?? false,
            createdAt: tree.topic.createdAt, lastActiveAt: tree.topic.lastActiveAt,
            msgIds: tree.entries.map((e, i) => e.id ?? `#${i}`)
        });
        for (const child of tree.children) await walk(child.topic.topicId);
    };
    for (const t of summary) if (t.depth === 0) await walk(t.topicId);
    return { topics };
}

// 結構摘要:話題結構正規化後的 SHA-256 —— 同一份輸入在同一套分群規則下永遠相同
export function digestOf(structure) {
    return crypto.createHash('sha256').update(JSON.stringify(structure.topics)).digest('hex');
}

// 比較兩份結構:identical 逐位元組相同;samePartition 不看話題編號與順序,只看「哪些訊息在同一組」
export function diffStructures(a, b) {
    const A = a?.topics ?? [], B = b?.topics ?? [];
    const named = id => typeof id === 'string' && !id.startsWith('#');
    const place = list => {
        const m = new Map();
        for (const t of list) for (const id of t.msgIds) if (named(id)) m.set(id, t.topicId);
        return m;
    };
    const pa = place(A), pb = place(B);
    let moved = 0, onlyA = 0, onlyB = 0;
    for (const [id, topicId] of pa) {
        if (!pb.has(id)) onlyA++;
        else if (pb.get(id) !== topicId) moved++;
    }
    for (const id of pb.keys()) if (!pa.has(id)) onlyB++;
    const parts = list => list
        .map(t => t.msgIds.filter(named).slice().sort().join('\u0001'))
        .sort();
    return {
        identical: JSON.stringify(A) === JSON.stringify(B),
        topicsA: A.length, topicsB: B.length,
        moved, onlyA, onlyB,
        samePartition: JSON.stringify(parts(A)) === JSON.stringify(parts(B))
    };
}

const bucketOf = n => (n <= 3 ? String(n) : n <= 5 ? '4–5' : '6+');
const tally = topics => topics.reduce((m, t) => {
    const b = bucketOf(t.msgIds.length);
    m[b] = (m[b] ?? 0) + 1;
    return m;
}, {});

// 重放:entries 依序 route 進一個全新的 demuxer。回傳 { structure, digest, stats }
// strategy(可省略):外部的策略 —— 給物件就直接用,給函式視為工廠(以 --set 之後的完整路由參數與工具箱呼叫)。
// 走解複用器的 useStrategy:形狀先查核、params 疊在路由參數上 —— 與插件經 ctx.provideStrategy 提供是同一條路
export async function replay(entries, { params = {}, mode = 'all', strategy = null, channelId = 'replay' } = {}) {
    const decisions = {};
    const count = kind => { decisions[kind] = (decisions[kind] ?? 0) + 1; };
    const splitSizes = [];
    const coverageWindow = params.coverageWindow ?? ROUTING_DEFAULTS.coverageWindow;
    let skipped = 0, routed = 0, lexical = 0, single = 0;
    const demuxer = new TopicDemuxer({
        logger: QUIET,
        botId: 'ancraftbot', store: new MemoryTopicStore(), ...params,
        onDecision: ({ terms, scores, decision, topicId }) => {
            count(decision);
            if (decision !== 'join' && decision !== 'join-child' && decision !== 'spawn-child') return;
            // 詞彙歸併靠幾個詞成立:以判定當下的覆蓋率快照回推命中數。
            // 長訊息的覆蓋率取自滑動窗口,命中數不可回推 —— 不計
            if (coverageWindow > 0 && terms.length > coverageWindow) return;
            const cov = decision === 'spawn-child'
                ? scores.reduce((best, s) => Math.max(best, s.coverage), 0)
                : (scores.find(s => s.topicId === topicId)?.coverage ?? 0);
            lexical++;
            if (Math.round(cov * terms.length) <= 1) single++;
        },
        onSplit: ({ movedMsgIds }) => splitSizes.push(movedMsgIds.length)
    });
    if (strategy) demuxer.useStrategy(strategy);
    await hushed(async () => {
        for (const entry of entries) {
            if (mode === 'human' && entry.authorEndpoint) { skipped++; continue; }
            const res = await demuxer.route(channelId, entry);
            routed++;
            if (res.decision === 'dedup' || res.decision === 'activity') count(res.decision);
        }
        await demuxer.flushAll();
    });
    const structure = await structureOf(demuxer, channelId);
    const children = structure.topics.filter(t => t.depth > 0);
    const bySize = splitSizes.reduce((m, n) => { m[n] = (m[n] ?? 0) + 1; return m; }, {});
    return {
        structure,
        digest: digestOf(structure),
        stats: {
            routed, skipped,
            topics: {
                total: structure.topics.length,
                topLevel: structure.topics.length - children.length,
                child: children.length,
                archived: structure.topics.filter(t => t.archived).length
            },
            size: tally(structure.topics),
            childSize: tally(children),
            decisions,
            splits: { count: splitSizes.length, bySize: bySize },
            lexical: { total: lexical, single }
        }
    };
}

// 顯示寬度(CJK 與全形字元算兩欄)
const shownWidth = text => [...text].reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2E7F ? 2 : 1), 0);
const line = (label, text) => `  ${label}${' '.repeat(Math.max(1, 13 - shownWidth(label)))}${text}`;
const buckets = m => BUCKETS.filter(b => m[b]).map(b => `${b} 則 ${m[b]}`).join(' · ') || '(無)';

export function renderReport({ channelId, total, mode, params, strategy = null, result }) {
    const s = result.stats;
    const splitDetail = Object.entries(s.splits.bySize).map(([n, c]) => `遷移 ${n} 則 ${c} 次`).join('、');
    return [
        `重放結果:${channelId}(只含統計)`,
        line('entry', `${total} 則;重放 ${s.routed} 則${s.skipped ? `,略過 ${s.skipped} 則端點回覆(--entries ${mode})` : ''}`),
        line('參數', Object.entries(params).map(([k, v]) => `${k}=${v}`).join(' ') || '預設'),
        ...(strategy ? [line('策略', strategy)] : []),
        line('話題', `${s.topics.total} 個(頂層 ${s.topics.topLevel}、子話題 ${s.topics.child});已歸檔 ${s.topics.archived}`),
        line('話題大小', buckets(s.size)),
        line('子話題大小', buckets(s.childSize)),
        line('判定', DECISION_ORDER.filter(k => s.decisions[k]).map(k => `${k} ${s.decisions[k]}`).join(' · ') || '(無)'),
        line('拆分', s.splits.count ? `${s.splits.count} 次(${splitDetail})` : '0 次'),
        line('詞彙歸併', s.lexical.total ? `只靠單一個詞成立 ${Math.round(100 * s.lexical.single / s.lexical.total)}%(${s.lexical.single}/${s.lexical.total})` : '(沒有詞彙歸併)'),
        line('結構摘要', result.digest)
    ].join('\n');
}

function parseArgs(argv) {
    const opts = { target: null, dataDir: null, mode: 'all', params: {}, strategy: null, json: false, out: null, compare: null, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const value = () => {
            const v = argv[++i];
            if (v === undefined) throw new UsageError(`${a} 後面缺少值`);
            return v;
        };
        if (a === '-h' || a === '--help') opts.help = true;
        else if (a === '--data-dir') opts.dataDir = value();
        else if (a === '--entries') opts.mode = value();
        else if (a === '--json') opts.json = true;
        else if (a === '--out') opts.out = value();
        else if (a === '--compare') {
            if (opts.compare) throw new UsageError('--compare 只能給一次');
            opts.compare = [value(), value()];
        } else if (a === '--set') {
            const [key, raw] = String(value()).split('=');
            if (!key || raw === undefined) throw new UsageError('--set 的格式為 鍵=值');
            if (!ROUTING_PARAMS.includes(key)) throw new UsageError(`未知的路由參數:${key}(可用:${ROUTING_PARAMS.join(' / ')})`);
            const num = Number(raw);
            if (!Number.isFinite(num)) throw new UsageError(`--set ${key} 的值必須是數字`);
            // 範圍與核心同一張表(src/core/settings.js):重放時能設的值,線上才設得進去
            const problem = checkSetting(settingByOption(key), num);
            if (problem) throw new UsageError(`--set ${key} ${problem}`);
            opts.params[key] = num;
        } else if (a === '--strategy') {
            if (opts.strategy) throw new UsageError('--strategy 只能給一次(一個頻道同時只有一個策略)');
            opts.strategy = value();
        } else if (a.startsWith('-')) throw new UsageError(`無法辨識的選項:${a}`);
        else if (opts.target === null) opts.target = a;
        else throw new UsageError('只能指定一個頻道( .cbox 檔或頻道 ID)');
    }
    if (!['all', 'human'].includes(opts.mode)) throw new UsageError(`--entries 只接受 all 或 human(收到:${opts.mode})`);
    return opts;
}

async function main(argv) {
    let opts;
    try { opts = parseArgs(argv); }
    catch (error) { console.error(USAGE, `\n${error.message}`); return 2; }
    if (opts.help) { console.log(USAGE); return 0; }

    if (opts.compare) {
        const [a, b] = opts.compare.map(file => JSON.parse(fs.readFileSync(file, 'utf8')));
        const diff = diffStructures(a, b);
        console.log(diff.identical ? '兩份結構完全相同' : [
            '兩份結構不同:',
            `  話題數 ${diff.topicsA} → ${diff.topicsB}`,
            `  落點不同的訊息 ${diff.moved} 則;只在一邊的訊息 ${diff.onlyA} / ${diff.onlyB} 則`,
            `  ${diff.samePartition ? '分割相同,只有話題編號或順序不同' : '分割不同(有訊息被分到不同組)'}`
        ].join('\n'));
        return diff.identical ? 0 : 1;
    }

    if (opts.target === null) { console.error(USAGE, '\n缺少頻道( .cbox 檔或頻道 ID)'); return 2; }
    const file = /\.cbox$/i.test(opts.target) ? opts.target : null;
    const { channelId, entries, damage, integrity } = await loadChannel({ file, channelId: file ? null : opts.target, dataDir: opts.dataDir });
    // 容器檔有損壞:重放只看得到讀得到的部分 —— 先說明,統計才不會被誤讀成完整的樣貌
    const damageNote = damage
        ? `容器檔有損壞,以下只涵蓋讀得到的內容:${damage.issues.join(';')}(載入 ${damage.topicsLoaded} 個話題`
            + `,略過 ${damage.topicsSkipped} 個,放下 ${damage.entriesDropped} 則訊息)`
        : null;
    // 來源檔還沒有總和檢查(舊檔):內容讀得到,但沒有辦法證明一個位元組都沒壞
    const unverifiedNote = !damage && integrity === 'unverified'
        ? '來源檔還沒有總和檢查(舊檔):以下涵蓋讀得到的全部內容,但沒有驗證過它沒有損壞'
        : null;
    let strategy = null, strategyName = null;
    if (opts.strategy) {
        try { strategy = await loadStrategyModule(opts.strategy); }
        catch (error) {
            if (!(error instanceof StrategyLoadError)) throw error;
            console.error(USAGE, `\n${error.message}`); return 2;
        }
        strategyName = strategyLabel(opts.strategy);
    }
    const result = await replay(entries, { params: opts.params, mode: opts.mode, strategy, channelId });
    if (opts.out) {
        fs.writeFileSync(opts.out, JSON.stringify({
            channelId, entries: entries.length, digest: result.digest, integrity, topics: result.structure.topics,
            ...(damage ? { damage } : {})
        }, null, 2) + '\n');
    }
    // 提醒一律走到 stderr:--json 的 stdout 保持可以直接解析
    if (damageNote) console.error(`注意:${damageNote}`);
    if (unverifiedNote) console.error(`注意:${unverifiedNote}`);
    console.log(opts.json
        ? JSON.stringify({ channelId, entries: entries.length, mode: opts.mode, params: opts.params, ...(strategy ? { strategy: strategyName } : {}), digest: result.digest, integrity, ...result.stats, ...(damage ? { damage } : {}) }, null, 2)
        : renderReport({ channelId, total: entries.length, mode: opts.mode, params: opts.params, strategy: strategyName, result }));
    return 0;
}

// 直接執行時才跑 CLI(被測試匯入時不動作);Windows 的磁碟機代號不分大小寫
const norm = url => (process.platform === 'win32' ? url.toLowerCase() : url);
if (process.argv[1] && norm(import.meta.url) === norm(pathToFileURL(path.resolve(process.argv[1])).href)) {
    main(process.argv.slice(2)).then(
        code => { process.exitCode = code; },
        error => { console.error(`重放失敗:${error?.message ?? error}`); process.exitCode = 1; }
    );
}
