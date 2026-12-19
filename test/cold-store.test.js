// cold-store.test.js — 歸檔話題的記憶體上界與冷存(4.5 後半):
// 超過 maxMemoryEntries 時,最久沒動、而且已經落盤的歸檔話題先從記憶體釋放(內容在磁碟,索引與則數保留);
// 喚醒、搬移、落盤、loadArchivedEntries 都讀得回來 —— 資料一字不丟
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { after } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { FileTopicStore, MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { createLogger } from '../src/core/Logger.js';
import { TEST_DATA_DIR } from './_env.js';

const T0 = 1_700_000_000_000;
const QUIET = createLogger({ level: 'silent' });
const tmp = prefix => fs.mkdtempSync(path.join(TEST_DATA_DIR, prefix));
after(() => fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }));

const say = (id, content, at, extra = {}) => ({ id, authorId: 'u', content, timestamp: T0 + at * 1000, replyToId: null, ...extra });

// 一條規律的語料:每則都開新話題(詞彙零重疊)→ 時間一過全部歸檔。
// 驅逐的安全門是「已成功落盤」:先落盤再繼續聊,之後的歸檔話題才釋放得起
const makeDemuxer = (store, options = {}) => new TopicDemuxer({
    logger: QUIET, botId: 'bot', store,
    archiveTtlMs: 1, maxMemoryEntries: 4, ...options
});

// 前 4 則聊完、落盤;再聊 2 則 —— 上界 4,最舊的兩個已歸檔話題會被釋放
async function burstAndFlush(d) {
    for (let i = 0; i < 4; i++) await d.route('c', say(`m${i}`, `第${i}則的內容`, i * 10));
    await d.flushAll();
    for (let i = 4; i < 6; i++) await d.route('c', say(`m${i}`, `第${i}則的內容`, i * 10));
}

const evictedTopics = (d, channel = 'c') => [...d.channels.get(channel).topics.values()].filter(t => t.evicted);

test('記憶體上界:超過 maxMemoryEntries 時,最久沒動、已落盤的歸檔話題先釋放;索引與則數保留;0 = 不啟用', async () => {
    const d = makeDemuxer(new MemoryTopicStore());
    await burstAndFlush(d);
    const evicted = evictedTopics(d);
    assert.equal(evicted.length, 2, `最舊的兩個已歸檔話題被釋放(實際 ${evicted.length})`);
    assert.deepEqual(evicted.map(t => t.topicId), ['t1', 't2'], '最久沒動的先釋放');
    for (const t of evicted) {
        assert.deepEqual(t.msgs, [], '釋放的話題不留內容');
        assert.equal(t.evictedCount, 1, '則數保留');
    }
    // 則數的摘要正確(驅逐的不歸零;驅逐期間排隊的照加)
    assert.deepEqual(d.listTopics('c').map(t => t.msgCount).sort((a, b) => b - a), [1, 1, 1, 1, 1, 1]);
    // 冪等不受影響:同一個 id 再 route 一次 → dedup
    const again = await d.route('c', say('m0', '第0則的內容', 0));
    assert.equal(again.deduplicated, true);
    // 尚未落盤的話題不釋放(釋放就會丟資料)
    const dirtyTopic = [...d.channels.get('c').topics.values()].find(t => t.dirty);
    assert.equal(dirtyTopic.evicted, undefined, '內容還沒落盤的話題不釋放');
    // 上界 0 = 不啟用
    const off = makeDemuxer(new MemoryTopicStore(), { maxMemoryEntries: 0 });
    await burstAndFlush(off);
    assert.equal(evictedTopics(off).length, 0, '預設不釋放');
});

test('逐則查詢:被釋放的話題讀回之前是空的;loadArchivedEntries 讀回後一字不差', async () => {
    const d = makeDemuxer(new MemoryTopicStore());
    await burstAndFlush(d);
    const evictedId = evictedTopics(d)[0].topicId;
    assert.deepEqual(d.getTopicContext('c', evictedId, 10), [], '被釋放的話題:讀回之前是空的');
    assert.equal(d.searchTopics({ keyword: '第0則' }).length, 0, '搜尋跳過被釋放的話題');
    assert.equal(d.listTopics('c').find(t => t.topicId === evictedId).msgCount, 1, '則數摘要仍正確');
    // 讀回
    const loaded = await d.loadArchivedEntries('c');
    assert.equal(loaded, 2, '全部被釋放的都讀回');
    const ctx = d.getTopicContext('c', evictedId, 10);
    assert.equal(ctx.length, 1);
    assert.equal(ctx[0].content, '第0則的內容');
    assert.equal(d.searchTopics({ keyword: '第0則' }).length, 1, '讀回之後搜尋找得到');
    // 指定 topicId 只讀那一個
    const d2 = makeDemuxer(new MemoryTopicStore());
    await burstAndFlush(d2);
    const both = evictedTopics(d2).map(t => t.topicId);
    await d2.loadArchivedEntries('c', both[0]);
    assert.deepEqual(evictedTopics(d2).map(t => t.topicId), [both[1]], '沒指定的話題維持被釋放');
});

test('落盤不缺:被釋放的話題在 flush 之前讀回,重啟之後內容完整', async () => {
    const dir = tmp('cold-');
    const store = new FileTopicStore({ dataDir: dir, logger: QUIET });
    const d = makeDemuxer(store);
    await burstAndFlush(d);
    assert.equal(evictedTopics(d).length, 2);
    await d.flushAll();                                       // flush 之前先把被驅逐的讀回來
    const d2 = makeDemuxer(store);
    await d2.ensureChannel('c');
    const restored = d2.listTopics('c').map(t => t.msgCount).sort((a, b) => b - a);
    assert.deepEqual(restored, [1, 1, 1, 1, 1, 1], '六則都在');
    // 逐則核對:內容一字不差
    for (let i = 0; i < 6; i++) {
        const topicId = d2.listTopics('c').find(t => t.msgCount === 1 && d2.getTopicContext('c', t.topicId, 10)[0]?.id === `m${i}`)?.topicId;
        assert.ok(topicId, `m${i} 還在`);
        assert.equal(d2.getTopicContext('c', topicId, 10)[0].content, `第${i}則的內容`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
});

test('驅逐期間排到的新 entry:讀回時排在磁碟內容之後', async () => {
    const d = makeDemuxer(new MemoryTopicStore());
    await burstAndFlush(d);
    const evicted = evictedTopics(d)[0];
    // 喚醒(回覆它的內容):topic.archived 解除、新 entry 排在 pending
    await d.route('c', say(`wake-1`, '第0則的內容的追問', 600, { replyToId: 'm0' }));
    assert.equal(evicted.archived, false, '喚醒解除歸檔');
    assert.equal(evicted.evicted, true, '內容仍在磁碟上(pending 排隊中)');
    await d.flushAll();
    const ctx = d.getTopicContext('c', evicted.topicId, 10);
    assert.deepEqual(ctx.map(e => e.content), ['第0則的內容', '第0則的內容的追問'], '磁碟內容在前、新 entry 在後');
});

test('搬移:來源或目標被驅逐時先讀回;serializeTopic 對被驅逐的話題明確拒絕', async () => {
    const d = makeDemuxer(new MemoryTopicStore());
    await burstAndFlush(d);
    const evictedId = evictedTopics(d)[0].topicId;
    const activeId = d.listTopics('c').find(t => !t.archived).topicId;
    // serializeTopic:明確拒絕(不悄悄送半份)
    assert.throws(() => d.serializeTopic('c', evictedId), /loadArchivedEntries/);
    // 搬移:自動讀回
    const moved = await d.moveEntry('c', 'm0', activeId);
    assert.deepEqual(moved, { channelId: 'c', entryId: 'm0', from: evictedId, to: activeId });
    const ctx = d.getTopicContext('c', activeId, 10);
    assert.ok(ctx.some(e => e.id === 'm0'), '搬過來的內容讀得到');
    assert.equal(d.getTopicContext('c', evictedId, 10).length, 0, '來源話題的其餘內容維持被驅逐');
});
