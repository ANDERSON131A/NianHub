// mutate-lib.mjs — 變異檢查的共同引擎(開發工具;不進 bundle、不部署)
// agent-mutate.mjs(助手插件)與 core-mutate.mjs(閘門與傳輸層)共用同一套作法:
// 每一項:備份 → 字串替換(要改的字串必須恰好出現一次)→ node --check(變異體須語法合法)
//        → 跑指定的測試檔(有逾時)→ 還原 → 逐位元組比對。任何情況下都會還原。
// 變異是就地改工作區的檔案:執行期間不要同時跑其他測試或關卡。--dry-run 不改工作區
// (變異體寫到系統暫存的副本上檢查),所以單元測試裡可以安全地跑。
// 上一次執行被強制中止時會留下 <來源檔>.mut-backup:下一次執行到同一項時先從備份還原再開始。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
// 子行程不帶 NODE_TEST_CONTEXT:自己就在 node --test 之下時(單元測試裡),子行程裡的 node --test 不該繼承測試情境
const CHILD_ENV = { ...process.env };
delete CHILD_ENV.NODE_TEST_CONTEXT;
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TEST_TIMEOUT_MS = 90000;
export const DEFAULT_SWEEP_PREFIXES = Object.freeze(['up70-agent-', 'up70-test-']);

// 變異體讓測試半途被殺時,測試來不及收自己的暫存目錄:指令列工具每項跑完,清掉這一輪新出現的
// (up70-test-* 有既有測試檔依慣例留下的目錄,所以只清「這一輪新出現」的)。
// 清理只在指令列工具裡打開,清的根目錄由 sweepDir 決定(指令列工具是系統暫存;單元測試傳自己的樣本目錄):
// 別的測試檔同時在跑時,它們新建的目錄也在「這一輪新出現」之內 —— 清系統暫存會刪到別人的。
// 被占用的目錄刪不掉就算了,不影響判定
const TMP = os.tmpdir();
const names = (dir, prefix) => { try { return new Set(fs.readdirSync(dir).filter(name => name.startsWith(prefix))); } catch { return new Set(); } };
function sweep(dir, before, prefix) {
    for (const name of names(dir, prefix)) {
        if (before.has(name)) continue;
        try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch { /* 被占用 */ }
    }
}

// 規則裡的換行先換成檔案自己的換行(工作區可能是 CRLF),再算要改的字串出現幾次
function occurrence(text, mutation) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const oldText = mutation.old.split('\n').join(eol);
    return { eol, count: text.split(oldText).length - 1 };
}
const mutateText = (text, mutation, eol) => text
    .replace(mutation.old.split('\n').join(eol), () => mutation.new.split('\n').join(eol));

export function targetCount(mutation, root = REPO_ROOT) {
    let text;
    try { text = fs.readFileSync(path.resolve(root, mutation.file), 'utf8'); } catch { return 0; }
    return occurrence(text, mutation).count;
}

// 只檢查、不改工作區:目標恰好一次、變異體語法合法。回傳 null 表示沒問題,否則回傳問題的描述
export async function checkMutant(mutation, root = REPO_ROOT) {
    const file = path.resolve(root, mutation.file);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) { return `讀不到檔案(${error.code ?? error.name})`; }
    const { eol, count } = occurrence(text, mutation);
    if (count !== 1) return `要改的字串出現 ${count} 次`;
    const dir = fs.mkdtempSync(path.join(TMP, 'up70-mutate-'));
    try {
        // .js 在 repo 之外會被當成 CommonJS:放一份 package.json 讓副本維持 ESM
        fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n');
        const copy = path.join(dir, path.basename(file));
        fs.writeFileSync(copy, mutateText(text, mutation, eol));
        await execFileAsync(process.execPath, ['--check', copy], { env: CHILD_ENV });
        return null;
    } catch (error) {
        return `變異體語法不合法(${String(error.stderr ?? error.message).split('\n')[0].trim().slice(0, 80)})`;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// 跑單一項,回傳 { verdict, restored }。verdict:killed… / SURVIVED… / survived(如預期…) / INVALID…;
// 乾跑而改得到時是空字串
async function runOne(m, { root, dryRun, testTimeoutMs, sweepPrefixes, sweepDir, log }) {
    const file = path.resolve(root, m.file);
    const backupPath = `${file}.mut-backup`;
    if (!dryRun && fs.existsSync(backupPath)) {
        fs.writeFileSync(file, fs.readFileSync(backupPath));
        fs.rmSync(backupPath);
        log(`⚠ 發現上次中斷留下的備份,已先還原 ${m.file}`);
    }
    const problem = await checkMutant(m, root);
    if (dryRun || problem !== null) return { verdict: problem === null ? '' : `INVALID(${problem})`, restored: true };

    const original = fs.readFileSync(file);
    const before = sweepPrefixes.map(prefix => names(sweepDir, prefix));
    fs.writeFileSync(backupPath, original);
    let verdict = '';
    try {
        const text = original.toString('utf8');
        fs.writeFileSync(file, mutateText(text, m, text.includes('\r\n') ? '\r\n' : '\n'));
        const run = spawnSync(process.execPath, ['--test', ...m.tests.map(t => path.resolve(root, t))], {
            cwd: root, env: CHILD_ENV, encoding: 'utf8', timeout: testTimeoutMs
        });
        const failed = run.status !== 0;
        const summary = (run.stdout.match(/ℹ fail (\d+)/) ?? [, '?'])[1];
        if (m.expect === 'survive') {
            verdict = failed ? `UNEXPECTED(預期存活卻轉紅;fail=${summary})` : 'survived(如預期:兩道保險)';
        } else {
            verdict = failed ? `killed(fail=${summary}${run.error ? `,${run.error.code}` : ''})` : 'SURVIVED(測試仍綠)';
        }
    } finally {
        fs.writeFileSync(file, original);
        for (const [i, prefix] of sweepPrefixes.entries()) sweep(sweepDir, before[i], prefix);
    }
    const restored = fs.readFileSync(file).equals(original) && fs.readFileSync(backupPath).equals(original);
    fs.rmSync(backupPath);
    return { verdict, restored };
}

// 逐項執行並印出判定,回傳合計。only:只跑 id 開頭符合的項目;
// sweepPrefixes:跑完要清的暫存目錄前綴(指令列工具才打開,見 sweep);sweepDir:清哪一個目錄(預設系統暫存)
export async function runMutations(mutations, {
    root = REPO_ROOT, only = [], dryRun = false, testTimeoutMs = TEST_TIMEOUT_MS,
    sweepPrefixes = [], sweepDir = TMP, log = line => console.log(line) } = {}
) {
    const tally = { killed: 0, survived: 0, invalid: 0, unrestored: 0, checked: 0, total: 0 };
    for (const m of mutations) {
        if (only.length > 0 && !only.some(key => m.id.startsWith(key))) continue;
        tally.total++;
        const { verdict, restored } = await runOne(m, { root, dryRun, testTimeoutMs, sweepPrefixes, sweepDir, log });
        if (verdict.startsWith('killed')) tally.killed++;
        else if (/^survived/i.test(verdict)) tally.survived++;
        else if (verdict !== '') tally.invalid++;
        else if (dryRun) tally.checked++;
        if (!restored) tally.unrestored++;
        log(`${verdict.padEnd(34)} ${m.id}${restored ? '' : '  ⚠ 還原後內容不一致'}`);
    }
    return tally;
}

export function summary(tally, dryRun) {
    return dryRun
        ? `\n合計:${tally.checked} 項都改得到 · ${tally.invalid} 項有問題`
        : `\n合計:${tally.killed} 殺死 · ${tally.survived} 存活 · ${tally.invalid} 無效`;
}

// 指令列的共同部分:--dry-run 與其餘引數當成要跑的編號
export function parseArgs(argv) {
    return { dryRun: argv.includes('--dry-run'), only: argv.filter(arg => !arg.startsWith('--')) };
}

// 這支工具是不是被直接執行(測試會 import 表,不該觸發執行)
export function isMain(scriptUrl) {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(scriptUrl).toLowerCase();
}
