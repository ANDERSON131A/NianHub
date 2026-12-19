// mention.mjs — 情境:點名與歸類
// 分群的信號按「指向強度」排序:回覆鏈 → 點名 → 問答 → 詞彙 → 全新話題。助手停用,看的是內核本身
export default {
    id: 'mention',
    title: '點名與歸類',
    description: '回覆鏈、點名與詞彙:每一句話憑著最強的那個信號,落在該落的話題',
    options: { agent: false },

    async run(bench) {
        await bench.say('想在陽台種薄荷', { who: 'alice', id: 'a1' });
        await bench.say('無人機圖傳訊號斷線', { who: 'bob', id: 'b1' });
        await bench.say('請 @alice 一起種嗎?', { who: 'bob', id: 'x1' });
        await bench.say('＠alice 我也要', { who: 'carol', id: 'x2' });
        await bench.say('@nobody 你好', { who: 'dave', id: 'x3' });
        await bench.say('>>我也遇到斷線', { who: 'erin', id: 'x4', replyToId: 'b1' });
        await bench.say('薄荷需要多少陽光', { who: 'frank', id: 'x5' });
    },

    async check(t, bench, snap) {
        const decisions = bench.observer.of('decision');
        t.deepEqual(decisions.map(e => `${e.id}:${e.decision}`),
            ['a1:new', 'b1:new', 'x1:tag', 'x2:tag', 'x3:new', 'x4:reply', 'x5:join'],
            '判定依序:新話題 ×2 → 點名 ×2 → 新話題 → 回覆鏈 → 詞彙');

        const topics = Object.fromEntries(snap.channels.general.structure.topics.map(topic => [topic.topicId, topic.msgIds]));
        t.deepEqual(topics, { t1: ['a1', 'x1', 'x2', 'x5'], t2: ['b1', 'x4'], t3: ['x3'] }, '每一句話落在該落的話題');

        t.equal(decisions.find(e => e.id === 'x1').topicId, 't1', '點名出現在句子中間也算:歸入被點名者最近的話題');
        t.equal(decisions.find(e => e.id === 'x2').topicId, 't1', '全形的「＠」同樣算點名');
        t.equal(decisions.find(e => e.id === 'x3').topicId, 't3', '點名一個沒發過言的名字:沒有「最近的話題」可歸,另開話題');
        t.equal(decisions.find(e => e.id === 'x4').topicId, 't2', '回覆鏈是最強的信號:回到被回覆那句的話題');
        t.equal(decisions.find(e => e.id === 'x5').topicId, 't1', '詞彙歸併:沒點名也沒有回覆鏈,靠詞彙歸入');
        t.equal(decisions.find(e => e.id === 'x5').scores.find(s => s.topicId === 't1').coverage, 0.143,
            '覆蓋率:7 個詞裡命中 1 個就足以歸入');
        t.equal(snap.counters.hub.errors, 0, '匯流排沒有錯誤');
    }
};
