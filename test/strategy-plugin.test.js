// strategy-plugin.test.js — 分群策略插件:插件經 ctx.provideStrategy 提供策略時的載入、衝突、卸載、熱重載與工廠的引數
// 做法 A(2026-12-17):分群的政策移到核心之外 —— 策略是插件,狀態機留在核心。這裡釘住兩者之間的每一條規則
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKernel } from '../src/core/Kernel.js';
import { DefaultRoutingStrategy, ROUTING_DEFAULTS, ROUTING_KIT } from '../src/core/context/RoutingStrategy.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { createLogger } from '../src/core/Logger.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import EndpointsHub from '../src/core/endpoints/EndpointsHub.js';
import PluginLoader from '../src/core/plugins/PluginLoader.js';
import { PLUGIN_CAPABILITIES } from '../src/core/plugins/PluginContext.js';
import { syntheticEntries } from './_synthetic.js';

const T0 = 1_700_000_000_000;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const msg = (id, authorId, content, extra = {}) => ({
    id, authorId, content, timestamp: T0 + Number(id.slice(1)) * 1000, replyToId: null, ...extra
});
// 一律開新話題的策略(物件形式):最好認 —— 任何訊息都不會 join
const NEW_ALWAYS = `{ params: { mine: 1 }, coverage: () => 0, decide: () => ({ kind: 'new' }), planSplit: () => [] }`;
const plugin = (id, setupBody) => `export default { id: '${id}', ancp: '1.0', capabilities: ['strategy'], async setup(ctx) { ${setupBody} } };`;

const dirs = [];
const tmp = prefix => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
};
const makePluginsDir = files => {
    const dir = tmp('up70-test-strategy-plugin-');
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    return dir;
};
// 最小的組態:載入器 + 匯流排 + 記憶體儲存的解複用器(同 plugin-manifest.test.js 的樣式;日誌靜音)
function mkLoader(pluginsDir, { log = () => {}, demuxerOptions = {} } = {}) {
    const hub = new EndpointsHub();
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), logger: createLogger({ level: 'silent' }), ...demuxerOptions });
    const loader = new PluginLoader({ pluginsDir, hub, demuxer, log, config: process.env });
    return { loader, hub, demuxer };
}
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });   // 檔案結束時收掉本次的暫存目錄

test('策略插件載入後:判定照它走、strategySource 是插件 id、能力對照與日誌記下這件事', async () => {
    const lines = [];
    const { loader, demuxer } = mkLoader(makePluginsDir({ 'new-always.mjs': plugin('new-always', `ctx.provideStrategy(${NEW_ALWAYS});`) }), { log: line => lines.push(line) });
    await loader.loadAll();
    try {
        assert.equal(loader.errors.length, 0);
        assert.equal(demuxer.strategySource, 'new-always');
        assert.deepEqual(loader.list()[0].capabilities, ['strategy'], 'strategy 在能力詞彙內(不是未知的能力名)');
        assert.equal(PLUGIN_CAPABILITIES.strategy, 'provideStrategy');
        assert.deepEqual(loader.list()[0].audit.used, ['strategy']);
        assert.deepEqual(loader.list()[0].audit.declaredButUnused, [], 'manifest 宣告的 strategy 確實用到');
        assert.deepEqual(loader.list()[0].audit.usedButUndeclared, []);
        assert.ok(lines.includes('[new-always] 已提供分群策略'));
        assert.ok(lines.includes('[PluginLoader] 已載入 new-always(ancp 1.0,0 個端點,提供分群策略)'));

        await demuxer.route('c', msg('m1', 'alice', '薄荷陽光'));
        const reply = await demuxer.route('c', msg('m2', 'bob', '薄荷陽光', { replyToId: 'm1' }));
        assert.deepEqual([reply.topicId, reply.decision], ['t2', 'new'], '回覆鏈也照策略:每則自成一話題');
    } finally { await loader.unloadAll(); }
});

test('物件形式的策略:params 原樣使用(狀態機讀的 archiveTtlMs 缺了 = 永不歸檔,與契約相同)', async () => {
    const { loader, demuxer } = mkLoader(makePluginsDir({ 'p.mjs': plugin('p', `ctx.provideStrategy(${NEW_ALWAYS});`) }),
        { demuxerOptions: { archiveTtlMs: 3_600_000 } });
    await loader.loadAll();
    try {
        assert.deepEqual(demuxer.strategy.params, { mine: 1 });
        assert.equal(demuxer.settings().archiveTtlMs, undefined);
    } finally { await loader.unloadAll(); }
    assert.equal(demuxer.settings().archiveTtlMs, 3_600_000, '退回之後:原本的策略帶著原本的參數');
});

test('工廠:拿到完整的路由參數(建構選項 + configure() 的調整)與工具箱;以工具箱的預設策略拼出來的,與內建規則一字不差', async () => {
    const { loader, demuxer } = mkLoader(makePluginsDir({ 'factory.mjs': plugin('factory', `
        ctx.provideStrategy((params, kit) => {
            globalThis.__up70StrategyFactory = { params, kit };
            const base = new kit.DefaultRoutingStrategy(params);
            return { params,
                coverage: (terms, topic, context) => base.coverage(terms, topic, context),
                decide: (view, message, terms) => base.decide(view, message, terms),
                planSplit: (view, topic, index) => base.planSplit(view, topic, index) };
        });`) }), { demuxerOptions: { spawnThreshold: 0.4 } });
    demuxer.configure({ joinThreshold: 0.25 });
    await loader.loadAll();
    try {
        assert.deepEqual(globalThis.__up70StrategyFactory.params, { ...ROUTING_DEFAULTS, spawnThreshold: 0.4, joinThreshold: 0.25 },
            '工廠拿到的是目前的完整路由參數');
        assert.equal(globalThis.__up70StrategyFactory.kit, ROUTING_KIT, '第二個引數是工具箱');
        // 同一份語料、同一組參數:插件提供的(以工具箱拼的)與內建的,結構與判定相同
        const entries = syntheticEntries(5, { count: 120 });
        const builtin = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), spawnThreshold: 0.4, joinThreshold: 0.25 });
        const shape = d => JSON.stringify(d.listTopics('c').map(t => [t.depth, t.parentId, t.msgCount, t.archived]));
        for (const e of entries) { await demuxer.route('c', e); await builtin.route('c', e); }
        assert.equal(shape(demuxer), shape(builtin));
    } finally {
        delete globalThis.__up70StrategyFactory;
        await loader.unloadAll();
    }
});

test('一顆內核同時只有一個策略:第二支提供者載入失敗,先載入的留著;失敗的那支不留半套', async () => {
    const { loader, hub, demuxer } = mkLoader(makePluginsDir({
        'a-first.mjs': plugin('a-first', `ctx.provideStrategy(${NEW_ALWAYS});`),
        'b-second.mjs': plugin('b-second', `ctx.registerEndpoint({ id: 'm', deliver() {} }); ctx.provideStrategy(${NEW_ALWAYS});`)
    }));
    const list = await loader.loadAll();
    try {
        assert.deepEqual(list.map(p => p.id), ['a-first']);
        assert.equal(loader.errors.length, 1);
        assert.match(loader.errors[0].message, /setup 拋錯: provideStrategy: 分群策略已由插件 "a-first" 提供/);
        assert.equal(demuxer.strategySource, 'a-first', '先載入的留著');
        assert.deepEqual(hub.list(), [], '失敗的那支在拋錯前註冊的端點已回滾');
        await demuxer.route('c', msg('m1', 'alice', '薄荷陽光'));
        assert.equal((await demuxer.route('c', msg('m2', 'bob', '薄荷陽光', { replyToId: 'm1' }))).decision, 'new');
    } finally { await loader.unloadAll(); }
});

test('同一支插件再次提供:後提供的取代先前的(不算是衝突)', async () => {
    const { loader, demuxer } = mkLoader(makePluginsDir({ 'twice.mjs': plugin('twice', `
        ctx.provideStrategy({ params: { round: 1 }, coverage: () => 0, decide: () => ({ kind: 'new' }), planSplit: () => [] });
        ctx.provideStrategy({ params: { round: 2 }, coverage: () => 0, decide: () => ({ kind: 'new' }), planSplit: () => [] });`) }));
    await loader.loadAll();
    try {
        assert.equal(loader.errors.length, 0);
        assert.equal(demuxer.strategySource, 'twice');
        assert.deepEqual(demuxer.strategy.params, { round: 2 });
    } finally { await loader.unloadAll(); }
});

test('形狀不合格的策略:插件載入失敗(訊息只有規則),內核留在原本的策略', async () => {
    const { loader, demuxer } = mkLoader(makePluginsDir({
        'no-decide.mjs': plugin('no-decide', `ctx.provideStrategy({ params: {}, coverage() {}, planSplit() {} });`)
    }));
    await loader.loadAll();
    try {
        assert.deepEqual(loader.list(), []);
        assert.match(loader.errors[0].message, /setup 拋錯: TopicDemuxer\.useStrategy: 策略必須實作 decide\(\)/);
        assert.equal(demuxer.strategySource, null);
        assert.ok(demuxer.strategy instanceof DefaultRoutingStrategy);
        await demuxer.route('c', msg('m1', 'alice', '薄荷陽光'));
        assert.equal((await demuxer.route('c', msg('m2', 'bob', '薄荷陽光', { replyToId: 'm1' }))).decision, 'reply');
    } finally { await loader.unloadAll(); }
});

test('setup 在提供之後才拋錯:回滾也退回原本的策略(不留半套)', async () => {
    const { loader, demuxer } = mkLoader(makePluginsDir({
        'late-boom.mjs': plugin('late-boom', `ctx.provideStrategy(${NEW_ALWAYS}); throw new Error('boom');`)
    }));
    await loader.loadAll();
    try {
        assert.deepEqual(loader.list(), []);
        assert.match(loader.errors[0].message, /setup 拋錯: boom/);
        assert.equal(demuxer.strategySource, null, '提供的策略已退回');
        assert.ok(demuxer.strategy instanceof DefaultRoutingStrategy);
    } finally { await loader.unloadAll(); }
});

test('卸載退回原本的策略;熱重載後換上改過的版本(改策略不必重啟)', async () => {
    const dir = makePluginsDir({ 'hot.mjs': plugin('hot', `ctx.provideStrategy(${NEW_ALWAYS});`) });
    const { loader, demuxer } = mkLoader(dir);
    try {
        await loader.loadAll();
        await demuxer.route('c', msg('m1', 'alice', '薄荷陽光'));
        assert.equal((await demuxer.route('c', msg('m2', 'bob', '薄荷陽光'))).decision, 'new');

        await loader.unloadAll();
        assert.equal(demuxer.strategySource, null);
        assert.equal((await demuxer.route('c', msg('m3', 'carol', '薄荷陽光'))).decision, 'join', '退回內建規則:既有的話題看得到');

        // 改策略(一律併進 t1)→ 熱重載。等幾毫秒:載入器以時間戳讓模組快取失效
        fs.writeFileSync(path.join(dir, 'hot.mjs'), plugin('hot',
            `ctx.provideStrategy({ params: {}, coverage: () => 0, decide: view => view.topics.has('t1') ? { kind: 'join', topicId: 't1' } : { kind: 'new' }, planSplit: () => [] });`));
        await new Promise(resolve => setTimeout(resolve, 5));
        await loader.reload();
        assert.equal(loader.errors.length, 0);
        assert.equal(demuxer.strategySource, 'hot');
        assert.equal((await demuxer.route('c', msg('m4', 'dave', '全然無關的內容'))).topicId, 't1', '改過的版本生效');
    } finally { await loader.unloadAll(); }
});

test('插件提供策略期間的 configure():退回之後調整還在', async () => {
    const { loader, demuxer } = mkLoader(makePluginsDir({ 'p.mjs': plugin('p', `ctx.provideStrategy(${NEW_ALWAYS});`) }));
    await loader.loadAll();
    try {
        demuxer.configure({ joinThreshold: 0.3 });
        assert.equal(demuxer.strategy.params.joinThreshold, 0.3);
    } finally { await loader.unloadAll(); }
    assert.equal(demuxer.strategySource, null);
    assert.equal(demuxer.settings().joinThreshold, 0.3);
});

test('範例插件 examples/plugins/strategy.mjs:能載入;以工具箱為底、只把拆分加嚴', async () => {
    const example = fs.readFileSync(path.join(ROOT, 'examples/plugins/strategy.mjs'), 'utf8');
    let exampleSplits = 0;
    const { loader, demuxer } = mkLoader(makePluginsDir({ 'strategy.mjs': example }), { demuxerOptions: { onSplit: () => { exampleSplits++; } } });
    await loader.loadAll();
    try {
        assert.equal(loader.errors.length, 0);
        assert.equal(demuxer.strategySource, 'strategy-strict-split');
        assert.equal(demuxer.strategy.params.splitMinSize, ROUTING_DEFAULTS.splitMinSize, '路由參數原樣帶著');
        // 拆分比內建少(計畫至少要帶走 5 則)
        const entries = syntheticEntries(1, { count: 160 });
        let builtinSplits = 0;
        const builtin = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), onSplit: () => { builtinSplits++; } });
        for (const e of entries) { await demuxer.route('c', e); await builtin.route('c', e); }
        assert.ok(builtinSplits > 0, '內建規則在這份語料上會拆分');
        assert.ok(exampleSplits < builtinSplits, `拆分 ${exampleSplits} 次 < 內建 ${builtinSplits} 次`);
    } finally { await loader.unloadAll(); }
});

test('createKernel:策略插件在使用者插件目錄裡 → 啟動後生效;stop() 走完退回原本的策略', async () => {
    const plug = makePluginsDir({ 'new-always.mjs': plugin('new-always', `ctx.provideStrategy(${NEW_ALWAYS});`) });
    const data = tmp('up70-test-strategy-data-');
    const kernel = createKernel({ dataDir: data, pluginsDirs: [plug], logLevel: 'silent', store: new MemoryTopicStore() });
    try {
        assert.equal(kernel.demuxer.strategySource, null, '啟動之前:內建規則');
        await kernel.start();
        assert.deepEqual(kernel.plugins.list().map(p => [p.id, p.audit.used]), [['new-always', ['strategy']]]);
        assert.equal(kernel.demuxer.strategySource, 'new-always');
        await kernel.demuxer.route('c', msg('m1', 'alice', '薄荷陽光'));
        assert.equal((await kernel.demuxer.route('c', msg('m2', 'bob', '薄荷陽光', { replyToId: 'm1' }))).decision, 'new');
        await kernel.stop();
        assert.equal(kernel.demuxer.strategySource, null);
        assert.ok(kernel.demuxer.strategy instanceof DefaultRoutingStrategy);
    } finally {
        await kernel.stop().catch(() => {});
    }
});
