// lifecycle-guard.test.js — 生命週期的保險絲:start() 的回滾與重試、stop() 的總期限與逐步容錯、
// 收尾回呼各自的 1 秒上限、flushAll(timeoutMs) 的逐頻道期限、未知選項的一行警告、guards.lastStop
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createKernel, ServiceRegistry } from '../src/core/Kernel.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { Up70Error } from '../src/core/errors.js';
import { raceDeadline, startDeadline, CALLBACK_CAP_MS } from '../src/core/deadline.js';
import { fakeStdMsg, waitFor } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

const TS = 1700000000000;
const dirs = prefix => ({
    data: fs.mkdtempSync(path.join(TEST_DATA_DIR, `${prefix}-data-`)),
    plug: fs.mkdtempSync(path.join(TEST_DATA_DIR, `${prefix}-plug-`))
});
const cleanup = (...list) => { for (const dir of list) fs.rmSync(dir, { recursive: true, force: true }); };
const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);
const has = (file, text) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text);
// 記事的插件原始碼:log(line) 寫一行;hooks 是 setup 的內容
const loggingPlugin = (logFile, id, hooks = '', extra = '') => `
import fs from 'node:fs';
const log = line => fs.appendFileSync(${JSON.stringify(logFile)}, line + '\\n');
export default { id: ${JSON.stringify(id)}, ancp: '1.0', setup(ctx) { ${hooks} }${extra} };
`;
const pluginKernel = (data, plug, extra = {}) => createKernel({
    dataDir: data, pluginsDirs: [plug], logLevel: 'silent', persistDelayMs: 60000, ...extra
});

// ── errors.js / deadline.js 的小工具 ────────────────────────────────

test('Up70Error:code、只有名稱與計數的訊息、唯讀的 details;raceDeadline 與 startDeadline 的邊界', async () => {
    const error = new Up70Error('ERR_UP70_STOP_TIMEOUT', '收尾步驟逾時:flush', { step: 'flush', timeoutMs: 10 });
    assert.equal(error instanceof Error, true);
    assert.equal(error.name, 'Up70Error');
    assert.equal(error.code, 'ERR_UP70_STOP_TIMEOUT');
    assert.deepEqual({ ...error.details }, { step: 'flush', timeoutMs: 10 });
    assert.equal(Object.isFrozen(error.details), true, 'details 唯讀');

    assert.equal(CALLBACK_CAP_MS, 1000);
    assert.equal(await raceDeadline(() => 42, 100, () => new Error('不該逾時')), 42);
    assert.equal(await raceDeadline(Promise.resolve('v'), Infinity, () => new Error('不該逾時')), 'v');
    const timed = await raceDeadline(new Promise(() => {}), 30, () => new Up70Error('ERR_UP70_STOP_TIMEOUT', '逾時')).catch(e => e);
    assert.equal(timed.code, 'ERR_UP70_STOP_TIMEOUT');
    const started = Date.now();
    const rejected = await raceDeadline(() => { throw new Error('原始錯誤'); }, 10_000, () => new Error('不該逾時')).catch(e => e);
    assert.equal(rejected.message, '原始錯誤', 'work 自己的錯誤原樣傳出');
    assert.ok(Date.now() - started < 1000, 'work 失敗時不等到期限');

    assert.equal(startDeadline(0).remaining(), Infinity, '0 = 不限時');
    assert.equal(startDeadline(50).remaining() <= 50, true);
    assert.equal(startDeadline(50).bounded, true);
    assert.equal(startDeadline(5).remaining() >= 0, true);
});

test('ServiceRegistry.disposeAll(…, { capMs }):卡住的 dispose 不擋其他服務;回傳逾時的服務數', async () => {
    const reg = new ServiceRegistry();
    const trace = [];
    reg.register('slow', {}, { dispose: () => new Promise(() => {}) });
    reg.register('quick', {}, { dispose: () => trace.push('quick') });
    const began = Date.now();
    const timedOut = await reg.disposeAll(null, { capMs: 60 });
    assert.equal(timedOut, 1);
    assert.deepEqual(trace, ['quick'], '後面的服務照常釋放(逆序:quick 先)');
    assert.ok(Date.now() - began < 1000);
});

// ── start() ─────────────────────────────────────────────────────────

test('start():並行的呼叫共用同一個進行中的啟動 —— 插件 setup 只跑一次', async () => {
    const { data, plug } = dirs('lg-once');
    const logFile = path.join(plug, 'events.log');
    fs.writeFileSync(path.join(plug, 'once.mjs'), loggingPlugin(logFile, 'once', `log('setup');`));
    try {
        const kernel = pluginKernel(data, plug, { store: new MemoryTopicStore() });
        const [a, b] = await Promise.all([kernel.start(), kernel.start()]);
        assert.deepEqual(lines(logFile), ['setup'], 'setup 只跑一次');
        assert.deepEqual(a.plugins.map(p => p.id), ['once']);
        assert.deepEqual(b.plugins.map(p => p.id), ['once']);
        assert.equal(kernel.status().phase, 'running');
        await kernel.stop('done');
    } finally { cleanup(data, plug); }
});

test('start():服務啟動失敗 → 已啟動的逆序釋放、階段回到 created、可重試;以原始錯誤拒絕', async () => {
    const { data, plug } = dirs('lg-rollback');
    const logFile = path.join(plug, 'events.log');
    fs.writeFileSync(path.join(plug, 'late.mjs'), loggingPlugin(logFile, 'late', `log('setup');`));
    let attempts = 0;
    let kernel;
    try {
        kernel = pluginKernel(data, plug, {
            store: new MemoryTopicStore(),
            services: {
                a: { instance: {}, start: () => { attempts += 1; }, dispose: () => { attempts += 100; } },
                b: { instance: {}, start: () => { throw new Error('第二個服務失敗的範例'); }, dispose: () => { attempts += 200; } }
            }
        });
        const error = await kernel.start().catch(e => e);
        assert.equal(error.message, '第二個服務失敗的範例', '以原始錯誤拒絕');
        assert.equal(attempts, 1 + 100, 'a 已啟動 → 回滾時釋放;沒啟動的 b 不釋放');
        assert.equal(kernel.status().phase, 'created', '回滾之後回到 created');
        assert.deepEqual(lines(logFile), [], '啟動失敗:插件還沒載入');
        assert.equal(kernel.plugins.list().length, 0);
        // 修好之後重試:同一個核心可以再啟動
        kernel.services.register('b', {}, { replace: true });
        const loaded = await kernel.start();
        assert.deepEqual(loaded.plugins.map(p => p.id), ['late']);
        assert.equal(kernel.status().phase, 'running');
        assert.deepEqual(lines(logFile), ['setup']);
        await kernel.stop('done');
        assert.equal(kernel.status().phase, 'stopped');
    } finally { cleanup(data, plug); }
});

test('start():正在關機時呼叫 → 以 ERR_UP70_STATE 拒絕;stop() 仍以自己的原因拒絕', async () => {
    const { data, plug } = dirs('lg-state');
    const logFile = path.join(plug, 'events.log');
    fs.writeFileSync(path.join(plug, 'hang.mjs'), loggingPlugin(logFile, 'hang', `
        ctx.onStopping(() => new Promise(() => {}));
    `));
    try {
        const kernel = pluginKernel(data, plug, { store: new MemoryTopicStore() });
        await kernel.start();
        const stopping = kernel.stop('SIGINT', { timeoutMs: 200 }).catch(e => e);
        const error = await kernel.start().catch(e => e);
        assert.equal(error.code, 'ERR_UP70_STATE');
        assert.equal(error instanceof Up70Error, true);
        const stopError = await stopping;
        assert.equal(stopError.code, 'ERR_UP70_STOP_TIMEOUT');
        assert.equal(kernel.status().phase, 'stopping');
        assert.deepEqual(kernel.status().guards.lastStop.timedOutSteps, ['notifyStopping']);
    } finally { cleanup(data, plug); }
});

// ── stop():期限、收尾回呼的上限、逐步容錯 ─────────────────────────

test('stop():乾淨關機 → stopped;guards.lastStop 記下原因、乾淨、沒有逾時步驟與耗時', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'lg-clean-'));
    try {
        const kernel = createKernel({ dataDir: dir, pluginsDirs: [], store: new MemoryTopicStore(), logLevel: 'silent' });
        assert.equal(kernel.status().guards.lastStop, null, '還沒關過機是 null');
        await kernel.start();
        await kernel.gateway.forward(fakeStdMsg({ content: '一句話', channel: 'room' }));
        await kernel.stop('done');
        const s = kernel.status();
        assert.equal(s.phase, 'stopped');
        assert.deepEqual({ ...s.guards.lastStop, durationMs: typeof s.guards.lastStop.durationMs }, { reason: 'done', clean: true, timedOutSteps: [], durationMs: 'number' });
        // 摘要給的是副本:改它不影響下一次的摘要
        s.guards.lastStop.timedOutSteps.push('tampered');
        assert.deepEqual(kernel.status().guards.lastStop.timedOutSteps, []);
    } finally { cleanup(dir); }
});

test('stop():關機預告的單一回呼卡住 → 1 秒上限、下一個回呼照跑、其餘收尾照做;以 ERR_UP70_STOP_TIMEOUT 拒絕', async () => {
    const { data, plug } = dirs('lg-stopping-cap');
    const logFile = path.join(plug, 'events.log');
    fs.writeFileSync(path.join(plug, 'a-hang.mjs'), loggingPlugin(logFile, 'a-hang', `
        ctx.onStopping(() => new Promise(() => {}));
        ctx.onStopping(() => log('a:after-hang'));
    `));
    fs.writeFileSync(path.join(plug, 'b-calm.mjs'), loggingPlugin(logFile, 'b-calm', `
        ctx.onStopping(() => log('b:stopping'));
    `, `, async teardown() { log('b:teardown'); }`));
    try {
        const kernel = pluginKernel(data, plug, {
            store: new MemoryTopicStore(),
            services: { probe: { instance: {}, dispose: () => { fs.appendFileSync(logFile, 'service-disposed\n'); } } }
        });
        await kernel.start();
        const began = Date.now();
        const error = await kernel.stop('SIGINT').catch(e => e);
        const elapsed = Date.now() - began;
        assert.equal(error.code, 'ERR_UP70_STOP_TIMEOUT');
        assert.ok(elapsed >= 900 && elapsed < 5000, `等的是 1 秒上限(實測 ${elapsed} 毫秒)`);
        assert.deepEqual(lines(logFile), ['a:after-hang', 'b:stopping', 'b:teardown', 'service-disposed'],
            '卡住的回呼被跳過:後面的回呼、其他插件與服務釋放照做');
        const s = kernel.status();
        assert.equal(s.phase, 'stopping', '沒有走到 stopped');
        assert.deepEqual(s.guards.lastStop.timedOutSteps, ['notifyStopping']);
        assert.equal(s.guards.lastStop.clean, false);
        assert.deepEqual(kernel.plugins.list(), [], '插件照樣卸載');
    } finally { cleanup(data, plug); }
});

test('stop():teardown 卡住 → 其他插件照樣卸載(1 秒上限),落盤與服務釋放照做', async () => {
    const { data, plug } = dirs('lg-teardown-cap');
    const logFile = path.join(plug, 'events.log');
    fs.writeFileSync(path.join(plug, 'a-hang.mjs'), loggingPlugin(logFile, 'a-hang', '', `, async teardown() { log('a:teardown'); await new Promise(() => {}); }`));
    fs.writeFileSync(path.join(plug, 'b-calm.mjs'), loggingPlugin(logFile, 'b-calm', '', `, async teardown() { log('b:teardown'); }`));
    try {
        const kernel = pluginKernel(data, plug, {
            store: new MemoryTopicStore(),
            services: { probe: { instance: {}, dispose: () => { fs.appendFileSync(logFile, 'service-disposed\n'); } } }
        });
        await kernel.start();
        const began = Date.now();
        const error = await kernel.stop('SIGINT').catch(e => e);
        const elapsed = Date.now() - began;
        assert.equal(error.code, 'ERR_UP70_STOP_TIMEOUT');
        assert.ok(elapsed >= 900 && elapsed < 5000, `等的是 1 秒上限(實測 ${elapsed} 毫秒)`);
        assert.deepEqual(lines(logFile), ['a:teardown', 'b:teardown', 'service-disposed']);
        const s = kernel.status();
        assert.equal(s.phase, 'stopping');
        assert.deepEqual(s.guards.lastStop.timedOutSteps, ['unload']);
        assert.deepEqual(kernel.plugins.list(), []);
    } finally { cleanup(data, plug); }
});

test('stop():總期限用盡 → 逾時的步驟記下並跳過、其餘收尾照做;以 ERR_UP70_STOP_TIMEOUT 拒絕、停在 stopping', async () => {
    const { data, plug } = dirs('lg-budget');
    const logFile = path.join(plug, 'events.log');
    // 端點卡在 deliver:hub.drain() 等不到它,但也沒有自己登記的期限 —— 只能靠關機的總期限切斷
    fs.writeFileSync(path.join(plug, 'hung.mjs'), loggingPlugin(logFile, 'hung', `
        ctx.registerEndpoint({ id: 'main', async deliver() { log('deliver-start'); await new Promise(() => {}); } });
    `, `, async teardown() { log('teardown'); }`));
    try {
        const kernel = pluginKernel(data, plug, {
            store: new MemoryTopicStore(),
            services: { probe: { instance: {}, dispose: () => { fs.appendFileSync(logFile, 'service-disposed\n'); } } }
        });
        await kernel.start();
        await kernel.gateway.forward(fakeStdMsg({ content: '需要想很久的問題', channel: 'room' }));
        await waitFor(() => has(logFile, 'deliver-start'), 3000);
        const began = Date.now();
        const error = await kernel.stop('SIGINT', { timeoutMs: 250 }).catch(e => e);
        const elapsed = Date.now() - began;
        assert.equal(error.code, 'ERR_UP70_STOP_TIMEOUT');
        assert.ok(error.details.steps.includes('endpoints'), `逾時的步驟有 endpoints(${error.details.steps})`);
        assert.ok(elapsed >= 200 && elapsed < 5000, `總期限 250 毫秒(實測 ${elapsed} 毫秒)`);
        assert.deepEqual(lines(logFile), ['deliver-start', 'teardown', 'service-disposed'], '逾時之後:插件照樣卸載、服務照樣釋放');
        const s = kernel.status();
        assert.equal(s.phase, 'stopping');
        assert.deepEqual(s.guards.lastStop.timedOutSteps, ['endpoints']);
        assert.equal(s.guards.lastStop.clean, false);
        assert.deepEqual(kernel.plugins.list(), []);
    } finally { cleanup(data, plug); }
});

test('stop():落盤失敗不中斷後續收尾 —— 三次落盤都試、插件照樣卸載、服務照樣釋放,最後才拋第一個落盤錯誤', async () => {
    const { data, plug } = dirs('lg-persist');
    const logFile = path.join(plug, 'events.log');
    fs.writeFileSync(path.join(plug, 'writer.mjs'), loggingPlugin(logFile, 'writer', '', `, async teardown() { log('teardown'); }`));
    const saves = [];
    class FullDiskStore extends MemoryTopicStore {
        async save(channelId, topics, lastUpdated) {
            saves.push(channelId);
            throw Object.assign(new Error('磁碟滿了'), { code: 'ENOSPC' });
        }
    }
    try {
        const kernel = pluginKernel(data, plug, {
            store: new FullDiskStore(),
            services: { probe: { instance: {}, dispose: () => { fs.appendFileSync(logFile, 'service-disposed\n'); } } }
        });
        await kernel.start();
        await kernel.gateway.forward(fakeStdMsg({ content: '關機時寫不進去', channel: 'room' }));
        const error = await kernel.stop('disk-full').catch(e => e);
        assert.equal(error.code, 'ENOSPC', '拋出的是第一個落盤錯誤');
        assert.equal(saves.length, 3, '三次關機落盤都試過(原本第一次失敗就中斷)');
        assert.deepEqual(lines(logFile), ['teardown', 'service-disposed'], '落盤失敗之後,卸載與服務釋放照做');
        const s = kernel.status();
        assert.equal(s.phase, 'stopping');
        assert.equal(s.persist.dirty, 1);
        assert.equal(s.guards.lastStop.clean, false);
        assert.deepEqual(s.guards.lastStop.timedOutSteps, []);
    } finally { cleanup(data, plug); }
});

test('flushAll(timeoutMs):卡住的頻道保持待寫、其餘照寫;逾時以 ERR_UP70_PERSIST_TIMEOUT 拒絕', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'lg-flush-'));
    class HalfStore extends MemoryTopicStore {
        constructor() { super(); this.saved = []; }
        async save(channelId, topics, lastUpdated) {
            if (channelId === 'stuck') return new Promise(() => {});
            this.saved.push(channelId);
            return super.save(channelId, topics, lastUpdated);
        }
    }
    const store = new HalfStore();
    try {
        const kernel = createKernel({ dataDir: dir, store, pluginsDirs: [], logLevel: 'silent', persistDelayMs: 60000 });
        await kernel.gateway.forward(fakeStdMsg({ id: 'ok-1', content: '先寫的頻道', channel: 'ok' }));
        await kernel.gateway.forward(fakeStdMsg({ id: 'stuck-1', content: '卡住的頻道', channel: 'stuck' }));
        assert.equal(kernel.status().persist.dirty, 2);
        const began = Date.now();
        const error = await kernel.demuxer.flushAll(200).catch(e => e);
        const elapsed = Date.now() - began;
        assert.equal(error.code, 'ERR_UP70_PERSIST_TIMEOUT');
        assert.equal(error.details.channels, 1, '只有頻道數,不含頻道名');
        assert.ok(elapsed >= 150 && elapsed < 5000, `逐頻道以剩餘期限為界(實測 ${elapsed} 毫秒)`);
        assert.deepEqual(store.saved, ['ok'], '卡住之前的頻道照寫;卡住的頻道之後也走完');
        assert.equal(kernel.status().persist.dirty, 1, '卡住的頻道保持待寫');
        const stores = await store.load('ok');
        assert.equal(stores.topics[0].msgs[0].id, 'ok-1', '照寫的頻道真的落盤');
    } finally { cleanup(dir); }
});

// ── 啟動與關機碰在一起 ──────────────────────────────────────────────

test('stop() 碰到進行中的 start():先等它底定再收尾 —— 結果是 stopped、插件卸載、不算逾時', async () => {
    const { data, plug } = dirs('lg-start-stop');
    const logFile = path.join(plug, 'events.log');
    fs.writeFileSync(path.join(plug, 'slow.mjs'), loggingPlugin(logFile, 'slow', `
        log('setup-start');
        return new Promise(resolve => setTimeout(() => { log('setup-done'); resolve(); }, 120));
    `, `, async teardown() { log('teardown'); }`));
    try {
        const kernel = pluginKernel(data, plug, { store: new MemoryTopicStore() });
        const starting = kernel.start();
        const stopping = kernel.stop('early');
        const [started, stopResult] = await Promise.allSettled([starting, stopping]);
        assert.equal(started.status, 'fulfilled');
        assert.equal(stopResult.status, 'fulfilled', '先等啟動底定,再照常收尾');
        assert.deepEqual(lines(logFile), ['setup-start', 'setup-done', 'teardown']);
        const s = kernel.status();
        assert.equal(s.phase, 'stopped');
        assert.equal(s.guards.lastStop.clean, true);
        assert.deepEqual(s.guards.lastStop.timedOutSteps, []);
        assert.deepEqual(kernel.plugins.list(), []);
    } finally { cleanup(data, plug); }
});

test('stop() 碰到失敗的 start():啟動的回滾已完成,stop() 直接把階段收掉(不重複釋放)', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'lg-start-fail-'));
    const trace = [];
    try {
        const kernel = createKernel({
            dataDir: dir, pluginsDirs: [], logLevel: 'silent', store: new MemoryTopicStore(),
            services: {
                broken: { instance: {}, start: () => { throw new Error('起不來的服務'); }, dispose: () => trace.push('dispose') }
            }
        });
        const starting = kernel.start().catch(e => e);
        const stopping = kernel.stop('early').catch(e => e);
        const [startError, stopError] = await Promise.all([starting, stopping]);
        assert.equal(startError.message, '起不來的服務');
        assert.equal(stopError, undefined, 'stop() 正常結束');
        assert.deepEqual(trace, [], '沒有啟動過的服務不釋放(也沒有被 stop 再釋放一次)');
        const s = kernel.status();
        assert.equal(s.phase, 'stopped');
        assert.equal(s.guards.lastStop.clean, true);
    } finally { cleanup(dir); }
});

// ── 未知的選項 ─────────────────────────────────────────────────────

test('createKernel:名單以外的選項鍵 → 一行警告(只有名稱、不含值),不拋錯', () => {
    const writes = [];
    const stream = { write: line => { writes.push(String(line)); return true; } };
    const kernel = createKernel({
        logLevel: 'warn', logStream: stream, logPrefix: 't', pluginsDirs: [], store: new MemoryTopicStore(),
        noSuchOption: 'secret-value-XYZ', anotherBogus: 1
    });
    assert.equal(writes.length, 1, '只一行');
    assert.match(writes[0], /不認得的選項/);
    assert.match(writes[0], /noSuchOption/);
    assert.match(writes[0], /anotherBogus/);
    assert.equal(writes[0].includes('secret-value-XYZ'), false, '警告不含值');
    assert.equal(typeof kernel.start, 'function', '未知的鍵只是被忽略,核心照常建立');

    const quiet = [];
    createKernel({ logLevel: 'warn', logStream: { write: line => quiet.push(String(line)) }, pluginsDirs: [], store: new MemoryTopicStore() });
    assert.equal(quiet.length, 0, '全部是認得的選項就沒有警告');
});
