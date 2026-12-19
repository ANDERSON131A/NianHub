// time.mjs — 情境:時間推進
// 話題閒置超過 10 分鐘就歸檔;回覆鏈能喚醒歸檔的話題。時間是模擬的:推進它,不必真的等
import { T0 } from '../clock.mjs';
import { archivedOf, recorder } from './_helpers.mjs';

export default {
    id: 'time',
    title: '時間推進',
    description: '話題閒置超過 10 分鐘就歸檔,回覆鏈能喚醒它 —— 時間是模擬的,推進它不必真的等',
    options: { agent: false },

    async run(bench) {
        const mark = recorder(bench);
        await bench.say('想在陽台種薄荷', { who: 'alice', id: 'a1' });
        await bench.say('無人機圖傳訊號斷線', { who: 'bob', id: 'b1' });
        mark('start');

        await bench.advance('11m');
        await bench.say('晚餐吃什麼', { who: 'dave', id: 'd1' });
        mark('after11');

        await bench.say('>>我也遇到斷線', { who: 'erin', id: 'e1', replyToId: 'b1' });
        mark('reply');

        await bench.advance('9m');
        await bench.say('早餐吃什麼', { who: 'frank', id: 'f1' });
        mark('after20');

        await bench.advance('2m');
        await bench.say('公車末班車幾點', { who: 'grace', id: 'g1' });
        mark('after22');

        await bench.advance('9m');
        await bench.say('週末去哪裡走走', { who: 'henry', id: 'h1' });
        mark('after31');
    },

    async check(t, bench, snap) {
        const archived = name => bench.steps[name].archived;
        t.deepEqual(archived('start'), [], '一開始沒有話題歸檔');
        t.deepEqual(archived('after11'), ['t1', 't2'], '推進 11 分鐘後來了新訊息:閒置超過 10 分鐘的兩個話題歸檔');
        t.deepEqual(archived('reply'), ['t1'], '回覆鏈是強信號:被回覆的話題從歸檔中喚醒,另一個照舊');
        t.deepEqual(archived('after20'), ['t1'], '才過 9 分鐘,還沒超過 10 分鐘:不歸檔');
        t.deepEqual(archived('after22'), ['t1', 't2'], '喚醒過的舊話題又閒置了 11 分鐘:再次歸檔;十分鐘前才活躍的話題照舊');
        t.deepEqual(archived('after31'), ['t1', 't2', 't3'], '再推進 9 分鐘:「早餐」的話題也閒置超過 10 分鐘了;最新的話題才 9 分鐘,照舊');

        const decisions = bench.observer.of('decision');
        t.deepEqual(decisions.map(e => `${e.id}:${e.decision}`),
            ['a1:new', 'b1:new', 'd1:new', 'e1:reply', 'f1:join', 'g1:new', 'h1:new'], '判定依序如預期');
        t.equal(decisions.find(e => e.id === 'f1').topicId, 't3', '「早餐吃什麼」靠詞彙歸入「晚餐吃什麼」的話題,順便讓它保持活著');

        t.equal(snap.now, T0 + 31 * 60_000, '模擬時間走了 31 分鐘,實際只花了不到一秒');
        const entries = bench.kernel.demuxer.listTopics('general')
            .flatMap(topic => bench.kernel.demuxer.getTopicContext('general', topic.topicId, 50));
        t.equal(entries.find(e => e.id === 'e1').timestamp, T0 + 11 * 60_000, '訊息的時間戳是它被說出來的模擬時刻');
        t.equal(entries.find(e => e.id === 'a1').timestamp, T0, '最早的那一則停在起點');
    }
};
