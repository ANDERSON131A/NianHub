// hub.mjs — 情境:信息機場
// 兩個頻道、三群人:內核只靠詞彙,把交錯的對話分進各自的話題。助手停用,看的是內核本身
import { crowd, crowdLines } from '../crowd.mjs';

export default {
    id: 'hub',
    title: '信息機場',
    description: '兩個頻道、三群人:內核只靠詞彙,把交錯的對話分進各自的話題',
    options: { agent: false },

    async run(bench) {
        const mix = crowd('mix', 24);
        for (const [i, line] of mix.entries()) await bench.say(line.content, { who: line.who, id: `c${i + 1}` });
        for (const [i, line] of crowdLines({ themes: ['kitchen'], count: 6 }).entries()) {
            await bench.say(line.content, { who: line.who, channel: 'kitchen', id: `k${i + 1}` });
        }
        bench.themes = Object.fromEntries(mix.map((line, i) => [`c${i + 1}`, line.theme]));
    },

    async check(t, bench, snap) {
        t.equal(Object.values(snap.tally).reduce((n, v) => n + v, 0), 30, '30 則訊息全部完成判定');
        t.equal(snap.tally.dedup ?? 0, 0, '沒有重複的訊息');
        t.deepEqual(bench.observer.tally('general'), { new: 5, join: 19 }, 'general:5 則開新話題,其餘 19 則靠詞彙歸併');

        const general = snap.channels.general.structure.topics;
        t.equal(general.reduce((n, topic) => n + topic.msgIds.length, 0), 24, 'general 的 24 則都在話題裡');
        t.ok(general.length >= 2, `分得出多個話題(實際 ${general.length} 個,其中子話題 ${general.filter(topic => topic.depth > 0).length} 個)`);
        let mixed = 0;
        for (const topic of general) {
            if (new Set(topic.msgIds.map(id => bench.themes[id])).size > 1) mixed++;
        }
        t.equal(mixed, 0, '沒有任何話題同時收到兩個主題的訊息');

        const kitchen = snap.channels.kitchen.structure.topics;
        t.equal(kitchen.reduce((n, topic) => n + topic.msgIds.length, 0), 6, 'kitchen 的 6 則都在話題裡');
        t.ok(kitchen.length >= 1, `單一主題的頻道自成話題(實際 ${kitchen.length} 個)`);
        t.equal(snap.channels.kitchen.structure.topics.some(topic => topic.msgIds.some(id => id.startsWith('c'))), false, '頻道之間互不相通');

        t.equal(snap.counters.hub.circuitBroken, 0, '沒有熔斷');
        t.equal(snap.counters.hub.errors, 0, '匯流排沒有錯誤');
        t.equal(snap.counters.gates.claimed, 0, '沒有訊息被閘門認領');
        t.equal(snap.agent, null, '助手停用:不註冊端點');
    }
};
