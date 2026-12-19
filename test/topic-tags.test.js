// topic-tags.test.js — 話題標籤(2.2):由高頻詞推導,只供顯示
// 標籤是訊息文字的片段:只出現在話題摘要裡(listTopics、搜尋命中、匯出)—— 不入容器檔、不進日誌
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { after } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createKernel } from '../src/core/Kernel.js';
import { TopicDemuxer } from '../src/core/context/TopicDemuxer.js';
import { FileTopicStore, MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { extractTerms } from '../src/core/context/terms.js';
import PluginContext from '../src/core/plugins/PluginContext.js';
import { logSink } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

const T = 1_700_000_000_000;
const QUIET = logSink({ level: 'silent' }).logger;
const msg = (id, authorId, content, at, replyToId = null) => ({ id, authorId, content, timestamp: T + at, replyToId });
const tmp = prefix => fs.mkdtempSync(path.join(TEST_DATA_DIR, prefix));
after(() => fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }));

// 一個分群器;離開前把排程中的落盤做完
async function withDemuxer(run, store = new MemoryTopicStore()) {
    const d = new TopicDemuxer({ botId: 'ancraftbot', store, logger: QUIET });
    try { await run(d); } finally { await d.flushAll(); }
}

test('標籤:重複出現的詞,次數多的在前;只出現一次的詞(多半跨詞邊界)不算', async () => {
    await withDemuxer(async d => {
        await d.route('g', msg('m1', 'amy', '薄荷需要多少陽光', 1000));
        assert.deepEqual(d.listTopics('g')[0].tags, [], '單一則訊息:還沒有重複出現的詞');
        await d.route('g', msg('m2', 'ben', '薄荷怎麼澆水', 2000));
        await d.route('g', msg('m3', 'amy', '薄荷陽光都要', 3000));
        assert.deepEqual(d.listTopics('g')[0].tags, ['薄荷', '陽光'], '「荷需」「少陽」這種碎片只出現一次,不成標籤');
        assert.deepEqual(d.listTopics('g')[0].participants, ['amy', 'ben']);
    });
});

test('標籤:英數詞是整個字;最多 5 個', async () => {
    await withDemuxer(async d => {
        const script = ['mint sunlight water soil pot', 'mint sunlight water soil pot fertilizer', 'mint sunlight water soil', 'mint pot fertilizer'];
        for (const [i, content] of script.entries()) await d.route('en', msg(`e${i + 1}`, 'amy', content, 1000 + i));
        assert.deepEqual(d.listTopics('en')[0].tags, ['mint', 'sunlight', 'water', 'soil', 'pot'], '次數相同時先出現的在前;fertilizer 出現兩次,但排第 6');
    });
});

test('標籤的快取:話題收到新訊息就重算;摘要每次給的是新的陣列', async () => {
    await withDemuxer(async d => {
        await d.route('g', msg('m1', 'amy', '薄荷需要多少陽光', 1000));
        await d.route('g', msg('m2', 'ben', '薄荷也要排水', 2000));
        await d.route('g', msg('m3', 'carl', '薄荷都要澆水', 3000));
        assert.deepEqual(d.listTopics('g')[0].tags, ['薄荷']);
        await d.route('g', msg('m4', 'dave', '薄荷喜歡陽光', 4000));
        assert.deepEqual(d.listTopics('g')[0].tags, ['薄荷', '陽光'], '新訊息讓詞重複出現:重算');
        d.listTopics('g')[0].tags.push('動不到');
        assert.deepEqual(d.listTopics('g')[0].tags, ['薄荷', '陽光'], '呼叫端改不到快取');
    });
});

test('詞彙表的次數 = 含有這個詞的訊息數(開題的詞不再記兩次;重新載入後相同)', async () => {
    const store = new MemoryTopicStore();
    const keywordsOf = demuxer => [...demuxer.channels.get('g').topics.get('t1').keywords];
    const expected = [['薄荷', 2], ['荷需', 1], ['需要', 1], ['要多', 1], ['多少', 1], ['少陽', 1], ['陽光', 1], ['荷也', 1], ['也要', 1], ['要排', 1], ['排水', 1]];
    await withDemuxer(async d => {
        await d.route('g', msg('m1', 'amy', '薄荷需要多少陽光', 1000));
        assert.ok(keywordsOf(d).every(([, count]) => count === 1), '單一則訊息:每個詞都是 1');
        await d.route('g', msg('m2', 'ben', '薄荷也要排水', 2000));
        assert.deepEqual(keywordsOf(d), expected);
        await d.flushAll();
    }, store);
    await withDemuxer(async d => {
        await d.ensureChannel('g');
        assert.deepEqual(keywordsOf(d), expected, '重新載入:由訊息重建,與運行時相同');
    }, store);
});

test('詞彙表的次數:弱重疊誕生的子話題同樣只記一次', async () => {
    await withDemuxer(async d => {
        await d.route('s', msg('s1', 'amy', '甲乙丙丁戊己庚辛壬癸子丑', 1000));
        const placed = await d.route('s', msg('s2', 'ben', '甲乙天地玄黃宇宙洪荒日月星辰', 2000));
        assert.equal(placed.decision, 'spawn-child', '只共用一個詞、涵蓋率低於細分門檻');
        assert.equal(placed.topicId, 't2');
        assert.deepEqual([...d.channels.get('s').topics.get('t2').keywords], [...extractTerms('甲乙天地玄黃宇宙洪荒日月星辰')].map(term => [term, 1]));
    });
});

test('標籤:活動事件不貢獻詞彙;端點的回覆是話題的一部分;日誌裡沒有標籤', async () => {
    const sink = logSink();
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), logger: sink.logger });
    try {
        await d.route('g', msg('m1', 'amy', '薄荷需要多少陽光', 1000));
        await d.route('g', msg('m2', 'ben', '薄荷要排水', 2000));
        assert.deepEqual(d.listTopics('g')[0].tags, ['薄荷']);
        // 活動的內容裡有「陽光」:活動若被算進詞彙,它就會成為標籤(出現兩次)
        await d.appendActivity('g', { id: 'act1', activity: 'pin', target: 'm1', authorId: 'dave', content: '釘選 陽光', timestamp: T + 3000 });
        assert.deepEqual(d.listTopics('g')[0].tags, ['薄荷'], '活動對詞彙靜默');
        assert.ok(d.append('g', 't1', { id: 'r1', authorId: 'bot', content: '薄荷陽光', replyToId: 'm1', authorEndpoint: 'agent:main', timestamp: T + 4000 }));
        assert.deepEqual(d.listTopics('g')[0].tags, ['薄荷', '陽光'], '端點的回覆與一般訊息一樣貢獻詞彙');
        assert.equal(sink.lines.some(line => ['薄荷', '陽光'].some(tag => line.includes(tag))), false, '標籤是內容的片段:不進日誌');
    } finally { await d.flushAll(); }
});

test('標籤跟著拆分走:父話題與子話題各自的詞;序列化的子樹(容器檔與 wire 的形狀)沒有標籤', async () => {
    await withDemuxer(async d => {
        await d.route('lp', msg('a1', 'alice', '薄荷要放陽台', 1000));
        await d.route('lp', msg('a2', 'alice', '薄荷需要澆水', 2000));
        await d.route('lp', msg('a3', 'alice', '陽台陽光都很足', 3000));
        await d.route('lp', msg('n1', 'bob', 'telescope orbit launch', 4000, 'a1'));
        await d.route('lp', msg('n2', 'bob', 'telescope orbit lens', 5000, 'a1'));
        await d.route('lp', msg('n3', 'bob', 'telescope cleaning lens', 6000, 'a1'));
        assert.deepEqual(d.listTopics('lp').map(t => [t.topicId, t.tags]), [
            ['t1', ['薄荷', '陽台']],
            ['t2', ['telescope', 'orbit', 'lens']]
        ], '拆分出來的子話題:標籤照樣數得到它自己的訊息(三則都有的 telescope、兩則有的 orbit 與 lens)');
        assert.deepEqual([...d.channels.get('lp').topics.get('t2').keywords],
            [['telescope', 3], ['orbit', 2], ['launch', 1], ['lens', 2], ['cleaning', 1]],
            '子話題的詞彙由遷入的三則重建(次數 = 含有這個詞的訊息數),不是只有新詞');
        const tree = await d.deserializeTopic(d.serializeTopic('lp', 't1'));
        assert.equal('tags' in tree.topic, false, '話題的資訊只有 TINF 的欄位');
        assert.equal('tags' in tree.children[0].topic, false);
    });
});

test('標籤不入容器檔:重新載入之後由訊息重算,結果相同', async () => {
    const dir = tmp('tags-');
    await withDemuxer(async d => {
        await d.route('g', msg('m1', 'amy', '薄荷需要多少陽光', 1000));
        await d.route('g', msg('m2', 'ben', '薄荷怎麼澆水', 2000));
        await d.route('g', msg('m3', 'amy', '薄荷陽光都要', 3000));
        await d.flushAll();
    }, new FileTopicStore({ dataDir: dir, logger: QUIET }));
    await withDemuxer(async d => {
        await d.ensureChannel('g');
        assert.deepEqual(d.listTopics('g').map(t => t.tags), [['薄荷', '陽光']]);
    }, new FileTopicStore({ dataDir: dir, logger: QUIET }));
});

test('ctx:話題摘要都帶標籤 —— listTopics、搜尋命中、匯出(Markdown 與 JSON)', async () => {
    const kernel = createKernel({ dataDir: tmp('tags-'), pluginsDirs: [], logger: QUIET });
    const ctx = new PluginContext({ pluginId: 'probe', hub: kernel.hub, demuxer: kernel.demuxer, log: () => {} });
    try {
        await kernel.start();
        await kernel.demuxer.route('c1', msg('m1', 'amy', '薄荷需要多少陽光', 1000));
        await kernel.demuxer.route('c1', msg('m2', 'ben', '薄荷怎麼澆水', 2000));
        await kernel.demuxer.route('c1', msg('m3', 'amy', '薄荷陽光都要', 3000));
        assert.deepEqual(ctx.listTopics('c1')[0].tags, ['薄荷', '陽光']);
        assert.deepEqual(ctx.searchTopics({ keyword: '澆水' })[0].tags, ['薄荷', '陽光']);
        assert.match(ctx.exportTopic('c1', 't1'), /^3 則 · 標籤:薄荷、陽光 · 參與者:amy、ben · 建立 /m);
        assert.deepEqual(JSON.parse(ctx.exportTopic('c1', 't1', { format: 'json' })).topic.tags, ['薄荷', '陽光']);
    } finally { await kernel.stop(); }
});
