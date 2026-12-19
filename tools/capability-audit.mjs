// capability-audit.mjs — 能力對照(7.7;唯讀):以隔離的資料目錄開一顆核心(載入真實的插件目錄),
// 列出每支插件「宣告了但沒用、用了但沒宣告」的能力差集,以及目前的分群策略是內建規則、還是哪支插件提供的。
// 宣告只是文件 —— 核心不據此限制插件;差集是提醒,不是錯誤(結束碼一律 0,除非用法錯誤 = 2)。
// 用法:node tools/capability-audit.mjs [--data-dir <目錄>](預設用系統暫存;插件目錄沿用環境變數或預設)
import fs from 'node:fs';
import path from 'node:path';
import { createKernel } from '../src/core/Kernel.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';

const args = process.argv.slice(2);
const usage = () => { console.error('用法:node tools/capability-audit.mjs [--data-dir <暫存目錄>]'); process.exit(2); };
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--data-dir') { i++; continue; }
    if (args[i] === '--help') { console.log('capability-audit:列出每支插件宣告與實際使用的能力差集(唯讀;不影響運行)'); process.exit(0); }
    usage();
}
const dataDir = args.includes('--data-dir') ? args[args.indexOf('--data-dir') + 1]
    : path.join(process.env.TEMP ?? process.env.TMP ?? '/tmp', `up70-cap-audit-${process.pid}-${Date.now()}`);

const kernel = createKernel({ store: new MemoryTopicStore(), dataDir, logLevel: 'silent' });
try {
    await kernel.start();
    for (const p of kernel.plugins.list()) {
        if (!p.audit) { console.log(p.id + ': (對照取不到)' ); continue; }
        const { declaredButUnused, usedButUndeclared } = p.audit;
        if (declaredButUnused.length) console.log(`${p.id}: 宣告了未使用 ${declaredButUnused.join(', ')}`);
        if (usedButUndeclared.length) console.log(`${p.id}: 使用了未宣告 ${usedButUndeclared.join(', ')}`);
        if (declaredButUnused.length === 0 && usedButUndeclared.length === 0) console.log(`${p.id}: 一致`);
    }
    // 分群策略:內建規則,或某支插件經 ctx.provideStrategy 提供的(識別字 = 插件 id)
    const source = kernel.demuxer.strategySource;
    console.log(`分群策略:${source === null ? '內建規則(沒有插件提供)' : `由插件 ${source} 提供`}`);
} finally {
    await kernel.stop().catch(() => {});
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
}
