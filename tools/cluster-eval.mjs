//cluster-eval.mjs — 分群調整的量測工具:在合成語料上,逐項比較各個路由參數調整前後的分群結果
// 用途:roadmap 7.6 / 3.2 的分群調整各自是一個路由參數。這支工具把每一項(與合理的組合)放在同一批
//       合成語料上跑,輸出可比較的統計。2026-12-16 起四項是預設(擁有者依這份量測決定採用):
//       子話題重建詞彙、拆分至少遷走 3 則、詞彙只取人類訊息、次數加權 —— 報表上以「關掉」來比較;
//       其餘三項(覆蓋率常態化、時間衰減、至少共用幾個詞)仍是候選 —— 以「開啟」來比較。
// 語料:全部是合成的(詞庫與句型在 tools/sitl/crowd.mjs,固定種子 → 同一份語料永遠長得一樣)。
//       每一則都知道自己屬於哪個主題,所以量得到「分得對不對」;另有加入端點回覆(範本文字)
//       與閒聊(不屬於任何主題)兩種干擾的版本。
// 分數:成對比較人類訊息 —— 同一主題的兩則落在同一個「頂層話題」算對(子話題併回它的父話題:
//       細分出來的子話題仍屬於同一場對話)。P = 放在一起的都同主題嗎;R = 同主題的都放在一起嗎。
// 隔離:記憶體儲存、日誌靜音、不派發;輸出只有統計,沒有訊息內容。
// --strategy:在核心之外寫的策略模組(可給多個)—— 每一支在同一批語料上成為一列,與現況比較。
//       以內建規則的原樣包裝當起點,它的數字應該與「現況(預設)」一字不差。
//
// 用法:node tools/cluster-eval.mjs [--seeds N] [--strategy 策略.mjs …] [--json]
// 結束碼:0 完成;2 用法錯誤

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { createLogger } from '../src/core/Logger.js';
import { crowdLines } from './sitl/crowd.mjs';
import { structureOf } from './replay.mjs';
import { loadStrategyModule, strategyLabel } from './strategy-module.mjs';

const QUIET = createLogger({ level: 'silent' });
const T0 = 1_700_000_000_000;
const MINUTE = 60_000;
export const CHANNEL = 'general';

const USAGE = `分群調整的量測:在合成語料上逐項比較各個路由參數調整前後的分群結果(只有統計)

用法:
  node tools/cluster-eval.mjs [--seeds N] [--strategy 策略.mjs …] [--json]

  --seeds N       每一種語料用幾個種子(預設 20;每一個種子是一份固定的合成語料)
  --strategy 檔   外部的策略模組,可給多個:策略物件,或 (params, kit) => 策略物件 的工廠
                  (default,或具名匯出 strategy;見 tools/strategy-module.mjs)。每一支成為一列,與現況比較
  --json          以 JSON 輸出

結束碼:0 完成;2 用法錯誤`;

// 可調整的分群參數與它們的預設值(與設定表相同,測試釘住);順序就是報表上的順序
export const CANDIDATES = Object.freeze([
    ['childVocabularyRebuild', 1, '拆分之後,子話題的詞彙由遷入的訊息整個重建(0 = 只有新詞,各計 1)'],
    ['splitMinSize', 3, '拆分一次至少要遷走幾則帶著新詞的訊息才拆(2 = 兩則就拆)'],
    ['humanOnlyKeywords', 1, '路由詞彙只取人類訊息:端點寫進話題的回覆不進詞彙、也不參與拆分(0 = 回覆也算)'],
    ['coverageNormalize', 0, '覆蓋率依話題大小常態化:1 = 分數本身;2 = 只在平手時以常態化分數決勝(0 = 不做,平手時先建立者勝)'],
    ['termCountWeighting', 1, '次數加權:話題裡含這個詞的訊息愈多,證據力愈高(0 = 每個詞等重)'],
    ['keywordHalfLifeMs', 0, '關鍵字的證據力隨時間衰減的半衰期(毫秒;0 = 不衰減)'],
    ['minSharedTerms', 1, '詞彙歸併至少要共用幾個詞;不足時視為沒有重疊']
]);

// 2026-12-16 採用的四項全關 = 2026-12-15 之前的預設行為
const OLD = Object.freeze({ childVocabularyRebuild: 0, splitMinSize: 2, humanOnlyKeywords: 0, termCountWeighting: 0 });

// 採用的四項逐項「關掉」、仍是候選的三項逐項「開啟」(其餘維持預設),外加舊預設的兩個組合作對照
export const CONFIGS = Object.freeze([
    ['現況(預設)', {}],
    ['關掉:子話題重建詞彙', { childVocabularyRebuild: 0 }],
    ['關掉:拆分至少遷走 3 則', { splitMinSize: 2 }],
    ['關掉:詞彙只取人類訊息', { humanOnlyKeywords: 0 }],
    ['關掉:次數加權', { termCountWeighting: 0 }],
    ['常態化(分數)', { coverageNormalize: 1 }],
    ['常態化(只在平手)', { coverageNormalize: 2 }],
    ['衰減 30 分', { keywordHalfLifeMs: 30 * MINUTE }],
    ['至少共用 2 個詞', { minSharedTerms: 2 }],
    ['舊預設(採用的四項全關)', { ...OLD }],
    ['舊預設 + 平手決勝', { ...OLD, coverageNormalize: 2 }]
]);

// 語料的種類:主題數、則數,與兩種干擾
const FOUR = ['garden', 'drone', 'kitchen', 'bus'];
const TWO = ['garden', 'drone'];
export const FAMILIES = Object.freeze([
    ['兩主題 40 則', { themes: TWO, count: 40 }],
    ['三主題 60 則', { themes: ['garden', 'drone', 'kitchen'], count: 60 }],
    ['四主題 80 則', { themes: FOUR, count: 80 }],
    ['兩主題 + 端點回覆', { themes: TWO, count: 40, bot: true }],
    ['四主題 + 端點回覆', { themes: FOUR, count: 80, bot: true }],
    ['兩主題 + 閒聊', { themes: TWO, count: 40, chat: 4 }],
    ['四主題 + 閒聊', { themes: FOUR, count: 80, chat: 4 }]
]);

// 端點的回覆範本:三句輪替,彼此共用「確認設定 / 重開機 / 回報結果」—— 回範本的端點都長這樣
const BOT_LINES = [
    '收到!關於這件事我查到三個重點:第一、先確認設定;第二、重開機再試;第三、回報結果',
    '好的,我幫你整理一下:建議先確認設定,然後重開機,最後回報結果給大家',
    '了解。目前看起來有三個步驟:確認設定、重開機、回報結果'
];
// 閒聊:不屬於任何主題的短句
const CHAT_LINES = ['大家好', '今天天氣不錯', '哈哈', '謝謝', '晚安', '先去忙了', '等等回來', '有人在家嗎', '剛吃完飯', '週末有什麼計畫'];

// 一份語料 = 一連串步驟:say 是人類說的一句話(theme 是它真正屬於的主題);
// reply 是端點寫進話題的回覆(to = 它回覆的那一則)—— 跟線上一樣不重新判定
export function buildScript({ themes, count, seed, bot = false, chat = 0 }) {
    const lines = crowdLines({ themes, count, seed, channel: CHANNEL });
    const steps = [];
    let at = T0, noise = 0;
    for (let i = 0; i < lines.length; i++) {
        if (chat && i > 0 && i % chat === 0) {
            steps.push({ kind: 'say', id: `s${noise}`, who: 'zoe', content: CHAT_LINES[noise % CHAT_LINES.length], at, theme: 'chat' });
            noise++;
            at += 30_000;
        }
        const line = lines[i];
        steps.push({ kind: 'say', id: `m${i}`, who: line.who, content: line.content, at, theme: line.theme });
        at += 30_000;
        if (bot) {
            steps.push({ kind: 'reply', id: `b${i}`, to: `m${i}`, content: BOT_LINES[i % BOT_LINES.length], at, theme: line.theme });
            at += 15_000;
        }
    }
    return steps;
}

// 照線上的路走一份語料:人類訊息 route;端點的回覆寫進它回覆的那一則所在的話題。
// 量測(runScript)與契約檢查(tools/strategy-check.mjs)共用同一條路徑
export async function drive(demuxer, steps) {
    for (const step of steps) {
        if (step.kind === 'say') {
            await demuxer.route(CHANNEL, { id: step.id, authorId: step.who, content: step.content, timestamp: step.at });
        } else {
            const topicId = demuxer.channels.get(CHANNEL).msgIndex.get(step.to);
            demuxer.append(CHANNEL, topicId, { id: step.id, authorId: 'bot', content: step.content, timestamp: step.at, authorEndpoint: 'echo:x', replyToId: step.to });
        }
    }
    await demuxer.flushAll();
}

// 照線上的路走:人類訊息 route;端點的回覆寫進它回覆的那一則所在的話題。回傳結構與拆分次數
// strategy(可省略):外部的策略 —— 走解複用器的 useStrategy(與插件同一條採用規則;見 replay.mjs 的 replay)
export async function runScript(steps, params = {}, strategy = null) {
    const splits = [];
    const demuxer = new TopicDemuxer({
        logger: QUIET, botId: 'ancraftbot', store: new MemoryTopicStore(), ...params,
        onSplit: ({ movedMsgIds }) => splits.push(movedMsgIds.length)
    });
    if (strategy) demuxer.useStrategy(strategy);
    await drive(demuxer, steps);
    return { structure: await structureOf(demuxer, CHANNEL), splits };
}

// 每一則落在哪個「頂層話題」:子話題沿著 parentId 回到最上面那一層
export function rootPlacement(structure) {
    const parent = new Map(structure.topics.map(t => [t.topicId, t.parentId]));
    const place = new Map();
    for (const t of structure.topics) {
        let root = t.topicId;
        while (parent.get(root)) root = parent.get(root);
        for (const id of t.msgIds) place.set(id, root);
    }
    return place;
}

// 一份語料的分數:成對 P / R / F1(只計有人說的話;閒聊不計分,另算「被吸進主題話題」的則數)
export function scoreScript(steps, { structure, splits }) {
    const place = rootPlacement(structure);
    const scored = steps.filter(s => s.kind === 'say' && s.theme !== 'chat');
    const chats = steps.filter(s => s.theme === 'chat');
    let tp = 0, samePred = 0, sameTrue = 0;
    for (let i = 0; i < scored.length; i++) {
        for (let j = i + 1; j < scored.length; j++) {
            const together = place.get(scored[i].id) === place.get(scored[j].id);
            const sameTheme = scored[i].theme === scored[j].theme;
            if (together) samePred++;
            if (sameTheme) sameTrue++;
            if (together && sameTheme) tp++;
        }
    }
    const precision = samePred ? tp / samePred : 0, recall = sameTrue ? tp / sameTrue : 0;
    const themedRoots = new Set(scored.map(s => place.get(s.id)));
    return {
        f1: precision + recall ? 2 * precision * recall / (precision + recall) : 0,
        precision, recall,
        roots: themedRoots.size,
        topics: structure.topics.length,
        splits: splits.length,
        chats: chats.length,
        absorbed: chats.filter(s => themedRoots.has(place.get(s.id))).length
    };
}

const mean = values => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const rounded = value => Math.round(value * 1000) / 1000;

// 全部跑一遍:每一種語料 × 每一個設定 × 每一個種子。回傳每一種語料一列統計(以設定名為鍵)。
// strategies(可省略):[[名字, 策略], …] —— 外部的策略各成一列(參數維持預設),排在本來的設定之後;
// 與現況的比較、總計都一視同仁
export async function evaluate({ seeds = 20, configs = CONFIGS, families = FAMILIES, strategies = [] } = {}) {
    const result = [];
    for (const [familyLabel, spec] of families) {
        const scripts = Array.from({ length: seeds }, (_, i) => buildScript({ ...spec, seed: i + 1 }));
        const rows = {};
        const scores = {};
        for (const [label, params] of configs) {
            scores[label] = [];
            for (const script of scripts) scores[label].push(scoreScript(script, await runScript(script, params)));
        }
        for (const [name, strategy] of strategies) {
            scores[name] = [];
            for (const script of scripts) scores[name].push(scoreScript(script, await runScript(script, {}, strategy)));
        }
        const base = scores[configs[0][0]];
        for (const label of Object.keys(scores)) {
            const mine = scores[label];
            const delta = mine.map((s, i) => s.f1 - base[i].f1);
            rows[label] = Object.freeze({
                f1: rounded(mean(mine.map(s => s.f1))), precision: rounded(mean(mine.map(s => s.precision))), recall: rounded(mean(mine.map(s => s.recall))),
                roots: rounded(mean(mine.map(s => s.roots))), topics: rounded(mean(mine.map(s => s.topics))), splits: rounded(mean(mine.map(s => s.splits))),
                absorbed: Math.round(mean(mine.map(s => s.absorbed))), chats: mine[0].chats,
                better: delta.filter(d => d > 1e-9).length, same: delta.filter(d => Math.abs(d) <= 1e-9).length, worse: delta.filter(d => d < -1e-9).length
            });
        }
        result.push(Object.freeze({ family: familyLabel, scripts: scripts.length, steps: scripts[0].length, rows: Object.freeze(rows) }));
    }
    return Object.freeze(result);
}

// 平手實例(roadmap 5.3 記下的那一件):「圖傳延遲多少」對兩個話題的覆蓋率同為 0.2 ——
// 「多少」對上薄荷話題、「圖傳」對上無人機話題。回傳每個設定下這一句落在起初哪一個話題
// ('mint' = 薄荷話題,先建立的那一個;'drone' = 無人機話題;'other' = 另開的話題)
export const TIE_SCRIPT = Object.freeze([
    { kind: 'say', id: 'a1', who: 'alice', content: '想在陽台種薄荷', at: T0, theme: 'mint' },
    { kind: 'say', id: 'b1', who: 'bob', content: '無人機圖傳訊號斷線', at: T0 + 30_000, theme: 'drone' },
    { kind: 'say', id: 'a2', who: 'alice', content: '薄荷需要多少陽光', at: T0 + 60_000, theme: 'mint' },
    { kind: 'say', id: 'a3', who: 'alice', content: '圖傳延遲多少', at: T0 + 90_000, theme: 'drone' }
]);
export async function tieExample(configs = CONFIGS) {
    const out = {};
    for (const [label, params] of configs) {
        const { structure } = await runScript(TIE_SCRIPT, params);
        const place = new Map(structure.topics.flatMap(t => t.msgIds.map(id => [id, t.topicId])));
        out[label] = place.get('a3') === place.get('a1') ? 'mint' : place.get('a3') === place.get('b1') ? 'drone' : 'other';
    }
    return out;
}

const pad = (text, width) => { const shown = [...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2E7F ? 2 : 1), 0); return text + ' '.repeat(Math.max(0, width - shown)); };
const NAME = { mint: '薄荷話題(先建立的那一個)', drone: '無人機話題', other: '另開的話題' };

// 顯示寬度(CJK 與全形字元算兩欄)
const shownWidth = text => [...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2E7F ? 2 : 1), 0);
const padTo = (text, width) => text + ' '.repeat(Math.max(1, width - shownWidth(text)));

export function render({ result, tie, seeds }) {
    const out = [
        `分群調整的量測(合成語料;每一種語料 ${seeds} 個種子的平均;只有統計)`,
        '分數:成對 F1 —— 同一主題的人類訊息落在同一個頂層話題算對(子話題併回父話題)。',
        'ΔF1 是與現況的平均差;較好 / 相同 / 較差 是逐份語料的份數。',
        '',
        '平手實例:「圖傳延遲多少」對兩個話題的覆蓋率同為 0.2。這一句落在:'
    ];
    for (const [label, where] of Object.entries(tie)) out.push(`  ${padTo(label, 30)}${NAME[where]}`);
    out.push('');
    for (const { family, steps, rows } of result) {
        const base = rows[Object.keys(rows)[0]];
        out.push(`■ ${family}(${steps} 步)—— 現況:F1 ${base.f1.toFixed(3)}(P ${base.precision.toFixed(2)} / R ${base.recall.toFixed(2)});頂層話題 ${base.roots}、話題 ${base.topics}、拆分 ${base.splits}`);
        out.push(`  ${padTo('設定', 30)}F1     ΔF1    較好/相同/較差  頂層  話題  拆分${base.chats ? '  閒聊入題' : ''}`);
        for (const [label, r] of Object.entries(rows)) {
            const delta = r.f1 - base.f1;
            out.push(`  ${padTo(label, 30)}${r.f1.toFixed(3)}  ${(delta >= 0 ? '+' : '') + delta.toFixed(3)}  ${pad(String(r.better), 2)}/${r.same}/${pad(String(r.worse), 3)}        ${pad(String(r.roots), 4)}  ${pad(String(r.topics), 4)}  ${pad(String(r.splits), 3)}${base.chats ? `      ${r.absorbed}/${r.chats}` : ''}`);
        }
        out.push('');
    }
    out.push('怎麼讀:合成語料只知道「同主題的訊息有沒有被放在一起」,不代表真實對話的品質;');
    out.push('採用的四項(2026-12-16)在報表上以「關掉」比較 —— ΔF1 為負表示關掉它會變差;其餘三項仍是候選。');
    // 總計:每一個設定在全部語料上的份數與平均差
    const names = Object.keys(result[0].rows);
    const total = names.map(name => {
        let better = 0, same = 0, worse = 0, delta = 0, n = 0;
        for (const { rows } of result) {
            const mine = rows[name], base = rows[names[0]];
            better += mine.better; same += mine.same; worse += mine.worse;
            delta += mine.f1 - base.f1; n++;
        }
        return { name, better, same, worse, delta: delta / n };
    });
    out.push('', `■ 總計(${result.length} 種語料 × ${seeds} 個種子;ΔF1 是各種語料平均差的平均)`);
    out.push(`  ${padTo('設定', 30)}ΔF1     較好 / 相同 / 較差`);
    for (const t of total) out.push(`  ${padTo(t.name, 30)}${(t.delta >= 0 ? '+' : '') + t.delta.toFixed(3)}  ${pad(String(t.better), 3)} / ${pad(String(t.same), 3)} / ${pad(String(t.worse), 3)}`);
    return out.join('\n');
}

export function parseArgs(argv) {
    const opts = { seeds: 20, json: false, strategies: [], help: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
        if (arg === '--json') { opts.json = true; continue; }
        if (arg === '--strategy') {
            const value = argv[++i];
            if (!value) throw new Error('--strategy 後面缺少策略模組的路徑');
            opts.strategies.push(value);
            continue;
        }
        if (arg === '--seeds') {
            const value = Number(argv[++i]);
            if (!Number.isInteger(value) || value < 1 || value > 100) throw new Error('--seeds 需要 1 到 100 之間的整數');
            opts.seeds = value;
            continue;
        }
        throw new Error(`不認得的引數:${arg}`);
    }
    return opts;
}

export default async function main(argv = process.argv.slice(2)) {
    let opts;
    const strategies = [];
    try {
        opts = parseArgs(argv);
        if (!opts.help) for (const file of opts.strategies) strategies.push([strategyLabel(file), await loadStrategyModule(file)]);
    }
    catch (error) { console.error(`${error.message}\n\n${USAGE}`); return 2; }
    if (opts.help) { console.log(USAGE); return 0; }
    const result = await evaluate({ seeds: opts.seeds, strategies });
    const tie = await tieExample();
    console.log(opts.json
        ? JSON.stringify({ seeds: opts.seeds, candidates: CANDIDATES, strategies: strategies.map(([name]) => name), tie, families: result }, null, 2)
        : render({ result, tie, seeds: opts.seeds }));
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
