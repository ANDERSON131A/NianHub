// shutdown.test.js — 關機的保證
// K-a:kernel.stop() 的第一步是關機預告(ctx.onStopping)—— 慢端點收到就收手,關機不必等它的期限
// K-b:插件在 teardown / onTeardown 裡寫回的 entry,關機結束時已經落盤 ——
// 不必等防抖計時器,也不會被行程結束截斷
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createKernel } from '../src/core/Kernel.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { PluginContext } from '../src/core/plugins/PluginContext.js';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import { fakeStdMsg, waitFor } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

const TS = 1700000000000;
const dirs = prefix => ({
    data: fs.mkdtempSync(path.join(TEST_DATA_DIR, `${prefix}-data-`)),
    plug: fs.mkdtempSync(path.join(TEST_DATA_DIR, `${prefix}-plug-`))
});
// 只載測試自己的插件目錄(不帶第一方目錄);防抖 60 秒 —— 少了「卸載插件之後再落盤一次」,
// 收尾時寫回的 entry 只會停在記憶體裡
const kernelWith = (data, plug, extra = {}) => createKernel({ dataDir: data, pluginsDirs: [plug], logLevel: 'silent', persistDelayMs: 60000, ...extra });
const idsOnDisk = async (channelId, dataDir) => {
    const rec = await ContextBoxFile.loadTopics(channelId, { dataDir });
    assert.equal(rec.damage, null, '寫出的容器檔是完好的');
    return rec.topics.flatMap(t => t.msgs.map(m => m.id));
};

// ── K-a 的測試夾具:把事情發生的先後寫進一個記事檔 ──
const lines = file => fs.readFileSync(file, 'utf8').trim().split('\n');
const has = (file, text) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text);
// 記事的插件原始碼:log(line) 寫一行;hooks 是 setup 的內容
const loggingPlugin = (logFile, id, hooks) => `
import fs from 'node:fs';
const log = line => fs.appendFileSync(${JSON.stringify(logFile)}, line + '\\n');
export default { id: ${JSON.stringify(id)}, ancp: '1.0', setup(ctx) { ${hooks} } };
`;

test('K-b:插件在 teardown 裡寫回的 entry —— 關機結束時已經在磁碟上(防抖再長也不必等)', async () => {
    const { data, plug } = dirs('kb');
    fs.writeFileSync(path.join(plug, 'late-writer.mjs'), `
export default {
    id: 'late-writer', ancp: '1.0',
    setup() {},
    async teardown(ctx) {
        await ctx.ingest('room', { id: 'late-1', authorId: 'night-shift', content: '收尾時寫回的一則', timestamp: ${TS} });
    }
};
`);
    const kernel = kernelWith(data, plug);
    await kernel.start();
    assert.deepEqual(kernel.plugins.list().map(p => p.id), ['late-writer'], '測試的插件確實載入了');
    await kernel.stop();

    assert.deepEqual(await idsOnDisk('room', data), ['late-1']);
    assert.equal(kernel.demuxer.channels.get('room').persistTimer, null, '防抖計時器不留在背景');
});

test('K-b:onTeardown 的回呼裡寫回的 entry 同樣落盤;關機前的一般訊息也都在', async () => {
    const { data, plug } = dirs('kb-hook');
    fs.writeFileSync(path.join(plug, 'hook-writer.mjs'), `
export default {
    id: 'hook-writer', ancp: '1.0',
    setup(ctx) {
        ctx.onTeardown(() => ctx.ingest('room', { id: 'hook-1', authorId: 'night-shift', content: '回呼裡寫回的一則', timestamp: ${TS} + 2000 }));
    }
};
`);
    const kernel = kernelWith(data, plug);
    await kernel.start();
    await kernel.demuxer.route('room', { id: 'live-1', authorId: 'amy', content: '關機前的一句話', timestamp: TS + 1000 });
    await kernel.stop();

    assert.deepEqual(await idsOnDisk('room', data), ['live-1', 'hook-1']);
});

// ── K-a:關機預告 ──

test('K-a:關機預告是 stop() 的第一步 —— 帶著停止的原因,在停接輸入、排空與卸載之前;重複的 stop 只通知一次', async () => {
    const { data, plug } = dirs('ka-order');
    const logFile = path.join(plug, 'events.log');
    fs.writeFileSync(path.join(plug, 'watcher.mjs'), `
import fs from 'node:fs';
const log = line => fs.appendFileSync(${JSON.stringify(logFile)}, line + '\\n');
export default {
    id: 'watcher', ancp: '1.0',
    setup(ctx) {
        ctx.registerEndpoint({ id: 'main', async deliver() { log('deliver'); } });
        // 回呼是非同步的:核心必須等它做完,才往下停接輸入
        ctx.onStopping(async reason => { await new Promise(resolve => setTimeout(resolve, 20)); log('stopping:' + reason); });
        ctx.onTeardown(() => log('hook-teardown'));
    },
    async teardown() { log('module-teardown'); }
};
`);
    const kernel = kernelWith(data, plug, { store: new MemoryTopicStore() });
    kernel.attachAdapter({
        on() {}, off() {}, removeListener() {},
        close() { fs.appendFileSync(logFile, 'adapter-closed\n'); }
    });
    await kernel.start();
    await kernel.gateway.forward(fakeStdMsg({ content: '關機前的一句話', channel: 'room' }));
    await waitFor(() => has(logFile, 'deliver'));

    await Promise.all([kernel.stop('first-reason'), kernel.stop('second-call')]);

    assert.deepEqual(lines(logFile), [
        'deliver',
        'stopping:first-reason',       // 最先:還沒停接輸入
        'module-teardown',
        'hook-teardown',
        'adapter-closed'               // 最後才關閉接入層(排空期間仍收得到回報)
    ], '預告先於停接輸入、排空與卸載;只通知一次,帶著第一次呼叫的原因');
});

test('K-a:慢端點收到預告就收手 —— 關機不必等它的期限;預告在排空之前', async () => {
    const { data, plug } = dirs('ka-slow');
    const logFile = path.join(plug, 'events.log');
    fs.writeFileSync(path.join(plug, 'slow.mjs'), loggingPlugin(logFile, 'slow', `
        let release = () => {};
        const gate = new Promise(resolve => { release = resolve; });
        const fallback = new Promise(resolve => setTimeout(resolve, 3000).unref());   // 預告沒來:3 秒後自己放開,讓測試轉紅而不是卡死
        ctx.registerEndpoint({ id: 'main', async deliver() { log('started'); await Promise.race([gate, fallback]); log('finished'); } });
        ctx.onStopping(async () => { await new Promise(resolve => setTimeout(resolve, 30)); log('stopping'); release(); });
    `));
    const kernel = kernelWith(data, plug, { store: new MemoryTopicStore() });
    await kernel.start();
    await kernel.gateway.forward(fakeStdMsg({ content: '需要想很久的問題', channel: 'room' }));
    await waitFor(() => has(logFile, 'started'), 8000, 5);

    const startedAt = Date.now();
    await kernel.stop('SIGINT');
    const elapsed = Date.now() - startedAt;

    assert.deepEqual(lines(logFile), ['started', 'stopping', 'finished'], '預告先到,端點才收手');
    assert.ok(elapsed < 1500, `關機沒有等端點自己放開(實測 ${elapsed} 毫秒)`);
});

test('K-a:單一回呼失敗不影響其餘回呼、其他插件與關機 —— 插件依載入順序、回呼依登記順序;失敗記一行帶插件 id 的日誌', async () => {
    const { data, plug } = dirs('ka-isolate');
    const logFile = path.join(plug, 'events.log');
    fs.writeFileSync(path.join(plug, 'a-boom.mjs'), loggingPlugin(logFile, 'a-boom', `
        ctx.onStopping(() => log('a:1'));
        ctx.onStopping(async () => { log('a:2'); throw new Error('預告失敗的範例'); });
        ctx.onStopping(() => log('a:3'));
    `));
    fs.writeFileSync(path.join(plug, 'b-calm.mjs'), loggingPlugin(logFile, 'b-calm', `ctx.onStopping(() => log('b:1'));`));
    const logs = [];
    const kernel = kernelWith(data, plug, {
        store: new MemoryTopicStore(),
        logLevel: 'error',
        logStream: { write: line => logs.push(String(line)) }
    });
    await kernel.start();
    assert.deepEqual(kernel.plugins.list().map(p => p.id), ['a-boom', 'b-calm'], '載入順序 = 檔名順序');
    await kernel.stop();

    assert.deepEqual(lines(logFile), ['a:1', 'a:2', 'a:3', 'b:1'], '失敗的回呼之後照樣往下,其他插件照樣收到');
    assert.deepEqual(kernel.plugins.list(), [], '關機走完:插件都卸載了');
    const failures = logs.filter(line => line.includes('關機預告執行失敗'));
    assert.equal(failures.length, 1, '失敗只記一行');
    assert.ok(failures[0].includes('[a-boom]'), '日誌帶著插件 id');
    assert.equal(logs.some(line => line.includes('[b-calm]')), false, '沒失敗的插件不留錯誤日誌');
});

test('K-a:onStopping 只收函式;熱重載不通知(卸載的收尾靠 teardown),關機時通知的是當時的實例', async () => {
    const bare = () => new PluginContext({ pluginId: 'x', log() {} });
    assert.throws(() => bare().onStopping(), /onStopping/);
    assert.throws(() => bare().onStopping('不是函式'), /onStopping/);

    const { data, plug } = dirs('ka-reload');
    const logFile = path.join(plug, 'events.log');
    fs.writeFileSync(path.join(plug, 'cycle.mjs'), `
import fs from 'node:fs';
const log = line => fs.appendFileSync(${JSON.stringify(logFile)}, line + '\\n');
export default {
    id: 'cycle', ancp: '1.0',
    setup(ctx) {
        const n = globalThis.__kaInstances = (globalThis.__kaInstances ?? 0) + 1;
        ctx.onStopping(() => log('stopping:' + n));
    },
    async teardown() { log('teardown:' + globalThis.__kaInstances); }
};
`);
    const kernel = kernelWith(data, plug, { store: new MemoryTopicStore() });
    await kernel.start();
    await kernel.plugins.reload();
    assert.deepEqual(lines(logFile), ['teardown:1'], '熱重載只做卸載的收尾,不通知收手');

    await kernel.stop();
    assert.deepEqual(lines(logFile), ['teardown:1', 'stopping:2', 'teardown:2'],
        '舊實例登記的回呼隨舊的 ctx 消失;關機時通知的是新實例');
    delete globalThis.__kaInstances;
});
