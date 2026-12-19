// run.mjs — 一鍵跑情境並出報表
//
// 每個情境在一顆全新的模擬台上跑:固定的劇本 → 檢查期望 → 與基線比對 → 出報表。
// 基線是「行為的指紋」(每個頻道的話題結構摘要與計數),存在 baselines/<情境>.json:
//   --check   與基線不同就轉紅(預設;給關卡用)
//   --update  以這一次的結果覆寫基線(改了情境、或內核的行為變了、而且確定是預期的時候才用)
//
// 用法:
//   node tools/sitl/run.mjs <情境> [<情境>…] [--quiet] [--json]
//   node tools/sitl/run.mjs --all [--check] [--update] [--quiet] [--json]
//   node tools/sitl/run.mjs --data <檔.json> [--quiet] [--json]     臨時跑一份資料情境(不比對基線)
//   node tools/sitl/run.mjs --list
// 結束碼:0 全部通過而且與基線相同;1 有期望不符、或與基線不同;2 用法錯誤

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { performance } from 'node:perf_hooks';

import { createBench } from './bench.mjs';
import { baselineOf, compareBaselines, passed, renderReport, renderSummary } from './report.mjs';
import { DataScenarioError, loadDataScenarioFile } from './data-scenario.mjs';
import scenarios from './scenarios/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BASELINES_DIR = path.join(HERE, 'baselines');

const USAGE = `軟體在環模擬台 —— 跑情境並出報表(只用合成資料與模擬模型;不載 .env、不載使用者插件)

用法:
  node tools/sitl/run.mjs <情境> [<情境>…] [--quiet] [--json]
  node tools/sitl/run.mjs --all [--check] [--update] [--quiet] [--json]
  node tools/sitl/run.mjs --data <檔.json> [--quiet] [--json]
  node tools/sitl/run.mjs --list

  --check    與基線不同就以結束碼 1 結束(預設)
  --update   以這一次的結果覆寫基線
  --data     臨時跑一份資料情境(JSON:訊息腳本 + 期望),不比對基線
  --quiet    只印每個情境的標題與結果
  --json     以 JSON 輸出(檢查結果、基線與比對;不含內容)

情境:
${scenarios.map(s => `  ${s.id.padEnd(11)} ${s.title} —— ${s.description}`).join('\n')}

結束碼:0 全部通過而且與基線相同;1 有期望不符或與基線不同;2 用法錯誤`;

// 檢查收集器:每一項都要有說明。結果進 checks,文字如實呈現
function createChecker() {
    const checks = [];
    const text = value => (typeof value === 'string' ? value : JSON.stringify(value));
    const record = (ok, note, detail = '') => checks.push({ ok, note, detail });
    return {
        checks,
        ok(value, note) { record(Boolean(value), note); },
        equal(actual, expected, note) { record(Object.is(actual, expected), note, `${text(actual)} ≠ ${text(expected)}`); },
        deepEqual(actual, expected, note) { record(isDeepStrictEqual(actual, expected), note, `${text(actual)} ≠ ${text(expected)}`); },
        match(value, pattern, note) { record(pattern.test(value), note, `「${text(value)}」不符合 ${pattern}`); }
    };
}

// 跑一個情境:全新的模擬台 → run → 全貌 → check。執行中出錯不中斷,記在 failures
export async function runScenario(scenario, { tempRoot } = {}) {
    const started = performance.now();
    const checker = createChecker();
    const result = { scenario, checks: checker.checks, failures: [], snap: null, baseline: null, comparison: null, ok: false };
    let bench = null;
    try {
        bench = await createBench(tempRoot === undefined ? scenario.options : { ...scenario.options, tempRoot });
        await scenario.run(bench, checker);
        result.snap = await bench.snapshot();
        result.baseline = baselineOf(result.snap);
        await scenario.check(checker, bench, result.snap);
    } catch (error) {
        result.failures.push(error?.message ?? String(error));
    } finally {
        if (bench) {
            try { await bench.close(); } catch (error) { result.failures.push(`關閉失敗:${error?.message ?? error}`); }
        }
    }
    result.ms = Math.round(performance.now() - started);
    return result;
}

// 與基線比對(或覆寫基線),並定出這一個情境通不通過
export function attachBaseline(result, { update = false, baselinesDir = BASELINES_DIR } = {}) {
    const file = path.join(baselinesDir, `${result.scenario.id}.json`);
    const recorded = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).baseline : null;
    if (!result.baseline) {
        result.comparison = { status: 'differs', differences: ['沒有結果'], missing: false };
    } else if (update) {
        fs.mkdirSync(baselinesDir, { recursive: true });
        const body = JSON.stringify({ scenario: result.scenario.id, title: result.scenario.title, baseline: result.baseline }, null, 2);
        fs.writeFileSync(file, `${body}\n`);
        result.comparison = recorded
            ? { status: 'updated', differences: compareBaselines(result.baseline, recorded).differences }
            : { status: 'updated', differences: ['(新建)'] };
    } else {
        const comparison = compareBaselines(result.baseline, recorded);
        result.comparison = {
            ...comparison,
            status: comparison.missing ? 'missing' : comparison.identical ? 'same' : 'differs'
        };
    }
    result.ok = passed(result) && (update || result.comparison.status === 'same');
    return result;
}

// 臨時的資料情境(--data):不與基線比對,通不通過只看期望
export function attachAdhoc(result) {
    result.comparison = { status: 'adhoc', differences: [], missing: false };
    result.ok = passed(result);
    return result;
}

export async function runAll({ ids = null, update = false, baselinesDir = BASELINES_DIR, tempRoot } = {}) {
    const results = [];
    for (const scenario of scenarios) {
        if (ids && !ids.includes(scenario.id)) continue;
        results.push(attachBaseline(await runScenario(scenario, { tempRoot }), { update, baselinesDir }));
    }
    return results;
}

function parseArgs(argv) {
    const opts = { all: false, check: false, update: false, quiet: false, json: false, list: false, help: false, data: null, ids: [], error: null };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--all') opts.all = true;
        else if (arg === '--check') opts.check = true;
        else if (arg === '--update') opts.update = true;
        else if (arg === '--quiet') opts.quiet = true;
        else if (arg === '--json') opts.json = true;
        else if (arg === '--list') opts.list = true;
        else if (arg === '--help' || arg === '-h') opts.help = true;
        else if (arg === '--data') {
            const value = argv[++i];
            if (value === undefined || value.startsWith('--')) opts.error = '--data 後面要接一個 JSON 檔';
            else opts.data = value;
        } else if (arg.startsWith('-')) opts.error = `不認得的選項:${arg}`;
        else opts.ids.push(arg);
    }
    if (!opts.error && !opts.all && !opts.list && !opts.help && opts.data === null && opts.ids.length === 0) opts.error = '要指定情境,或用 --all';
    if (!opts.error && opts.data !== null && (opts.all || opts.update || opts.ids.length > 0)) opts.error = '--data 只能單獨使用(可搭配 --quiet / --json)';
    if (!opts.error) {
        for (const id of opts.ids) {
            if (!scenarios.some(scenario => scenario.id === id)) opts.error = `沒有這個情境:${id}(用 --list 查看)`;
        }
    }
    return opts;
}

const out = text => process.stdout.write(`${text}\n`);

async function main(argv) {
    const opts = parseArgs(argv);
    if (opts.error) { out(opts.error); out(''); out(USAGE); return 2; }
    if (opts.help) { out(USAGE); return 0; }
    if (opts.list) {
        for (const scenario of scenarios) out(`${scenario.id.padEnd(11)} ${scenario.title} —— ${scenario.description}`);
        return 0;
    }
    if (opts.data !== null) {
        let scenario;
        try {
            scenario = loadDataScenarioFile(opts.data);
        } catch (error) {
            out(error instanceof DataScenarioError ? error.message : `讀取資料情境失敗:${error?.message ?? error}`);
            return 2;
        }
        const result = attachAdhoc(await runScenario(scenario));
        if (opts.json) out(JSON.stringify([{ id: result.scenario.id, ok: result.ok, ms: result.ms, checks: result.checks, failures: result.failures, baseline: result.baseline, comparison: result.comparison }], null, 2));
        else { out(renderReport({ scenario: result.scenario, result })); out(result.ok ? '全部通過 ✓' : '有情境未通過 ✗'); }
        return result.ok ? 0 : 1;
    }

    const results = await runAll({ ids: opts.all ? null : opts.ids, update: opts.update });
    if (opts.json) {
        out(JSON.stringify(results.map(result => ({
            id: result.scenario.id, ok: result.ok, ms: result.ms,
            checks: result.checks, failures: result.failures,
            baseline: result.baseline, comparison: result.comparison
        })), null, 2));
    } else {
        for (const result of results) {
            if (opts.quiet) {
                out(`◆ ${result.scenario.title}(${result.scenario.id})—— ${result.ok ? '通過' : '未通過'}(${result.checks.filter(check => check.ok).length}/${result.checks.length} 項檢查)· 基線${{ same: '相同', differs: '不同', missing: '尚未建立', updated: '已更新' }[result.comparison.status]}`);
            } else {
                out(renderReport({ scenario: result.scenario, result }));
            }
            out('');
        }
        out(renderSummary(results));
        out(results.every(result => result.ok) ? '全部通過 ✓' : '有情境未通過 ✗');
    }
    return results.every(result => result.ok) ? 0 : 1;
}

// 直接執行時才跑 CLI(被測試匯入時不動作);Windows 的磁碟機代號不分大小寫
const norm = url => (process.platform === 'win32' ? url.toLowerCase() : url);
if (process.argv[1] && norm(import.meta.url) === norm(pathToFileURL(path.resolve(process.argv[1])).href)) {
    main(process.argv.slice(2)).then(
        code => { process.exitCode = code; },
        error => { process.stderr.write(`模擬台失敗:${error?.message ?? error}\n`); process.exitCode = 1; }
    );
}
