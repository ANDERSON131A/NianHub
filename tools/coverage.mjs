// coverage.mjs — 單元測試的覆蓋率(開發工具;不進 bundle、不部署)
// node 內建的文字總表不會跨行程合併:node --test 把每個測試檔放在各自的行程裡跑,
// 同一個來源檔在表上只呈現其中一段(實測 plugins.d/agent.mjs 表上 27%,逐段合併是 99.9%),
// 總表的「all files」也就跟著失真。這裡改取 lcov 輸出 —— 它每個行程各寫一段 —— 逐段合併後再彙總。
// 覆蓋率只看得到測試行程內載入得到的檔:只在子進程裡跑的入口(無頭宿主的主流程、worker、演練工具)
// 不會出現在報告裡,最後一段如實列出。
// 用法:node tools/coverage.mjs                       跑整個單元套件(約 40 秒),列出各目錄與偏低的檔
//       node tools/coverage.mjs test/gate.test.js     只跑指定的測試檔
//       node tools/coverage.mjs --lcov <檔>           不跑測試,只合併現成的 lcov
//       node tools/coverage.mjs --floor 98/90         src/ 的行 / 分支覆蓋率低於門檻 → 結束碼 1
// 結束碼:0 通過 · 1 低於門檻(或測試本身失敗)· 2 用法錯誤

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SOURCE_DIRS = Object.freeze(['src', 'plugins.d', 'index.js', 'workers', 'examples', 'tools']);
export const LOW_LINE_PCT = 80;          // 「偏低」的門檻:行覆蓋率在此以下(含)的檔逐一列出
const USAGE = '用法:node tools/coverage.mjs [測試檔…] [--floor 行/分支] [--lcov <檔>]';

class UsageError extends Error {}

// lcov 文字 → 每個檔一筆 { file, lineHits, fnHits, brHits }(各為「每一行 / 函式 / 分支 → 命中次數」)。
// 同一個檔在多個行程裡各有一段:次數相加(任一行程跑過就算命中)。
// 只計 repo 內的檔:測試自己在系統暫存寫的插件是絕對路徑、落在 repo 之外,不合併
export function mergeLcov(text, { root = ROOT } = {}) {
    const merged = new Map();
    let cur = null;
    let fnNames = [];
    let fnIndex = 0;
    for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('SF:')) {
            const file = normalizeFile(line.slice(3), root);
            fnNames = [];
            fnIndex = 0;
            cur = null;
            if (file === null) continue;
            cur = merged.get(file) ?? { file, lineHits: new Map(), fnHits: new Map(), brHits: new Map() };
            merged.set(file, cur);
        } else if (!cur) continue;
        else if (line.startsWith('DA:')) {
            const [n, count] = line.slice(3).split(',');
            cur.lineHits.set(Number(n), (cur.lineHits.get(Number(n)) ?? 0) + Number(count));
        } else if (line.startsWith('FN:')) {
            fnNames.push(line.slice(3));
        } else if (line.startsWith('FNDA:')) {
            const i = line.indexOf(',');
            const key = fnNames[fnIndex] ?? `#${fnIndex}`;
            fnIndex++;
            cur.fnHits.set(key, (cur.fnHits.get(key) ?? 0) + Number(line.slice(5, i)));
        } else if (line.startsWith('BRDA:')) {
            const p = line.slice(5).split(',');
            const key = p.slice(0, 3).join(',');
            cur.brHits.set(key, (cur.brHits.get(key) ?? 0) + (p[3] === '-' || p[3] === undefined ? 0 : Number(p[3])));
        }
    }
    return [...merged.values()];
}

// repo 內的檔 → 以斜線相隔的相對路徑;repo 之外 → null
function normalizeFile(raw, root) {
    if (!path.isAbsolute(raw)) return raw.replace(/\\/g, '/').replace(/^\.\//, '');
    const rel = path.relative(root, raw);
    // 另一個磁碟機:path.relative 回傳的仍是絕對路徑
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    return rel.replace(/\\/g, '/');
}

// 合計:各類的 總數 / 命中數
export function summarize(entries) {
    const t = { lines: 0, linesHit: 0, fns: 0, fnsHit: 0, brs: 0, brsHit: 0 };
    for (const e of entries) {
        for (const [total, hit, counts] of [['lines', 'linesHit', e.lineHits], ['fns', 'fnsHit', e.fnHits], ['brs', 'brsHit', e.brHits]]) {
            for (const n of counts.values()) { t[total]++; if (n > 0) t[hit]++; }
        }
    }
    return t;
}

export const pct = (hit, total) => (total ? `${(hit / total * 100).toFixed(1)}%` : '—');
const row = (name, t, pad = 30) => `${name.padEnd(pad)} 行 ${pct(t.linesHit, t.lines).padStart(6)} (${t.linesHit}/${t.lines})   分支 ${pct(t.brsHit, t.brs).padStart(6)} (${t.brsHit}/${t.brs})   函式 ${pct(t.fnsHit, t.fns).padStart(6)} (${t.fnsHit}/${t.fns})`;

// 報告:各目錄一列、偏低的檔逐一列出、沒被載入的檔如實列出
export function formatReport(entries, { root = ROOT, sourceDirs = SOURCE_DIRS } = {}) {
    const out = [];
    const src = entries.filter(e => e.file.startsWith('src/'));
    out.push(row('src/', summarize(src)));
    const groups = new Map();
    for (const e of src) {
        const parts = e.file.split('/');
        if (parts.length < 3) continue;                        // 直接放在 src/ 底下的檔只計入總計
        const key = parts.slice(0, 2).join('/') + '/';
        (groups.get(key) ?? groups.set(key, []).get(key)).push(e);
    }
    for (const [key, list] of [...groups].sort()) out.push(row('  ' + key, summarize(list), 32));
    for (const dir of sourceDirs.filter(d => d !== 'src')) {
        const list = entries.filter(e => (dir.endsWith('.js') ? e.file === dir : e.file.startsWith(`${dir}/`)));
        out.push(row(dir.endsWith('.js') ? dir : `${dir}/`, summarize(list)));
    }
    const each = entries.map(e => ({ e, t: summarize([e]) }));
    const linePct = x => x.t.linesHit / x.t.lines * 100;
    const low = each.filter(x => x.t.lines > 0 && linePct(x) <= LOW_LINE_PCT).sort((a, b) => linePct(a) - linePct(b));
    out.push(low.length ? `行覆蓋率 ≤ ${LOW_LINE_PCT}% 的檔:` : `沒有行覆蓋率 ≤ ${LOW_LINE_PCT}% 的檔。`);
    for (const { e, t } of low) out.push(`  ${e.file}   行 ${pct(t.linesHit, t.lines)}   分支 ${pct(t.brsHit, t.brs)}   函式 ${pct(t.fnsHit, t.fns)}`);
    const seen = new Set(entries.map(e => e.file));
    const missing = listSources(root, sourceDirs).filter(f => !seen.has(f));
    out.push(missing.length
        ? `沒出現在報告裡(沒有測試在行程內載入,覆蓋率看不到它們):${missing.length} 個檔\n  ${missing.join('\n  ')}`
        : '沒有缺席的檔。');
    return out.join('\n');
}

// 會進部署或開發流程的原始檔(測試自己、node_modules、git 外的目錄都不算)
function listSources(root, sourceDirs) {
    const files = [];
    const walk = rel => {
        let st;
        try { st = fs.statSync(path.join(root, rel)); } catch { return; }
        if (st.isFile()) { if (/\.(js|mjs)$/.test(rel)) files.push(rel.replace(/\\/g, '/')); return; }
        for (const name of fs.readdirSync(path.join(root, rel)).sort()) {
            if (name !== 'node_modules') walk(path.join(rel, name));
        }
    };
    for (const dir of sourceDirs) walk(dir);
    return files;
}

// 跑單元測試並取回 lcov(暫存檔自清)。測試結果只帶出摘要行與失敗的測試名稱:覆蓋率的文字總表不要
function measure(targets) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-coverage-'));
    const lcov = path.join(dir, 'coverage.lcov');
    const spec = path.join(dir, 'spec.txt');
    try {
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;                     // 自己就在 node --test 之下時,子行程不該繼承測試情境
        const run = spawnSync(process.execPath, [
            '--test', '--experimental-test-coverage',
            '--test-reporter=spec', `--test-reporter-destination=${spec}`,
            '--test-reporter=lcov', `--test-reporter-destination=${lcov}`,
            ...targets
        ], { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 600000 });
        const report = fs.existsSync(spec) ? fs.readFileSync(spec, 'utf8') : '';
        const summaryLines = report.split(/\r?\n/).filter(l => /^ℹ (tests|suites|pass|fail|cancelled|skipped|todo) |^✖ /.test(l));
        if (!summaryLines.some(l => l.startsWith('ℹ tests '))) summaryLines.push(...(run.stderr ?? '').trim().split(/\r?\n/).filter(Boolean).slice(-5));
        return { status: run.status, error: run.error?.code ?? null, summaryLines, text: fs.existsSync(lcov) ? fs.readFileSync(lcov, 'utf8') : '' };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

export function parseArgs(argv) {
    const opts = { targets: [], lcov: null, floor: null, help: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') opts.help = true;
        else if (arg === '--lcov' || arg === '--floor') {
            const value = argv[++i];
            if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} 後面要接${arg === '--lcov' ? '檔案路徑' : '「行/分支」兩個百分數'}`);
            if (arg === '--lcov') opts.lcov = value;
            else {
                const m = /^(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?$/.exec(value);
                if (!m) throw new UsageError(`--floor 的格式是「行/分支」,例如 98/90(收到 "${value}")`);
                opts.floor = { lines: Number(m[1]), branches: m[2] === undefined ? 0 : Number(m[2]) };
            }
        } else if (arg.startsWith('--')) throw new UsageError(`不認得的選項:${arg}`);
        else opts.targets.push(arg);
    }
    return opts;
}

export default function main(argv = process.argv.slice(2)) {
    const { targets, lcov, floor, help } = parseArgs(argv);
    if (help) { console.log(USAGE); return 0; }
    let status = 0, error = null, summaryLines = [], text;
    if (lcov) text = fs.readFileSync(lcov, 'utf8');
    else ({ status, error, summaryLines, text } = measure(targets.length > 0 ? targets : ['test/']));
    const entries = mergeLcov(text);
    for (const line of summaryLines) console.log(line);
    console.log(`覆蓋率(${lcov ? `合併自 ${lcov}` : 'node --experimental-test-coverage;lcov 逐段合併'};只計 repo 內的檔)`);
    console.log(formatReport(entries));
    let code = status === 0 ? 0 : 1;
    if (status !== 0) console.log(`\n測試沒有全過(結束碼 ${status}${error ? `、${error}` : ''})`);
    if (floor) {
        const t = summarize(entries.filter(e => e.file.startsWith('src/')));
        const lines = t.lines ? t.linesHit / t.lines * 100 : 0;
        const branches = t.brs ? t.brsHit / t.brs * 100 : 0;
        const ok = lines >= floor.lines && branches >= floor.branches;
        console.log(`\n門檻 src/ 行 ≥ ${floor.lines}%、分支 ≥ ${floor.branches}%:${ok ? '通過' : '未達'}`);
        if (!ok) code = 1;
    }
    return code;
}

// 直接執行時才跑(測試會 import 上面的函式)
if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
    try {
        process.exitCode = main();
    } catch (error) {
        if (!(error instanceof UsageError)) throw error;
        console.log(`${error.message}\n${USAGE}`);
        process.exitCode = 2;
    }
}
