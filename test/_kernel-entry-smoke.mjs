// _kernel-entry-smoke.mjs — 套件入口的冒煙:以入口的檔案路徑匯入,核對匯出的成員與原始碼的入口相同,
// 再以記憶體儲存層跑一顆核心(建核心 → 送一則 → 讀話題 → 關機)。
// build.sh 以打包後的 dist/kernel/index.js 當入口,驗「打包形式的入口與原始碼相同、而且能用」;
// 單元套件掃到本檔時(沒帶參數)不啟動任何東西。
//   node test/_kernel-entry-smoke.mjs <入口檔>   → 印 KERNEL_ENTRY_OK,或 KERNEL_ENTRY_FAIL <原因>(結束碼 1)
// 隔離:資料目錄在暫存(這裡其實用的是記憶體儲存層,連磁碟都不碰);不載插件、不讀 .env

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as source from '../src/public.js';

const fail = reason => {
    console.log(`KERNEL_ENTRY_FAIL ${reason}`);
    process.exit(1);
};

export async function kernelEntrySmoke(entryFile) {
    const entry = await import(pathToFileURL(path.resolve(entryFile)).href);
    const names = Object.keys(entry).sort();
    const expected = Object.keys(source).sort();
    const missing = expected.filter(name => !names.includes(name));
    const extra = names.filter(name => !expected.includes(name));
    if (missing.length > 0 || extra.length > 0) {
        return fail(`匯出與原始碼的入口不同(少了:${missing.join(', ') || '無'};多了:${extra.join(', ') || '無'})`);
    }
    for (const name of names) if (entry[name] === undefined) return fail(`匯出 ${name} 沒有值`);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-kernel-entry-'));
    try {
        const kernel = entry.createKernel({ dataDir: dir, store: new entry.MemoryTopicStore(), logLevel: 'silent', pluginsDirs: [] });
        await kernel.start();
        await kernel.gateway.forward(new entry.StandardMessage({
            id: 'm1', platform: 'smoke', author: { id: 'u1' }, channel: { id: 'general' }, content: '想架一台伺服器'
        }));
        const topics = kernel.demuxer.listTopics('general');
        const before = { topics: topics.length, msgs: topics[0]?.msgCount ?? 0 };
        await kernel.stop('done');
        if (before.topics !== 1 || before.msgs !== 1) return fail(`送一則之後的話題與則數不對(${before.topics}/${before.msgs})`);
        if (kernel.status().phase !== 'stopped') return fail('關機之後的相位不是 stopped');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    return true;
}

if (process.argv[1] && process.argv.length > 2
    && pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase()) {
    try {
        if (await kernelEntrySmoke(process.argv[2]) === true) console.log('KERNEL_ENTRY_OK');
    } catch (error) {
        fail(`入口載入或執行時拋錯(${error?.code ?? error?.name ?? 'Error'})`);
    }
}
