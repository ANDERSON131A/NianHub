// loop-gate.mjs — 一條命令跑完回歸門檻,輸出機器可讀的結果(開發工具;不進 bundle、不部署)
// 每一層:quick    gen-docs --check + 助手插件的測試檔
//         strong  單元套件 → gen-docs --check → types-check → agent-mutate → git diff --check HEAD
//         release strong 的各步 + core-mutate + test.sh(E2E 煙霧與跨進程傳輸)
// stdout 只有一行 JSON;各步驟的輸出存到 .logs/loop-gate/,同時轉到 stderr;前面失敗,後面略過。
// 變異檢查就地改工作區:執行期間不要同時跑其他測試或關卡。門檻在變異檢查前後比對 git status,
// 工作區被弄髒即判失敗;agent-mutate 的結束碼不看存活的變異體,這裡改以輸出的合計行判定。
// 用法:node tools/loop-gate.mjs [--tier quick|strong|release] [--step-timeout <毫秒>] [--typescript <typescript.js>]
//      [--allow-survived <n>]   兩份變異表允許的存活數上限(預設見 SURVIVED_BASELINE)
// 結束碼:0 = 通過;1 = 有步驟失敗;2 = 用法錯誤

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 紀錄檔的路徑一律用正斜線:結果是給別的程式讀的,不隨平台變
const LOG_DIR = '.logs/loop-gate';
const TIERS = Object.freeze({
    quick: Object.freeze(['docs', 'agent-tests']),
    strong: Object.freeze(['unit', 'docs', 'types', 'agent-mutate', 'diff']),
    release: Object.freeze(['unit', 'docs', 'types', 'agent-mutate', 'core-mutate', 'testsh', 'diff'])
});
const TIMEOUT_MS = Object.freeze({
    unit: 600_000, docs: 120_000, 'agent-tests': 120_000, types: 120_000,
    'agent-mutate': 300_000, 'core-mutate': 900_000, testsh: 600_000, diff: 30_000
});
// agent-mutate 的 M24 明寫為預期存活(兩道保險的後果);其餘存活 = 有防線沒有測試把關
const SURVIVED_BASELINE = Object.freeze({ 'agent-mutate': 1, 'core-mutate': 0 });
const MAX_CAPTURE = 32 * 1024 * 1024;
const USAGE = '用法:node tools/loop-gate.mjs [--tier quick|strong|release] [--step-timeout <毫秒>] [--typescript <typescript.js>] [--allow-survived <n>]';

export function parseArgs(argv) {
    const options = { tier: 'strong', stepTimeout: 0, typescript: null, allowSurvived: null };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--tier') options.tier = argv[++i];
        else if (argv[i] === '--step-timeout') options.stepTimeout = Number(argv[++i]);
        else if (argv[i] === '--typescript') options.typescript = argv[++i];
        else if (argv[i] === '--allow-survived') options.allowSurvived = Number(argv[++i]);
        else throw new Error(`無法辨識的引數 ${argv[i]}。${USAGE}`);
    }
    if (!Object.hasOwn(TIERS, options.tier)) throw new Error(`--tier 必須是 ${Object.keys(TIERS).join('|')}。${USAGE}`);
    if (!Number.isSafeInteger(options.stepTimeout) || options.stepTimeout < 0) throw new Error(`--step-timeout 必須是非負整數。${USAGE}`);
    if (options.allowSurvived !== null && (!Number.isSafeInteger(options.allowSurvived) || options.allowSurvived < 0)) throw new Error(`--allow-survived 必須是非負整數。${USAGE}`);
    if (options.typescript !== null && !options.typescript) throw new Error(`--typescript 後面要接 typescript.js 的路徑。${USAGE}`);
    return options;
}

// node:test 的合計行:「ℹ tests 12」(規格)或「# tests 12」(tap)。繼承輸出的巢狀執行器會先印自己的一組,以最後一組為準
export function parseTestSummary(text) {
    const summary = { tests: null, pass: null, fail: null, cancelled: null, skipped: null, todo: null };
    for (const match of text.matchAll(/^(?:ℹ|#) (tests|pass|fail|cancelled|skipped|todo) (\d+)/gm)) summary[match[1]] = Number(match[2]);
    return summary;
}

// 變異檢查的合計行:「合計:N 殺死 · N 存活 · N 無效」;認不出來回 null
export function parseMutationSummary(text) {
    const match = text.match(/合計:(\d+) 殺死 · (\d+) 存活 · (\d+) 無效/);
    return match ? { killed: Number(match[1]), survived: Number(match[2]), invalid: Number(match[3]) } : null;
}

function git(cwd, args) {
    return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

// git status 的原始輸出;不是 git 倉庫時回 null
function statusText(cwd) {
    const status = git(cwd, ['status', '--porcelain=v1', '--untracked-files=normal']);
    return status.status === 0 ? status.stdout : null;
}

function worktreeState(cwd) {
    const raw = statusText(cwd);
    if (raw === null) return { commit: null, dirty: null, untracked: [] };
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const head = git(cwd, ['rev-parse', 'HEAD']);
    return {
        commit: head.status === 0 ? head.stdout.trim() : null,
        dirty: lines.filter(line => !line.startsWith('??')).length,
        untracked: lines.filter(line => line.startsWith('??')).map(line => line.slice(3).trim())
    };
}

// test.sh 需要 POSIX sh:先找 PATH 上的,再找 Git for Windows 自帶的
export function findSh() {
    const candidates = ['sh', path.join(process.env.EXEPATH ?? '', 'usr', 'bin', 'sh.exe'), 'C:/Program Files/Git/bin/sh.exe'];
    for (const candidate of candidates) {
        if (candidate !== 'sh' && !fs.existsSync(candidate)) continue;
        if (spawnSync(candidate, ['-c', 'exit 0'], { stdio: 'ignore', windowsHide: true }).status === 0) return candidate;
    }
    return null;
}

// 逾時的步驟連同行程樹一起結束:只結束直接的子行程,會讓測試執行器自己的子行程繼續留著
function killTree(child) {
    if (process.platform === 'win32') {
        if (child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
}

function runCommand(cmd, args, { cwd, timeoutMs }) {
    return new Promise(resolve => {
        const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
        const run = { cmd, args, exitCode: null, signal: null, error: null, timedOut: false, truncated: false, stdout: '', stderr: '' };
        const collect = target => chunk => {
            if (run[target].length < MAX_CAPTURE) run[target] += chunk;
            else run.truncated = true;
            process.stderr.write(chunk);
        };
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', collect('stdout'));
        child.stderr.on('data', collect('stderr'));
        const killer = setTimeout(() => { run.timedOut = true; killTree(child); }, timeoutMs);
        child.on('error', error => { run.error = error.message; });
        child.on('close', (code, signal) => {
            clearTimeout(killer);
            run.exitCode = code;
            run.signal = signal;
            resolve(run);
        });
    });
}

async function runStep(id, cmd, args, cwd, timeoutMs) {
    const started = Date.now();
    process.stderr.write(`[loop-gate] ${id} 開始:${[cmd, ...args].join(' ')}\n`);
    const run = await runCommand(cmd, args, { cwd, timeoutMs });
    const ms = Date.now() - started;
    const log = `${LOG_DIR}/${id}.log`;
    const output = [run.stdout, run.stderr].join('');
    fs.writeFileSync(path.join(ROOT, log), [
        `# ${[cmd, ...args].join(' ')}`, `# exit=${run.exitCode} signal=${run.signal} timedOut=${run.timedOut} ms=${ms}`,
        run.stdout, run.stderr
    ].join('\n'));
    const step = { id, ok: run.exitCode === 0 && !run.timedOut && run.error === null, exitCode: run.exitCode, timedOut: run.timedOut, ms, log };
    if (run.error) step.error = run.error;
    if (id === 'unit' || id === 'agent-tests') step.tests = parseTestSummary(output);
    if (id === 'agent-mutate' || id === 'core-mutate') step.mutations = parseMutationSummary(output);
    process.stderr.write(`[loop-gate] ${id} ${step.ok ? '通過' : '失敗'}(${(ms / 1000).toFixed(1)}s)\n`);
    return step;
}

// 存活數不得高於上限;無效(要改的字串找不到、變異體語法不合法)與沒還原一律失敗
export function mutationVerdict(step, allowed) {
    const tally = step.mutations;
    if (!tally) return '認不出變異檢查的合計行';
    if (tally.invalid > 0) return `有 ${tally.invalid} 項變異無效`;
    if (tally.survived > allowed) return `存活的變異體 ${tally.survived} 項,超過上限 ${allowed}`;
    return null;
}

async function main(argv) {
    const started = Date.now();
    let options;
    try { options = parseArgs(argv); } catch (error) {
        console.error(`[loop-gate] ${error.message}`);
        return 2;
    }
    fs.mkdirSync(path.join(ROOT, LOG_DIR), { recursive: true });
    const node = process.execPath;
    const tests = fs.readdirSync(path.join(ROOT, 'test')).filter(name => name.endsWith('.test.js')).sort().map(name => path.join('test', name));
    const agentTests = tests.filter(file => /^test[\\/]agent-/.test(file));
    const allowedSurvived = options.allowSurvived ?? null;
    const result = {
        schema: 1, tool: 'loop-gate', repo: 'up70', tier: options.tier, node: process.version,
        ...worktreeState(ROOT), ok: false, failed: null, steps: [], tests: null, ms: 0
    };
    for (const id of TIERS[options.tier]) {
        if (result.failed) {
            result.steps.push({ id, ok: false, skipped: true });
            continue;
        }
        const timeoutMs = options.stepTimeout || TIMEOUT_MS[id];
        const before = id.endsWith('-mutate') ? statusText(ROOT) : null;
        let step;
        if (id === 'unit') step = await runStep(id, node, ['--test', ...tests], ROOT, timeoutMs);
        else if (id === 'agent-tests') step = await runStep(id, node, ['--test', ...agentTests], ROOT, timeoutMs);
        else if (id === 'docs') step = await runStep(id, node, ['tools/gen-docs.mjs', '--check'], ROOT, timeoutMs);
        else if (id === 'types') {
            step = await runStep(id, node, ['tools/types-check.mjs', ...(options.typescript ? ['--typescript', options.typescript] : [])], ROOT, timeoutMs);
            // 結束碼 2 = 這台機器沒有可用的編譯器(不是型別錯誤):記成略過,由呼叫端決定要不要計較
            if (step.exitCode === 2 && !step.timedOut) Object.assign(step, { ok: true, skipped: true, reason: '沒有 typescript.js' });
        } else if (id === 'agent-mutate' || id === 'core-mutate') {
            step = await runStep(id, node, [`tools/${id}.mjs`], ROOT, timeoutMs);
            if (step.ok && before !== statusText(ROOT)) Object.assign(step, { ok: false, worktreeChanged: true, error: '變異檢查之後工作區的狀態變了' });
            if (step.ok) {
                const verdict = mutationVerdict(step, allowedSurvived ?? SURVIVED_BASELINE[id]);
                if (verdict) Object.assign(step, { ok: false, error: verdict });
            }
        } else if (id === 'diff') step = await runStep(id, 'git', ['diff', '--check', 'HEAD'], ROOT, timeoutMs);
        else if (id === 'testsh') {
            const sh = findSh();
            step = sh ? await runStep(id, sh, ['test.sh'], ROOT, timeoutMs)
                : { id, ok: false, exitCode: null, timedOut: false, ms: 0, log: null, error: '找不到 sh(Git for Windows 的 usr/bin/sh.exe)' };
        }
        result.steps.push(step);
        if (step.tests) result.tests = step.tests;
        if (!step.ok) result.failed = id;
    }
    result.ok = result.failed === null;
    result.ms = Date.now() - started;
    fs.writeFileSync(path.join(ROOT, LOG_DIR, 'last.json'), `${JSON.stringify(result, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result.ok ? 0 : 1;
}

// 直接執行時才跑 CLI(測試把這支腳本複製到樣本專案裡執行;Windows 的磁碟機代號不分大小寫)
const norm = value => (process.platform === 'win32' ? value.toLowerCase() : value);
if (process.argv[1] && norm(path.resolve(process.argv[1])) === norm(fileURLToPath(import.meta.url))) {
    process.exitCode = await main(process.argv.slice(2));
}
