// agent-config.test.js — 啟用開關、設定缺漏的處置、純函數(觸發 / 控制詞 / 切段 / 參數驗證)
// 受測對象是第一方插件 plugins.d/agent.mjs(外掛的介面卡模組另見 agent-module.test.js)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';

import agent, { readConfig, parseTrigger, repliesToAgent, controlVerb, splitText, validateArgs } from '../plugins.d/agent.mjs';
import { startAgent } from './_agent-harness.mjs';

const BASE = { AGENT_ENABLED: '1', AGENT_OWNER_IDS: 'owner' };

test('T1 未啟用:不註冊端點與閘門,核心照常運作', async () => {
    const h = await startAgent({ AGENT_ENABLED: '0' });
    try {
        const entry = h.loaded.plugins.find(p => p.id === 'agent');
        assert.ok(entry, '插件有載入');
        assert.deepEqual(entry.endpoints, []);
        assert.deepEqual(entry.gates, []);
        assert.equal(h.hook, null, '停用時不留測試掛鉤');
        h.say('@agent 你好');
        await h.settle();
        assert.deepEqual(h.replies(), []);
        assert.equal(h.kernel.demuxer.listTopics('general').length, 1, '訊息照常歸檔');
    } finally { await h.close(); }
});

test('T1 設定缺漏:啟動時說一次、不註冊任何東西,內核與其他插件照常', async () => {
    for (const [overrides, expected] of [
        [{ AGENT_OWNER_IDS: '' }, /AGENT_OWNER_IDS 未設定/],
        [{ AGENT_NAME: 'bad name!' }, /AGENT_NAME 須為/],
        [{ AGENT_ADAPTER: 'magic' }, /AGENT_ADAPTER 須為/],
        [{ AGENT_ADAPTER: 'module' }, /AGENT_ADAPTER=module 需要 AGENT_ADAPTER_MODULE/],
        [{ AGENT_DEADLINE_MS: '10' }, /AGENT_DEADLINE_MS 須為/]
    ]) {
        const h = await startAgent(overrides, { firstParty: true });
        try {
            const entry = h.loaded.plugins.find(p => p.id === 'agent');
            assert.deepEqual(entry.endpoints, [], JSON.stringify(overrides));
            assert.deepEqual(entry.gates, [], JSON.stringify(overrides));
            assert.equal(h.logs.filter(line => expected.test(line)).length, 1, `只說一次:${expected}`);
            // 第一方指令插件不受影響:指令照常運作
            h.say('!ping');
            await h.settle();
            assert.ok(h.direct().some(e => e.content === '🏓 Pong!'), '第一方指令插件的閘門照常');
        } finally { await h.close(); }
    }
});

test('manifest:宣告 id、ancp 與已知的能力詞彙', () => {
    assert.equal(agent.id, 'agent');
    assert.equal(agent.ancp, '1.0');
    assert.equal(typeof agent.setup, 'function');
    assert.ok(['endpoints', 'gates', 'reply', 'topics'].every(name => agent.capabilities.includes(name)));
});

test('readConfig 是純函數:停用時早早返回,啟用時給出有界的預設值', () => {
    assert.deepEqual(readConfig({}), { enabled: false });
    assert.deepEqual(readConfig({ AGENT_ENABLED: 'yes' }), { enabled: false });
    const cfg = readConfig(BASE);
    assert.equal(cfg.name, 'agent');
    assert.deepEqual(cfg.ownerIds, ['owner']);
    assert.equal(cfg.adapter, 'script');
    assert.equal(cfg.adapterModule, '');
    assert.equal(cfg.deadlineMs, 6000);
    assert.equal(cfg.maxSteps, 4);
    assert.equal(cfg.maxCallsPerHour, 30);
    assert.equal(cfg.thirdPartyContext, false, '第三人的訊息預設不送模型');
    assert.equal(cfg.dryRun, false);
    const env = { ...BASE, UP70_DRY_RUN: '1', UP70_DATA_DIR: '/tmp/x' };
    const before = JSON.stringify(env);
    const dry = readConfig(env);
    assert.equal(JSON.stringify(env), before, '輸入不被修改');
    assert.equal(dry.dryRun, true);
    assert.ok(dry.stateDir.endsWith('agent-state'), '任務日誌落在資料目錄之下');
    assert.equal(readConfig({ ...BASE, AGENT_DEADLINE_MS: '999' }).deadlineMs, 999);
    assert.throws(() => readConfig({ ...BASE, AGENT_DEADLINE_MS: '60000.5' }), /AGENT_DEADLINE_MS 須為/);
    // 關機預告(K-a)落地之後,上限放寬到 10 分鐘;預設不變
    assert.equal(readConfig({ ...BASE, AGENT_DEADLINE_MS: '600000' }).deadlineMs, 600000);
    assert.throws(() => readConfig({ ...BASE, AGENT_DEADLINE_MS: '600001' }), /AGENT_DEADLINE_MS 須為/);
    assert.throws(() => readConfig({ ...BASE, AGENT_MAX_STEPS: '0' }), /AGENT_MAX_STEPS 須為/);
});

test('parseTrigger:人類訊息且開頭點名才算;端點的回覆、活動、點名不在開頭都不算', () => {
    const human = { id: 'm1', authorId: 'owner', content: '@agent 你好', authorEndpoint: undefined };
    const hit = parseTrigger(human, 'agent');
    assert.equal(hit.text, '你好');
    assert.equal(hit.entry, human);
    // 名稱之後是空白、標點(半形與全形)或結尾
    for (const content of ['@agent,你好', '@agent。你好', '＠agent 你好', '@AGENT 你好', '  @agent 你好']) {
        assert.ok(parseTrigger({ id: 'x', authorId: 'a', content }, 'agent'), content);
    }
    // 名稱只是別人名字的前綴:不算
    for (const content of ['@agent2 你好', '@agents 你好', '請 @agent 你好', '你好', '']) {
        assert.equal(parseTrigger({ id: 'x', authorId: 'a', content }, 'agent'), null, content);
    }
    assert.equal(parseTrigger({ ...human, authorEndpoint: 'other:bot' }, 'agent'), null, '別的端點的回覆');
    assert.equal(parseTrigger({ ...human, authorEndpoint: 'agent:main' }, 'agent'), null, '自己的回覆');
    assert.equal(parseTrigger({ ...human, kind: 'activity', activity: 'join' }, 'agent'), null, '活動事件');
    assert.equal(parseTrigger(null, 'agent'), null);
    // 名稱裡有正規表示式特殊字元時仍以字面比對
    assert.equal(parseTrigger({ id: 'x', authorId: 'a', content: '@a.b 你好' }, 'a.b')?.text, '你好');
});

test('repliesToAgent:回覆鏈指向 Agent 先前的回覆才算', () => {
    const context = [
        { id: 'h1', authorId: 'owner', content: '你好' },
        { id: 'agent-t1-1', authorId: 'agent', content: '你好呀', authorEndpoint: 'agent:main' },
        { id: 'h2', authorId: 'owner', content: '別人的回覆', replyToId: 'h1' }
    ];
    assert.equal(repliesToAgent({ id: 'h3', authorId: 'owner', replyToId: 'agent-t1-1' }, context, 'agent:main'), true);
    assert.equal(repliesToAgent({ id: 'h4', authorId: 'owner', replyToId: 'h1' }, context, 'agent:main'), false, '回覆的是人類的訊息');
    assert.equal(repliesToAgent({ id: 'h5', authorId: 'owner', replyToId: 'nope' }, context, 'agent:main'), false, '回覆的對象不在話題裡');
    assert.equal(repliesToAgent({ id: 'h6', authorId: 'owner' }, context, 'agent:main'), false, '沒有回覆鏈');
    assert.equal(repliesToAgent({ id: 'h7', authorId: 'bot', replyToId: 'agent-t1-1', authorEndpoint: 'x:y' }, context, 'agent:main'), false, '端點的回覆');
});

test('controlVerb:只認「點名 + 控制詞」,大小寫不拘,只看內容字串', () => {
    assert.equal(controlVerb('@agent status', 'agent'), 'status');
    assert.equal(controlVerb('＠AGENT Stop', 'agent'), 'stop');
    assert.equal(controlVerb('@agent status please', 'agent'), 'status');
    assert.equal(controlVerb('@agent stopwatch', 'agent'), false, '控制詞後面接著別的字:不是控制詞');
    assert.equal(controlVerb('@agent 你好', 'agent'), false);
    assert.equal(controlVerb('@agent2 status', 'agent'), false);
    assert.equal(controlVerb('幫我 @agent status', 'agent'), false, '點名要在開頭');
    assert.equal(controlVerb(undefined, 'agent'), false);
    assert.equal(controlVerb({ content: '@agent status' }, 'agent'), false, '只吃字串');
});

test('splitText:段落合併到上限為止,單段過長才硬切,拼回來一字不差', () => {
    assert.deepEqual(splitText('短句', 2000), ['短句']);
    assert.deepEqual(splitText('甲\n\n乙', 2000), ['甲\n\n乙'], '裝得下就同一則');
    const pieces = splitText('甲\n\n乙\n\n丙', 6);
    assert.equal(pieces.length, 2, '裝不下才切');
    assert.equal(pieces.join(''), '甲\n\n乙\n\n丙', '切段不丟字');
    for (const piece of pieces) assert.ok(piece.length <= 6, `每一段都在上限內:${JSON.stringify(piece)}`);
    const long = '字'.repeat(4500);
    const hard = splitText(long, 2000);
    assert.deepEqual(hard.map(s => s.length), [2000, 2000, 500]);
    assert.equal(hard.join(''), long);
    assert.deepEqual(splitText('', 2000), []);
});

test('validateArgs:宣告到的欄位都要有、沒宣告的欄位一律拒收、型別與範圍逐欄檢查', () => {
    const schema = { limit: { type: 'integer', min: 1, max: 50 }, q: { type: 'string', maxLength: 5 } };
    assert.deepEqual(validateArgs(schema, { limit: 3, q: 'abc' }), { ok: true, value: { limit: 3, q: 'abc' } });
    assert.deepEqual(validateArgs({}, {}), { ok: true, value: {} });
    for (const [args, expected] of [
        [null, /參數須為物件/],
        [[1], /參數須為物件/],
        [{ q: 'abc' }, /缺少 limit/],
        [{ limit: '三', q: 'a' }, /limit 須為整數/],
        [{ limit: 3.5, q: 'a' }, /limit 須為整數/],
        [{ limit: 0, q: 'a' }, /limit 須介於 1~50/],
        [{ limit: 51, q: 'a' }, /limit 須介於 1~50/],
        [{ limit: 3 }, /缺少 q/],
        [{ limit: 3, q: 'abcdef' }, /q 須為 5 字以內的字串/],
        [{ limit: 3, q: 7 }, /q 須為 5 字以內的字串/],
        [{ limit: 3, q: 'a', extra: 1 }, /未宣告的參數 extra/],
        [JSON.parse('{"limit":3,"q":"a","__proto__":{"x":1}}'), /未宣告的參數 __proto__/],
        [{ limit: 3, q: 'a', constructor: 1 }, /未宣告的參數 constructor/]
    ]) {
        const checked = validateArgs(schema, args);
        assert.equal(checked.ok, false, JSON.stringify(args));
        assert.match(checked.reason, expected);
    }
    // 通過驗證的值只含宣告過的欄位,原型是乾淨的 Object.prototype
    const value = validateArgs(schema, JSON.parse('{"limit":3,"q":"a"}')).value;
    assert.deepEqual(Object.keys(value), ['limit', 'q']);
    assert.equal(Object.getPrototypeOf(value), Object.prototype);
    assert.equal({}.polluted, undefined, '驗證過程不在全域原型上留下任何東西');
});
