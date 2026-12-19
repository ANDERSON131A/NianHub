//backup-drill.mjs — 備份、還原與版本回退的隔離演練:用合成對話,在系統暫存裡把部署手冊「備份、還原與版本回退」
// 一章的步驟整套跑一次,結果逐項列出。只碰自己的暫存目錄:不讀 repo 的 .env,不碰 tempjson/、plugins/、backups/。
//
// 劇本:
//   1. 目錄 A:終端機入口收一段合成對話 —— 兩個頻道、一則回覆鏈、加入與釘選兩個活動;正常停止後記下檔案清單、
//      每個檔案的 SHA-256、各頻道的訊息數與回覆關係、使用者統計
//   2. 備份:以環境變數指定來源與目的地,執行 sh backup-data.sh;備份目錄裡的檔案與 A 逐一相同,而且驗得起來
//   3. 還原到空的目錄 B:先比對清單與 SHA-256,再 node tools/verify-cbox.mjs <B> —— 已知有兩個頻道,驗到的檔案
//      就必須是兩個(驗證工具對空目錄也回成功);userlist.json 另行比對
//   4. 只用 B 啟動:舊的每一則都讀得到(沒有「冷啟動」那一行),再送一則、停機、重啟,新舊都在;A 與備份的摘要始終不變
//   5. 跨版本(給了 --old 才跑):舊版寫的檔,現行版本讀得到(先標「未驗證」,落盤後補上總和檢查);
//      現行版本寫的檔(有總和檢查),舊版讀得到
//
// 用法:
//   node tools/backup-drill.mjs [--old <舊版程式的目錄>] [--keep]
//     --old <目錄>  另一份程式(要有 index.js 與 plugins.d/,而且吃得到 UP70_DATA_DIR 等路徑設定),用來演練第 5 步
//     --keep        演練目錄留著不刪(預設結束就刪)
// 備份腳本需要 Bash(sh)。報表只有計數、識別碼與摘要,不含訊息內容。
// 結束碼:0 全部通過;1 有步驟失敗;2 用法錯誤。

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import { createLogger } from '../src/core/Logger.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SH = 'sh';                                        // 備份腳本需要 Bash
const QUIET = createLogger({ level: 'silent' });        // 載入時核心的日誌靜音:報表只有演練自己的行
const USAGE = `備份、還原與版本回退的隔離演練:用合成對話,在系統暫存裡把部署手冊的步驟整套跑一次

用法:
  node tools/backup-drill.mjs [--old <舊版程式的目錄>] [--keep]
    --old <目錄>  另一份程式(要有 index.js 與 plugins.d/),用來演練跨版本;不給就略過那一步
    --keep        演練目錄留著不刪
報表只有計數、識別碼與摘要,不含訊息內容。備份腳本需要 Bash(sh)。
結束碼:0 全部通過;1 有步驟失敗;2 用法錯誤`;

// 合成對話:兩個頻道、一則回覆(>> 回覆上一則)、加入與釘選兩個活動
const SCRIPT = [
    '#general alice:想在陽台種薄荷',
    '#general bob:薄荷需要多少陽光',
    '>>每天四小時就夠了',
    '#general alice:謝謝',
    '/join #tech',
    '#tech carol:伺服器今天一直當機',
    '#tech dave:日誌寫到磁碟滿了',
    '/pin'
];
const MORE = ['#general erin:薄荷要每天澆水嗎', '#tech frank:記得設定磁碟空間警示'];
const ONE_MORE = ['#general grace:薄荷可以扦插嗎'];

const BACKUP_PATTERNS = [/\.cbox$/i, /\.cbox\.(damaged|unreadable)-/, /_cab\.json$/];     // backup-data.sh 會複製的檔
const INTEGRITY = { ok: '完好', unverified: '未驗證', mismatch: '有損壞' };

class UsageError extends Error {}

function parseArgs(argv) {
    let old = null;
    let keep = false;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--keep') keep = true;
        else if (arg === '--old' || arg.startsWith('--old=')) {
            const value = arg === '--old' ? argv[++i] : arg.slice('--old='.length);
            if (!value) throw new UsageError('--old 後面要接目錄');
            old = path.resolve(value);
        } else if (arg === '-h' || arg === '--help') return { help: true };
        else throw new UsageError(`無法辨識的選項:${arg}`);
    }
    if (old !== null && !(fs.existsSync(path.join(old, 'index.js')) && fs.existsSync(path.join(old, 'plugins.d')))) {
        throw new UsageError('--old 要指向一份程式的目錄(裡面要有 index.js 與 plugins.d/)');
    }
    return { help: false, keep, old };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const toPosix = p => p.replace(/\\/g, '/');
const short = hex => hex.slice(0, 12);
const total = s => Object.values(s).reduce((n, channel) => n + channel.msgs.length, 0);
const linesOf = text => text.split(/\r?\n/).map(l => l.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /, '')).filter(Boolean);

// 演練拉起的子行程一律不帶外面的 UP70_* / AGENT_*:三個路徑設定由演練給絕對路徑
function drillEnv(extra) {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^UP70_|^AGENT_/.test(key)) delete env[key];
    return Object.assign(env, extra);
}

// 終端機入口跑一輪:從演練目錄啟動(工作目錄的 .env 範本落在這裡,不碰 repo),最後以 /quit 正常停止
async function terminal(ctx, { app, dataDir, lines, label }) {
    const cwd = path.join(ctx.work, `cwd-${label}`);
    fs.mkdirSync(cwd, { recursive: true });
    const child = spawn(process.execPath, [path.join(app, 'index.js')], {
        cwd,
        env: drillEnv({
            UP70_DATA_DIR: toPosix(dataDir),
            UP70_PLUGINS_D_DIR: toPosix(path.join(app, 'plugins.d')),
            UP70_PLUGINS_DIR: toPosix(ctx.noPlugins)
        }),
        stdio: ['pipe', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', text => { out += text; });
    child.stderr.setEncoding('utf8').on('data', text => { err += text; });
    child.stdin.on('error', () => { /* 行程提早結束時寫不進去 —— 結束碼會說明 */ });
    const closed = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal })));
    const killer = setTimeout(() => child.kill(), 30000);        // 卡住時至少收掉
    await sleep(300);
    for (const line of [...lines, '/quit']) {
        if (child.exitCode !== null) break;
        child.stdin.write(`${line}\n`);
        await sleep(70);
    }
    child.stdin.end();
    const { code, signal } = await closed;
    clearTimeout(killer);
    const log = linesOf(out).concat(linesOf(err));
    // 「冷啟動」只在頻道沒有從檔案載入、改由接入層的歷史重建時出現(舊版寫在 stdout,現行版本寫在 stderr)
    const coldStarts = log.flatMap(line => [...line.matchAll(/頻道 (\S+) 冷啟動:歷史重建 (\d+) 則/g)]
        .map(m => ({ channel: m[1], entries: Number(m[2]) })));
    return { code, signal, coldStarts };
}

// 一個資料目錄的結構摘要:各頻道每一則的識別碼、作者、回覆對象、活動(不含內容)
async function structure(dataDir) {
    const result = {};
    if (!fs.existsSync(dataDir)) return result;
    for (const name of fs.readdirSync(dataDir).filter(n => n.toLowerCase().endsWith('.cbox')).sort()) {
        const channelId = name.replace(/\.cbox$/i, '');
        const loaded = await ContextBoxFile.loadTopics(channelId, { dataDir, logger: QUIET });
        result[channelId] = {
            integrity: loaded.integrity,
            msgs: loaded.topics.flatMap(topic => topic.msgs.map(msg => ({
                topic: topic.topicId,
                id: msg.id,
                author: msg.authorId,
                replyTo: msg.replyToId ?? null,
                activity: msg.kind ? String(msg.activity ?? msg.kind) : null
            })))
        };
    }
    return result;
}

// before 裡的每一則都還在 after:同一個頻道、同一則的識別碼,作者與回覆對象相同。話題可能被拆分或搬動,所以不看話題
function containsAll(before, after) {
    for (const [channel, { msgs }] of Object.entries(before)) {
        const now = new Map((after[channel]?.msgs ?? []).map(msg => [msg.id, msg]));
        for (const msg of msgs) {
            const found = now.get(msg.id);
            if (!found || found.author !== msg.author || found.replyTo !== msg.replyTo) return false;
        }
    }
    return true;
}

// 檔案摘要:backup-data.sh 會複製的檔,加上 userlist.json —— 名稱 → SHA-256
function digests(dir) {
    const result = {};
    if (!fs.existsSync(dir)) return result;
    for (const name of fs.readdirSync(dir).sort()) {
        const file = path.join(dir, name);
        if (!fs.statSync(file).isFile()) continue;
        if (name === 'userlist.json' || BACKUP_PATTERNS.some(re => re.test(name))) {
            result[name] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        }
    }
    return result;
}

const sameDigests = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const userCount = dataDir => {
    const file = path.join(dataDir, 'userlist.json');
    return fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).users ?? {}).length : 0;
};

// 手冊裡的兩支工具,照手冊的用法各跑一次(子行程、從演練目錄啟動)
function verify(ctx, dataDir) {
    const r = spawnSync(process.execPath, [path.join(REPO, 'tools', 'verify-cbox.mjs'), toPosix(dataDir)], { cwd: ctx.work, encoding: 'utf8', timeout: 60000, env: drillEnv() });
    const text = (r.stdout ?? '') + (r.stderr ?? '');
    const m = /小結:(\d+) 個檔案 —— 完好 (\d+)、未驗證 (\d+)、有損壞 (\d+)、讀不到 (\d+)/.exec(text);
    return { code: r.status, files: m ? Number(m[1]) : 0, ok: m ? Number(m[2]) : 0, unverified: m ? Number(m[3]) : 0, summary: m ? m[0] : linesOf(text).at(-1) ?? '' };
}

function replayed(ctx, channel, dataDir) {
    const r = spawnSync(process.execPath, [path.join(REPO, 'tools', 'replay.mjs'), channel], { cwd: ctx.work, encoding: 'utf8', timeout: 60000, env: drillEnv({ UP70_DATA_DIR: toPosix(dataDir) }) });
    const m = /entry\s+(\d+) 則;重放 (\d+) 則/.exec((r.stdout ?? '') + (r.stderr ?? ''));
    return { code: r.status, entry: m ? Number(m[1]) : null, replayed: m ? Number(m[2]) : null };
}

async function drill(opts) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-drill-'));
    const ctx = { work, noPlugins: path.join(work, 'no-plugins') };
    fs.mkdirSync(ctx.noPlugins);
    const report = [`備份、還原與版本回退的隔離演練(演練目錄:${work})`];
    let failures = 0;
    const check = (name, ok, detail = '') => {
        report.push(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
        if (!ok) failures++;
    };
    const note = text => report.push(`  · ${text}`);

    try {
        // ── 1. 目錄 A ──────────────────────────────────────────────────────
        report.push('[1] 目錄 A:終端機入口收一段合成對話(兩個頻道、回覆鏈、加入與釘選),正常停止後記錄');
        const dataA = path.join(work, 'data-A');
        const first = await terminal(ctx, { app: REPO, dataDir: dataA, lines: SCRIPT, label: 'A' });
        const a = await structure(dataA);
        const aDigests = digests(dataA);
        const replies = a.general?.msgs.filter(m => m.replyTo).length ?? 0;
        const activities = a.tech?.msgs.filter(m => m.activity).length ?? 0;
        check('正常停止(結束碼 0);資料目錄裡是 general.cbox、tech.cbox、userlist.json',
            first.code === 0 && JSON.stringify(Object.keys(aDigests)) === JSON.stringify(['general.cbox', 'tech.cbox', 'userlist.json']),
            JSON.stringify({ code: first.code, signal: first.signal ?? null, files: Object.keys(aDigests) }));
        check('一般訊息、回覆鏈、活動都寫進檔案(general 4 則、其中 1 則回覆;tech 4 則、其中 2 則活動)',
            (a.general?.msgs.length ?? 0) === 4 && replies === 1 && (a.tech?.msgs.length ?? 0) === 4 && activities === 2,
            JSON.stringify({ general: a.general?.msgs.length ?? 0, replies, tech: a.tech?.msgs.length ?? 0, activities }));
        const users = userCount(dataA);
        check('使用者統計有記到(userlist.json)', users >= 5, `${users} 位`);
        note(`記錄 —— general ${a.general?.msgs.length ?? 0} 則、tech ${a.tech?.msgs.length ?? 0} 則;使用者 ${users} 位;`
            + Object.entries(aDigests).map(([name, hex]) => `${name} ${short(hex)}`).join('、'));

        // ── 2. 備份 ────────────────────────────────────────────────────────
        report.push('[2] 備份:以環境變數指定來源與目的地,執行 sh backup-data.sh');
        // 沒有給來源時,腳本會去備份 repo 的 tempjson/ —— 演練一律先確認來源在自己的目錄裡
        if (!path.resolve(dataA).startsWith(path.resolve(work) + path.sep)) throw new Error('備份來源不在演練目錄裡,停止');
        const backupRoot = path.join(work, 'backups');
        const backup = spawnSync(SH, ['backup-data.sh'], { cwd: REPO, encoding: 'utf8', timeout: 60000, env: drillEnv({ UP70_DATA_DIR: toPosix(dataA), UP70_BACKUP_DIR: toPosix(backupRoot) }) });
        const backupText = linesOf((backup.stdout ?? '') + (backup.stderr ?? ''));
        const stamps = fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot).sort() : [];
        const backupDir = stamps.length === 1 ? path.join(backupRoot, stamps[0]) : null;
        const backupDigests = backupDir ? digests(backupDir) : {};
        check(backup.error ? '找得到 sh(備份腳本需要 Bash)' : '腳本回「完成」、結束碼 0,備份目錄下只有這一份',
            !backup.error && backup.status === 0 && backupText.some(l => l.startsWith('[backup] 完成:')) && Boolean(backupDir),
            JSON.stringify({ status: backup.status, error: backup.error?.code, last: backupText.at(-1) ?? null }).replace(toPosix(work), '<演練目錄>'));
        check('備份目錄裡的檔案與 A 相同(清單與 SHA-256)', Boolean(backupDir) && sameDigests(aDigests, backupDigests), JSON.stringify(Object.keys(backupDigests)));
        const vBackup = backupDir ? verify(ctx, backupDir) : null;
        check('備份本身驗得起來:verify-cbox <備份目錄> → 2 個檔案完好、結束碼 0',
            vBackup?.code === 0 && vBackup.files === 2 && vBackup.ok === 2, vBackup?.summary ?? '（沒有備份目錄）');

        // ── 3. 還原到 B ────────────────────────────────────────────────────
        report.push('[3] 還原到空的目錄 B:先比對清單與 SHA-256,再驗證');
        const dataB = path.join(work, 'data-B');
        if (backupDir) fs.cpSync(backupDir, dataB, { recursive: true });
        const bDigests = digests(dataB);
        check('B 的檔案與備份相同(清單與 SHA-256);userlist.json 也在、內容相同',
            Boolean(backupDir) && sameDigests(backupDigests, bDigests) && bDigests['userlist.json'] === aDigests['userlist.json'], JSON.stringify(Object.keys(bDigests)));
        const vB = verify(ctx, dataB);
        check('verify-cbox <B>:已知有兩個頻道,驗到的檔案就是兩個、都完好、結束碼 0(驗到 0 個就算失敗)',
            vB.code === 0 && vB.files === 2 && vB.ok === 2, vB.summary);

        // ── 4. 只用 B ──────────────────────────────────────────────────────
        report.push('[4] 只用 B 啟動:讀回、再送一則、停機、重啟');
        const bLoaded = await structure(dataB);
        const run1 = await terminal(ctx, { app: REPO, dataDir: dataB, lines: MORE, label: 'B1' });
        const b1 = await structure(dataB);
        check('第一次啟動:結束碼 0、沒有「冷啟動」那一行(兩個頻道都從檔案載入)', run1.code === 0 && run1.coldStarts.length === 0,
            JSON.stringify({ code: run1.code, coldStarts: run1.coldStarts }));
        check('第一步的每一則都還在,多的正好是這一次送的兩則', containsAll(bLoaded, b1) && total(b1) === total(bLoaded) + 2,
            `${total(bLoaded)} 則 → ${total(b1)} 則`);
        const run2 = await terminal(ctx, { app: REPO, dataDir: dataB, lines: ONE_MORE, label: 'B2' });
        const b2 = await structure(dataB);
        check('停機、重啟之後再送一則:結束碼 0、新舊都在', run2.code === 0 && run2.coldStarts.length === 0 && containsAll(b1, b2) && total(b2) === total(b1) + 1,
            `${total(b1)} 則 → ${total(b2)} 則`);
        const rp = replayed(ctx, 'general', dataB);
        check('重放工具讀得到:replay.mjs general 的 entry 與重放的則數,都等於檔案裡 general 的則數',
            rp.code === 0 && rp.entry === b2.general?.msgs.length && rp.replayed === b2.general?.msgs.length, JSON.stringify(rp));
        check('A 與備份的摘要都沒有變', sameDigests(aDigests, digests(dataA)) && Boolean(backupDir) && sameDigests(backupDigests, digests(backupDir)));

        // ── 5. 跨版本 ──────────────────────────────────────────────────────
        if (!opts.old) {
            report.push('[5] 跨版本:略過(沒有給 --old <舊版程式的目錄>)');
        } else {
            report.push(`[5] 跨版本:舊版 ${toPosix(opts.old)}`);
            // 舊版寫 → 現行讀
            const dataC = path.join(work, 'data-C');
            const oldCreate = await terminal(ctx, { app: opts.old, dataDir: dataC, lines: SCRIPT, label: 'C' });
            const vC0 = verify(ctx, dataC);
            const c0 = await structure(dataC);
            const newReads = await terminal(ctx, { app: REPO, dataDir: dataC, lines: MORE, label: 'C-new' });
            const c1 = await structure(dataC);
            const vC1 = verify(ctx, dataC);
            check('舊版寫的檔:現行版本的 verify-cbox 標「未驗證」(沒有總和檢查)、結束碼 0',
                oldCreate.code === 0 && vC0.code === 0 && vC0.unverified === 2, vC0.summary);
            check('現行版本讀得到:結束碼 0、沒有「冷啟動」那一行、舊的每一則都在、送進去的兩則也在',
                newReads.code === 0 && newReads.coldStarts.length === 0 && containsAll(c0, c1) && total(c1) === total(c0) + 2, `${total(c0)} 則 → ${total(c1)} 則`);
            check('現行版本落盤之後補上總和檢查:verify-cbox → 2 個檔案完好', vC1.code === 0 && vC1.files === 2 && vC1.ok === 2, vC1.summary);
            // 現行寫 → 舊版讀
            const dataD = path.join(work, 'data-D');
            fs.cpSync(dataB, dataD, { recursive: true });
            const d0 = await structure(dataD);
            const oldReads = await terminal(ctx, { app: opts.old, dataDir: dataD, lines: ONE_MORE, label: 'D-old' });
            const d1 = await structure(dataD);
            check('現行版本寫的檔(有總和檢查):舊版啟動得了、結束碼 0', oldReads.code === 0, JSON.stringify({ code: oldReads.code, signal: oldReads.signal ?? null }));
            check('舊版讀得到:舊的每一則都在,送進去的那一則也在', containsAll(d0, d1) && total(d1) === total(d0) + 1, `${total(d0)} 則 → ${total(d1)} 則`);
            note(`觀察 —— 舊版重寫過的頻道,現行版本的 verify-cbox 判定「${INTEGRITY[d1.general?.integrity] ?? d1.general?.integrity}」`);
        }
    } finally {
        if (opts.keep) report.push(`演練目錄保留:${work}`);
        else fs.rmSync(work, { recursive: true, force: true });
    }

    report.push(failures === 0 ? `演練通過 ✓(${report.filter(l => l.startsWith('  PASS')).length} 項)` : `演練失敗 ✗(${failures} 項失敗)`);
    console.log(report.join('\n'));
    return failures === 0 ? 0 : 1;
}

async function main(argv) {
    let opts;
    try { opts = parseArgs(argv); }
    catch (error) { console.error(USAGE, `\n${error.message}`); return 2; }
    if (opts.help) { console.log(USAGE); return 0; }
    return drill(opts);
}

// 直接執行時才跑 CLI;Windows 的磁碟機代號不分大小寫
const norm = url => (process.platform === 'win32' ? url.toLowerCase() : url);
if (process.argv[1] && norm(import.meta.url) === norm(pathToFileURL(path.resolve(process.argv[1])).href)) {
    main(process.argv.slice(2)).then(
        code => { process.exitCode = code; },
        error => { console.error(`演練失敗:${error?.message ?? error}`); process.exitCode = 1; }
    );
}
