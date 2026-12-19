// agent-trigger.test.js — 觸發:T2 點名寫回同一話題 · T3 沒點名不回 · T4 忽略其他端點與活動 ·
// T5 自我迴圈 · T6 非擁有者 · 回覆鏈續談 · 連續訊息合併 · 第三人訊息
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';

import Endpoint from '../src/core/endpoints/Endpoint.js';
import { ACTIVITY_KIND } from '../src/core/box/entryFields.js';
import { fakeStdMsg } from './_helpers.js';
import { startAgent, ENDPOINT_ID } from './_agent-harness.mjs';

test('T2 點名觸發:一則回覆寫回同一話題,帶作者名、作者標記、引用與原平台的 origin', async () => {
    const h = await startAgent();
    try {
        h.say('@agent #echo 你好嗎', { id: 'm1' });
        const replies = await h.untilReplies();
        assert.equal(replies.length, 1);
        const reply = replies[0];
        assert.equal(reply.content, '你好嗎');
        assert.equal(reply.authorId, 'agent', 'Agent 佔一個作者名 —— 別人才點得到它');
        assert.equal(reply.authorEndpoint, ENDPOINT_ID, '作者標記是端點的完整 id');
        assert.equal(reply.replyToId, 'm1', '引用觸發的那一句');
        assert.deepEqual(reply.origin, { platform: 'test', channelId: 'general' }, '帶原平台的 origin');
        assert.match(reply.id, /^agent-[0-9a-z]+-[0-9a-z]+-1$/);
        assert.deepEqual(Object.keys(reply.meta), ['agent'], 'meta 只放統計');
        assert.deepEqual(Object.keys(reply.meta.agent).sort(), ['chunks', 'ms', 'steps', 'task', 'tools', 'v']);
        assert.equal(reply.meta.agent.steps, 1);
        assert.deepEqual(reply.meta.agent.tools, []);

        const topics = h.kernel.demuxer.listTopics('general');
        assert.equal(topics.length, 1, '回覆落在同一個話題');
        assert.equal(topics[0].msgCount, 2);
        assert.ok(topics[0].participants.includes('agent'), 'Agent 是話題的參與者');

        await h.settle();
        assert.ok(h.sent.some(s => s.topicId !== null && s.entry.id === reply.id), '平台端點認領到這一則');
        assert.equal(h.hook.requests.length, 1, '模型只被呼叫一次');
        assert.match(h.hook.requests[0].messages.at(-1).content, /\[owner\] @agent #echo 你好嗎$/);
        assert.equal(h.hook.stats.done, 1);
    } finally { await h.close(); }
});

test('T2 tag 信號:Agent 說過話之後,別人的點名會被內核歸到它最近的話題', async () => {
    const h = await startAgent();
    try {
        h.say('今晚想吃水餃', { id: 'a1' });
        await h.settle();
        // 第一次點名:Agent 還沒在這個頻道說過話,點名指向不到,話題由詞彙決定
        h.say('@agent #echo 好的', { id: 'a2' });
        const first = (await h.untilReplies())[0];
        const agentTopicId = h.kernel.demuxer.listTopics('general')
            .find(t => h.kernel.demuxer.getTopicContext('general', t.topicId, 50).some(e => e.id === first.id)).topicId;
        assert.ok(!h.kernel.demuxer.getTopicContext('general', agentTopicId, 50).some(e => e.id === 'a1'), '水餃那句在別的話題');

        h.say('無人機圖傳斷線', { id: 'a3' });
        await h.settle();
        const before = h.kernel.demuxer.listTopics('general').length;
        // 第二次點名:內容與 Agent 的話題沒有詞彙重疊,歸屬只可能來自 tag 信號
        h.say('@agent #echo 我在', { id: 'a5' });
        await h.untilReplies(2);
        const ids = h.kernel.demuxer.listTopics('general').map(t => t.topicId);
        assert.equal(ids.length, before, '這次點名歸入既有的話題');
        const agentTopic = h.kernel.demuxer.getTopicContext('general', agentTopicId, 50);
        assert.ok(agentTopic.some(e => e.id === 'a5'), '點名的那一句落在 Agent 的話題裡');
        assert.ok(agentTopic.some(e => e.content === '我在'), '回覆也在同一個話題');
    } finally { await h.close(); }
});

test('T3 沒點名:不回覆、不呼叫模型', async () => {
    const h = await startAgent();
    try {
        h.say('大家好');
        h.say('agent 你好');
        h.say('請 @agent 你好');
        await h.settle();
        assert.deepEqual(h.replies(), []);
        assert.equal(h.hook.requests.length, 0);
        assert.equal(h.hook.stats.tasks, 0);
    } finally { await h.close(); }
});

test('T4 別的端點的回覆與活動事件:一律不理,即使內容裡有點名', async () => {
    const h = await startAgent();
    try {
        let injected = 0;
        const other = new Endpoint('other:bot', 'fake');
        other.deliver = async (channelId, topicId, entries) => {
            if (injected > 0 || entries.length === 0) return;
            injected++;
            h.kernel.demuxer.append(channelId, topicId, {
                id: `inject-${injected}`, authorId: 'other', content: '@agent #echo 被別的端點操縱',
                timestamp: Date.now(), origin: entries[0].origin, authorEndpoint: 'other:bot'
            });
        };
        h.kernel.hub.register(other);

        h.say('一般對話');
        await h.settle();
        assert.equal(injected, 1, '別的端點有寫回');
        assert.deepEqual(h.replies(), [], 'Agent 沒有被別的端點的回覆觸發');
        assert.equal(h.hook.requests.length, 0);

        h.kernel.gateway.forward(fakeStdMsg({ content: null, kind: ACTIVITY_KIND, activity: 'join', target: 'stranger' }));
        await h.settle();
        assert.deepEqual(h.replies(), []);
        assert.equal(h.hook.requests.length, 0);
        assert.equal(h.hook.stats.tasks, 0);
    } finally { await h.close(); }
});

test('T5 自我迴圈:回覆裡含自己的名字,也只產生一則回覆、一次模型呼叫', async () => {
    const h = await startAgent();
    try {
        h.say('@agent #self');
        const replies = await h.untilReplies();
        assert.equal(replies[0].content, '@agent 我在這裡。', '回覆裡確實有點名');
        await h.settle();
        assert.equal(h.replies().length, 1, '自己的回覆不會再觸發自己');
        assert.equal(h.hook.requests.length, 1);
        assert.equal(h.hook.stats.tasks, 1);
        assert.equal(h.kernel.hub.circuitBroken, 0, '遠在熔斷之前就被擋下');
    } finally { await h.close(); }
});

test('T6 非擁有者點名:靜默並計數,不回覆、不呼叫模型', async () => {
    const h = await startAgent();
    try {
        h.say('@agent #echo 讓我試試', { who: 'stranger' });
        await h.settle();
        assert.deepEqual(h.replies(), []);
        assert.deepEqual(h.direct(), []);
        assert.equal(h.hook.requests.length, 0);
        assert.equal(h.hook.stats.denied, 1);
        assert.equal(h.hook.stats.tasks, 0);
    } finally { await h.close(); }
});

test('回覆鏈續談:回覆 Agent 先前的回覆,不必再點名', async () => {
    const h = await startAgent();
    try {
        h.say('@agent #echo 第一', { id: 'm1' });
        const first = (await h.untilReplies())[0];
        h.say('再說一次', { id: 'm2', replyToId: first.id });
        const replies = await h.untilReplies(2);
        assert.equal(replies[1].content, '收到,共 4 個字。');
        assert.equal(replies[1].replyToId, 'm2');
        assert.equal(h.hook.requests.length, 2);
        assert.ok(h.hook.requests[1].messages.some(m => m.role === 'assistant' && m.content === '第一'), '脈絡含自己先前的回覆');
    } finally { await h.close(); }
});

test('連續訊息合併:短時間內的兩次點名併成一個任務,回覆最後一句', async () => {
    const h = await startAgent();
    try {
        h.say('@agent #echo 甲', { id: 'm1' });
        h.say('@agent #echo 乙', { id: 'm2' });
        await h.settle();
        const replies = h.replies();
        assert.equal(replies.length, 1, '只回一則');
        assert.equal(replies[0].content, '乙');
        assert.equal(replies[0].replyToId, 'm2');
        assert.equal(h.hook.requests.length, 1, '只呼叫一次模型');
        assert.equal(h.hook.requests[0].messages.filter(m => m.role === 'user').length, 2, '模型看到兩句話');
    } finally { await h.close(); }
});

test('接入層不給訊息 id:每一次點名各自成立,不會被當成已涵蓋', async () => {
    const h = await startAgent();
    try {
        h.say('@agent #echo 第一次', { id: null });
        await h.untilReplies(1);
        h.say('@agent #echo 第二次', { id: null });
        const replies = await h.untilReplies(2);
        assert.deepEqual(replies.map(r => r.content), ['第一次', '第二次']);
        assert.equal(replies[1].replyToId, null, '觸發的那一句沒有 id,引用也就從缺');
        assert.equal(h.hook.requests.length, 2);
    } finally { await h.close(); }
});

test('第三人訊息:預設不送進模型;擁有者開啟之後才送', async () => {
    for (const [thirdParty, expected] of [['0', false], ['1', true]]) {
        const h = await startAgent({ AGENT_THIRD_PARTY_CONTEXT: thirdParty });
        try {
            h.say('這是第三人的一句話', { who: 'stranger', id: 's1' });
            await h.settle();
            h.say('@agent 你好', { id: 'm1', replyToId: 's1' });
            await h.untilReplies();
            const sent = h.hook.requests[0].messages.map(m => m.content).join('\n');
            assert.equal(sent.includes('這是第三人的一句話'), expected, `AGENT_THIRD_PARTY_CONTEXT=${thirdParty}`);
            assert.match(sent, /\[owner\] @agent 你好$/, '擁有者點名的那一句一定送');
        } finally { await h.close(); }
    }
});

test('過長的回覆:依段落切成多則,每一則都在上限內,引用只在第一則', async () => {
    const h = await startAgent({ AGENT_MAX_CHUNK_CHARS: '80' });
    try {
        const text = `${'春'.repeat(70)}\n\n${'夏'.repeat(70)}`;
        h.say(`@agent #echo ${text}`, { id: 'm1' });
        const replies = await h.untilReplies(2);
        assert.equal(replies.length, 2);
        assert.equal(replies.map(r => r.content).join(''), text, '切段不丟字');
        assert.ok(replies.every(r => r.content.length <= 80));
        assert.equal(replies[0].replyToId, 'm1');
        assert.equal(replies[1].replyToId, null);
        assert.equal(replies[0].meta.agent.chunks, 2);
        assert.equal(replies[1].meta, undefined, '統計只放在第一則');
        for (const r of replies) assert.equal(r.authorEndpoint, ENDPOINT_ID);
    } finally { await h.close(); }
});
