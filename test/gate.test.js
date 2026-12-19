// gate.test.js — 閘門與直接回覆:歸檔前的詢問、順序、認領、fail-open、生命週期、ctx.reply
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import GateRegistry from '../src/core/gates/GateRegistry.js';
import EndpointsHub from '../src/core/endpoints/EndpointsHub.js';
import PlatformEndpoint from '../src/core/endpoints/PlatformEndpoint.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { PluginContext } from '../src/core/plugins/PluginContext.js';
import PluginLoader from '../src/core/plugins/PluginLoader.js';
import { createKernel } from '../src/core/Kernel.js';
import { fakeStdMsg, FakeEndpoint, FakeHistoryProvider } from './_helpers.js';

const T0 = 1_700_000_000_000;
const quiet = () => {};
const settle = (ms = 40) => new Promise(r => setTimeout(r, ms));

function makePluginsDir(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-gateplug-'));
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    return dir;
}

// ── GateRegistry(純登記表)────────────────────────────────────
test('GateRegistry:依登記順序詢問,第一個認領者勝;認領後不再問後面的閘門', async () => {
    const gates = new GateRegistry();
    const asked = [];
    gates.register({
        id: 'a', peek: m => { asked.push('a'); return m.content.startsWith('!a'); },
        handle: async (m, hit) => { asked.push(`handle:${hit}`); }
    });
    gates.register({ id: 'b', peek: async m => { asked.push('b'); return m.content.startsWith('!b'); } });
    gates.register({ id: 'c', peek: m => { asked.push('c'); return true; } });      // 什麼都收

    const first = await gates.run({ content: '!a 1' });
    assert.deepEqual([first.claimed, first.gate.id, first.hit], [true, 'a', true]);
    assert.deepEqual(asked, ['a', 'handle:true']);
    asked.length = 0;
    assert.equal((await gates.run({ content: '!b 2' })).gate.id, 'b');
    assert.deepEqual(asked, ['a', 'b']);
    asked.length = 0;
    assert.equal((await gates.run({ content: 'hi' })).gate.id, 'c');
    assert.deepEqual(asked, ['a', 'b', 'c']);

    assert.deepEqual(gates.list(), [
        { id: 'a', hasHandle: true }, { id: 'b', hasHandle: false }, { id: 'c', hasHandle: false }
    ]);
    assert.deepEqual([gates.size, gates.askedCount, gates.claimedCount], [3, 6, 3]);

    // 沒有閘門:直接回覆「未認領」
    assert.deepEqual(await new GateRegistry().run({ content: 'x' }), { claimed: false });

    // 登記驗證與註銷
    assert.throws(() => gates.register({ id: 'a', peek: () => true }), /重複/);
    assert.throws(() => gates.register({ peek: null }), /peek 必須是函數/);
    assert.throws(() => gates.register({ peek: () => true, handle: 'x' }), /handle 必須是函數/);
    assert.throws(() => gates.register({ id: '', peek: () => true }), /非空字串/);
    assert.deepEqual([gates.unregister('c'), gates.unregister('c'), gates.size], [true, false, 2]);
});

test('GateRegistry fail-open:peek 拋錯或逾時 → 記錄、視為放行;handle 拋錯或逾時 → 記錄,訊息維持認領', async () => {
    const faults = [];
    const gates = new GateRegistry({ timeoutMs: 30, onError: record => faults.push(record) });
    gates.register({ id: 'throws', peek: () => { throw new Error('壞掉的規則'); } });
    gates.register({ id: 'stuck', peek: () => new Promise(() => {}) });                 // 永不回應
    gates.register({ id: 'stuck-handle', peek: m => m.content === 'x', handle: () => new Promise(() => {}) });
    gates.register({ id: 'bad-handle', peek: m => m.content === 'y', handle: async () => { throw new Error('handle 爆了'); } });
    gates.register({ id: 'fine', peek: () => true });

    // 壞掉與卡住的閘門不擋路:後面的閘門照樣接手
    assert.equal((await gates.run({ content: 'z' })).gate.id, 'fine');
    // handle 壞掉:訊息已被認領,維持不歸檔(不會落回一般的歸檔流程)
    assert.equal((await gates.run({ content: 'x' })).gate.id, 'stuck-handle');
    assert.equal((await gates.run({ content: 'y' })).gate.id, 'bad-handle');

    // 每一則訊息都會把「認領之前的所有閘門」問過一次:壞掉的閘門每輪各留一筆紀錄,不放行以外的副作用
    assert.deepEqual(faults.map(f => [f.gateId, f.phase]), [
        ['throws', 'peek'], ['stuck', 'peek'],
        ['throws', 'peek'], ['stuck', 'peek'], ['stuck-handle', 'handle'],
        ['throws', 'peek'], ['stuck', 'peek'], ['bad-handle', 'handle']
    ]);
    assert.match(faults[1].message, /逾時/);
    assert.equal(faults[4].message.includes('stuck-handle'), true);
    assert.deepEqual([gates.errors.length, gates.timedOutCount, gates.claimedCount, gates.askedCount], [8, 4, 3, 12]);
});

test('GateRegistry 的計數與狀態摘要:詢問、認領、逾時、錯誤、重播詢問的故障都逐一累計;錯誤環只留最近 50 筆;觀察者拋錯不影響內核', async () => {
    let seen = 0, failNext = false, n = 0;
    const gates = new GateRegistry({ timeoutMs: 10, onError: () => { seen++; throw new Error('觀察器自己壞了'); } });
    gates.register({ id: 'claim', peek: m => m.content === 'yes', handle: async () => { throw new Error('handle 壞了'); } });
    gates.register({ id: 'flaky', peek: () => { if (failNext) { failNext = false; throw new Error('歷史訊息上壞了'); } if (n++ % 3 === 0) throw new Error('規則壞了'); return false; } });
    gates.register({ id: 'stuck', peek: () => new Promise(() => {}) });                 // 永不回應:每一則都逾時
    // 45 則都沒人認領:每則問 3 個閘門;stuck 每則逾時一次,flaky 每 3 則拋錯一次 → 45 + 15 = 60 筆錯誤,超過環的上限
    for (let i = 0; i < 45; i++) assert.deepEqual(await gates.run({ content: 'no' }), { claimed: false });
    assert.equal((await gates.run({ content: 'yes' })).gate.id, 'claim');             // handle 壞了:仍維持認領

    // 重播詢問:只問 peek、只計數 —— peek 拋錯不進錯誤環、不通知觀察者,也不計入「詢問次數」(那是線上路徑的次數)
    gates.unregister('stuck');
    failNext = true;
    assert.deepEqual([await gates.wouldClaim({ content: 'history' }), gates.replayAskFaults], [false, 1]);
    assert.equal(await gates.wouldClaim({ content: 'yes' }), true);

    // 觀察器每次都拋錯:內核照樣放行、照樣累計(45 + 15 + 1 = 61 次)
    assert.deepEqual([seen, gates.errorCount, gates.errors.length], [61, 61, 50]);
    assert.deepEqual([gates.errors.at(-1).gateId, gates.errors.at(-1).phase, gates.errors.at(-1).message], ['claim', 'handle', 'handle 壞了']);
    assert.deepEqual(gates.status(), { registered: 2, asked: 45 * 3 + 1, claimed: 1, timedOut: 45, replayAskFaults: 1, errors: 61 });
});

// ── 對話管線 ─────────────────────────────────────────────────
test('閘門認領:不歸檔、不派發、仍計統計;ctx.reply 只送到平台端點並帶引用', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-gate-'));
    const kernel = createKernel({ dataDir, logLevel: 'silent' });
    try {
        const sent = [];
        kernel.hub.register(new PlatformEndpoint('test', async entry => { sent.push(entry); }));
        const talker = new FakeEndpoint({ id: 'talker' });
        kernel.hub.register(talker);
        const ctx = new PluginContext({ pluginId: 'helper', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet, gates: kernel.gates });
        ctx.registerGate({
            peek: message => message.content.startsWith('!'),
            handle: async (message, hit) => { await ctx.reply(message, `收到:${message.content}`, { replyToId: null }); }
        });

        const message = fakeStdMsg({ content: '!roll 骰子', channel: 'c1', who: 'alice', platform: 'test' });
        await kernel.gateway.forward(message);
        await kernel.gateway.whenIdle();
        await kernel.hub.drain();

        assert.deepEqual(kernel.demuxer.listTopics('c1'), [], '被認領的訊息不歸檔');
        assert.equal(talker.calls.length, 0, '也不派發給端點');
        assert.deepEqual(
            sent.map(e => [e.content, e.replyToId, e.origin, e.authorId, e.authorEndpoint]),
            [['收到:!roll 骰子', message.id, { platform: 'test', channelId: 'c1' }, 'helper', 'helper:reply']],
            '直接回覆帶著被認領訊息的 id 作為引用'
        );
        assert.equal(kernel.userService.getUserData().users.alice?.count, 1, '被認領的訊息仍計入使用者統計');
        assert.equal(kernel.gates.claimedCount, 1);
    } finally {
        await kernel.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('兩個閘門,先登記者勝;都沒認領則歸檔', async () => {
    const kernel = createKernel({ store: new MemoryTopicStore(), logLevel: 'silent' });
    try {
        const asked = { a: [], b: [] };
        const ctxA = new PluginContext({ pluginId: 'gate-a', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet, gates: kernel.gates });
        ctxA.registerGate({
            peek: m => { asked.a.push(m.content); return m.content.startsWith('!'); },
            handle: m => { asked.a.push(`claim:${m.content}`); }
        });
        const ctxB = new PluginContext({ pluginId: 'gate-b', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet, gates: kernel.gates });
        ctxB.registerGate({
            peek: m => { asked.b.push(m.content); return m.content.startsWith('!') || m.content.startsWith('?'); },
            handle: m => { asked.b.push(`claim:${m.content}`); }
        });

        await kernel.gateway.forward(fakeStdMsg({ content: '!x', channel: 'c2', who: 'alice' }));
        await kernel.gateway.forward(fakeStdMsg({ content: '?y', channel: 'c2', who: 'alice' }));
        await kernel.gateway.forward(fakeStdMsg({ content: '一般對話內容 z', channel: 'c2', who: 'alice' }));
        await kernel.gateway.whenIdle();

        assert.deepEqual(asked.a, ['!x', 'claim:!x', '?y', '一般對話內容 z'], 'A 先被問:!x 由 A 認領,其餘兩則 A 未認領');
        assert.deepEqual(asked.b, ['?y', 'claim:?y', '一般對話內容 z'], '!x 被 A 認領後 B 沒被問到;?y 由 B 認領');
        const archived = kernel.demuxer.listTopics('c2')
            .flatMap(t => kernel.demuxer.getTopicContext('c2', t.topicId, 20).map(e => e.content));
        assert.deepEqual(archived, ['一般對話內容 z'], '被認領的不歸檔;未認領的照常歸檔');
    } finally {
        await kernel.stop();
    }
});

test('兩個插件各登記一個閘門:先登記者先問,後者收不到已被認領的訊息', async () => {
    const kernel = createKernel({ store: new MemoryTopicStore(), logLevel: 'silent' });
    try {
        const seen = { first: [], second: [] };
        for (const id of ['first', 'second']) {
            const ctx = new PluginContext({ pluginId: id, hub: kernel.hub, demuxer: kernel.demuxer, log: quiet, gates: kernel.gates });
            ctx.registerGate({
                peek: m => { seen[id].push(m.content); return m.content.startsWith(`!${id}`); },
                handle: m => { seen[id].push(`claim:${m.content}`); }
            });
        }
        await kernel.gateway.forward(fakeStdMsg({ content: '!second 兩號', channel: 'c5', who: 'alice' }));
        await kernel.gateway.forward(fakeStdMsg({ content: '!first 一號', channel: 'c5', who: 'alice' }));
        await kernel.gateway.whenIdle();
        assert.deepEqual(seen.first, ['!second 兩號', '!first 一號', 'claim:!first 一號']);
        assert.deepEqual(seen.second, ['!second 兩號', 'claim:!second 兩號'], '!first 被一號認領後,不再問二號');
    } finally {
        await kernel.stop();
    }
});

test('createKernel:gates 服務、gateTimeoutMs 與 onGateError 接線;卡住的閘門 fail-open,訊息照常歸檔', async () => {
    const faults = [];
    const kernel = createKernel({
        store: new MemoryTopicStore(), gateTimeoutMs: 20, logLevel: 'silent',
        onGateError: record => faults.push(record)
    });
    try {
        assert.equal(kernel.services.get('gates'), kernel.gates);
        assert.equal(kernel.gateway.gates, kernel.gates);
        assert.equal(kernel.gates.timeoutMs, 20);

        const ctx = new PluginContext({ pluginId: 'stuck', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet, gates: kernel.gates });
        ctx.registerGate({ peek: () => new Promise(() => {}) });          // 永不回應
        await kernel.gateway.forward(fakeStdMsg({ content: '這則訊息不該被卡住的閘門擋住', channel: 'c3', who: 'alice' }));
        await kernel.gateway.whenIdle();

        assert.equal(kernel.demuxer.listTopics('c3')[0].msgCount, 1, 'fail-open:訊息照常歸檔');
        assert.deepEqual(faults.map(f => [f.gateId, f.phase]), [['stuck:gate', 'peek']]);
        assert.deepEqual([kernel.gates.timedOutCount, kernel.gates.claimedCount], [1, 0]);

        // 閘門的 API 錯誤回到呼叫端;沒有登記表的 ctx 無法登記閘門
        assert.throws(() => ctx.registerGate({ peek: null }), /peek 必須是函數/);
        assert.throws(() => ctx.registerGate({ peek: () => true }), /重複/, '插件內 id 不可重複');
        assert.throws(() => new PluginContext({ pluginId: 'bare', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet }).registerGate({ peek: () => true }), /未提供閘門登記表/);
    } finally {
        await kernel.stop();
    }
});

// 建一顆核心,讀出閘門登記表的三個期限值後隨即關閉:[單一旋鈕的原值, peek, handle]
async function deadlinesOf(options) {
    const kernel = createKernel({ store: new MemoryTopicStore(), logLevel: 'silent', ...options });
    const { timeoutMs, peekTimeoutMs, handleTimeoutMs } = kernel.gates;
    await kernel.stop();
    return [timeoutMs, peekTimeoutMs, handleTimeoutMs];
}

test('createKernel 的閘門期限:預設 peek 有上限、handle 不限時;單一旋鈕兩段一起設,單獨設定優先', async () => {
    assert.deepEqual(await deadlinesOf({}), [null, 500, 0], '沒給選項:peek 500 毫秒、handle 不限時');
    assert.deepEqual(await deadlinesOf({ gateTimeoutMs: 20 }), [20, 20, 20], '單一旋鈕:兩段一起設');
    assert.deepEqual(await deadlinesOf({ gateTimeoutMs: 0 }), [0, 0, 0], '明確給 0:兩段都不限時');
    assert.deepEqual(await deadlinesOf({ gatePeekTimeoutMs: 1500 }), [null, 1500, 0], '單獨設定 peek,handle 仍是預設');
    assert.deepEqual(await deadlinesOf({ gateHandleTimeoutMs: 3000 }), [null, 500, 3000], '單獨設定 handle,peek 仍是預設');
    assert.deepEqual(await deadlinesOf({ gateTimeoutMs: 20, gatePeekTimeoutMs: 1500 }), [20, 1500, 20], '單獨設定優先於單一旋鈕');
});

// 逾時選項:預設若倒退成不限時,這則測試要在 8 秒內明確失敗,而不是永遠等下去
test('線上路徑的預設期限:卡住的 peek 逾時後 fail-open,訊息照常歸檔、後面的閘門照樣被問', { timeout: 8000 }, async () => {
    const faults = [];
    const asked = [];
    const kernel = createKernel({ store: new MemoryTopicStore(), logLevel: 'silent', onGateError: record => faults.push(record) });
    try {
        const ctx = new PluginContext({ pluginId: 'p', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet, gates: kernel.gates });
        ctx.registerGate({ id: 'stuck', peek: () => new Promise(() => {}) });        // 永不回應;本核心沒設 gateTimeoutMs
        ctx.registerGate({ id: 'later', peek: () => { asked.push('later'); return false; } });
        const started = Date.now();
        await kernel.gateway.forward(fakeStdMsg({ content: '這則訊息不該被卡住的閘門擋住', channel: 'c6', who: 'alice' }));
        await kernel.gateway.whenIdle();
        const elapsed = Date.now() - started;

        assert.equal(kernel.demuxer.listTopics('c6')[0].msgCount, 1, 'fail-open:訊息照常歸檔');
        assert.deepEqual(asked, ['later'], '逾時的閘門視為放行,後面的閘門照樣被問');
        assert.deepEqual(faults.map(f => [f.gateId, f.phase]), [['p:stuck', 'peek']], '逾時如實通報');
        assert.match(faults[0].message, /peek 逾時\(500ms\)/);
        assert.equal(kernel.gates.timedOutCount, 1);
        assert.ok(elapsed >= 500 && elapsed < 3000, `線上不被卡住的 peek 拖住(實際 ${elapsed}ms)`);
    } finally {
        await kernel.stop();
    }
});

test('handle 預設不限時:做得比 peek 的上限久,也不算逾時', async () => {
    const faults = [];
    const kernel = createKernel({ store: new MemoryTopicStore(), logLevel: 'silent', onGateError: record => faults.push(record) });
    try {
        const done = [];
        const ctx = new PluginContext({ pluginId: 'slow', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet, gates: kernel.gates });
        ctx.registerGate({
            peek: () => true,
            handle: async () => { await settle(kernel.gates.peekTimeoutMs + 150); done.push('done'); }
        });
        await kernel.gateway.forward(fakeStdMsg({ content: '需要慢慢處理', channel: 'c7', who: 'alice' }));
        assert.deepEqual(done, ['done'], 'handle 做完才返回');
        assert.deepEqual([faults.length, kernel.gates.timedOutCount], [0, 0], '沒有逾時紀錄');
    } finally {
        await kernel.stop();
    }
});

test('關機:閘門的 handle 還在進行時停止,關機流程等它收尾,直接回覆照樣送達', async () => {
    const kernel = createKernel({ store: new MemoryTopicStore(), logLevel: 'silent' });
    const sent = [];
    kernel.hub.register(new PlatformEndpoint('test', async entry => { sent.push(entry.content); }));
    const ctx = new PluginContext({ pluginId: 'slow', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet, gates: kernel.gates });
    ctx.registerGate({
        peek: () => true,
        handle: async message => { await settle(); await ctx.reply(message, '慢了一步的回覆'); }
    });
    const inflight = kernel.gateway.forward(fakeStdMsg({ content: '需要等一下', channel: 'c4' }));
    await kernel.stop();                                                 // 訊息還在閘門手裡就關機
    await inflight;
    assert.deepEqual(sent, ['慢了一步的回覆']);
    assert.deepEqual(kernel.demuxer.listTopics('c4'), []);
});

// ── 生命週期 ─────────────────────────────────────────────────
test('生命週期:插件登記的閘門隨卸載、熱重載、setup 失敗回滾一併註銷;ctx.unregisterGate 可單獨註銷', async () => {
    const dir = makePluginsDir({
        'cmd.mjs': `export default { id: 'cmd', ancp: '1.0', async setup(ctx) {
            ctx.registerGate({ id: 'q', peek: () => false });
            ctx.registerGate({ id: 'help', peek: () => false });
        } };`,
        'broken.mjs': `export default { id: 'broken', ancp: '1.0', async setup(ctx) {
            ctx.registerGate({ peek: () => true });
            throw new Error('boom');
        } };`
    });
    try {
        const hub = new EndpointsHub();
        const gates = new GateRegistry();
        const demuxer = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
        const loader = new PluginLoader({ pluginsDir: dir, hub, demuxer, gates, log: quiet, config: process.env });

        const loaded = await loader.loadAll();
        assert.deepEqual(loaded.map(p => [p.id, p.gates]), [['cmd', ['cmd:q', 'cmd:help']]]);
        assert.deepEqual(gates.list().map(g => g.id), ['cmd:q', 'cmd:help'], 'setup 失敗者的閘門已回滾');

        await loader.unloadAll();
        assert.deepEqual(gates.list(), [], '卸載後閘門一併註銷');

        await loader.loadAll();
        assert.deepEqual(gates.list().map(g => g.id), ['cmd:q', 'cmd:help'], '熱重載後重新登記');

        const ctx = loader.loaded.get('cmd').ctx;
        assert.deepEqual([ctx.unregisterGate('help'), ctx.unregisterGate('help'), ctx.registeredGateIds], [true, false, ['cmd:q']]);
        ctx.registerGate({ id: 'help', peek: () => false });
        await loader.unloadAll();
        assert.deepEqual(gates.list(), []);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ── 直接回覆 ─────────────────────────────────────────────────
test('EndpointsHub.deliverDirect:只排入接受直接回覆的端點(平台端點),不進話題;熔斷以頻道為鍵', async () => {
    const hub = new EndpointsHub({ breakerLimit: 3, breakerWindowMs: 10000 });
    const plugin = new FakeEndpoint({ id: 'p' });
    hub.register(plugin);
    const terminal = [], web = [];
    hub.register(new PlatformEndpoint('mock-cli', async (entry, channelId) => { terminal.push([entry.id, channelId]); }));
    hub.register(new PlatformEndpoint('web', async entry => { web.push(entry.id); }));
    assert.deepEqual(hub.list().map(e => [e.id, e.direct]), [['p', false], ['platform:mock-cli', true], ['platform:web', true]]);

    const reply = (id, authorEndpoint = 'cmd:reply') => ({
        id, authorId: 'cmd', content: '回覆', timestamp: T0,
        origin: { platform: 'mock-cli', channelId: 'c1' }, authorEndpoint
    });
    assert.equal(hub.deliverDirect('c1', [reply('r1')]), 2, '兩個平台端點都排入(認不認領是平台端點自己的決定)');
    assert.equal(hub.deliverDirect('c1', []), 0);
    await hub.drain();
    assert.deepEqual(terminal, [['r1', 'c1']], '只有 origin 屬於自己的平台送達');
    assert.deepEqual(web, []);
    assert.equal(plugin.calls.length, 0, '一般端點收不到直接回覆');
    assert.equal(hub.deliveredCount, 2);

    // 遞迴防護:直接回覆的作者不會收到自己那一則
    assert.equal(hub.deliverDirect('c1', [reply('r2', 'platform:mock-cli')]), 1);
    await hub.drain();
    assert.deepEqual(terminal, [['r1', 'c1']]);

    // 熔斷:同一頻道的直接回覆在時間窗內超過額度 → 之後略過;話題派發不受影響
    for (const id of ['r10', 'r11', 'r12']) hub.deliverDirect('c1', [reply(id)]);
    assert.equal(hub.deliverDirect('c1', [reply('r99')]), 0);
    assert.equal(hub.circuitBroken, 1);
    const human = { id: 'm', authorId: 'alice', content: '你好', timestamp: T0 };
    assert.equal(hub.dispatch('c1', 't1', [human]), 3, '話題派發不被直接回覆的熔斷波及');
    await hub.drain();
});

test('ctx.reply:可指定 { platform, channelId } 與引用對象;參數不合格即拋錯;回傳值是排入的平台端點數', async () => {
    const hub = new EndpointsHub();
    const sent = [];
    hub.register(new PlatformEndpoint('mock-cli', async (entry, channelId) => { sent.push([entry.content, entry.replyToId, channelId]); }));
    const ctx = new PluginContext({
        pluginId: 'notice', hub, log: quiet,
        demuxer: new TopicDemuxer({ store: new MemoryTopicStore() })
    });

    assert.equal(ctx.reply({ platform: 'mock-cli', channelId: 'room' }, '晚安', { replyToId: 'm-7' }), 1);
    await hub.drain();
    assert.deepEqual(sent, [['晚安', 'm-7', 'room']]);

    // 回傳的是「排入了幾個平台端點」:認不認領(origin 是不是自己的平台)由平台端點在 deliver 決定,
    // 內核不等它、也不替它決定 —— 所以別的平台名照樣排入,只是沒有人送達
    assert.equal(ctx.reply({ platform: 'nowhere', channelId: 'x' }, '喂'), 1);
    await hub.drain();
    assert.deepEqual(sent, [['晚安', 'm-7', 'room']], '沒有該平台的端點:排入了,但無人送達');

    // 完全沒有平台端點:0
    const bare = new PluginContext({ pluginId: 'bare', hub: new EndpointsHub(), log: quiet, demuxer: ctx._demuxer });
    assert.equal(bare.reply({ platform: 'mock-cli', channelId: 'room' }, '喂'), 0);

    assert.throws(() => ctx.reply(null, 'x'), /target 必須是/);
    assert.throws(() => ctx.reply({ platform: 'mock-cli' }, 'x'), /target 必須是/);
    assert.throws(() => ctx.reply({ platform: 'mock-cli', channelId: 'room' }, ''), /text 必須為非空字串/);
});

// ── 冷啟動重播比照線上 ─────────────────────────────────────────
test('冷啟動重播比照線上:被閘門認領的舊內容不進話題(重播以同一組 peek 詢問歷史,不執行 handle)', async () => {
    const origin = { platform: 'test', channelId: 'lobby' };
    const history = new FakeHistoryProvider({
        lobby: [
            { id: 'h1', authorId: 'alice', content: '?help', timestamp: T0, origin },
            { id: 'h2', authorId: 'bob', content: '當時的對話', timestamp: T0 + 1000, origin }
        ]
    });
    const asked = [];
    const kernel = createKernel({ store: new MemoryTopicStore(), historyProvider: history, logLevel: 'silent' });
    try {
        const ctx = new PluginContext({ pluginId: 'cmd', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet, gates: kernel.gates });
        ctx.registerGate({
            // 歷史訊息只有基本形狀:沒有平台細節(權限、身分群),也沒有任何函數 —— 訊息是純資料
            peek: m => {
                asked.push([m.id, m.author.id, m.channel.id, m.platform, m.author.permissions.length]);
                return m.content.startsWith('?');
            },
            handle: () => { throw new Error('重播不該執行 handle'); }
        });
        // 重啟後的第一則即時訊息:觸發該頻道的冷啟動重播
        await kernel.gateway.forward(fakeStdMsg({ content: '重啟後的新對話', channel: 'lobby', who: 'carol' }));
        await kernel.gateway.whenIdle();

        const archived = kernel.demuxer.listTopics('lobby')
            .flatMap(t => kernel.demuxer.getTopicContext('lobby', t.topicId, 20).map(e => e.content));
        assert.deepEqual(archived.sort(), ['當時的對話', '重啟後的新對話'].sort(), '線上被認領的 ?help 沒有藉重播回到話題');
        // 第一筆是線上訊息本身(線上同樣問過這個閘門),之後才是重播對歷史的詢問
        assert.deepEqual(asked.slice(1), [
            ['h1', 'alice', 'lobby', 'test', 0],
            ['h2', 'bob', 'lobby', 'test', 0]
        ], '以歷史 entry 組成基本形狀的訊息詢問 peek(權限為空)');
        assert.deepEqual([kernel.gates.replayAskFaults, kernel.gates.claimedCount], [0, 0], '重播只問不領');
    } finally {
        await kernel.stop();
    }
});

test('重播詢問的保護:peek 在歷史訊息上拋錯或卡住 → 視為不認領、只計數不通報;卡住的 peek 有逾時上限', async () => {
    const history = new FakeHistoryProvider({ lobby: [{ id: 'h1', authorId: 'alice', content: '舊對話', timestamp: T0 }] });
    const faults = [];
    const kernel = createKernel({ store: new MemoryTopicStore(), historyProvider: history, logLevel: 'silent', onGateError: r => faults.push(r) });
    try {
        const ctx = new PluginContext({ pluginId: 'odd', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet, gates: kernel.gates });
        ctx.registerGate({ id: 'broken', peek: () => { throw new Error('peek 壞了'); } });
        ctx.registerGate({ id: 'stuck', peek: () => new Promise(() => {}) });   // 永不回應;本核心未設 gateTimeoutMs
        const started = Date.now();
        await kernel.demuxer.ensureChannel('lobby', { historyProvider: history });
        const elapsed = Date.now() - started;

        const archived = kernel.demuxer.listTopics('lobby')
            .flatMap(t => kernel.demuxer.getTopicContext('lobby', t.topicId, 20).map(e => e.content));
        assert.deepEqual(archived, ['舊對話'], '壞掉與卡住的閘門不擋重播');
        assert.deepEqual([kernel.gates.replayAskFaults, kernel.gates.errors.length, faults.length, kernel.gates.timedOutCount], [2, 0, 0, 1]);
        assert.ok(elapsed >= 500 && elapsed < 3000, `重播不被卡住的 peek 拖住(實際 ${elapsed}ms)`);
    } finally {
        await kernel.stop();
    }
});

test('TopicDemuxer:historyFilter 可為非同步,並取得頻道 id(閘門的 peek 可能是非同步的)', async () => {
    const seen = [];
    const d = new TopicDemuxer({
        botId: 'ancraftbot', store: new MemoryTopicStore(),
        historyFilter: async (h, channelId) => { await settle(5); seen.push([h.id, channelId]); return h.content !== '略過我'; }
    });
    await d.classify('af', { id: 'now', authorId: 'u3', content: '即時訊息', timestamp: T0 + 5000 }, {
        historyProvider: new FakeHistoryProvider({
            af: [
                { id: 'a', authorId: 'u1', content: '留下的舊訊', timestamp: T0 },
                { id: 'b', authorId: 'u2', content: '略過我', timestamp: T0 + 1000 }
            ]
        })
    });
    const archived = d.listTopics('af').flatMap(t => d.getTopicContext('af', t.topicId, 20).map(e => e.content));
    assert.deepEqual(archived.sort(), ['即時訊息', '留下的舊訊'].sort());
    assert.deepEqual(seen, [['a', 'af'], ['b', 'af']]);
    await d.flushAll();
});
