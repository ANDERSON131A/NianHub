// proxy-backfill.test.js — 遠端回補的整合測試(4.8):真實核心 + 傳輸插件 + 記憶體假對端。
// 對端註冊 activities 端點、送 IMPX 自報游標 → 核心把其後的資訊活動以 DLVR 分批送回
// (執行請求不回補;尾批 backfill: true;對端以活動 id 去重)。
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { waitFor } from './_helpers.js';
import { createKernel } from '../src/core/Kernel.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { PluginContext } from '../src/core/plugins/PluginContext.js';
import { AncpSession, FRAME } from '../src/core/transport/index.js';
import { createTransportPlugin } from '../plugins.d/transport.mjs';

const T0 = 1700000000000;

// 交叉雙工對:a 寫入的位元組由 b 讀到,反之亦然
function crossedPair() {
    const up = new PassThrough(), down = new PassThrough();
    return [Duplex.from({ writable: up, readable: down }), Duplex.from({ writable: down, readable: up })];
}

// 記憶體版的對端服務:每次 start() 給核心端一條新的雙工流,另一端是服務端的 AncpSession。
// onOnline:交握完成 → 註冊 activities 端點 → 送 IMPX 游標(之後還可再送);DLVR 收集並逐則 ACKN
function makeRemote({ onOnline }) {
    const remote = { sessions: [], dlvr: [], transport: null };
    remote.transport = {
        label: 'fake:echo', starts: 0, stops: 0, failNext: 0,
        async start() {
            this.starts++;
            const [core, svc] = crossedPair();
            const session = new AncpSession({
                stream: svc, role: 'service', serviceId: 'echo', instanceId: `remote-${this.starts}`,
                ancp: '1.x', heartbeatMs: 0
            });
            session.on('frame', frame => {
                if (frame.type !== FRAME.DLVR) return;
                remote.dlvr.push(frame);
                session.ack(frame.json.correlationId).catch(() => { /* 連線已結束 */ });
            });
            remote.sessions.push(session);
            session.open({ initiate: false }).then(info => onOnline(session, info)).catch(() => { /* 連線已結束 */ });
            return core;
        },
        async stop() {
            for (const svc of remote.sessions) if (!svc.closed) await svc.close('DONE');
        }
    };
    Object.defineProperty(remote, 'current', { get: () => remote.sessions.at(-1) });
    return remote;
}

test('遠端回補:IMPX 游標之後的資訊活動以 DLVR 送回;執行請求不回補;尾批 backfill: true', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-pbfill-data-'));
    // 對端在交握完成後:註冊 activities 端點 + 送第一個 IMPX(此刻容器是空的 —— 回補沒有東西可送)
    const remote = makeRemote({
        onOnline: async (session) => {
            await session.notify(FRAME.REGP, { endpointId: 'events', kind: 'service', activities: true });
            await session.notify(FRAME.IMPX, { sinceTs: T0 + 1500, sinceId: null });
        }
    });
    const kernel = createKernel({ store: new MemoryTopicStore(), dataDir, logLevel: 'silent', pluginsDirs: [] });
    const plugin = createTransportPlugin({ loadTransport: async () => remote.transport });
    const ctx = new PluginContext({
        pluginId: plugin.id, hub: kernel.hub, demuxer: kernel.demuxer, userService: kernel.userService,
        log: () => {}, config: { UP70_TRANSPORT_WORKERS: 'echo=node workers/echo.mjs' },
        gates: kernel.gates, gateway: kernel.gateway
    });
    try {
        await plugin.setup(ctx);
        await waitFor(() => kernel.hub.endpoints.has('transport:echo/events'), 5000, 10, 'IMPX 之後的回補');
        // 種活動:游標(T0+1500,無 id = 該時間戳起全含)之前的 before 不回補;執行請求 exec 不回補
        // (資訊活動帶不帶 origin 都算 —— 接入層轉進來的活動一律帶 origin;執行請求的判準是作者端點標記)
        const d = kernel.demuxer;
        await d.route('room', { id: 'm1', authorId: 'alice', content: '薄荷陽台', timestamp: T0, replyToId: null });
        await d.appendActivity('room', { id: 'before', activity: 'join', target: 'm1', authorId: 'dave', timestamp: T0 + 1000, origin: { platform: 'mock', channelId: 'room' } });
        await d.appendActivity('room', { id: 'after-1', activity: 'pin', target: 'm1', authorId: 'dave', timestamp: T0 + 2000, origin: { platform: 'mock', channelId: 'room' } });
        await d.appendActivity('room', { id: 'after-2', activity: 'seen', target: 'm1', authorId: 'dave', timestamp: T0 + 2500 });
        await d.appendActivity('room', { id: 'exec', activity: 'purge', target: 'm1', authorId: 'platform', timestamp: T0 + 3000, origin: { platform: 'mock', channelId: 'room' }, authorEndpoint: 'purger:activity' });
        // 對端再送一次 IMPX(worker 每次連上或想對帳就問一次)→ 這次有內容可回
        await remote.current.notify(FRAME.IMPX, { sinceTs: T0 + 1500, sinceId: null });
        await waitFor(() => remote.dlvr.some(f => f.json.backfill === true), 5000, 10, 'backfill 尾批');
        // 活動也會「即時」派給訂閱的端點(沒有 backfill 標記的那些)—— 與回補是兩件事;
        // 回補批次 = 帶 backfill 標記的那批,只含游標之後的資訊活動
        const backfillBatches = remote.dlvr.filter(f => f.json.backfill === true);
        assert.equal(backfillBatches.length, 1, '回補只有一批(全部湊進尾批)');
        const activities = backfillBatches[0].entries.map(e => e.id);
        assert.deepEqual(activities, ['after-1', 'after-2'], '游標之前的 before 與執行請求 exec 都不回補');
        assert.equal(backfillBatches[0].json.endpointId, 'events', '送到訂閱的端點');
        assert.equal(backfillBatches[0].json.topicId, 't1', '話題歸屬正確');
        // 即時派送也發生了(before 與 exec 都在 —— 訂閱端點收到所有活動);那不是回補
        const live = remote.dlvr.filter(f => !f.json.backfill && f.entries.some(e => e.kind === 'activity'));
        assert.ok(live.length >= 1, '即時派送照常(活動抵達當下就送)');
    } finally {
        await plugin.teardown().catch(() => { /* 尚未啟動 */ });
        await kernel.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
