// limits.mjs — 情境:期限與額度
// 模型很慢、同一話題問太多次、每小時的額度用完 —— 助手各有各的停法。時間推進之後,額度恢復
// 期限(300 毫秒)是真實計時器;額度與任務數的時間窗讀模擬時鐘 —— 所以推進時間就能看到它們重置
import { agentReplies, recorder } from './_helpers.mjs';

const NOTICE_TIMEOUT = '⏱ 這一題沒能在期限內答完。';
const NOTICE_BUSY = '這個話題剛才的任務有點多,稍後再試。';
const NOTICE_BUDGET = '模型呼叫額度已用完,稍後再試。';

export default {
    id: 'limits',
    title: '期限與額度',
    description: '模型很慢、同一話題問太多次、每小時額度用完:助手各有各的停法,時間推進之後恢復',
    options: {
        agentConfig: { AGENT_DEADLINE_MS: '300', AGENT_MAX_CALLS_PER_HOUR: '3', AGENT_MAX_TASKS_PER_TOPIC: '2' }
    },

    async run(bench) {
        const mark = recorder(bench);
        const ask = (id, text) => bench.say(text, { id, channel: 'ask' });

        bench.model.set('slow', { delayMs: 5000 });                    // 遠超過 300 毫秒的期限
        await ask('q1', '@agent 第一題:薄荷怎麼種');
        mark('slow');

        bench.model.set('normal');
        await ask('q2', '@agent 第二題:薄荷怎麼澆水');
        mark('q2');
        await ask('q3', '@agent 第三題:薄荷的土壤');
        mark('q3');
        await ask('q4', '@agent 第四題:薄荷的陽光');
        mark('q4');

        await bench.advance('11m');                                    // 每話題任務數的時間窗(10 分鐘)過了
        await ask('q5', '@agent 第五題:薄荷的花盆');
        mark('q5');
        await ask('q6', '@agent 第六題:薄荷的肥料');
        mark('q6');

        await bench.advance('61m');                                    // 每小時額度的時間窗過了
        await ask('q7', '@agent 第七題:薄荷的排水');
        mark('q7');
    },

    async check(t, bench, snap) {
        const step = name => bench.steps[name];
        t.equal(step('slow').stats.timeouts, 1, '模型太慢:期限一到,任務以逾時結束');
        t.deepEqual(step('slow').notices, [`q1:${NOTICE_TIMEOUT}`], '逾時通知走直接回覆,不進話題');
        t.equal(step('slow').replies, 0, '逾時的任務沒有留下半個答案');
        t.equal(step('slow').calls, 1, '模型被呼叫了一次');

        t.deepEqual([step('q2').stats.done, step('q2').calls], [1, 2], '模型恢復正常:任務完成');
        t.deepEqual([step('q3').stats.tasks, step('q3').calls], [2, 2], '同一話題第 3 個任務被擋下:模型零呼叫');
        t.deepEqual(step('q3').notices, [`q1:${NOTICE_TIMEOUT}`, `q3:${NOTICE_BUSY}`], '被擋下時通知一次');
        t.deepEqual([step('q4').stats.tasks, step('q4').notices.length], [2, 2], '同一類通知,一分鐘內不重複');

        t.deepEqual([step('q5').stats.tasks, step('q5').stats.done, step('q5').calls], [3, 2, 3], '推進 11 分鐘後:每話題的任務數恢復');
        t.deepEqual([step('q6').stats.failures, step('q6').calls], [1, 3], '每小時 3 次的額度用完:模型零呼叫');
        t.deepEqual(step('q6').notices, [`q1:${NOTICE_TIMEOUT}`, `q3:${NOTICE_BUSY}`, `q6:${NOTICE_BUDGET}`], '額度用完的通知一次');

        t.deepEqual([step('q7').stats.done, step('q7').calls], [3, 4], '再推進 61 分鐘:額度恢復,任務完成');
        t.equal(step('q7').notices.length, 3, '成功與否的每一次失敗,各通知一次,沒有多餘的');

        const replies = agentReplies(bench, 'ask');
        t.equal(replies.length, 3, '話題裡只有三則答案');
        t.deepEqual(replies.map(reply => reply.replyToId), ['q2', 'q5', 'q7'], '每則答案引用它所回答的那一句');
        t.equal(snap.counters.hub.errors, 0, '助手的失敗不外溢到匯流排');
    }
};
