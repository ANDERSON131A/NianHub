// terms.test.js — 取詞衛生與詞彙提取(純函數 + 路由回歸)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';

import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import * as DemuxerModule from '../src/core/context/TopicDemuxer.js';
import * as Lexical from '../src/core/context/terms.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';

const { extractTerms, stripNoise, extractMentions } = Lexical;

const T0 = 1_700_000_000_000;
const has = (terms, word) => terms.includes(word);

// ── 純函數 ───────────────────────────────────────────────────
test('stripNoise:網址、@提及、角括號平台標記以空格取代', () => {
    assert.equal(stripNoise('看這個 https://example.com/guide?a=1 很詳細'), '看這個   很詳細');
    assert.equal(stripNoise(' www.menu.example.com/hotpot '), '   ');
    assert.equal(stripNoise('寄到 mailto:alice@example.com 給我'), '寄到   給我');
    assert.equal(stripNoise('<@123456789012345678> 你好 <:kekw:123456789012345678>'), '  你好  ');
    assert.equal(stripNoise('@alice 腳本寫好了嗎'), '  腳本寫好了嗎');
    assert.equal(stripNoise('沒有雜訊的一句話'), '沒有雜訊的一句話');
    assert.equal(stripNoise(null), '');
    // 網址本體不含 CJK 與全形字元:緊接在後面的文字屬於內容
    assert.equal(stripNoise('文件https://example.com/guide，請看'), '文件 ，請看');
});

test('extractTerms:雜訊不進詞彙;純數字剔除;相鄰文字不黏成假雙字詞', () => {
    const terms = extractTerms('看這個https://example.com/guide很詳細');
    for (const bad of ['https', 'example', 'com', 'guide']) {
        assert.equal(has(terms, bad), false, `網址片段不得成詞:${bad}`);
    }
    assert.equal(has(terms, '看這'), true);
    assert.equal(has(terms, '詳細'), true);
    assert.equal(has(terms, '個很'), false, '網址兩側的字不因移除而相黏');

    const digits = extractTerms('會議在 2024 年 10 月 5 日 14:30');
    assert.equal(has(digits, '2024'), false);
    assert.equal(has(digits, '10'), false);
    assert.equal(has(digits, '14'), false);
    assert.equal(has(digits, '30'), false);
    assert.equal(has(digits, '會議'), true);
    assert.equal(has(extractTerms('v2 rc1 3d'), 'v2'), true, '含字母的英數詞照常保留');

    const emoji = extractTerms('今天天氣很好 <:kekw:123456789012345678>');
    assert.equal(has(emoji, 'kekw'), false, '自訂表情的名稱不成詞');
    assert.equal(has(emoji, '123456789012345678'), false, '自訂表情的識別碼不成詞');
    assert.equal(has(emoji, '天氣'), true);
});

test('取詞衛生與 tag 信號共用同一個提及樣式', () => {
    const text = '＠alice 与 @bob-2 一起';
    assert.deepEqual(extractMentions(text), ['alice', 'bob-2']);
    const terms = extractTerms(text);
    assert.equal(has(terms, 'alice'), false);
    assert.equal(has(terms, 'bob'), false);
});

test('topTerms:只取重複出現的詞;次數多的在前、平手時先出現的在前;最多 5 個', () => {
    const counts = [['陽台', 3], ['薄荷', 5], ['在陽', 1], ['澆水', 3], ['陽光', 2], ['土壤', 2], ['肥料', 2], ['排水', 2]];
    assert.deepEqual(Lexical.topTerms(new Map(counts)), ['薄荷', '陽台', '澆水', '陽光', '土壤']);
    assert.deepEqual(Lexical.topTerms(new Map(counts), { limit: 2 }), ['薄荷', '陽台']);
    assert.deepEqual(Lexical.topTerms(new Map(counts), { minCount: 4 }), ['薄荷']);
    assert.deepEqual(Lexical.topTerms(new Map([['在陽', 1], ['台種', 1]])), [], '只出現一次的詞多半是跨詞邊界的碎片');
    assert.deepEqual(Lexical.topTerms(new Map()), []);
    assert.equal(Lexical.TAG_MIN_COUNT, 2);
    assert.equal(Lexical.TAG_LIMIT, 5);
});

// ── 路由回歸 ─────────────────────────────────────────────────
test('兩則帶連結的無關訊息各自成話題(取詞衛生前因共用 https / com 而歸併)', async () => {
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    await d.classify('link', { id: 'a', authorId: 'alice', content: '這份文件很詳細 https://example.com/guide', timestamp: T0 });
    await d.classify('link', { id: 'b', authorId: 'bob',   content: '晚餐想吃火鍋 www.menu.example.com/hotpot', timestamp: T0 + 1000 });
    assert.equal(d.listTopics('link').length, 2);
});

test('兩則只共用同一個自訂表情的訊息各自成話題', async () => {
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    await d.classify('emoji', { id: 'a', authorId: 'alice', content: '今天天氣很好 <:kekw:123456789012345678>', timestamp: T0 });
    await d.classify('emoji', { id: 'b', authorId: 'bob',   content: '明天要去爬山 <:kekw:123456789012345678>', timestamp: T0 + 1000 });
    assert.equal(d.listTopics('emoji').length, 2);
});

test('取詞衛生不影響 tag 信號:@提及仍歸入被點名者的話題', async () => {
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    const aliceTid = await d.classify('tag', { id: 'a', authorId: 'alice', content: '討論部署流程', timestamp: T0 });
    await d.classify('tag', { id: 'x', authorId: 'carol', content: 'minecraft村莊生存', timestamp: T0 + 500 });
    const bobTid = await d.classify('tag', { id: 'b', authorId: 'bob', content: '@alice 腳本寫好了嗎', timestamp: T0 + 1000 });
    assert.equal(bobTid, aliceTid);
    assert.equal(d.listTopics('tag').length, 2);
});

test('連結重疊不觸發階層拆分', async () => {
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    const script = ['想架一台新的伺服器來跑服務', '伺服器主機規格要怎麼選', '伺服器架設的教學我看完了', '伺服器機櫃也要整理', '伺服器系統用哪個發行版'];
    for (const [i, content] of script.entries()) {
        await d.classify('split', { id: `s${i}`, authorId: 'u1', content, timestamp: T0 + i * 1000 });
    }
    // 尾窗內兩則訊息只共用一個網域:取詞衛生後沒有共同詞彙 → 各自是新話題,原話題不被拆分
    await d.classify('split', { id: 'x', authorId: 'u2', content: '晚餐吃火鍋 https://example.com/a', timestamp: T0 + 10000 });
    await d.classify('split', { id: 'y', authorId: 'u3', content: '週末去爬山 https://example.com/b', timestamp: T0 + 11000 });
    const topics = d.listTopics('split');
    assert.equal(topics.filter(t => t.depth > 0).length, 0, '原話題沒有誕生子話題');
    assert.equal(topics.find(t => t.topicId === 't1').msgCount, 5, '原話題五則完整保留');
});

test('相容再匯出:TopicDemuxer.js 仍提供取詞與問句偵測的具名匯出(早期呼叫端不受影響)', () => {
    for (const name of ['stripNoise', 'extractTerms', 'isQuestion', 'extractMentions']) {
        assert.equal(DemuxerModule[name], Lexical[name], name);
    }
});
