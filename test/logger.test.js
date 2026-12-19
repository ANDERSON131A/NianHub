// logger.test.js — 內核的日誌器(src/core/Logger.js)與「診斷一律經日誌器」這條路
// 2.1 日誌接軌:核心各模組不再直呼 console —— 等級、時間戳、輸出串流由日誌器統一,
// UP70_LOG_LEVEL 才管得到每一行;stdout 只留給互動介面(終端機的呈現)與隨需的傾印
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger, fallbackLogger } from '../src/core/Logger.js';
import { createKernel } from '../src/core/Kernel.js';
import { fakeStdMsg, logSink } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /;

// 收下的行(去掉結尾的換行)
function capture(options) {
    const lines = [];
    const logger = createLogger({ ...options, stream: { write: line => lines.push(line) } });
    return { logger, lines };
}

test('格式:時間戳、等級、前綴、訊息;換行壓成空格;附加的物件與錯誤收在句尾', () => {
    const { logger, lines } = capture({ level: 'debug', prefix: 'kernel' });
    logger.debug('除錯\n換行');
    logger.info('訊息', { a: 1 });
    logger.warn('警告');
    logger.error('錯誤', Object.assign(new Error('壞了'), { code: 'EIO' }));
    logger.log('log 同級');
    logger.child('gateway').info('子日誌器');

    assert.match(lines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[DEBUG\] \[kernel\] 除錯 換行\n$/, '一行一則、單行');
    assert.match(lines[1], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[INFO\] \[kernel\] 訊息 \{"a":1\}\n$/, '物件以 JSON 接在句尾');
    assert.match(lines[2], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[WARN\] \[kernel\] 警告\n$/);
    assert.match(lines[3], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[ERROR\] \[kernel\] 錯誤 \(EIO: 壞了\)\n$/, '錯誤只記代號與訊息,單行');
    assert.match(lines[4], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[INFO\] \[kernel\] log 同級\n$/, 'log 與 info 同級');
    assert.match(lines[5], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[INFO\] \[kernel:gateway\] 子日誌器\n$/, 'child 的前綴接在後面');
    assert.equal(createLogger({ level: 'silent' }).child('x').error('不寫'), false, '被濾掉的行回傳 false');
});

test('等級過濾:低於設定的不寫;silent 連 error 都不寫;log(msg, level) 的等級照第二個引數', () => {
    const warnOnly = capture({ level: 'warn' });
    assert.equal(warnOnly.logger.debug('d'), false);
    assert.equal(warnOnly.logger.info('i'), false);
    assert.equal(warnOnly.logger.warn('w'), true);
    assert.equal(warnOnly.logger.error('e'), true);
    assert.equal(warnOnly.logger.log('當 warn', 'warn'), true);
    assert.deepEqual(warnOnly.lines.map(l => /\[(\w+)\]/.exec(l)[1]), ['WARN', 'ERROR', 'WARN']);

    const silent = capture({ level: 'silent' });
    silent.logger.error('e');
    assert.deepEqual(silent.lines, []);

    // 不認得的等級當 info,不會因為拼錯就整個靜音
    assert.equal(createLogger({ level: 'nope' }).level, 'info');
    assert.equal(capture({ level: 'nope' }).logger.log('x', 'nope'), true);
});

test('等級的來源:選項 > UP70_LOG_LEVEL > info', () => {
    const saved = process.env.UP70_LOG_LEVEL;
    try {
        process.env.UP70_LOG_LEVEL = 'warn';
        assert.equal(createLogger({}).level, 'warn');
        assert.equal(createLogger({ level: 'debug' }).level, 'debug', '明確的選項優先');
        delete process.env.UP70_LOG_LEVEL;
        assert.equal(createLogger({}).level, 'info');
    } finally {
        if (saved === undefined) delete process.env.UP70_LOG_LEVEL;
        else process.env.UP70_LOG_LEVEL = saved;
    }
});

test('child 共用根日誌器的等級與串流;setLevel 於執行期調整,全部跟著變', () => {
    const { logger, lines } = capture({ level: 'info', prefix: 'kernel' });
    const gateway = logger.child('gateway');
    assert.equal(gateway.debug('看不見'), false);
    logger.setLevel('debug');
    assert.equal(gateway.debug('看得見了'), true);
    logger.setLevel('silent');
    assert.equal(gateway.error('又看不見'), false);
    assert.equal(lines.length, 1);
});

test('onWrite:每寫出一行先通知等級與整行文字;被濾掉的行不通知;log 以 info 回報', () => {
    const seen = [];
    const { logger, lines } = capture({ level: 'info', onWrite: (level, line) => seen.push([level, line]) });
    logger.debug('不到 info');
    logger.info('一行');
    logger.log('當 log', 'log');
    logger.warn('警告');
    assert.deepEqual(seen.map(([level]) => level), ['info', 'info', 'warn']);
    assert.deepEqual(seen.map(([, line]) => line), lines, '通知拿到的就是寫到串流的那一行');
});

test('fallbackLogger:單獨建構的模組用的預設日誌器 —— 同一個前綴共用一個實例,全部共用同一個等級', () => {
    const root = fallbackLogger();
    assert.equal(fallbackLogger('gateway'), fallbackLogger('gateway'));
    const lines = [];
    root.setLevel('debug');
    const savedWrite = process.stderr.write;
    process.stderr.write = line => { lines.push(String(line)); return true; };
    try {
        assert.equal(fallbackLogger('cbox').child('x').debug('細節'), true, '預設輸出到 stderr');
        root.setLevel('silent');
        assert.equal(fallbackLogger('zzz').error('靜音'), false, '換一個前綴也一樣靜音:等級是共用的');
    } finally {
        process.stderr.write = savedWrite;
        root.setLevel('info');
    }
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\[DEBUG\] \[cbox:x\] 細節\n$/);
});

// ── 核心不直呼 console(結構守衛)────────────────────────────
// 允許直呼 console 的只剩三處,都是「給人看的輸出」而不是診斷:
//   MockCliCatch        終端機的呈現(對話、指令的回應、開場說明)—— 只准 console.log(stdout)
//   MessageCatch.logStatistics   接入層的開場白
//   ContextBoxFile.dumpBoxes     隨需呼叫的傾印表
// 其餘任何 console.* 都是走回頭路:診斷一律經日誌器
const CONSOLE_ALLOWED = new Map([
    ['src/core/MessageCatch.js', ['async logStatistics()']],
    ['src/core/box/ContextBoxFile.js', ['static async dumpBoxes(']]
]);
const CONSOLE_OUTPUT_ONLY = new Set(['src/adapters/mock-cli/MockCliCatch.js']);

function sourceFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? sourceFiles(full) : (entry.name.endsWith('.js') ? [full] : []);
    });
}

test('核心不直呼 console:診斷一律經日誌器;stdout 只留給互動介面的呈現與隨需的傾印', () => {
    const stray = [];
    const files = [path.join(ROOT, 'index.js'), ...sourceFiles(path.join(ROOT, 'src'))];
    assert.ok(files.length > 30, `掃到核心的檔案(${files.length})`);
    for (const file of files) {
        const rel = path.relative(ROOT, file).split(path.sep).join('/');
        const text = fs.readFileSync(file, 'utf8');
        const lineAt = at => text.slice(text.lastIndexOf('\n', at) + 1, text.indexOf('\n', at));
        // 允許的方法本體:從簽名到「縮排四格的結尾大括號」
        const allowed = (CONSOLE_ALLOWED.get(rel) ?? []).map(signature => {
            const from = text.indexOf(signature);
            assert.ok(from >= 0, `${rel} 找不到允許直呼 console 的方法:${signature}`);
            return [from, text.indexOf('\n    }', from)];
        });
        for (const m of text.matchAll(/\bconsole\s*\.\s*\w+/g)) {
            if (lineAt(m.index).trim().startsWith('//')) continue;     // 註解裡的提到不算
            const inside = allowed.some(([from, to]) => m.index >= from && m.index < to);
            if (CONSOLE_OUTPUT_ONLY.has(rel)) {
                assert.equal(m[0], 'console.log', `${rel}:給人看的輸出只走 stdout(console.log);診斷請經日誌器 —— ${m[0]}`);
            } else if (!inside) {
                stray.push(`${rel}: ${m[0]}`);
            }
        }
    }
    assert.deepEqual(stray, [], '核心模組直呼 console(應該用日誌器:由組裝端注入,或 fallbackLogger)');
});

// ── 一顆內核的日誌 ────────────────────────────────────────────

test('內核:預設等級不寫逐則追蹤;debug 才寫,每一行帶時間戳、等級與模組前綴', async () => {
    const run = async sink => {
        const dataDir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'logger-'));
        const kernel = createKernel({ dataDir, pluginsDirs: [], logger: sink.logger });
        try {
            await kernel.start();
            await kernel.gateway.forward(fakeStdMsg({ content: '一句話', channel: 'lg', who: 'u-1' }));
            await kernel.gateway.whenIdle();
        } finally { await kernel.stop(); }
    };

    const defaultLevel = logSink({ level: 'info' });
    await run(defaultLevel);
    assert.equal(defaultLevel.lines.some(l => l.includes('收到訊息')), false, '預設等級(info)不印逐則追蹤');

    const verbose = logSink({ level: 'debug' });
    await run(verbose);
    const trace = verbose.lines.filter(l => l.includes('收到訊息 | 頻道: lg'));
    assert.equal(trace.length, 1, `一則訊息一行;實際:${verbose.lines.join(' / ')}`);
    assert.match(trace[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[DEBUG\] \[kernel:gateway\] 收到訊息 \| 頻道: lg$/, '只有頻道 id');
    for (const line of verbose.lines) {
        assert.match(line, STAMP, `每一行都帶時間戳與等級:${line}`);
        assert.match(line, /\[(DEBUG|INFO|WARN|ERROR)\] \[kernel[^\]]*\] /, line);
    }
    // 沒有插件的內核從啟動到關機只有 debug:預設等級下一行都不寫
    assert.deepEqual(defaultLevel.lines, [], '預設等級下,逐則追蹤以外的核心日誌一行都沒有');
});

test('插件的日誌經內核的日誌器:ctx.log 的等級照字面(debug / warn / error),預設是 info', async () => {
    const dataDir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'logger-'));
    const plugDir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'logger-plug-'));
    fs.writeFileSync(path.join(plugDir, 'chatty.mjs'), `
export default {
    id: 'chatty', ancp: '1.0',
    async setup(ctx) {
        ctx.log('預設'); ctx.log('追蹤', 'debug'); ctx.log('警告', 'warn'); ctx.log('錯誤', 'error');
    }
};
`);
    const quiet = logSink({ level: 'info' });
    const kernel = createKernel({ dataDir, pluginsDirs: [plugDir], logger: quiet.logger });
    try { await kernel.start(); } finally { await kernel.stop(); }

    const levelsOf = word => quiet.lines
        .filter(l => l.includes(`[chatty] ${word}`))
        .map(l => /\[(DEBUG|INFO|WARN|ERROR)\]/.exec(l)[1]);
    assert.deepEqual(levelsOf('預設'), ['INFO']);
    assert.deepEqual(levelsOf('追蹤'), [], 'debug 在預設等級不寫出');
    assert.deepEqual(levelsOf('警告'), ['WARN']);
    assert.deepEqual(levelsOf('錯誤'), ['ERROR']);
});
