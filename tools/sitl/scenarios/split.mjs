// split.mjs — 情境:追問與合併
// 話題裡冒出一群新詞 → 自成一個子話題;之後的追問各自落在子話題或父話題。助手停用,看的是內核本身。
// 一次拆分至少要遷走 3 則(2026-12-16 起的預設):新詞群只有兩則時不拆,第三則一進來才拆
export default {
    id: 'split',
    title: '追問與合併',
    description: '話題裡冒出一群新詞就拆成子話題;拆開之後,子話題自己也參與計分',
    options: { agent: false },

    async run(bench) {
        await bench.say('薄荷陽台陽光', { who: 'alice', id: 's1' });
        await bench.say('薄荷澆水土壤', { who: 'alice', id: 's2' });
        await bench.say('陽台陽光肥料', { who: 'alice', id: 's3' });
        await bench.say('衛星空間望遠鏡', { who: 'bob', id: 's4', replyToId: 's1' });
        await bench.say('衛星軌道星系', { who: 'bob', id: 's5', replyToId: 's1' });
        await bench.say('衛星軌道照片', { who: 'erin', id: 's6' });
        await bench.say('薄荷澆水排水', { who: 'carol', id: 's7' });
        await bench.say('衛星軌道速度', { who: 'erin', id: 's8' });
    },

    async check(t, bench, snap) {
        const decisions = bench.observer.of('decision');
        t.deepEqual(decisions.map(e => `${e.id}:${e.decision}`),
            ['s1:new', 's2:join', 's3:join', 's4:reply', 's5:reply', 's6:join', 's7:join', 's8:join'],
            '判定依序:新話題 → 詞彙 ×2 → 回覆鏈 ×2 → 詞彙 ×4');

        const splits = bench.observer.of('split');
        t.equal(splits.length, 1, '拆分發生一次');
        t.equal(splits[0].parent, 't1', '父話題是原本的話題');
        t.equal(splits[0].child, 't2', '子話題是新的話題');
        t.deepEqual(splits[0].movedMsgIds, ['s4', 's5', 's6'],
            '屬於新詞群的三則遷到子話題:只有兩則(s4、s5)時不拆,第三則(s6)一進來就拆');
        t.ok(splits[0].novel.includes('衛星'), '新詞群裡有「衛星」');

        const topics = Object.fromEntries(snap.channels.general.structure.topics.map(topic => [topic.topicId, topic]));
        t.deepEqual(Object.fromEntries(Object.entries(topics).map(([id, topic]) => [id, topic.msgIds])),
            { t1: ['s1', 's2', 's3', 's7'], t2: ['s4', 's5', 's6', 's8'] }, '遷移之後,每一則都在它該在的話題');
        t.equal(topics.t2.depth, 1, '子話題的層級是 1');
        t.equal(topics.t2.parentId, 't1', '子話題記著父話題');
        const scoresOf = id => decisions.find(e => e.id === id).scores.map(s => `${s.topicId}:${s.coverage}`);
        t.deepEqual(scoresOf('s6'), ['t1:0.649'], '第三則進來時子話題還沒誕生:拆分在它落檔之後才發生');
        t.deepEqual(scoresOf('s7'), ['t1:0.649', 't2:0'], '追問原本的主題:落在父話題');
        t.deepEqual(scoresOf('s8'), ['t1:0', 't2:0.733'], '追問新詞群:子話題自己也參與計分 → 落在子話題');
    }
};
