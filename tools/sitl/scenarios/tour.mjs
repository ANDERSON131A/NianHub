// tour.mjs — 情境:展示流程
// 一段完整的體驗:人群聊開 → 擁有者點名助手 → 助手先回顧話題再作答 → 追問不必再點名 → 陌生人被靜默 → 時間到了,話題歸檔
import { crowd } from '../crowd.mjs';
import { agentReplies, archivedOf, topicOf } from './_helpers.mjs';

export default {
    id: 'tour',
    title: '展示流程',
    description: '人群聊開、擁有者點名、助手回顧話題再作答、追問不必再點名、時間到了話題歸檔',
    options: { agent: true },

    async run(bench) {
        bench.model.set('tools');
        for (const [i, line] of crowd('mix', 8, { seed: 3 }).entries()) {
            await bench.say(line.content, { who: line.who, id: `c${i + 1}` });
        }
        bench.topicsBefore = bench.kernel.demuxer.listTopics('general').length;

        await bench.say('@agent 薄荷要怎麼照顧?', { who: 'owner', id: 'q1' });
        const first = agentReplies(bench)[0];
        bench.firstId = first.id;
        await bench.say('>>那澆水呢?', { who: 'owner', id: 'q2', replyToId: first.id });
        await bench.say('>>我也想問', { who: 'stranger', id: 'q3', replyToId: first.id });

        await bench.advance('11m');
        await bench.say('晚餐吃什麼', { who: 'dave', id: 'n1' });
    },

    async check(t, bench, snap) {
        const replies = agentReplies(bench);
        t.equal(replies.length, 2, '助手留下兩則答案');
        t.deepEqual([snap.agent.tasks, snap.agent.done, snap.agent.denied], [2, 2, 1], '兩個任務完成;陌生人被擋下一次');
        t.equal(snap.model.calls, 4, '每個任務各呼叫模型兩次(要求回顧、看過觀察)');

        const [first, second] = replies;
        t.equal(topicOf(bench, 'general', 'q1'), topicOf(bench, 'general', first.id), '答案寫在點名那句所落的話題');
        t.equal(topicOf(bench, 'general', first.id), topicOf(bench, 'general', second.id), '追問與它的答案在同一個話題');
        t.equal(first.replyToId, 'q1', '答案引用被回答的那一句');
        t.deepEqual([first.meta.agent.steps, first.meta.agent.tools], [2, ['recall']], '先回顧話題(工具),再作答');
        t.match(first.content, /^我回顧了話題裡較早的 \d+ 則/, '答案的內容來自回顧的觀察');
        t.equal(second.replyToId, 'q2', '第二則答案引用觸發它的追問');
        const followUp = bench.kernel.demuxer.listTopics('general')
            .flatMap(topic => bench.kernel.demuxer.getTopicContext('general', topic.topicId, 500))
            .find(entry => entry.id === 'q2');
        t.deepEqual([followUp.replyToId, followUp.content.includes('@agent')],
            [bench.firstId, false], '追問以回覆鏈指向助手的答案、沒有再點名 —— 助手照樣回答');

        const stranger = bench.kernel.demuxer.listTopics('general')
            .flatMap(topic => bench.kernel.demuxer.getTopicContext('general', topic.topicId, 500))
            .find(entry => entry.id === 'q3');
        t.ok(stranger, '陌生人的那句話照常歸檔進話題');
        t.equal(snap.agent.done, 2, '陌生人沒有得到答案');

        t.ok(archivedOf(bench).includes(topicOf(bench, 'general', first.id)), '推進 11 分鐘後來了新訊息:這個話題歸檔');
        t.ok(bench.topicsBefore >= 2, `人群先聊出了多個話題(實際 ${bench.topicsBefore} 個),點名落在其中的薄荷話題`);
    }
};
