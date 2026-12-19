// routing-strategy.test.js — 分群策略的接縫:注入形式、唯讀視圖、同步與非同步決定、套用守衛、拆分規劃
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { DefaultRoutingStrategy, ROUTING_DEFAULTS, DECISION_KINDS, ROUTING_KIT, checkStrategy } from '../src/core/context/RoutingStrategy.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { replay } from '../tools/replay.mjs';
import { syntheticEntries } from './_synthetic.js';
import { waitFor } from './_helpers.js';

const T0 = 1_700_000_000_000;
const make = (options = {}) => new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), ...options });
const msg = (id, authorId, content, extra = {}) => ({
    id, authorId, content, timestamp: T0 + Number(String(id).replace(/\D/g, '')) * 1000, replyToId: null, ...extra
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// 以內建規則為底的自訂策略:只換掉指定的成員(其餘委派給內建實作)
const wrap = (base, overrides) => ({
    params: base.params,
    coverage: (terms, topic) => base.coverage(terms, topic),
    decide: (view, message, terms) => base.decide(view, message, terms),
    planSplit: (view, topic) => base.planSplit(view, topic),
    ...overrides
});

test('策略契約的成員:路由參數與決定的種類都是 Frozen', () => {
    assert.ok(Object.isFrozen(ROUTING_DEFAULTS));
    assert.ok(Object.isFrozen(DECISION_KINDS));
    assert.deepEqual([...DECISION_KINDS], ['reply', 'tag', 'answer', 'join', 'join-child', 'spawn-child', 'new']);
    assert.deepEqual(Object.keys(ROUTING_DEFAULTS), [
        'joinThreshold', 'spawnThreshold', 'archiveTtlMs', 'maxDepth', 'splitWindow', 'coverageWindow',
        // 分群的可調整參數(7.6、3.2):四項自 2026-12-16 起是預設,其餘三項仍是候選(預設值 = 現行行為)
        'coverageNormalize', 'termCountWeighting', 'keywordHalfLifeMs', 'childVocabularyRebuild',
        'splitMinSize', 'humanOnlyKeywords', 'minSharedTerms'
    ]);
});

test('省略策略 = 內建規則;路由參數餵給它,狀態機的參數留在 demuxer', () => {
    const d = make({ spawnThreshold: 0.4, persistDelayMs: 50 });
    assert.ok(d.strategy instanceof DefaultRoutingStrategy);
    assert.equal(d.strategy.params.spawnThreshold, 0.4);
    assert.equal(d.strategy.params.coverageWindow, ROUTING_DEFAULTS.coverageWindow);
    assert.equal(d.cfg.persistDelayMs, 50);
});

test('工廠形式:以完整的路由參數呼叫,回傳的策略被採用', () => {
    let received = null;
    const d = make({ spawnThreshold: 0.4, strategy: params => { received = params; return new DefaultRoutingStrategy(params); } });
    assert.deepEqual(received, { ...ROUTING_DEFAULTS, spawnThreshold: 0.4 });
    assert.ok(d.strategy instanceof DefaultRoutingStrategy);
    assert.equal(d.strategy.params.spawnThreshold, 0.4);
});

test('自訂同步策略:決定照策略走,套用與索引由狀態機負責', async () => {
    const base = new DefaultRoutingStrategy();
    const everythingNew = wrap(base, { decide: () => ({ kind: 'new' }) });
    const d = make({ strategy: everythingNew });
    assert.equal(d.strategy, everythingNew, 'demuxer.strategy 是唯讀的取用點');

    const first = await d.route('c', msg('m1', 'alice', '薄荷陽光'));
    const second = await d.route('c', msg('m2', 'bob', '薄荷陽光', { replyToId: 'm1' }));
    assert.deepEqual([first.topicId, first.decision], ['t1', 'new']);
    assert.deepEqual([second.topicId, second.decision], ['t2', 'new'], '回覆鏈也照策略:每則自成一話題');
    assert.deepEqual(d.listTopics('c').map(t => t.msgCount), [1, 1]);

    // 索引仍然正確:內建規則接手指揮時,回覆找得到被回覆的訊息
    const back = make();
    await back.route('c', msg('m1', 'alice', '薄荷陽光'));
    assert.equal((await back.route('c', msg('m2', 'bob', '薄荷陽光', { replyToId: 'm1' }))).decision, 'reply');
});

test('策略看到的是頻道狀態的唯讀視圖:topics / msgIndex / authorLast / qa / lastRoutedTopicId', async () => {
    const base = new DefaultRoutingStrategy();
    let view = null;
    const d = make({ strategy: wrap(base, { decide: (v, message, terms) => { view = v; return base.decide(v, message, terms); } }) });
    await d.route('c', msg('m1', 'alice', '薄荷陽光'));
    assert.deepEqual(Object.keys(view).sort(), ['authorLast', 'lastRoutedTopicId', 'msgIndex', 'qa', 'topics']);
    assert.ok(view.topics instanceof Map && view.msgIndex instanceof Map && view.authorLast instanceof Map);
    // 話題表與索引是即時的參照:決定套用後,同一個視圖看得到結果
    assert.equal(view.topics.get('t1').msgs.length, 1);
    assert.equal(view.msgIndex.get('m1'), 't1');
    // 頻道最後落點是基本型別:視圖記的是決定當下的值
    assert.equal(view.lastRoutedTopicId, null);
});

test('非同步策略:每則決定都經過等待,結果與同步的內建規則相同(順序由頻道序列鏈保證)', async () => {
    const base = new DefaultRoutingStrategy();
    let calls = 0;
    const slow = wrap(base, {
        decide: async (view, message, terms) => {
            calls++;
            await sleep(message.content.length % 2 ? 30 : 1);     // 花費時間逐則不同
            return base.decide(view, message, terms);
        }
    });
    const entries = syntheticEntries(11, { count: 120 });
    const sync = await replay(entries, { channelId: 'syn' });
    const awaited = await replay(entries, { channelId: 'syn', strategy: slow });
    assert.equal(awaited.digest, sync.digest);
    assert.deepEqual(awaited.stats, sync.stats);
    // 每則話語都經過策略(活動與重複不問策略)
    assert.equal(calls, awaited.stats.routed - (awaited.stats.decisions.activity ?? 0) - (awaited.stats.decisions.dedup ?? 0));
});

test('參數生效:joinThreshold 決定問答鏈何時讓位給詞彙證據', async () => {
    // 問句開啟問答鏈;下一則與話題部分重疊(覆蓋率約 0.25)
    const run = async joinThreshold => {
        const seen = [];
        const d = make({ joinThreshold, onDecision: ({ msg, decision }) => { if (msg.id === 'm3') seen.push(decision); } });
        await d.route('c', msg('m1', 'alice', '薄荷陽台陽光澆水'));
        await d.route('c', msg('m2', 'alice', '薄荷需要多少陽光嗎'));
        await d.route('c', msg('m3', 'alice', '薄荷。甲乙。丙丁。戊己'));
        return seen[0];
    };
    assert.equal(await run(0.5), 'answer', '門檻 0.5:0.25 仍算「詞彙定位不到」→ 問答鏈接手');
    assert.equal(await run(0.2), 'join', '門檻 0.2:0.25 已達門檻 → 以詞彙為準');
});

test('套用守衛:非同步決定指向的話題已不在 → 開新話題並以 new 回報;仍在 → 照決定走', async () => {
    let hold = null;                                          // 決定的釋放點:測試自己掌握時間
    const d = make({ strategy: { params: {}, coverage: () => 0, planSplit: () => [], decide: () => new Promise(resolve => { hold = resolve; }) } });
    const decideLater = async (id, decision) => {
        const pending = d.route('c', msg(id, 'alice', '薄荷'));
        await waitFor(() => hold);
        const release = hold;
        hold = null;
        release(decision);
        return pending;
    };

    assert.deepEqual(await decideLater('m1', { kind: 'new' }), { topicId: 't1', decision: 'new', deduplicated: false });

    // 過期的決定:話題已不在(等待期間被遷移、……)
    assert.deepEqual(await decideLater('m2', { kind: 'join', topicId: 't99' }), { topicId: 't2', decision: 'new', deduplicated: false });
    assert.deepEqual(await decideLater('m3', { kind: 'spawn-child', parentId: 't99', depth: 1 }), { topicId: 't3', decision: 'new', deduplicated: false });

    // 仍在的話題:照決定走
    assert.deepEqual(await decideLater('m4', { kind: 'join', topicId: 't1' }), { topicId: 't1', decision: 'join', deduplicated: false });
    assert.deepEqual(await decideLater('m5', { kind: 'spawn-child', parentId: 't1', depth: 1 }), { topicId: 't4', decision: 'spawn-child', deduplicated: false });
    assert.equal(d.listTopics('c').find(t => t.topicId === 't4').parentId, 't1');
});

test('決定形狀不對:明確拋錯(不默默吞掉)', async () => {
    const bad = [
        [{ kind: 'teleport' }, /無法辨識的決定:teleport/],
        [null, /無法辨識的決定:undefined/],
        [{ kind: 'join' }, /join 決定缺少 topicId/],
        [{ kind: 'join', topicId: 7 }, /join 決定缺少 topicId/],
        [{ kind: 'spawn-child' }, /spawn-child 決定缺少 parentId/]
    ];
    for (const [decision, pattern] of bad) {
        const d = make({ strategy: { params: {}, coverage: () => 0, planSplit: () => [], decide: () => decision } });
        await assert.rejects(d.route('c', msg('m1', 'alice', '薄荷')), pattern);
    }
});

test('拆分:永不規劃就沒有來自拆分的子話題;給計畫就照計畫遷移', async () => {
    const base = new DefaultRoutingStrategy();
    const entries = syntheticEntries(1, { count: 160 });
    const builtin = await replay(entries, { channelId: 'syn' });
    const noSplit = await replay(entries, { channelId: 'syn', strategy: wrap(base, { planSplit: () => [] }) });
    assert.ok(builtin.stats.splits.count > 0, '內建規則在這份語料上會拆分');
    assert.equal(noSplit.stats.splits.count, 0);
    assert.ok(noSplit.stats.topics.child < builtin.stats.topics.child, '剩下的子話題都來自 spawn-child');

    // 自訂的拆分計畫:尾兩則(含觸發的那一則)搬到子話題
    const splits = [];
    let armed = false;
    const d = make({
        strategy: wrap(base, {
            planSplit: (view, topic) => {
                if (!armed || topic.topicId !== 't1') return [];
                armed = false;
                const live = topic.msgs;
                return [{ novel: ['甲乙', '丙丁'], moved: [{ entry: live[4], tail: false }, { entry: live[5], tail: true }], at: live[4].timestamp }];
            }
        }),
        onSplit: event => splits.push(event)
    });
    await d.route('c', msg('m1', 'alice', '薄荷陽光'));
    for (const id of ['m2', 'm3', 'm4', 'm5']) await d.route('c', msg(id, 'bob', '純粹的回覆', { replyToId: 'm1' }));
    armed = true;
    await d.route('c', msg('m6', 'bob', '純粹的回覆', { replyToId: 'm1' }));

    const ids = topicId => d.getTopicContext('c', topicId, 1e9).map(e => e.id);
    assert.deepEqual(ids('t1'), ['m1', 'm2', 'm3', 'm4']);
    assert.deepEqual(ids('t2'), ['m5', 'm6']);
    assert.equal(d.listTopics('c').find(t => t.topicId === 't2').depth, 1);
    assert.deepEqual(splits, [{ parent: 't1', child: 't2', novel: ['甲乙', '丙丁'], movedMsgIds: ['m5', 'm6'] }]);
    // 索引跟著遷移:回覆已搬家的訊息 → 落在子話題
    assert.equal((await d.route('c', msg('m7', 'carol', '純粹的回覆', { replyToId: 'm5' }))).topicId, 't2');
});

test('歸檔:TTL 來自策略;策略沒有給 TTL 就永不歸檔', async () => {
    const base = new DefaultRoutingStrategy();
    const { archiveTtlMs, ...routing } = ROUTING_DEFAULTS;
    const entries = syntheticEntries(3, { count: 120 });
    const builtin = await replay(entries, { channelId: 'syn' });
    const kept = await replay(entries, { channelId: 'syn', strategy: wrap(base, { params: { ...routing } }) });
    assert.ok(builtin.stats.topics.archived > 0, '內建規則在這份語料上會歸檔');
    assert.equal(kept.stats.topics.archived, 0);
});

// ── 執行期換策略(useStrategy / resetStrategy):插件經 ctx.provideStrategy 走的就是這一條 ──
test('useStrategy:給物件就直接用、給函式視為工廠(拿到完整路由參數與工具箱);strategySource 記提供者', () => {
    let received = null, kitSeen = null;
    const d = make({ spawnThreshold: 0.4 });
    d.configure({ joinThreshold: 0.25 });
    const made = d.useStrategy((params, kit) => {
        received = params; kitSeen = kit;
        return wrap(new DefaultRoutingStrategy(params), {});
    }, 'plugin-a');
    assert.deepEqual(received, { ...ROUTING_DEFAULTS, spawnThreshold: 0.4, joinThreshold: 0.25 },
        '工廠拿到的是目前的完整路由參數:建構選項與 configure() 的調整都在');
    assert.equal(kitSeen, ROUTING_KIT);
    assert.equal(d.strategy, made);
    assert.equal(d.strategySource, 'plugin-a');
    assert.equal(d.strategy.params, made.params);

    // 物件形式:原物件直接成為策略
    const d2 = make();
    const object = wrap(new DefaultRoutingStrategy(), {});
    assert.equal(d2.useStrategy(object, 'plugin-b'), object);
    assert.equal(d2.strategy, object);
    assert.equal(d2.strategySource, 'plugin-b');
});

test('物件形式的策略:params 原樣使用 —— 狀態機讀的 archiveTtlMs 缺了就永不歸檔(與契約相同);要沿用核心的設定,用工廠形式', () => {
    const d = make({ archiveTtlMs: 60_000 });
    const partial = { params: { mine: 1 }, coverage: () => 0, decide: () => ({ kind: 'new' }), planSplit: () => [] };
    d.useStrategy(partial, 'p');
    assert.deepEqual(partial.params, { mine: 1 }, '核心的路由參數不會疊上去');
    assert.equal(d.settings().archiveTtlMs, undefined, 'settings() 如實回報:這個策略沒有 TTL');
    // 凍結的策略也一樣:原樣使用
    const frozen = Object.freeze({ params: Object.freeze({ mine: 2 }), coverage: () => 0, decide: () => ({ kind: 'new' }), planSplit: () => [] });
    const d2 = make();
    d2.useStrategy(frozen, 'q');
    assert.equal(d2.strategy, frozen);
    assert.deepEqual(frozen.params, { mine: 2 });
});

test('形狀不合格的策略不採用:拋 TypeError(訊息只有規則),原本的策略與提供者留著', () => {
    const bad = [
        null, undefined, 7, 'x', true,
        () => 42,                                                    // 工廠回傳的不是物件
        {},                                                          // 沒有 params
        { params: null, coverage() {}, decide() {}, planSplit() {} },
        { params: {}, decide() {}, planSplit() {} },                 // 缺 coverage
        { params: {}, coverage() {}, planSplit() {} },               // 缺 decide
        { params: {}, coverage() {}, decide() {} }                   // 缺 planSplit
    ];
    for (const [i, strategy] of bad.entries()) {
        const d = make();
        const before = d.strategy;
        assert.throws(() => d.useStrategy(strategy, 'p'), TypeError, `第 ${i} 個`);
        assert.equal(d.strategy, before, `第 ${i} 個:原本的策略留著`);
        assert.equal(d.strategySource, null);
    }
    assert.throws(() => make().useStrategy({ params: {}, decide() {}, planSplit() {} }), /策略必須實作 coverage\(\)/);
    assert.throws(() => make().useStrategy({ params: {}, coverage() {}, planSplit() {} }), /策略必須實作 decide\(\)/);
    assert.throws(() => make().useStrategy({ params: {}, coverage() {}, decide() {} }), /策略必須實作 planSplit\(\)/);
    assert.throws(() => make().useStrategy({}), /策略必須有 params/);
});

test('resetStrategy:退回建構時的策略;插件期間 configure() 的調整,退回之後還在', async () => {
    const d = make();
    const original = d.strategy;
    d.useStrategy(wrap(new DefaultRoutingStrategy(), { decide: () => ({ kind: 'new' }) }), 'p');
    assert.notEqual(d.strategy, original);
    d.configure({ joinThreshold: 0.3 });
    assert.equal(d.settings().joinThreshold, 0.3, 'settings() 讀的是目前的策略');
    assert.equal(d.strategy.params.joinThreshold, 0.3);
    d.resetStrategy();
    assert.equal(d.strategy, original);
    assert.equal(d.strategySource, null);
    assert.equal(d.settings().joinThreshold, 0.3, '建構時的策略同步記下了這段期間的調整');
    // 沒有換過策略時:resetStrategy 是空操作
    const d2 = make();
    const untouched = d2.strategy;
    d2.resetStrategy();
    assert.equal(d2.strategy, untouched);
    assert.equal(d2.strategySource, null);
});

test('換策略只影響之後的判定:已載入的頻道不重建,新策略看得到既有的話題', async () => {
    const d = make();
    await d.route('c', msg('m1', 'alice', '薄荷陽光'));
    await d.route('c', msg('m2', 'bob', '薄荷陽光', { replyToId: 'm1' }));
    assert.equal((await d.route('c', msg('m3', 'carol', '薄荷陽光'))).decision, 'join');
    const everythingNew = wrap(new DefaultRoutingStrategy(), { decide: () => ({ kind: 'new' }) });
    d.useStrategy(everythingNew, 'p');
    const r = await d.route('c', msg('m4', 'dave', '薄荷陽光', { replyToId: 'm1' }));
    assert.deepEqual([r.topicId, r.decision], ['t2', 'new'], '回覆鏈也照策略:每則自成一話題');
    assert.deepEqual(d.listTopics('c').map(t => t.msgCount), [3, 1], '既有的話題原封不動');
    d.resetStrategy();
    assert.equal((await d.route('c', msg('m5', 'erin', '薄荷陽光', { replyToId: 'm1' }))).decision, 'reply');
    assert.equal((await d.route('c', msg('m6', 'frank', '薄荷陽光'))).decision, 'join');
});

test('checkStrategy:契約的四個成員;ROUTING_KIT 是凍結的純函數庫,以它拼出的策略與內建規則相同', async () => {
    assert.equal(checkStrategy(new DefaultRoutingStrategy()), null);
    assert.equal(checkStrategy({ params: {}, coverage() {}, decide() {}, planSplit() {} }), null);
    assert.equal(checkStrategy(null), '策略必須是物件');
    assert.equal(checkStrategy({}), '策略必須有 params(路由參數的物件)');
    assert.equal(checkStrategy({ params: {} }), '策略必須實作 coverage()');
    assert.equal(checkStrategy({ params: {}, coverage() {}, planSplit() {} }), '策略必須實作 decide()');
    assert.equal(checkStrategy({ params: {}, coverage() {}, decide() {} }), '策略必須實作 planSplit()');

    assert.ok(Object.isFrozen(ROUTING_KIT));
    assert.deepEqual(Object.keys(ROUTING_KIT), [
        'DefaultRoutingStrategy', 'DECISION_KINDS', 'extractTerms', 'isQuestion', 'extractMentions', 'coverage', 'sharedTerms', 'weightedCoverage'
    ]);
    assert.equal(ROUTING_KIT.DefaultRoutingStrategy, DefaultRoutingStrategy);
    assert.equal(ROUTING_KIT.DECISION_KINDS, DECISION_KINDS);
    for (const name of ['extractTerms', 'isQuestion', 'extractMentions', 'coverage', 'sharedTerms', 'weightedCoverage']) {
        assert.equal(typeof ROUTING_KIT[name], 'function', `${name} 是函數`);
    }
    // 建構選項的工廠也拿得到工具箱(第二個引數);在核心之外寫的策略不必引用核心的原始檔
    let seen = null;
    make({ strategy: (params, kit) => { seen = kit; return new DefaultRoutingStrategy(params); } });
    assert.equal(seen, ROUTING_KIT);
    const entries = syntheticEntries(2, { count: 120 });
    const viaKit = await replay(entries, { strategy: (params, kit) => new kit.DefaultRoutingStrategy(params) });
    assert.equal(viaKit.digest, (await replay(entries)).digest, '工具箱裡的預設策略 = 內建規則');
    assert.deepEqual(viaKit.stats, (await replay(entries)).stats);
});
