// agent-control.test.js — T7 控制閘門:status 與 stop 不歸檔、直接回覆、永不進模型
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';

import { startAgent, waitFor } from './_agent-harness.mjs';

test('T7 status:不歸檔、直接回覆、不進模型;與第一方指令插件同場運作', async () => {
    const h = await startAgent({}, { firstParty: true });
    try {
        h.say('@agent status', { id: 'c1' });
        await h.settle();
        const direct = h.direct();
        assert.equal(direct.length, 1);
        assert.match(direct[0].content, /^助手狀態:進行中 0 · 任務 0/);
        assert.equal(direct[0].replyToId, 'c1');
        assert.equal(direct[0].authorEndpoint, 'agent:reply', '閘門的直接回覆以插件名標記作者');
        assert.equal(h.kernel.demuxer.listTopics('general').length, 0, '控制詞沒有進話題');
        assert.equal(h.hook.requests.length, 0, '控制詞不進模型');

        h.say('!ping');
        await h.settle();
        assert.ok(h.direct().some(e => e.content === '🏓 Pong!'), '第一方指令照常');
    } finally { await h.close(); }
});

test('T7 stop:中止進行中的任務,被停止的任務不寫回', async () => {
    const h = await startAgent();
    try {
        h.say('@agent stop', { id: 'c0' });
        await h.settle();
        assert.equal(h.direct().at(-1).content, '目前沒有進行中的任務。');

        h.say('@agent #delay 800 等一下', { id: 'm1' });
        await waitFor(() => h.hook.state.current);
        h.say('@agent stop', { id: 'c1' });
        await waitFor(() => h.hook.state.current === null);
        await h.settle(1000);
        assert.deepEqual(h.replies(), [], '被停止的任務沒有寫回');
        assert.ok(h.direct().some(e => e.content === '已停止目前的任務。'));
        assert.equal(h.hook.stats.stopped, 1);
        assert.equal(h.hook.stats.done, 0);

        // 停止之後恢復正常:新的點名照常處理
        h.say('@agent #echo 繼續', { id: 'm2' });
        assert.equal((await h.untilReplies())[0].content, '繼續');
    } finally { await h.close(); }
});

test('T7 非擁有者的控制詞:靜默並計數', async () => {
    const h = await startAgent();
    try {
        h.say('@agent status', { who: 'stranger' });
        h.say('@agent stop', { who: 'stranger' });
        await h.settle();
        assert.deepEqual(h.direct(), []);
        assert.equal(h.hook.stats.denied, 2);
    } finally { await h.close(); }
});

test('T7 冷啟動重播:線上會被閘門認領的控制詞,重播時同樣不進話題', async () => {
    const h = await startAgent({}, {
        history: { general: [
            { id: 'h1', authorId: 'owner', content: '@agent status', timestamp: 1000 },
            { id: 'h2', authorId: 'owner', content: '一般對話', timestamp: 2000 }
        ] }
    });
    try {
        h.say('後來的訊息', { id: 'm1' });
        await h.settle();
        const archived = h.kernel.demuxer.listTopics('general')
            .flatMap(t => h.kernel.demuxer.getTopicContext('general', t.topicId, 50)).map(e => e.id);
        assert.ok(archived.includes('h2'), '歷史裡的一般對話有還原');
        assert.ok(!archived.includes('h1'), '歷史裡的控制詞沒有還原');
    } finally { await h.close(); }
});
