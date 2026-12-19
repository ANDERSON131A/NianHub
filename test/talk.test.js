// talk.test.js — 對話管線單測(內核版:純路由 + 端點匯流排;零網路)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離(必須在載入 src 前設定 env)
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import TalkHandler from '../src/core/handlers/TalkHandler/TalkHandler.js';
import EndpointsHub from '../src/core/endpoints/EndpointsHub.js';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import { fakeStdMsg, waitFor, FakeEndpoint, mountResponder, FakeHistoryProvider } from './_helpers.js';

// 組一套內核:hub + TalkHandler
function kernel(demuxerOptions = {}) {
    const hub = new EndpointsHub();
    const handler = new TalkHandler({ hub, botId: 'bot123', demuxerOptions });
    return { hub, handler };
}
// 發一則 TALK 訊息進 handler(訊息是純資料,直接交給處理器)
function talk(handler, { content, channel = 'ch1', who = 'alice', replyToId, id } = {}) {
    return handler.handleTalk(fakeStdMsg({ content, channel, who, replyToId, id }));
}

// ── 內核的預設行為 ──────────────────────────────────────────
test('無端點:訊息靜默歸檔(純結構化模式)——內核不依賴任何插件', async () => {
    const { hub, handler } = kernel();
    await talk(handler, { content: '我喜歡無人機' });
    await hub.drain();
    assert.equal(hub.deliveredCount, 0);                        // 沒有端點 → 沒有任何派發,也不報錯
    assert.equal(handler.demuxer.listTopics('ch1').length, 1); // 但話題已歸檔
    assert.equal(handler.demuxer.listTopics('ch1')[0].msgCount, 1);
});

test('話題分群:不同詞彙各自成話題', async () => {
    const { handler } = kernel();
    await talk(handler, { content: '我喜歡無人機', channel: 'c' });
    await talk(handler, { content: 'minecraft村莊生存', channel: 'c' });
    assert.equal(handler.demuxer.listTopics('c').length, 2);
});

test('entry 帶 origin:內核在不知道平台的情況下記錄來源', async () => {
    const ep = new FakeEndpoint({ id: 'spy' });
    const { hub, handler } = kernel();
    hub.register(ep);
    await talk(handler, { content: '哈囉', channel: 'o1' });
    await waitFor(() => ep.calls.length > 0);
    assert.deepEqual(ep.calls[0].entries[0].origin, { platform: 'test', channelId: 'o1' });
    assert.equal(ep.calls[0].entries[0].authorEndpoint, undefined);   // 人類訊息:無作者端點
});

// ── 端點往返 ────────────────────────────────────────────────
test('端點回覆:寫回同一話題、沿用 origin、話題內成為一問一答', async () => {
    const { hub, handler } = kernel();
    const { seen } = mountResponder(hub, handler.demuxer, { id: 'llm', reply: '這是回覆' });
    await talk(handler, { content: '我喜歡無人機', channel: 'r1' });

    await waitFor(() => handler.demuxer.listTopics('r1')[0].msgCount === 2);
    assert.equal(seen.length, 1);                               // ★ 恰好一次:端點沒有收到自己的回覆
    const ctx = handler.demuxer.getTopicContext('r1', handler.demuxer.listTopics('r1')[0].topicId, 10);
    assert.equal(ctx[1].content, '這是回覆');
    assert.equal(ctx[1].authorEndpoint, 'llm');
    assert.deepEqual(ctx[1].origin, ctx[0].origin);            // 回覆沿用原訊息的 origin
});

test('遞迴防護:端點不會收到自己產生的 entry', async () => {
    const { hub, handler } = kernel();
    const { seen } = mountResponder(hub, handler.demuxer, { id: 'echo', reply: (last) => `回:${last.content}` });
    await talk(handler, { content: '第一次', channel: 'g1' });
    await hub.drain();
    assert.equal(seen.length, 1);                               // 若防護失效,這裡會是數十次
});

test('多端點:對等派發 + 遞迴防護 + 熔斷有界(互相回應的誤用也有界)', async () => {
    const { hub, handler } = kernel();
    const ra = mountResponder(hub, handler.demuxer, { id: 'llm-a', reply: '來自 A' });
    const rb = mountResponder(hub, handler.demuxer, { id: 'llm-b', reply: '來自 B' });
    await talk(handler, { content: '問題', channel: 'm1' });
    await waitFor(() => handler.demuxer.listTopics('m1')[0].msgCount >= 3);
    const ctx = handler.demuxer.getTopicContext('m1', handler.demuxer.listTopics('m1')[0].topicId, 100);
    const contents = ctx.map(e => e.content);
    assert.ok(contents.includes('來自 A') && contents.includes('來自 B'), '兩端點的回覆都在話題裡(對等)');
    // 遞迴防護(確定性):各端點的派發流裡永遠沒有自己產生的 entry —— 端點不對自己說話
    for (const s of ra.seen) assert.ok(s.entries.every(e => e.authorEndpoint !== 'llm-a'), 'llm-a 不收到自己的回覆');
    for (const s of rb.seen) assert.ok(s.entries.every(e => e.authorEndpoint !== 'llm-b'), 'llm-b 不收到自己的回覆');
    // 兩個「對任何輸入都回應」的端點互相回應 = 插件誤用(README「插件作者的責任」):
    // 迴圈持續到熔斷器打開為止 —— 有界,不會無限增長
    await waitFor(() => hub.circuitBroken >= 1);
    await hub.drain();                                      // 熔斷之後在途的回覆收完
    const final = handler.demuxer.listTopics('m1')[0].msgCount;
    assert.ok(final <= hub.breakerLimit + 4, `回覆環有界(${final} ≤ ${hub.breakerLimit}+4,含在飛餘量)`);
    assert.ok(hub.circuitBroken >= 1, '熔斷器確實介入');
});

test('錯誤隔離:一個端點拋錯,內核與其他端點不受影響', async () => {
    const { hub, handler } = kernel();
    const errors = [];
    hub.onError = r => errors.push(r);
    const bomb = new FakeEndpoint({ id: 'bomb' });
    bomb.deliver = async () => { throw new Error('插件爆炸'); };
    hub.register(bomb);
    const { seen } = mountResponder(hub, handler.demuxer, { id: 'healthy', reply: '我還活著' });

    await talk(handler, { content: '測試', channel: 'iso' });
    await waitFor(() => seen.length === 1);
    await hub.drain();

    assert.ok(handler.demuxer.listTopics('iso')[0].msgCount >= 2, '健康端點的回覆正常歸檔');
    assert.ok(errors.length >= 1);                              // bomb 每收到一則就炸一次(原訊息 + 健康端點的回覆)
    for (const e of errors) {
        assert.match(e.message, /插件爆炸/);
        assert.equal(e.endpointId, 'bomb');                     // 錯誤只歸屬於炸掉的端點
    }
    assert.equal(hub.errors.length, errors.length);
    // 內核仍可繼續工作:再發一則,健康端點照常回覆
    const before = seen.length;
    await talk(handler, { content: '爆炸之後再測一次', channel: 'iso2' });
    await waitFor(() => seen.length > before);
    assert.ok(seen.length > before);
});

test('熔斷器:端點互相回覆的循環在額度內被截斷', async () => {
    const hub = new EndpointsHub({ breakerLimit: 10, breakerWindowMs: 60000 });
    const handler = new TalkHandler({ hub, botId: 'bot' });
    // 兩個端點互相回覆,且偽造 authorEndpoint 繞過遞迴防護(對抗情境)
    for (const name of ['a', 'b']) {
        const ep = new FakeEndpoint({ id: name });
        ep.deliver = async (ch, topic, entries) => {
            const last = entries[entries.length - 1];
            handler.demuxer.append(ch, topic, {
                id: `x-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                authorId: name, content: `${name}`, timestamp: Date.now(),
                replyToId: last.id ?? null, origin: last.origin, authorEndpoint: 'ghost'
            });
        };
        hub.register(ep);
    }
    await talk(handler, { content: 'go', channel: 'loop' });
    await waitFor(() => hub.circuitBroken >= 1);
    await hub.drain();                                      // 連鎖反應跑到熔斷,在途的收完

    assert.ok(hub.circuitBroken >= 1, `應觸發熔斷(實際 ${hub.circuitBroken})`);
    assert.ok(hub.errors.some(e => /熔斷/.test(e.message)));
    // 熔斷語義是「有界」而非「精確」:觸發當下,各端點序列鏈裡已排入的工作仍會跑完,
    // 故實際總量 ≈ 額度 + (端點數 × 在途批次)。重點是它不再是無限的。
    const total = handler.demuxer.getTopicContext('loop', handler.demuxer.listTopics('loop')[0].topicId, 100000).length;
    assert.ok(total <= 64, `總量必須有界(額度 10,實際 ${total})`);
    // 對照:沒有熔斷器的話,這個循環在 300ms 內可產生數千則
});

test('每端點序列保證:同一端點的 deliver 不並發', async () => {
    const { hub, handler } = kernel();
    let inFlight = 0, maxInFlight = 0; const order = [];
    const ep = new FakeEndpoint({ id: 'serial' });
    ep.deliver = async (ch, topic, entries) => {
        inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(r => setTimeout(r, 20));
        order.push(entries[entries.length - 1].content);
        inFlight--;
    };
    hub.register(ep);
    // 不 await 個別 handleTalk:讓三則盡快連續排入,才能觀察到「是否並發」
    const sends = ['一', '一樣的詞一', '一樣的詞一二'].map(content =>
        talk(handler, { content, channel: 'seq' }));
    await Promise.all(sends);                                    // 三則都已歸檔 = 三次 dispatch 都已排入
    await hub.drain();
    assert.equal(order.length, 3);
    assert.equal(maxInFlight, 1, '同一端點不應並發');
    assert.deepEqual(order, ['一', '一樣的詞一', '一樣的詞一二']);  // 且依序
});

test('持久化:entry 的 origin / authorEndpoint / replyToId 重啟後仍在', async () => {
    const { hub, handler } = kernel();
    mountResponder(hub, handler.demuxer, { id: 'llm', reply: '記得的回覆' });
    await talk(handler, { content: '要被記住', channel: 'p1' });
    await waitFor(() => handler.demuxer.listTopics('p1')[0].msgCount === 2);
    await handler.demuxer.flush('p1');

    const fresh = new TalkHandler({ hub: new EndpointsHub(), botId: 'bot123' });
    await fresh.demuxer.ensureChannel('p1');
    const ctx = fresh.demuxer.getTopicContext('p1', fresh.demuxer.listTopics('p1')[0].topicId, 10);
    assert.equal(ctx.length, 2);
    assert.deepEqual(ctx[0].origin, { platform: 'test', channelId: 'p1' });
    assert.equal(ctx[1].authorEndpoint, 'llm');
    assert.equal(ctx[1].content, '記得的回覆');
});

test('平行:慢端點不阻塞快端點', async () => {
    // 只讓慢端點回覆;快端點純觀測 —— 否則兩個會回覆的端點會互相回應到熔斷為止
    // (那是「多端點互咬」的行為,由熔斷器測試負責;本測試只測「平行」這一件事)
    const { hub, handler } = kernel();
    const slowSeen = [], fastSeen = [];
    mountResponder(hub, handler.demuxer, { id: 'slow', delay: 300, reply: (l) => { slowSeen.push(l.content); return '慢回覆'; } });
    const fast = new FakeEndpoint({ id: 'fast' });
    fast.deliver = async (ch, topic, entries) => { fastSeen.push(entries[entries.length - 1].content); };
    hub.register(fast);

    await talk(handler, { content: '平行測試', channel: 'par' });
    await waitFor(() => fastSeen.length >= 1);
    assert.equal(slowSeen.length, 0, '慢端點仍在處理時,快端點已收到 —— 慢端點沒有阻塞快端點');
    await hub.drain();
    assert.equal(slowSeen.length, 1);                           // 慢端點最終也完成
});

test('對等架構的真實後果:兩個會回覆的端點會互相回應,直到熔斷', async () => {
    // 這不是 bug,是「每個端點對每則非自己的 entry 都回應」的必然結果。
    // 真實部署時,不該讓兩個「對任何輸入都回覆」的端點訂閱同一批話題 —— 這是插件作者的責任,
    // 內核的責任是保證這種誤用「有界」(熔斷器)。
    const hub = new EndpointsHub({ breakerLimit: 8, breakerWindowMs: 60000 });
    const handler = new TalkHandler({ hub, botId: 'bot' });
    mountResponder(hub, handler.demuxer, { id: 'a', reply: () => 'A' });
    mountResponder(hub, handler.demuxer, { id: 'b', reply: () => 'B' });
    await talk(handler, { content: '開始', channel: 'bite' });
    await waitFor(() => hub.circuitBroken >= 1, 5000);
    assert.ok(hub.circuitBroken >= 1);
});
