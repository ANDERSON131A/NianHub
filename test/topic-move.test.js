// topic-move.test.js — 手動歸屬修正(5.4):把一則訊息搬到另一話題,衍生狀態跟著重算
// 搬移是最明確的歸屬信號:不通知端點、不觸發拆分;日誌只有頻道與話題的 id
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { after } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createKernel } from '../src/core/Kernel.js';
import { TopicDemuxer } from '../src/core/context/TopicDemuxer.js';
import { DefaultRoutingStrategy } from '../src/core/context/RoutingStrategy.js';
import { FileTopicStore, MemoryTopicStore } from '../src/core/context/TopicStore.js';
import PluginContext, { PLUGIN_API_VERSION, PLUGIN_CAPABILITIES } from '../src/core/plugins/PluginContext.js';
import { logSink } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

const T = 1_700_000_000_000;
const QUIET = logSink({ level: 'silent' }).logger;
const msg = (id, authorId, content, at, replyToId = null) => ({ id, authorId, content, timestamp: T + at, replyToId });
const ids = (d, channel, topicId) => d.channels.get(channel).topics.get(topicId).msgs.map(m => m.id);
const tmp = prefix => fs.mkdtempSync(path.join(TEST_DATA_DIR, prefix));
after(() => fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }));

// 一個分群器;離開前把排程中的落盤做完
async function withDemuxer(run, store = new MemoryTopicStore(), options = {}) {
    const d = new TopicDemuxer({ botId: 'ancraftbot', store, logger: QUIET, ...options });
    try { await run(d); } finally { await d.flushAll(); }
}

// 判定慢一拍的策略:第 hold 次的 decide 等 gate 放行才回答(模擬非同步策略)
function slowStrategy(gate, hold = 2) {
    const inner = new DefaultRoutingStrategy();
    let calls = 0;
    return {
        params: inner.params,
        coverage: (terms, topic) => inner.coverage(terms, topic),
        decide: async (view, m, terms) => { if (++calls === hold) await gate; return inner.decide(view, m, terms); },
        planSplit: (view, topic) => inner.planSplit(view, topic)
    };
}

test('搬移:訊息離開原話題、排進目標話題的最後;之後回覆它的人落到它現在所在的話題', async () => {
    await withDemuxer(async d => {
        await d.route('g', msg('a1', 'amy', '薄荷需要多少陽光', 1000));
        await d.route('g', msg('a2', 'ben', '薄荷要怎麼澆水', 2000));
        await d.route('g', msg('b1', 'cal', '今晚吃火鍋', 3000));
        assert.deepEqual(await d.moveEntry('g', 'a2', 't2'), { channelId: 'g', entryId: 'a2', from: 't1', to: 't2' });
        assert.deepEqual(ids(d, 'g', 't1'), ['a1']);
        assert.deepEqual(ids(d, 'g', 't2'), ['b1', 'a2'], '排在目標話題的最後');
        assert.equal(d.channels.get('g').msgIndex.get('a2'), 't2');
        await d.route('g', msg('r1', 'dave', '我也是', 4000, 'a2'));
        assert.deepEqual(ids(d, 'g', 't2'), ['b1', 'a2', 'r1'], '回覆鏈跟著被搬的訊息走');
    });
});

test('搬移:衍生狀態由訊息重算 —— 點名指向訊息現在所在的話題;詞彙與指紋跟著搬;搬舊訊息不推進最後活動', async () => {
    await withDemuxer(async d => {
        await d.route('g', msg('q1', 'amy', '薄荷要怎麼澆水', 1000));          // t1:amy 的落點
        await d.route('g', msg('b1', 'ben', '今晚吃火鍋', 2000));               // t2
        const state = d.channels.get('g');
        assert.equal(state.authorLast.get('amy').topicId, 't1');
        await d.moveEntry('g', 'q1', 't2');
        assert.deepEqual([state.authorLast.get('amy').topicId, state.lastRoutedTopicId], ['t2', 't2']);
        const [t1, t2] = [state.topics.get('t1'), state.topics.get('t2')];
        assert.deepEqual([t1.msgs.length, t1.keywords.size, t1.fingerprints.size], [0, 0, 0], '原話題的詞彙與指紋由剩下的訊息重算');
        assert.equal(t2.keywords.has('薄荷'), true, '目標話題得到這則訊息的詞');
        assert.equal(t2.fingerprints.size, 2);
        assert.equal(t2.participants.has('amy'), true);
        assert.equal(t2.lastActiveAt, T + 2000, '搬進來的是舊訊息:最後活動不變');
        assert.equal((await d.route('g', msg('x1', 'cal', '@amy 好喔', 3000))).topicId, 't2', '點名 amy → 她最近落點');
        await d.moveEntry('g', 'x1', 't1');
        assert.equal(t1.lastActiveAt, T + 3000, '搬進來的是新訊息:最後活動跟上');
    });
});

test('搬移:目標話題已歸檔就喚醒', async () => {
    await withDemuxer(async d => {
        await d.route('g', msg('a1', 'amy', '薄荷需要多少陽光', 1000));
        await d.route('g', msg('b1', 'ben', '今晚吃火鍋', 2000));
        await d.route('g', msg('late', 'cal', '薄荷要怎麼澆水', 603_000));     // 閒置超過 10 分鐘:t2 已歸檔
        assert.equal(d.listTopics('g').find(t => t.topicId === 't2').archived, true);
        await d.moveEntry('g', 'a1', 't2');
        assert.equal(d.listTopics('g').find(t => t.topicId === 't2').archived, false);
    });
});

test('搬移:不通知端點、不觸發拆分;onMove 通知一次;日誌只有頻道與話題的 id', async () => {
    const sink = logSink();
    const events = [];
    const d = new TopicDemuxer({
        botId: 'ancraftbot', store: new MemoryTopicStore(), logger: sink.logger,
        onAppend: (channelId, topicId, entries) => events.push(['append', topicId, entries.map(e => e.id)]),
        onSplit: payload => events.push(['split', payload.child]),
        onMove: payload => events.push(['move', payload])
    });
    try {
        await d.route('g', msg('a1', 'amy', '薄荷需要多少陽光', 1000));
        await d.route('g', msg('a2', 'ben', '薄荷要怎麼澆水', 2000));
        await d.route('g', msg('b1', 'cal', '今晚吃火鍋', 3000));
        await d.route('g', msg('b2', 'erin', '火鍋料哪裡買', 4000));
        await d.route('g', msg('b3', 'frank', '火鍋湯底怎麼煮', 5000));
        events.length = 0;
        const before = sink.lines.length;
        await d.moveEntry('g', 'a2', 't2');
        assert.deepEqual(events, [['move', { channelId: 'g', entryId: 'a2', from: 't1', to: 't2' }]], '只通知 onMove:端點沒收到 onAppend,也沒有拆分');
        const lines = sink.lines.slice(before);
        assert.deepEqual(lines.map(line => line.replace(/^.*?\] \[kernel\] /, '')), ['手動搬移 | 頻道: g | 話題: t1 → t2']);
        assert.equal(lines.some(line => ['薄荷', '澆水', 'a2'].some(word => line.includes(word))), false, '日誌沒有內容,也沒有訊息 id');
    } finally { await d.flushAll(); }
});

test('搬移:活動事件不搬(拋 TypeError);本來就在目標話題 → 原樣回報;找不到回 null;參數不合格拋 TypeError', async () => {
    await withDemuxer(async d => {
        await d.route('g', msg('a1', 'amy', '薄荷需要多少陽光', 1000));
        await d.route('g', msg('b1', 'ben', '今晚吃火鍋', 2000));
        await d.appendActivity('g', { id: 'act1', activity: 'pin', target: 'a1', authorId: 'amy', timestamp: T + 3000 });
        await assert.rejects(d.moveEntry('g', 'act1', 't2'), TypeError);
        assert.deepEqual(await d.moveEntry('g', 'a1', 't1'), { channelId: 'g', entryId: 'a1', from: 't1', to: 't1' }, '本來就在那裡:原樣回報');
        assert.equal(await d.moveEntry('g', 'nope', 't2'), null, '訊息不存在');
        assert.equal(await d.moveEntry('g', 'a1', 't9'), null, '目標話題不存在');
        assert.equal(await d.moveEntry('nowhere', 'a1', 't2'), null, '頻道裡沒有這則訊息');
        for (const [channel, entryId, target] of [['g', null, 't2'], ['g', '', 't2'], ['g', 'a1', ''], ['g', 'a1', 5], ['', 'a1', 't2']]) {
            const rejected = d.moveEntry(channel, entryId, target);
            assert.equal(rejected instanceof Promise, true, '不同步拋錯:一律以 rejected Promise 拒絕');
            await assert.rejects(rejected, TypeError);
        }
        assert.deepEqual(ids(d, 'g', 't1'), ['a1', 'act1'], '失敗或無動作的搬移什麼都沒動');
    });
});

test('搬移會落盤:重新載入之後,訊息在目標話題', async () => {
    const dir = tmp('move-');
    await withDemuxer(async d => {
        await d.route('g', msg('a1', 'amy', '薄荷需要多少陽光', 1000));
        await d.route('g', msg('b1', 'ben', '今晚吃火鍋', 2000));
        await d.flushAll();                          // 先寫一次:接下來的變動只來自搬移
        await d.moveEntry('g', 'a1', 't2');
        assert.equal(d.channels.get('g').dirtySeq > 0, true, '搬移算變動:排程落盤');
        await d.flushAll();
    }, new FileTopicStore({ dataDir: dir, logger: QUIET }));
    await withDemuxer(async d => {
        await d.ensureChannel('g');
        assert.deepEqual(ids(d, 'g', 't2'), ['b1', 'a1']);
        assert.deepEqual(ids(d, 'g', 't1'), []);
        assert.equal(d.channels.get('g').msgIndex.get('a1'), 't2');
    }, new FileTopicStore({ dataDir: dir, logger: QUIET }));
});

test('搬移與同頻道的訊息依序處理:進行中的判定先套用,搬移排在它之後', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const order = [];
    const d = new TopicDemuxer({
        botId: 'ancraftbot', store: new MemoryTopicStore(), logger: QUIET, strategy: slowStrategy(gate),
        onAppend: (channelId, topicId, entries) => order.push(`append ${entries.map(e => e.id).join(',')} → ${topicId}`),
        onMove: ({ entryId, from, to }) => order.push(`move ${entryId} ${from} → ${to}`)
    });
    try {
        await d.route('g', msg('a1', 'amy', '薄荷需要多少陽光', 1000));
        const routing = d.route('g', msg('b1', 'ben', '今晚吃火鍋', 2000));     // 判定卡在 gate
        const moving = d.moveEntry('g', 'a1', 't2');                            // 此時 t2 還不存在
        release();
        assert.equal((await routing).topicId, 't2');
        assert.deepEqual(await moving, { channelId: 'g', entryId: 'a1', from: 't1', to: 't2' }, '搬移在判定之後才執行');
        assert.deepEqual(order, ['append a1 → t1', 'append b1 → t2', 'move a1 t1 → t2']);
    } finally { await d.flushAll(); }
});

test('ctx(API 1.7):moveTopicEntry 走同一條路', async () => {
    const kernel = createKernel({ dataDir: tmp('move-'), pluginsDirs: [], logger: QUIET });
    const ctx = new PluginContext({ pluginId: 'probe', hub: kernel.hub, demuxer: kernel.demuxer, log: () => {} });
    try {
        await kernel.start();
        await kernel.demuxer.route('c1', msg('a1', 'amy', '薄荷需要多少陽光', 1000));
        await kernel.demuxer.route('c1', msg('b1', 'ben', '今晚吃火鍋', 2000));
        assert.equal(PLUGIN_API_VERSION, '1.10');
        assert.equal(ctx.api, PLUGIN_API_VERSION);
        assert.ok(PLUGIN_CAPABILITIES.topics.split(' / ').includes('moveTopicEntry'));
        assert.deepEqual(await ctx.moveTopicEntry('c1', 'a1', 't2'), { channelId: 'c1', entryId: 'a1', from: 't1', to: 't2' });
        assert.equal(await ctx.moveTopicEntry('c1', 'nope', 't2'), null);
    } finally { await kernel.stop(); }
});
