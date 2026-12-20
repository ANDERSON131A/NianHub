// kernel.test.js — 無頭微內核工廠、服務註冊表、多實例隔離、插件 teardown 與對稱接入測試
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createKernel, ServiceRegistry } from '../src/core/Kernel.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import EndpointsHub from '../src/core/endpoints/EndpointsHub.js';
import Endpoint from '../src/core/endpoints/Endpoint.js';
import PlatformEndpoint from '../src/core/endpoints/PlatformEndpoint.js';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import UserService from '../src/core/UserService.js';
import PluginLoader from '../src/core/plugins/PluginLoader.js';
import { PluginContext } from '../src/core/plugins/PluginContext.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
const quiet = () => {};
import { fakeStdMsg, FakeEndpoint, FakeHistoryProvider, waitFor } from './_helpers.js';

function mkEmptyDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('ServiceRegistry:依註冊序啟動、逆序釋放並隔離單一服務異常', async () => {
    const reg = new ServiceRegistry();
    const trace = [];
    reg.register('alpha', { v: 1 }, {
        start: () => trace.push('start:alpha'),
        dispose: () => trace.push('dispose:alpha')
    });
    reg.register('beta', { v: 2 }, {
        start: () => trace.push('start:beta'),
        dispose: () => { trace.push('dispose:beta'); throw new Error('釋放失敗不應拖垮其他服務'); }
    });
    reg.register('gamma', { v: 3 }, {
        start: () => trace.push('start:gamma'),
        dispose: () => trace.push('dispose:gamma')
    });

    assert.throws(() => reg.register('alpha', { v: 9 }), /已存在/);
    reg.register('alpha', { v: 10 }, {
        start: () => trace.push('start:alpha2'),
        dispose: () => trace.push('dispose:alpha2'),
        replace: true
    });
    assert.equal(reg.get('alpha').v, 10);
    assert.deepEqual(reg.list(), ['alpha', 'beta', 'gamma']);

    await reg.startAll();
    await reg.disposeAll({ error() {} });
    assert.deepEqual(trace, [
        'start:alpha2', 'start:beta', 'start:gamma',
        'dispose:gamma', 'dispose:beta', 'dispose:alpha2'
    ]);
});

test('createKernel:無頭啟動(MemoryTopicStore 零磁碟)、掛載自訂 adapter 與防重入關機', async () => {
    const plugDir = mkEmptyDir('up70-kplug-');
    try {
        const store = new MemoryTopicStore();
        const customDisposed = [];
        const kernel = createKernel({
            store,
            pluginsDir: plugDir,
            logLevel: 'silent',
            services: {
                metrics: {
                    instance: { hits: 0 },
                    dispose: () => customDisposed.push('metrics')
                }
            }
        });

        const ep = new FakeEndpoint({ id: 'observer:main' });
        kernel.hub.register(ep);

        // 模擬無關具體平台的極簡 adapter
        class DummyAdapter extends EventEmitter {
            constructor() { super(); this.closed = false; this.registered = false; }
            registerTo() { this.registered = true; }
            close() { this.closed = true; }
        }
        const adapter = new DummyAdapter();
        kernel.attachAdapter(adapter);
        assert.equal(adapter.registered, true);

        await kernel.start();
        adapter.emit('newMessage', fakeStdMsg({ content: '無頭微內核測試訊息', channel: 'headless' }));
        // 與 kernel.stop() 同一順序:先等管線靜止(閘門與歸檔),再落盤、再排空端點。
        // attachAdapter 的轉發是 fire-and-forget;有閘門時歸檔晚一個微任務,
        // 不等 whenIdle 就 flushAll 會漏接這一則
        await kernel.gateway.whenIdle();
        await kernel.demuxer.flushAll();
        await kernel.hub.drain();

        assert.equal(kernel.demuxer.listTopics('headless').length, 1);
        assert.equal(ep.calls.length, 1);
        assert.deepEqual(store.channels(), ['headless']);

        // 防重入關機:重複呼叫 stop 僅清理一次
        await Promise.all([kernel.stop('test'), kernel.stop('test-dup')]);
        assert.equal(adapter.closed, true);
        assert.deepEqual(customDisposed, ['metrics']);
    } finally {
        fs.rmSync(plugDir, { recursive: true, force: true });
    }
});

test('createKernel:同行程雙內核各自隔離 dataDir(.cbox 與 userlist.json 零交叉)', async () => {
    const dirA = mkEmptyDir('up70-kA-');
    const dirB = mkEmptyDir('up70-kB-');
    const plugDir = mkEmptyDir('up70-kp-');
    try {
        const kA = createKernel({ dataDir: dirA, pluginsDir: plugDir, logLevel: 'silent' });
        const kB = createKernel({ dataDir: dirB, pluginsDir: plugDir, logLevel: 'silent' });
        await Promise.all([kA.start(), kB.start()]);

        await kA.gateway.forward(fakeStdMsg({ content: '內核甲專屬話題', channel: 'shared', who: 'alice' }));
        await kB.gateway.forward(fakeStdMsg({ content: '內核乙專屬話題', channel: 'shared', who: 'bob' }));
        await Promise.all([kA.stop(), kB.stop()]);

        // 驗證磁碟兩邊各自有自己的 .cbox 與 userlist.json
        const uA = JSON.parse(fs.readFileSync(path.join(dirA, 'userlist.json'), 'utf8'));
        const uB = JSON.parse(fs.readFileSync(path.join(dirB, 'userlist.json'), 'utf8'));
        assert.ok(uA.users.alice && !uA.users.bob);
        assert.ok(uB.users.bob && !uB.users.alice);

        // 重啟驗證話題內容各自還原
        const kA2 = createKernel({ dataDir: dirA, pluginsDir: plugDir, logLevel: 'silent' });
        const kB2 = createKernel({ dataDir: dirB, pluginsDir: plugDir, logLevel: 'silent' });
        await Promise.all([kA2.demuxer.ensureChannel('shared'), kB2.demuxer.ensureChannel('shared')]);
        const tA = kA2.demuxer.listTopics('shared')[0].topicId;
        const tB = kB2.demuxer.listTopics('shared')[0].topicId;
        assert.equal(kA2.demuxer.getTopicContext('shared', tA, 5)[0].content, '內核甲專屬話題');
        assert.equal(kB2.demuxer.getTopicContext('shared', tB, 5)[0].content, '內核乙專屬話題');
        await Promise.all([kA2.stop(), kB2.stop()]);
    } finally {
        fs.rmSync(dirA, { recursive: true, force: true });
        fs.rmSync(dirB, { recursive: true, force: true });
        fs.rmSync(plugDir, { recursive: true, force: true });
    }
});

test('PluginLoader:teardown(ctx)、onTeardown(LIFO + 錯誤隔離)與 unregisterEndpoint', async () => {
    const plugDir = mkEmptyDir('up70-teardown-');
    const logFile = path.join(plugDir, 'events.log');
    try {
        fs.writeFileSync(path.join(plugDir, 'a-fail.mjs'), `
            import fs from 'node:fs';
            export default {
                id: 'a-fail', ancp: '1.0',
                async setup(ctx) {
                    const epId = ctx.registerEndpoint({ id: 'tmp', deliver() {} });
                    await ctx.unregisterEndpoint(epId);
                    ctx.registerEndpoint({ id: 'keep', deliver() {} });
                    ctx.onTeardown(() => fs.appendFileSync(${JSON.stringify(logFile)}, 'a:hook1\\n'));
                    ctx.onTeardown(() => {
                        fs.appendFileSync(${JSON.stringify(logFile)}, 'a:hook2\\n');
                        throw new Error('hook2 模擬清理失敗');
                    });
                },
                async teardown() {
                    fs.appendFileSync(${JSON.stringify(logFile)}, 'a:teardown\\n');
                    throw new Error('teardown 模擬失敗');
                }
            };
        `);
        fs.writeFileSync(path.join(plugDir, 'b-ok.mjs'), `
            import fs from 'node:fs';
            export default {
                id: 'b-ok', ancp: '1.0',
                async setup(ctx) {
                    ctx.onTeardown(() => fs.appendFileSync(${JSON.stringify(logFile)}, 'b:hook\\n'));
                },
                async teardown() {
                    fs.appendFileSync(${JSON.stringify(logFile)}, 'b:teardown\\n');
                }
            };
        `);

        const kernel = createKernel({ store: new MemoryTopicStore(), pluginsDir: plugDir, logLevel: 'silent' });
        await kernel.start();
        // tmp 已被插件自身 unregisterEndpoint 移除,只剩 keep
        assert.deepEqual(kernel.hub.list().map(e => e.id), ['a-fail:keep']);

        const stopError = await kernel.stop().then(() => null, error => error);
        assert.ok(stopError instanceof AggregateError, '清理錯誤會彙整回報');
        assert.deepEqual(stopError.errors.map(error => error.message), ['teardown 模擬失敗', 'hook2 模擬清理失敗']);
        assert.deepEqual(kernel.hub.list(), []);
        const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
        assert.deepEqual(lines, [
            'a:teardown', 'a:hook2', 'a:hook1',
            'b:teardown', 'b:hook'
        ], 'teardown 先執行、onTeardown 逆序執行,且插件 A 清理拋錯不阻斷插件 B');
    } finally {
        fs.rmSync(plugDir, { recursive: true, force: true });
    }
});

test('對稱入向(route 冪等 + ctx.ingest 計入統計 + ctx.listTopics + ctx.api + ctx.services)', async () => {
    const plugDir = mkEmptyDir('up70-ingest-');
    const dataDir = mkEmptyDir('up70-ingest-data-');
    // 斷言失敗時核心也要收尾:沒停掉的核心留著計時器,會讓整個測試行程不結束
    const kernels = [];
    const mk = options => { const kernel = createKernel(options); kernels.push(kernel); return kernel; };
    try {
        let capturedCtx = null;
        // 模擬透過插件入向接入外部訊息
        fs.writeFileSync(path.join(plugDir, 'ingress.mjs'), `
            export default {
                id: 'ingress', ancp: '1.0',
                async setup(ctx) {
                    globalThis.__up70TestIngressCtx = ctx;
                }
            };
        `);

        const kernel = mk({ dataDir, pluginsDir: plugDir, logLevel: 'silent' });
        const observer = new FakeEndpoint({ id: 'obs:main' });
        kernel.hub.register(observer);
        await kernel.start();
        capturedCtx = globalThis.__up70TestIngressCtx;
        delete globalThis.__up70TestIngressCtx;

        assert.equal(capturedCtx.api, '1.10');
        // 白名單:預設只公開 logger;內核內部服務對插件不可見
        assert.deepEqual(capturedCtx.services.list(), ['logger']);
        assert.equal(capturedCtx.services.has('demuxer'), false);
        assert.equal(capturedCtx.services.get('hub'), undefined);
        assert.equal(capturedCtx.services.get('plugins'), undefined);
        assert.equal(typeof capturedCtx.services.get('logger')?.child, 'function');

        // 同 tick 併發重複送達同一 msg.id:僅收納一次、僅派發一次、僅計入統計一次
        const [r1, r2] = await Promise.all([
            capturedCtx.ingest('inbox', { id: 'ext-42', authorId: 'sender1', content: '來自外部服務的訊息' }),
            capturedCtx.ingest('inbox', { id: 'ext-42', authorId: 'sender1', content: '來自外部服務的訊息' })
        ]);
        await kernel.hub.drain();

        assert.equal(r1.deduplicated, false);
        assert.equal(r2.deduplicated, true);
        assert.equal(r2.topicId, r1.topicId);
        assert.equal(capturedCtx.listTopics('inbox').length, 1);
        assert.equal(capturedCtx.listTopics('inbox')[0].msgCount, 1);
        assert.equal(observer.calls.length, 1, '重複送達不應重複派發給端點');

        // 驗證計入使用者統計且未重複計算
        const stats = kernel.userService.getUserData();
        assert.equal(stats.users.sender1?.count, 1);
        assert.equal(stats.users.sender1?.totalLength, '來自外部服務的訊息'.length);

        // 非法參數驗證
        await assert.rejects(() => capturedCtx.ingest('', { content: 'hi' }), /channelId/);
        await assert.rejects(() => capturedCtx.ingest('inbox', { content: '   ' }), /content/);

        // 部署端可明確擴充白名單;未列入者仍然不可見
        const kOpen = mk({ store: new MemoryTopicStore(), pluginsDir: plugDir, logLevel: 'silent', publicServices: ['logger', 'userService'] });
        await kOpen.start();
        const openCtx = globalThis.__up70TestIngressCtx;
        delete globalThis.__up70TestIngressCtx;
        assert.equal(openCtx.services.has('userService'), true);
        assert.equal(openCtx.services.has('hub'), false);
        await kOpen.stop();

        await kernel.stop();
    } finally {
        for (const kernel of kernels) await kernel.stop();
        fs.rmSync(plugDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('關機:排空期間才產生的端點回覆照樣落盤並送達平台', async () => {
    const plugDir = mkEmptyDir('up70-slowplug-');
    const dataDir = mkEmptyDir('up70-slowdata-');
    try {
        // 回覆需要一點時間的端點(模擬外部服務的延遲)
        fs.writeFileSync(path.join(plugDir, 'slow.mjs'), `
            export default {
                id: 'slow', ancp: '1.0',
                async setup(ctx) {
                    ctx.registerEndpoint({ id: 'main', kind: 'slow', deliver: async (channelId, topicId, entries) => {
                        const human = entries.filter(e => e.authorEndpoint === undefined);
                        if (human.length === 0) return;
                        await new Promise(r => setTimeout(r, 80));
                        const last = human[human.length - 1];
                        ctx.appendTopicEntry(channelId, topicId, { authorId: 'slow', content: '回:' + last.content, replyToId: last.id, origin: last.origin });
                    } });
                }
            };
        `);
        const kernel = createKernel({ dataDir, pluginsDir: plugDir, logLevel: 'silent' });
        const sent = [];
        kernel.hub.register(new PlatformEndpoint('test', async (entry) => { sent.push(entry.content); }));
        await kernel.start();

        // 訊息送出後立刻關機:回覆是在端點排空期間才寫進話題的
        void kernel.gateway.forward(fakeStdMsg({ content: '關機前的最後一則', channel: 'sd', who: 'alice' }));
        await kernel.stop('test');

        assert.deepEqual(sent, ['回:關機前的最後一則'], '回覆已送達平台');
        const { topics } = await ContextBoxFile.loadTopics('sd', { dataDir });
        assert.equal(topics.length, 1);
        assert.equal(topics[0].msgs.length, 2, '人類訊息與端點回覆都在容器裡');
        assert.equal(topics[0].msgs[1].authorEndpoint, 'slow:main');
    } finally {
        fs.rmSync(plugDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('關機:同一 tick 送入多則訊息後立即停止,統計完整寫入', async () => {
    const plugDir = mkEmptyDir('up70-statplug-');
    const dataDir = mkEmptyDir('up70-statdata-');
    try {
        // 統計寫入放慢,讓「關機有沒有等它」顯現出來
        class SlowStats extends UserService {
            async saveUserData() {
                await new Promise(r => setTimeout(r, 30));
                return super.saveUserData();
            }
        }
        const kernel = createKernel({
            dataDir, pluginsDir: plugDir, logLevel: 'silent',
            userService: new SlowStats(path.join(dataDir, 'userlist.json'))
        });
        await kernel.start();

        void kernel.gateway.forward(fakeStdMsg({ content: '一', channel: 'stats', who: 'alice' }));
        void kernel.gateway.forward(fakeStdMsg({ content: '二', channel: 'stats', who: 'bob' }));
        void kernel.gateway.forward(fakeStdMsg({ content: '三', channel: 'stats', who: 'carol' }));
        await kernel.stop('test');

        const users = JSON.parse(fs.readFileSync(path.join(dataDir, 'userlist.json'), 'utf8')).users;
        assert.deepEqual(Object.keys(users).sort(), ['alice', 'bob', 'carol']);
        for (const u of Object.values(users)) assert.equal(u.count, 1);
    } finally {
        fs.rmSync(plugDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('關機:啟動後立刻停止,統計服務的初次載入也等到收尾', async () => {
    const plugDir = mkEmptyDir('up70-loadplug-');
    const dataDir = mkEmptyDir('up70-loaddata-');
    try {
        // 初次載入放慢,讓「關機有沒有等它」顯現出來
        class SlowLoad extends UserService {
            async loadUserData() {
                await new Promise(r => setTimeout(r, 40));
                return super.loadUserData();
            }
        }
        const userService = new SlowLoad(path.join(dataDir, 'userlist.json'));
        const kernel = createKernel({ dataDir, pluginsDir: plugDir, logLevel: 'silent', userService });
        await kernel.start();

        let readyAt = 0;
        userService.ready.then(() => { readyAt = Date.now(); });
        await kernel.stop('test');
        const stoppedAt = Date.now();

        assert.ok(readyAt > 0 && readyAt <= stoppedAt, 'stop() 回傳時,初次載入已經完成');
    } finally {
        fs.rmSync(plugDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('冷啟動重播只還原結構:端點只收到即時訊息;閘門線上會認領的內容與其機器人回覆不進話題', async () => {
    const plugDir = mkEmptyDir('up70-replayplug-');
    const dataDir = mkEmptyDir('up70-replaydata-');
    try {
        // 臨時插件以閘門登記「! 開頭認領」:核心沒有內建指令判型,判型規則來自插件
        fs.writeFileSync(path.join(plugDir, 'cmdgate.mjs'), `
            export default {
                id: 'cmdgate', ancp: '1.0',
                async setup(ctx) {
                    ctx.registerGate({ peek: m => m.content.startsWith('!') });
                }
            };
        `);
        const P = { platform: 'test', channelId: 'cold' };
        const now = Date.now();
        const kernel = createKernel({
            dataDir, pluginsDir: plugDir, logLevel: 'silent',
            historyProvider: new FakeHistoryProvider({ cold: [
                { id: 'c1', authorId: 'alice', content: '!ping', timestamp: now - 5000, origin: P },
                { id: 'c2', authorId: 'ancraftbot', content: '🏓 Pong!', timestamp: now - 4900, replyToId: 'c1', origin: P, isBot: true },
                { id: 'h1', authorId: 'alice', content: '想在陽台種薄荷', timestamp: now - 4000, origin: P },
                { id: 'h2', authorId: 'bob', content: '無人機圖傳訊號斷線', timestamp: now - 3000, origin: P },
                { id: 'h3', authorId: 'alice', content: '薄荷需要多少陽光', timestamp: now - 2000, origin: P }
            ] })
        });
        const spy = new FakeEndpoint({ id: 'spy:main' });
        kernel.hub.register(spy);
        await kernel.start();

        await kernel.gateway.forward(fakeStdMsg({ content: '即時訊息', channel: 'cold', who: 'carol' }));
        await kernel.hub.drain();
        await kernel.stop('test');

        assert.deepEqual(spy.calls.map(c => c.entries[0].content), ['即時訊息'], '歷史不派發,端點只收到即時訊息');
        const { topics } = await ContextBoxFile.loadTopics('cold', { dataDir });
        const texts = topics.flatMap(t => t.msgs.map(m => m.content));
        assert.equal(texts.length, 4, '歷史 3 則(剔除被認領的指令)+ 即時 1 則');
        assert.ok(!texts.includes('!ping') && !texts.includes('🏓 Pong!'), '被閘門認領的內容與其機器人回覆不進話題');
        assert.ok(texts.includes('想在陽台種薄荷') && texts.includes('即時訊息'), '其餘歷史與即時訊息都在容器裡');
    } finally {
        fs.rmSync(plugDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('冷啟動:頻道的第一個事件是插件入向(ctx.ingest)時,歷史照樣重建', async () => {
    const P = { platform: 'test', channelId: 'inbox' };
    const now = Date.now();
    const base = new FakeHistoryProvider({ inbox: [
        { id: 'h1', authorId: 'alice', content: '想在陽台種薄荷', timestamp: now - 4000, origin: P },
        { id: 'h2', authorId: 'bob', content: '薄荷需要多少陽光', timestamp: now - 3000, origin: P }
    ] });
    const fetched = [];
    const kernel = createKernel({
        store: new MemoryTopicStore(), logLevel: 'silent',
        historyProvider: {
            fetchRecentMessages: (channelId, limit) => { fetched.push(channelId); return base.fetchRecentMessages(channelId, limit); }
        }
    });
    try {
        // 外部來源插件把訊息送進一個還沒有本地容器的頻道:重建的機會只有這一次
        const ctx = new PluginContext({ pluginId: 'feed', hub: kernel.hub, demuxer: kernel.demuxer, userService: kernel.userService, log: quiet });
        await ctx.ingest('inbox', { id: 'n1', authorId: 'carol', content: '薄荷長蟲了嗎', timestamp: now, origin: P });

        assert.deepEqual(fetched, ['inbox'], '歷史已向平台拉取:重建不因為先抵達的是插件入向而錯過');
        const topics = kernel.demuxer.listTopics('inbox');
        assert.equal(topics.length, 1, '歷史與外來訊息歸入同一個話題');
        assert.deepEqual(
            kernel.demuxer.getTopicContext('inbox', topics[0].topicId, 10).map(e => e.content),
            ['想在陽台種薄荷', '薄荷需要多少陽光', '薄荷長蟲了嗎']
        );
    } finally {
        await kernel.stop();
    }
});

test('EndpointsHub:deliverTimeoutMs 逾時隔離不卡 drain;maxQueueDepth 背壓保護', async () => {
    // 1) 逾時保護:永不完成的端點在 deliverTimeoutMs 後釋放鏈並可正常 drain
    {
        const errs = [];
        const hub = new EndpointsHub({ deliverTimeoutMs: 40, onError: e => errs.push(e) });
        const hung = new Endpoint('hung:ep', 'slow');
        let releaseHang;
        hung.deliver = () => new Promise(r => { releaseHang = r; });
        const fast = new FakeEndpoint({ id: 'fast:ep' });
        hub.register(hung);
        hub.register(fast);

        hub.dispatch('ch', 't1', [{ authorId: 'u', content: 'ping' }]);
        const tStart = Date.now();
        await hub.drain();
        const elapsed = Date.now() - tStart;
        releaseHang?.();

        assert.equal(fast.calls.length, 1, '快端點正常送達');
        assert.equal(hub.timedOutCount, 1, '慢端點應計為逾時一次');
        assert.ok(elapsed < 1000, `drain 應於逾時後即時結束(實際 ${elapsed}ms)`);
        assert.ok(errs.some(e => e.endpointId === 'hung:ep' && /逾時/.test(e.message)));
    }

    // 2) 背壓保護:單端點待處理佇列超過 maxQueueDepth 時略過後續派發並記錄 droppedCount
    {
        const errs = [];
        const hub = new EndpointsHub({ maxQueueDepth: 2, onError: e => errs.push(e) });
        let releaseFirst;
        const slow = new Endpoint('slow:ep', 'worker');
        const received = [];
        slow.deliver = async (_ch, _tid, entries) => {
            received.push(entries[0].content);
            if (received.length === 1) await new Promise(r => { releaseFirst = r; });
        };
        hub.register(slow);

        // 連發 5 筆:前 2 筆進佇列,後 3 筆觸發背壓略過
        for (let i = 1; i <= 5; i++) {
            hub.dispatch('ch', 't1', [{ authorId: 'u', content: `m${i}` }]);
        }
        assert.equal(hub.droppedCount, 3, '超過 maxQueueDepth=2 的 3 筆應觸發背壓略過');
        assert.equal(errs.filter(e => /背壓上限/.test(e.message)).length, 3);

        // 等待第一個 deliver 進入後放行,佇列清空後可恢復接收新派發
        await waitFor(() => typeof releaseFirst === 'function', 2000);
        releaseFirst?.();
        await hub.drain();
        assert.deepEqual(received, ['m1', 'm2']);

        hub.dispatch('ch', 't1', [{ authorId: 'u', content: 'm6' }]);
        await hub.drain();
        assert.deepEqual(received, ['m1', 'm2', 'm6'], '排空後應恢復正常收件');
    }
});

// ── 多目錄插件掃描(第一方 plugins.d/ + 使用者 plugins/)──────────────
test('PluginLoader:pluginsDir 為陣列時依序掃描、依序載入;不存在的目錄略過;空字串被濾掉', async () => {
    const first = mkEmptyDir('up70-pd-');
    const user = mkEmptyDir('up70-pu-');
    const missing = path.join(mkEmptyDir('up70-pnone-'), 'missing');
    const loader = new PluginLoader({
        pluginsDir: [first, missing, user, ''],
        hub: new EndpointsHub(), demuxer: new TopicDemuxer({ store: new MemoryTopicStore() }), log: quiet, config: process.env
    });
    try {
        fs.writeFileSync(path.join(first, 'a.mjs'), `export default { id: 'first-a', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'm', deliver() {} }); } };`);
        fs.writeFileSync(path.join(user, 'z.mjs'), `export default { id: 'user-z', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'm', deliver() {} }); } };`);

        const loaded = await loader.loadAll();
        assert.deepEqual(loaded.map(p => p.id), ['first-a', 'user-z'], '依目錄順序載入,不存在的目錄不報錯');
        assert.deepEqual(loader.pluginsDirs, [first, missing, user], '不存在的目錄保留在清單中(掃描時略過),空字串被濾掉');
        assert.equal(loader.errors.length, 0);
        fs.rmSync(path.dirname(missing), { recursive: true, force: true });
    } finally {
        await loader.unloadAll();
        for (const dir of [first, user]) fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('PluginLoader:兩個目錄 id 相同 → 後載入者報錯、不覆蓋;字串 pluginsDir 仍可用', async () => {
    const first = mkEmptyDir('up70-pd2-');
    const user = mkEmptyDir('up70-pu2-');
    const hub = new EndpointsHub();
    const body = `export default { id: 'dup', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'm', kind: '%s', deliver() {} }); } };`;
    try {
        fs.writeFileSync(path.join(first, 'a.mjs'), body.replace('%s', 'first'));
        fs.writeFileSync(path.join(user, 'b.mjs'), body.replace('%s', 'user'));
        const loader = new PluginLoader({
            pluginsDir: [first, user], hub, demuxer: new TopicDemuxer({ store: new MemoryTopicStore() }), log: quiet, config: process.env
        });
        const loaded = await loader.loadAll();
        assert.deepEqual(loaded.map(p => p.id), ['dup'], '只有先載入的留下');
        assert.equal(loader.errors.length, 1);
        assert.match(loader.errors[0].message, /id 重複/);
        assert.deepEqual(hub.list().map(e => [e.id, e.kind]), [['dup:m', 'first']], '先載入者的端點不被覆蓋');
        await loader.unloadAll();

        // 相容:字串 = 只掃一個目錄
        const single = new PluginLoader({ pluginsDir: user, hub, demuxer: new TopicDemuxer({ store: new MemoryTopicStore() }), log: quiet, config: process.env });
        assert.deepEqual(single.pluginsDirs, [user]);
        await single.loadAll();
        assert.deepEqual(hub.list().map(e => [e.id, e.kind]), [['dup:m', 'user']]);
        await single.unloadAll();
    } finally {
        for (const dir of [first, user]) fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('createKernel:預設掃第一方目錄與使用者目錄;pluginsDirs / firstPartyDir / pluginsDir 可覆寫', async () => {
    const first = mkEmptyDir('up70-kd-');
    const user = mkEmptyDir('up70-ku-');
    const spec = name => `export default { id: '${name}', ancp: '1.0', async setup() {} };`;
    fs.writeFileSync(path.join(first, 'one.mjs'), spec('one'));
    fs.writeFileSync(path.join(user, 'two.mjs'), spec('two'));
    const kernels = [];
    const mk = options => { const kernel = createKernel({ store: new MemoryTopicStore(), logLevel: 'silent', ...options }); kernels.push(kernel); return kernel; };
    try {
        // 只給使用者目錄:第一方目錄採預設 ./plugins.d —— 進版控的第一方插件(助手、指令、傳輸)由此載入
        const a = mk({ pluginsDir: user });
        assert.deepEqual((await a.start()).plugins.map(p => p.id), ['agent', 'commands', 'transport', 'two'],
            '預設先載入第一方目錄的插件,再載入使用者目錄的');

        // 明確指定兩個目錄
        const b = mk({ firstPartyDir: first, pluginsDir: user });
        assert.deepEqual((await b.start()).plugins.map(p => p.id), ['one', 'two']);

        // 完全指定;單一陣列只掃該目錄
        const c = mk({ pluginsDirs: [user] });
        assert.deepEqual((await c.start()).plugins.map(p => p.id), ['two']);

        // 環境變數可覆寫第一方目錄(外部注入優先於選項之外的預設)
        const d = mk({ pluginsDir: user, config: { ...process.env, UP70_PLUGINS_D_DIR: first } });
        assert.deepEqual((await d.start()).plugins.map(p => p.id), ['one', 'two']);
    } finally {
        for (const kernel of kernels) await kernel.stop();
        for (const dir of [first, user]) fs.rmSync(dir, { recursive: true, force: true });
    }
});
