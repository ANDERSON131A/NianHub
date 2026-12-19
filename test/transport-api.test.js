// transport-api.test.js — 插件 API 1.3:跨進程傳輸層所需的內核能力
// ctx.forward(遠端平台的訊息走完整管線)、direct 端點(接受直接回覆)、ctx.transport(ANCP §8 的協議函式庫)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { createKernel } from '../src/core/Kernel.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { PluginContext, PLUGIN_API_VERSION } from '../src/core/plugins/PluginContext.js';
import PlatformEndpoint from '../src/core/endpoints/PlatformEndpoint.js';
import { AncpSession } from '../src/core/transport/session.js';
import { encodeFrame } from '../src/core/transport/protocol.js';
import StandardMessage from '../src/core/StandardMessage.js';
import { assertTransport, assertStream } from '../plugins.d/transport/contract.js';
import { FakeEndpoint } from './_helpers.js';

const quiet = () => {};
const T0 = 1700000000000;

// 以一支只負責交出 ctx 的插件開機:經過 Kernel → PluginLoader → PluginContext 的完整接線。
// 每個核心自己的資料目錄:使用者統計(userlist.json)不與同檔的其他核心互相滲透
async function withKernel(fn) {
    const plugDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-tapi-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-tapi-data-'));
    fs.writeFileSync(path.join(plugDir, 'capture.mjs'), `
        export default { id: 'capture', ancp: '1.0', async setup(ctx) { globalThis.__up70CaptureCtx = ctx; } };
    `);
    const kernel = createKernel({ store: new MemoryTopicStore(), dataDir, logLevel: 'silent', pluginsDirs: [plugDir] });
    try {
        await kernel.start();
        const ctx = globalThis.__up70CaptureCtx;
        delete globalThis.__up70CaptureCtx;
        return await fn({ kernel, ctx });
    } finally {
        await kernel.stop();
        fs.rmSync(plugDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

// 遠端平台的使用者訊息:以 ctx.transport 的標準形狀組成(傳輸插件在線上就是這樣做)
let seq = 0;
function remoteMsg(ctx, content, { who = 'alice', isBot = false } = {}) {
    return new ctx.transport.StandardMessage({
        id: `rm-${++seq}`, platform: 'remote',
        author: { id: who, tag: who, isBot },
        channel: { id: 'room', name: 'room' },
        content, timestamp: T0
    });
}

// 等管線與端點序列鏈都靜止
async function settle(kernel) {
    await kernel.gateway.whenIdle();
    await kernel.hub.drain();
}

// 認領「! 開頭」的閘門:handle 以 ctx.reply 直接回覆
function installGate(kernel, text) {
    const gateCtx = new PluginContext({ pluginId: 'gate', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet, gates: kernel.gates });
    gateCtx.registerGate({ peek: m => m.content.startsWith('!'), handle: m => gateCtx.reply(m, text.replace('{c}', m.content)) });
    return gateCtx;
}

test('ctx.api 為 1.10;ctx.transport 是 ANCP §8 的協議函式庫,與核心用的是同一份', async () => {
    await withKernel(async ({ ctx }) => {
        assert.equal(PLUGIN_API_VERSION, '1.10');
        assert.equal(ctx.api, '1.10');
        assert.ok(Object.isFrozen(ctx.transport));
        assert.equal(ctx.transport.AncpSession, AncpSession);
        assert.equal(ctx.transport.encodeFrame, encodeFrame);
        assert.equal(ctx.transport.StandardMessage, StandardMessage);

        // 插件據此在線上說話:幀編解碼的往返與規格登記值
        const frame = ctx.transport.encodeFrame(ctx.transport.FRAME.PING, { seq: 1, sentAt: T0 });
        assert.equal(ctx.transport.decodeFrame(frame).type, 'PING');
        assert.deepEqual(Object.keys(ctx.transport.FRAME).sort(),
            ['ACKN', 'APND', 'DLVR', 'GATE', 'GDEC', 'HELO', 'IMPX', 'INGT', 'PING', 'PONG', 'QRES', 'QURY', 'REGP', 'RPLY', 'SHUT', 'UNRG']);
        for (const name of ['AERR', 'REPLY_OF', 'REQUEST_OF', 'QUERY_OPS', 'ProtocolError', 'ancpMajor', 'DEFAULT_HEARTBEAT_MS',
            'DEFAULT_ACK_TIMEOUT_MS', 'MAX_PENDING', 'LEASE_FACTOR', 'DEFAULT_MAX_FRAME_BYTES', 'DEFAULT_MAX_JSON_BYTES']) {
            assert.ok(ctx.transport[name] !== undefined, `ctx.transport.${name}`);
        }
        assert.equal(new ctx.transport.AncpSession({ stream: new PassThrough(), heartbeatMs: 0 }).closed, false);
    });
});

test('ctx.forward:一般訊息走完整管線 —— 歸檔、派發、計統計,origin 指回遠端平台', async () => {
    await withKernel(async ({ kernel, ctx }) => {
        const observer = new FakeEndpoint({ id: 'obs:main' });
        kernel.hub.register(observer);

        await ctx.forward(remoteMsg(ctx, '遠端來的問候'));
        await settle(kernel);

        assert.deepEqual(observer.calls.map(c => c.entries.map(e => e.content)), [['遠端來的問候']], '已歸檔並派發給端點');
        const [topic] = ctx.listTopics('room');
        assert.equal(topic?.msgCount, 1);
        assert.deepEqual(ctx.getTopicContext('room', topic.topicId)[0].origin, { platform: 'remote', channelId: 'room' }, 'origin 是回覆送回遠端平台的依據');
        assert.equal(kernel.userService.getUserData().users.alice?.count, 1, '計入使用者統計');
    });
});

test('ctx.forward:被閘門認領的訊息不歸檔、不派發(仍計統計);直接回覆送回該平台', async () => {
    await withKernel(async ({ kernel, ctx }) => {
        const sent = [];
        kernel.hub.register(new PlatformEndpoint('remote', async (entry, channelId, info) => { sent.push({ entry, channelId, info }); }));
        const observer = new FakeEndpoint({ id: 'obs:main' });
        kernel.hub.register(observer);
        installGate(kernel, '收到:{c}');

        const message = remoteMsg(ctx, '!ping');
        await ctx.forward(message);
        await settle(kernel);

        assert.deepEqual(kernel.demuxer.listTopics('room'), [], '被閘門認領的訊息不歸檔');
        assert.equal(observer.calls.length, 0, '也不派發給端點');
        assert.equal(sent.length, 1, '遠端平台的使用者打指令,即時回覆有管道送回去');
        assert.equal(sent[0].entry.content, '收到:!ping');
        assert.deepEqual([sent[0].channelId, sent[0].info.topicId, sent[0].entry.origin, sent[0].entry.replyToId],
            ['room', null, { platform: 'remote', channelId: 'room' }, message.id]);
        assert.equal(kernel.userService.getUserData().users.alice?.count, 1, '被認領的訊息仍計入使用者統計');
        assert.equal(kernel.gates.claimedCount, 1);
    });
});

test('ctx.forward:機器人訊息與空內容在管線入口就被略過', async () => {
    await withKernel(async ({ kernel, ctx }) => {
        const observer = new FakeEndpoint({ id: 'obs:main' });
        kernel.hub.register(observer);
        await ctx.forward(remoteMsg(ctx, '機器人說的話', { isBot: true }));
        await ctx.forward(remoteMsg(ctx, '   '));
        await settle(kernel);

        assert.deepEqual(kernel.demuxer.listTopics('room'), []);
        assert.equal(observer.calls.length, 0);
        assert.deepEqual(Object.keys(kernel.userService.getUserData().users), []);
    });
});

test('ctx.ingest 維持純資料面:同樣的內容不經閘門、直接歸檔(與 forward 的分工)', async () => {
    await withKernel(async ({ kernel, ctx }) => {
        const sent = [];
        kernel.hub.register(new PlatformEndpoint('remote', async entry => { sent.push(entry); }));
        const observer = new FakeEndpoint({ id: 'obs:main' });
        kernel.hub.register(observer);
        installGate(kernel, '不該出現');

        await ctx.ingest('room', { id: 'in-1', authorId: 'alice', content: '!ping', origin: { platform: 'remote', channelId: 'room' } });
        await settle(kernel);

        assert.equal(ctx.listTopics('room').length, 1, 'ingest 直接歸檔');
        assert.equal(observer.calls.length, 1, '也照常派發');
        assert.equal(sent.length, 0, '沒有經過閘門,所以沒有回覆');
        assert.equal(kernel.gates.askedCount, 0, '閘門完全沒被問過');
    });
});

test('direct 端點:接受直接回覆(deliver 以 topicId = null 收到);未開啟的端點不受影響', async () => {
    await withKernel(async ({ kernel, ctx }) => {
        const direct = [], plain = [];
        const record = sink => (channelId, topicId, entries) => { sink.push([channelId, topicId, entries.map(e => e.content)]); };
        const directId = ctx.registerEndpoint({ id: 'remote-platform', direct: true, deliver: record(direct) });
        const plainId = ctx.registerEndpoint({ id: 'worker', deliver: record(plain) });
        assert.equal(directId, 'capture:remote-platform');
        assert.equal(plainId, 'capture:worker');
        assert.equal(kernel.hub.endpoints.get(directId).direct, true);
        assert.equal(kernel.hub.endpoints.get(plainId).direct, false);
        installGate(kernel, '嗨');

        await ctx.forward(remoteMsg(ctx, '!hi'));
        await settle(kernel);
        assert.deepEqual(direct, [['room', null, ['嗨']]], '直接回覆:topicId 為 null');
        assert.deepEqual(plain, [], '未開啟 direct 的端點收不到直接回覆');

        // 一般的話題派發:兩個端點都收到
        await ctx.forward(remoteMsg(ctx, '一般對話'));
        await settle(kernel);
        assert.equal(direct.length, 2);
        assert.equal(plain.length, 1);
        assert.equal(typeof direct[1][1], 'string');
        assert.deepEqual([direct[1][2], plain[0][2]], [['一般對話'], ['一般對話']]);
    });
});

test('forward 的拒絕條件:內核未提供管線、訊息形狀不合格', async () => {
    await withKernel(async ({ kernel, ctx }) => {
        const bare = new PluginContext({ pluginId: 'bare', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet });
        assert.throws(() => bare.forward(remoteMsg(ctx, 'x')), /未提供訊息管線/);
        assert.throws(() => ctx.forward({ content: '沒有 author 與 channel' }), /StandardMessage/);
        assert.throws(() => ctx.forward(null), /StandardMessage/);
        assert.throws(() => ctx.registerEndpoint({ id: 'x', deliver: 'not a function' }), /deliver 必須是函數/);
    });
});

test('傳輸契約:label / start / stop 缺一不可;start() 必須回傳 Duplex', () => {
    const ok = { label: 'fake', start: async () => new PassThrough(), stop: async () => {} };
    assert.equal(assertTransport(ok), ok);
    for (const bad of [null, undefined, {}, { label: 'x' }, { label: '', start() {}, stop() {} }, { label: 'x', start: () => {}, stop: 1 }, () => {}]) {
        assert.throws(() => assertTransport(bad), TypeError);
    }
    assert.throws(() => assertStream(null), TypeError);
    assert.throws(() => assertStream({ write() {} }), TypeError);
    assert.equal(assertStream(new PassThrough()).writable, true);
});
