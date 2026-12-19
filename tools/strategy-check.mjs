// strategy-check.mjs — 策略契約的檢查:以真正的解複用器跑一支在核心之外寫的策略,核對它守不守契約
// 用途:分群的研究移到核心之外之後,策略的作者用這一支對真實的核心驗證 —— 不必複製核心的測試。
// 檢查的項目(全部在合成語料上;輸出只有統計與規則,沒有訊息內容):
//   載入       模組載入得了,匯出的是策略物件,或 (params, kit) => 策略物件 的工廠
//   形狀       契約的四個成員:params(路由參數的物件)、coverage()、decide()、planSplit()
//   完整跑一遍 以線上的路徑(人類訊息 route、端點的回覆寫回)跑一份會拆分的語料:任何一則都不拋錯
//   決定       decide() 的每一個回傳都是契約上的決定(種類、必要的欄位)
//   拆分計畫   planSplit() 的每一份計畫形狀合格(novel、moved[{ entry, tail }]、at),而且搬的是話題裡的訊息
//   覆蓋率     coverage() 的每一個回傳是 0 到 1 的數(觀測快照與判定共用)
//   可重現     同一份語料跑兩次,結構相同 —— 量測工具假設策略是確定的;委託遠端或帶隨機的策略在這一項會失敗
// 另列一行資訊:與內建規則的結構是否相同(以內建規則的原樣包裝當起點時應該相同;不同不是錯誤)。
// 採用的規則與線上相同:解複用器的 useStrategy(形狀先查核;物件形式的 params 原樣使用)。
//
// 用法:node tools/strategy-check.mjs <策略.mjs> [… [--json]]
// 結束碼:0 全部通過;1 有未通過的項目;2 用法錯誤

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { DECISION_KINDS } from '../src/core/context/RoutingStrategy.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { createLogger } from '../src/core/Logger.js';
import { digestOf, structureOf } from './replay.mjs';
import { buildScript, drive, runScript, CHANNEL } from './cluster-eval.mjs';
import { StrategyLoadError, loadStrategyModule, strategyLabel } from './strategy-module.mjs';

const QUIET = createLogger({ level: 'silent' });
const LABELS = ['載入', '形狀', '完整跑一遍', '決定', '拆分計畫', '覆蓋率', '可重現'];
const INFO = '與內建規則';
const MARK = { pass: 'PASS', fail: 'FAIL', info: 'INFO', skip: 'SKIP' };
const TOPIC_KINDS = new Set(['reply', 'tag', 'answer', 'join', 'join-child']);
// 狀態機自己會讀的三個路由參數:物件形式的策略 params 原樣使用,缺了 = 該項關閉 —— 檢查時提醒一聲
const STATE_READ = { archiveTtlMs: '永不歸檔', humanOnlyKeywords: '端點的回覆也進詞彙', childVocabularyRebuild: '子話題的詞彙只有新詞' };
// 檢查用的語料:四個主題交錯、帶端點的回覆 —— 內建規則在這一份上會拆分,拆分計畫的形狀才檢查得到
const SCRIPT = buildScript({ themes: ['garden', 'drone', 'kitchen', 'bus'], count: 120, seed: 7, bot: true });

const USAGE = `策略契約的檢查:以真正的解複用器跑一支策略,核對它守不守契約(合成語料;只有統計與規則)

用法:
  node tools/strategy-check.mjs <策略.mjs> [… [--json]]

  策略模組的匯出:default 是策略物件,或 (params, kit) => 策略物件 的工廠;插件與策略寫在同一個檔案時,
  以具名匯出 strategy 提供策略(default 留給插件物件)。契約見 docs/architecture.md §3.8。
  --json   以 JSON 輸出

檢查的項目:${LABELS.join(' → ')};另列「${INFO}」一行資訊。
結束碼:0 全部通過;1 有未通過的項目;2 用法錯誤`;

class AdoptError extends Error {}     // 還沒開始跑就被擋下:契約的形狀不合格,或工廠自己拋錯

function decisionProblem(decision) {
    const kind = decision?.kind;
    if (!DECISION_KINDS.includes(kind)) return `決定的種類不在契約上:${String(kind)}`;
    if (kind === 'spawn-child' && typeof decision.parentId !== 'string') return 'spawn-child 決定缺少 parentId';
    if (TOPIC_KINDS.has(kind) && typeof decision.topicId !== 'string') return `${kind} 決定缺少 topicId`;
    return null;
}

// 在策略的三個函數外面各包一層檢查:原函數以策略物件本身為 this 呼叫(類別的私有欄位一樣可用)。
// 發現的問題記成一句規則(同一句只記一次);回傳值原樣交回解複用器 —— 契約的守衛仍由它執行。
// 回傳 false = 策略物件的成員不能覆寫(凍結、或屬性唯讀):這一次不做逐呼叫的檢查
function instrument(strategy, tally) {
    try {
        const { decide, planSplit, coverage } = strategy;
        const flag = (label, problem) => { if (problem) tally.issues.add(`${label}:${problem}`); };
        strategy.decide = function (view, msg, terms) {
            tally.decisions++;
            const out = decide.call(strategy, view, msg, terms);
            if (out && typeof out.then === 'function') {
                tally.async = true;
                return out.then(value => { flag('決定', decisionProblem(value)); return value; });
            }
            flag('決定', decisionProblem(out));
            return out;
        };
        strategy.planSplit = function (view, topic, index) {
            tally.planCalls++;
            const plans = planSplit.call(strategy, view, topic, index);
            if (!Array.isArray(plans)) { flag('拆分計畫', 'planSplit 必須回傳陣列'); return plans; }
            tally.plans += plans.length;
            const inside = new Set(topic.msgs);
            for (const plan of plans) {
                const novelOk = Array.isArray(plan?.novel) && plan.novel.length > 0 && plan.novel.every(t => typeof t === 'string' && t.length > 0);
                const movedOk = Array.isArray(plan?.moved) && plan.moved.length > 0
                    && plan.moved.every(m => m && inside.has(m.entry) && typeof m.tail === 'boolean');
                if (!novelOk) flag('拆分計畫', 'novel 必須是非空的詞陣列');
                if (!movedOk) flag('拆分計畫', 'moved 必須是非空的陣列,每一項 { entry, tail }:entry 是這個話題裡的訊息、tail 是布林');
                if (!Number.isFinite(plan?.at)) flag('拆分計畫', 'at 必須是數字(子話題的誕生時間)');
            }
            return plans;
        };
        strategy.coverage = function (terms, topic, context) {
            tally.coverages++;
            const value = coverage.call(strategy, terms, topic, context);
            if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) tally.issues.add('覆蓋率:必須回傳 0 到 1 的數');
            return value;
        };
        return true;
    }
    catch { return false; }
}

// 跑一遍:採用 → 掛上檢查 → 照線上的路走(每一則都取觀測快照,coverage 才會被呼叫)。
// 回傳 { tally, params, digest, topics, error }:跑到一半拋錯時 error 是它的訊息、digest 是 null;
// 只有「採用」階段的問題才拋 AdoptError
async function runOnce(exported) {
    const tally = { issues: new Set(), decisions: 0, planCalls: 0, plans: 0, coverages: 0, async: false };
    const demuxer = new TopicDemuxer({
        logger: QUIET, botId: 'ancraftbot', store: new MemoryTopicStore(),
        onDecision: () => {}, onSplit: () => { tally.splits = (tally.splits ?? 0) + 1; }
    });
    let made;
    try { made = demuxer.useStrategy(exported); }
    catch (error) { throw new AdoptError(error?.message ?? String(error), { cause: error }); }
    instrument(made, tally);
    try { await drive(demuxer, SCRIPT); }
    catch (error) { return { tally, params: made.params, digest: null, topics: 0, error: error?.message ?? String(error) }; }
    const structure = await structureOf(demuxer, CHANNEL);
    return { tally, params: made.params, digest: digestOf(structure), topics: structure.topics.length, error: null };
}

let builtinDigest = null;
const ofBuiltin = async () => (builtinDigest ??= digestOf((await runScript(SCRIPT)).structure));

const shownWidth = text => [...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2E7F ? 2 : 1), 0);
const pad = (label, width) => label + ' '.repeat(Math.max(1, width - shownWidth(label)));

// 一支策略的檢查結果:{ name, checks: [{ label, status, note }], passed, failed }
export async function checkStrategyModule(file) {
    const name = strategyLabel(file);
    const checks = [];
    const add = (label, status, note = '') => checks.push({ label, status, note });
    const skipRest = from => { for (const label of LABELS.slice(from)) add(label, 'skip', '前面的項目未通過,沒有檢查'); };

    let exported;
    try { exported = await loadStrategyModule(file); }
    catch (error) {
        if (!(error instanceof StrategyLoadError)) throw error;
        add('載入', 'fail', error.message);
        skipRest(1);
        return finish(name, checks);
    }
    add('載入', 'pass', typeof exported === 'function' ? '工廠函式' : '策略物件');

    let first;
    try { first = await runOnce(exported); }
    catch (error) {
        if (!(error instanceof AdoptError)) throw error;
        add('形狀', 'fail', error.message);
        skipRest(2);
        return finish(name, checks);
    }
    const { tally } = first;
    const objectForm = typeof exported === 'object';
    // 物件形式的策略 params 原樣使用:狀態機自己會讀的三個參數缺了 = 該項關閉 —— 提醒一聲(要沿用核心的設定,用工廠形式)
    const missing = objectForm
        ? Object.keys(STATE_READ).filter(key => !(key in (first.params ?? {}))).map(key => `${key}(${STATE_READ[key]})`) : [];
    add('形狀', 'pass', `${objectForm ? '物件' : '工廠'};已由解複用器採用${missing.length ? `;params 沒有 ${missing.join('、')}` : ''}`);
    add('完整跑一遍', first.error ? 'fail' : 'pass', first.error
        ?? `${SCRIPT.length} 步、${first.topics} 個話題、拆分 ${tally.splits ?? 0} 次;${tally.async ? '決定回傳 Promise(非同步)' : '決定即回即用'}`);
    // 逐呼叫的問題覆蓋該項的結果(一句話 = 一個項目)。檢查掛不上去時計數都是 0:那幾項只以「跑過、沒拋錯」為準
    const instrumented = tally.decisions > 0 || tally.planCalls > 0;
    const noProbe = '策略物件的成員不能覆寫:沒有逐呼叫的檢查,只以跑過、沒拋錯為準';
    const problemOf = label => [...tally.issues].find(issue => issue.startsWith(`${label}:`))?.slice(label.length + 1) ?? null;
    const verdict = (label, note) => { const problem = problemOf(label); add(label, problem ? 'fail' : 'pass', problem ?? note); };
    verdict('決定', instrumented ? `${tally.decisions} 則` : noProbe);
    verdict('拆分計畫', instrumented ? `詢問 ${tally.planCalls} 次、計畫 ${tally.plans} 份` : noProbe);
    verdict('覆蓋率', instrumented ? `${tally.coverages} 次` : noProbe);
    if (first.error) {
        add('可重現', 'skip', '沒有跑完,不比較');
        add(INFO, 'skip', '沒有跑完,不比較');
        return finish(name, checks);
    }
    const again = await runOnce(exported);
    const reproducible = again.digest === first.digest;
    add('可重現', reproducible ? 'pass' : 'fail', reproducible
        ? '兩次的結構摘要相同' : '兩次的結構摘要不同(策略帶著隨機、時間或外部的狀態?)');
    const sameAsBuiltin = first.digest === await ofBuiltin();
    add(INFO, 'info', sameAsBuiltin ? '與內建規則相同' : '與內建規則不同(資訊,不是錯誤)');
    return finish(name, checks);
}

const finish = (name, checks) => {
    const failed = checks.filter(c => c.status === 'fail').length;
    return { name, checks, passed: checks.length - failed, failed };
};

export function render(results) {
    const out = [];
    for (const { name, checks } of results) {
        out.push(`策略契約檢查:${name}`);
        for (const { label, status, note } of checks) out.push(`  ${MARK[status]}  ${pad(label, 16)}${note}`);
    }
    const failed = results.reduce((n, r) => n + r.failed, 0);
    out.push(failed === 0 ? `結果:${results.length} 支策略全部通過` : `結果:${failed} 項未通過`);
    return out.join('\n');
}

export function parseArgs(argv) {
    const opts = { files: [], json: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
        if (arg === '--json') { opts.json = true; continue; }
        if (arg.startsWith('-')) throw new Error(`不認得的引數:${arg}`);
        opts.files.push(arg);
    }
    return opts;
}

export default async function main(argv = process.argv.slice(2)) {
    let opts;
    try {
        opts = parseArgs(argv);
        if (!opts.help && opts.files.length === 0) throw new Error('至少給一個策略模組的路徑');
    }
    catch (error) { console.error(`${error.message}\n\n${USAGE}`); return 2; }
    if (opts.help) { console.log(USAGE); return 0; }
    const missing = opts.files.filter(file => !fs.existsSync(file));
    if (missing.length > 0) { console.error(`策略模組不存在:${missing.map(file => path.basename(file)).join('、')}\n\n${USAGE}`); return 2; }
    const results = [];
    for (const file of opts.files) results.push(await checkStrategyModule(path.resolve(file)));
    console.log(opts.json ? JSON.stringify({ checks: LABELS.concat(INFO), strategies: results }, null, 2) : render(results));
    return results.some(r => r.failed > 0) ? 1 : 0;
}

// 直接執行時才跑 CLI(被測試匯入時不動作);Windows 的磁碟機代號不分大小寫
const norm = url => (process.platform === 'win32' ? url.toLowerCase() : url);
if (process.argv[1] && norm(import.meta.url) === norm(pathToFileURL(path.resolve(process.argv[1])).href)) {
    main(process.argv.slice(2)).then(
        code => { process.exitCode = code; },
        error => { console.error(`檢查失敗:${error?.message ?? error}`); process.exitCode = 1; }
    );
}
