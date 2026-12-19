// discipline.mjs — 情境:人群的紀律
// 陌生人點名、人群閒聊、兩個互相回應的端點 —— 助手自成一格,內核的熔斷器擋住失控的迴圈
import Endpoint from '../../../src/core/endpoints/Endpoint.js';
import { crowd } from '../crowd.mjs';
import { agentReplies, recorder } from './_helpers.mjs';

// 會回應別人的端點:兩個這樣的端點互相回應,就是一個沒人喊停的迴圈
function echoEndpoint(bench, id, counter) {
    return new (class extends Endpoint {
        constructor() { super(id, 'echo'); }
        async deliver(channelId, topicId, entries) {
            for (const entry of entries) {
                if (entry.kind) continue;
                counter.n++;
                bench.kernel.demuxer.append(channelId, topicId, {
                    id: `echo-${counter.n}`, authorId: id, content: `回聲(${counter.n})`,
                    authorEndpoint: id, timestamp: Date.now()
                });
            }
        }
    })();
}

export default {
    id: 'discipline',
    title: '人群的紀律',
    description: '陌生人點名、人群閒聊、兩個互相回應的端點:助手不受影響,熔斷器擋住失控的迴圈',
    options: { agent: true },

    async run(bench) {
        const mark = recorder(bench);

        for (let i = 1; i <= 5; i++) {
            await bench.say(`@agent 幫我回答第 ${i} 題`, { who: `stranger${i}`, channel: 'ask', id: `s${i}` });
        }
        mark('strangers');

        for (const [i, line] of crowd('mix', 8).entries()) {
            await bench.say(line.content, { who: line.who, id: `c${i + 1}` });
        }
        mark('crowd');

        const counter = { n: 0 };
        bench.kernel.hub.register(echoEndpoint(bench, 'echo:a', counter));
        bench.kernel.hub.register(echoEndpoint(bench, 'echo:b', counter));
        await bench.say('開始迴圈', { id: 'm1', channel: 'loop' });
        bench.echo = counter.n;
        mark('loop');
        // 熔斷只擋住那一個話題;會回應的端點還在,下一句人類訊息又會引爆一次 —— 收掉它們
        await bench.kernel.hub.unregister('echo:a');
        await bench.kernel.hub.unregister('echo:b');

        await bench.say('@agent 迴圈之後,助手還好嗎?', { who: 'owner', channel: 'ask', id: 'q1' });
        mark('after');
    },

    async check(t, bench, snap) {
        const step = name => bench.steps[name];
        t.deepEqual([step('strangers').stats.denied, step('strangers').stats.tasks, step('strangers').calls, step('strangers').notices.length],
            [5, 0, 0, 0], '名單之外的人點名五次:靜默並計數,模型零呼叫,也沒有任何回覆');

        t.deepEqual([step('crowd').stats.tasks, step('crowd').calls], [0, 0], '人群閒聊八則:助手一個任務都沒起');

        const hub = snap.counters.hub;
        t.equal(hub.circuitBroken, 1, '兩個端點互相回應:熔斷器跳了一次');
        t.ok(bench.echo >= 64 && bench.echo <= 70, `迴圈在熔斷時停下:端點回覆 ${bench.echo} 則(上限 64)`);
        t.equal(hub.errors, 1, '熔斷記了一次錯誤');
        t.match(bench.kernel.hub.errors[0].message, /熔斷/, '錯誤訊息說明了原因');
        t.deepEqual([step('loop').stats.tasks, step('loop').calls], [0, 0], '迴圈期間,助手的端點不理別的端點的回覆');
        t.equal(snap.channels.loop.structure.topics.length, 1, '迴圈沒有擴散到別的話題');

        t.deepEqual([step('after').stats.tasks, step('after').stats.done, step('after').calls], [1, 1, 1], '迴圈之後,擁有者點名照常');
        t.equal(agentReplies(bench, 'ask').length, 1, '助手在 ask 頻道留下唯一的一則答案');
    }
};
