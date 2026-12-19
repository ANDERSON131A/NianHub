//verify-cbox.mjs — 容器檔驗證:逐一檢查資料目錄裡的 *.cbox(唯讀)—— 檔尾總和檢查對不對、結構讀不讀得到
// 做的就是內核啟動時載入的那一套(ContextBoxFile.loadTopics):這裡驗得過的,內核就載得進來。
// 輸出只有檔名、狀態與說明(型別、位址、計數)—— 不印訊息內容。
//
// 用法:
//   node tools/verify-cbox.mjs [資料目錄]      預設同內核的資料目錄(UP70_DATA_DIR,其次 tempjson)
//
// 狀態:完好(總和檢查對得上、結構完整)、未驗證(還沒有總和檢查的舊檔 —— 結構讀得到就照常載入,
//       下一次落盤會補上)、有損壞(內核載入時會保留原檔)、讀不到。
// 結束碼:0 全部完好或未驗證(資料目錄不存在、裡面沒有檔案也算);1 有檔案驗不過;2 用法錯誤

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import { resolveDataDir } from '../src/core/dataDir.js';
import { createLogger } from '../src/core/Logger.js';

// 載入時核心的日誌靜音:這支工具的輸出只有它自己的報表(說明已經在 damage 裡)
const QUIET = createLogger({ level: 'silent' });

const USAGE = `容器檔驗證:逐一檢查資料目錄裡的 *.cbox(唯讀)—— 檔尾總和檢查對不對、結構讀不讀得到

用法:
  node tools/verify-cbox.mjs [資料目錄]      預設同內核的資料目錄(UP70_DATA_DIR,其次 tempjson)

狀態:完好(總和檢查對得上、結構完整)、未驗證(還沒有總和檢查的舊檔,下一次落盤會補上)、
      有損壞(內核載入時會保留原檔)、讀不到。輸出只有檔名、狀態與說明,不含訊息內容。
結束碼:0 全部完好或未驗證;1 有檔案驗不過;2 用法錯誤`;

const MARK = { ok: '✓', unverified: '·', damaged: '✗', unreadable: '✗' };
const LABEL = { ok: '完好', unverified: '未驗證', damaged: '有損壞', unreadable: '讀不到' };

class UsageError extends Error {}

// 驗一個檔。回傳 { name, state, note }
export async function verifyFile(file) {
    const name = path.basename(file);
    if (!fs.existsSync(file)) return { name, state: 'unreadable', note: '檔案不在' };
    const channelId = name.replace(/\.cbox$/i, '');
    try {
        const { integrity, damage, topics } = await ContextBoxFile.loadTopics(channelId, { dataDir: path.dirname(file), logger: QUIET });
        if (damage) return { name, state: 'damaged', note: `${damage.issues.join(';')};載入 ${damage.topicsLoaded} 個話題` };
        if (integrity !== 'ok') return { name, state: 'unverified', note: '沒有總和檢查的舊檔,下一次落盤會補上' };
        return { name, state: 'ok', note: `${topics.length} 個話題` };
    } catch (error) {
        return { name, state: 'unreadable', note: error?.code ?? error?.name ?? '未知錯誤' };
    }
}

// 驗一個目錄裡的全部 *.cbox(檔名排序)。回傳 { dir, missing, files, counts, failed }
export async function verifyDir(dir) {
    let names;
    try {
        names = fs.readdirSync(dir).filter(name => name.toLowerCase().endsWith('.cbox')).sort();
    } catch (error) {
        if (error.code === 'ENOENT') return { dir, missing: true, files: [], counts: {}, failed: 0 };
        throw error;
    }
    const files = [];
    for (const name of names) files.push(await verifyFile(path.join(dir, name)));
    const counts = { ok: 0, unverified: 0, damaged: 0, unreadable: 0 };
    for (const entry of files) counts[entry.state]++;
    return { dir, missing: false, files, counts, failed: counts.damaged + counts.unreadable };
}

// 報表的文字(只有檔名、狀態與說明)
export function renderReport(result) {
    if (result.missing) return [`  · 資料目錄不存在,沒有容器檔可驗:${result.dir}`];
    if (result.files.length === 0) return ['  · 資料目錄裡沒有 *.cbox'];
    // 有損壞的說明本身帶括號,所以用破折號接下去,不再包一層
    const lines = result.files.map(({ name, state, note }) => state === 'damaged'
        ? `  ${MARK[state]} ${name}: ${LABEL[state]} —— ${note}`
        : `  ${MARK[state]} ${name}: ${LABEL[state]}(${note})`);
    const c = result.counts;
    lines.push(`  小結:${result.files.length} 個檔案 —— 完好 ${c.ok}、未驗證 ${c.unverified}、有損壞 ${c.damaged}、讀不到 ${c.unreadable}`);
    return lines;
}

function parseArgs(argv) {
    let dir = null;
    for (const arg of argv) {
        if (arg === '-h' || arg === '--help') return { help: true };
        if (arg.startsWith('-')) throw new UsageError(`無法辨識的選項:${arg}`);
        if (dir !== null) throw new UsageError('只能指定一個資料目錄');
        dir = arg;
    }
    return { help: false, dir: dir ?? resolveDataDir() };
}

async function main(argv) {
    let opts;
    try { opts = parseArgs(argv); }
    catch (error) { console.error(USAGE, `\n${error.message}`); return 2; }
    if (opts.help) { console.log(USAGE); return 0; }

    // 報表全部走 stdout:成敗以結束碼表示,行序在重導向之後不變
    const result = await verifyDir(opts.dir);
    for (const line of renderReport(result)) console.log(line);
    return result.failed > 0 ? 1 : 0;
}

// 直接執行時才跑 CLI(被測試匯入時不動作);Windows 的磁碟機代號不分大小寫
const norm = url => (process.platform === 'win32' ? url.toLowerCase() : url);
if (process.argv[1] && norm(import.meta.url) === norm(pathToFileURL(path.resolve(process.argv[1])).href)) {
    main(process.argv.slice(2)).then(
        code => { process.exitCode = code; },
        error => { console.error(`容器檔驗證失敗:${error?.message ?? error}`); process.exitCode = 1; }
    );
}
