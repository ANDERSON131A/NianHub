// backfill.test.js — 活動事件的游標與回補(4.8):
// 本地啟動回補 —— 磁碟載入之後,容器裡的資訊活動(接入層觀察到、不帶作者端點標記)派發一次給訂閱的端點(不設上限);
// 端點產生的執行請求(帶 authorEndpoint)不回補。遠端回補的游標查詢(collectActivitiesSince)與 IMPX 幀。
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { after } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { FileTopicStore, MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { createLogger } from '../src/core/Logger.js';
import { createKernel } from '../src/core/Kernel.js';
import StandardMessage from '../src/core/StandardMessage.js';
import { PlatformEndpoint } from '../src/core/endpoints/PlatformEndpoint.js';
import { FRAME, encodeFrame, decodeFrame, ProtocolError, AERR } from '../src/core/transport/protocol.js';
import { TEST_DATA_DIR } from './_env.js';

const T0 = 1_700_000_000_000;
const QUIET = createLogger({ level: 'silent' });
const tmp = prefix => fs.mkdtempSync(path.join(TEST_DATA_DIR, prefix));
after(() => fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }));

const say = (id, content, at, extra = {}) => ({ id, authorId: 'u', content, timestamp: T0 + at * 1000, replyToId: null, ...extra });
const ORIGIN = { platform: 'mock', channelId: 'c' };

test('本地啟動回補:磁碟載入之後,資訊活動派發一次;端點產生的執行請求不回補', async () => {
    const dir = tmp('backfill-');
    const store = new FileTopicStore({ dataDir: dir, logger: QUIET });
    // 第一輪:寫進三個資訊活動(join、pin 不帶 origin;seen 帶 origin —— 接入層轉進來的活動都是這一種)與一個執行請求(purge)
    const first = new TopicDemuxer({ logger: QUIET, botId: 'bot', store });
    await first.route('c', say('m1', '薄荷陽台', 0));
    await first.appendActivity('c', { id: 'act-join', activity: 'join', target: 'm1', authorId: 'dave', timestamp: T0 + 1000 });
    await first.appendActivity('c', { id: 'act-pin', activity: 'pin', target: 'm1', authorId: 'dave', timestamp: T0 + 2000 });
    await first.appendActivity('c', { id: 'act-seen', activity: 'seen', target: 'm1', authorId: 'dave', timestamp: T0 + 2500, origin: { platform: 'mock', channelId: 'c' } });
    await first.appendActivity('c', { id: 'act-purge', activity: 'purge', target: 'm1', authorId: 'purger', timestamp: T0 + 3000, origin: { platform: 'mock', channelId: 'c' }, authorEndpoint: 'purger:activity' });
    await first.flushAll();
    // 第二輪:新實例(模擬重啟),訂閱活動的端點在載入完成後收到回補
    const delivered = [];
    const second = new TopicDemuxer({
        logger: QUIET, botId: 'bot', store,
        onAppend: (channelId, topicId, entries) => {
            for (const e of entries) if (e.kind === 'activity') delivered.push({ channelId, topicId, id: e.id, activity: e.activity });
        }
    });
    await second.ensureChannel('c');
    assert.deepEqual(delivered.map(a => a.id), ['act-join', 'act-pin', 'act-seen'], '資訊活動回補(帶 origin 的也算);執行請求(purge,帶作者端點標記)不回補');
    assert.ok(delivered.every(a => a.channelId === 'c'), '頻道正確');
    // 回補只進行一次:再確保頻道(同一實例)不再派發
    await second.ensureChannel('c');
    assert.equal(delivered.length, 3);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('真實管線的回補:接入層觀察到的活動(經 gateway,帶 origin)會回補給訂閱的端點;插件發出的執行請求不回補、平台也不重複執行', async () => {
    const dir = tmp('backfill-pipeline-');
    const pluginDir = name => {
        const d = fs.mkdtempSync(path.join(TEST_DATA_DIR, name));
        fs.writeFileSync(path.join(d, '.keep'), '');
        return d;
    };
    const purger = pluginDir('backfill-purger-');
    fs.writeFileSync(path.join(purger, 'purger.mjs'), `export default {
        id: 'purger', ancp: '1.0',
        async setup(ctx) {
            ctx.registerGate({ id: 'purge', peek: m => m.content === '!purge',
                handle: m => ctx.emitActivity(m.channel.id, { id: 'act-purge', activity: 'purge', target: 'm1', origin: { platform: m.platform, channelId: m.channel.id } }) });
        }
    };`);
    const watcher = pluginDir('backfill-watcher-');
    fs.writeFileSync(path.join(watcher, 'watcher.mjs'), `export default {
        id: 'watcher', ancp: '1.0',
        async setup(ctx) {
            ctx.registerEndpoint({ id: 'watch', activities: true,
                deliver: (channelId, topicId, entries) => { for (const e of entries) if (e.kind === 'activity') ctx.log('watch ' + e.activity); } });
        }
    };`);
    const message = (id, content, extra = {}) => new StandardMessage({
        id, platform: 'mock', author: { id: 'maple' }, channel: { id: 'c', name: 'c' }, content, timestamp: Date.now(), replyToId: null, raw: null, ...extra
    });
    const executed = [];
    // 第一顆:一句話、接入層觀察到的加入(不帶 authorEndpoint)、一個插件的執行請求(帶 authorEndpoint)
    const first = createKernel({ dataDir: dir, pluginsDirs: [purger], logLevel: 'silent' });
    first.hub.register(new PlatformEndpoint('mock', async entry => { executed.push(entry.activity); }));
    await first.start();
    await first.gateway.forward(message('m1', '週末想去阿里山看日出'));
    await first.gateway.forward(message('act-join', null, { kind: 'activity', activity: 'join', target: 'maple' }));
    await first.gateway.forward(message('g1', '!purge'));
    await first.gateway.whenIdle();
    assert.deepEqual(executed, ['purge'], '線上:平台只執行插件發出的那一個(觀察到的活動不重複執行)');
    await first.stop();
    // 第二顆(模擬重啟):載入完成後,訂閱活動的端點收到回補;平台端點不重複執行任何活動
    const secondLog = [];
    const second = createKernel({ dataDir: dir, pluginsDirs: [watcher], logLevel: 'info', logStream: { write: l => secondLog.push(String(l)) } });
    const executed2 = [];
    second.hub.register(new PlatformEndpoint('mock', async entry => { executed2.push(entry.activity); }));
    await second.start();
    await second.gateway.forward(message('m2', '看日出要提早一小時出發'));
    await second.gateway.whenIdle();
    await second.hub.drain();
    assert.ok(secondLog.some(l => l.includes('[watcher] watch join')), `回補沒有送到訂閱的端點:${JSON.stringify(secondLog)}`);
    assert.ok(!secondLog.some(l => l.includes('watch purge')), '執行請求不回補');
    assert.deepEqual(executed2, [], '平台端點不重複執行(回補的活動不帶作者端點標記)');
    await second.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(purger, { recursive: true, force: true });
    fs.rmSync(watcher, { recursive: true, force: true });
});

test('collectActivitiesSince:游標之後、只含資訊活動、依 (timestamp, id) 排序', async () => {
    const d = new TopicDemuxer({ logger: QUIET, botId: 'bot', store: new MemoryTopicStore() });
    await d.route('c', say('m1', '薄荷陽台', 0));
    await d.appendActivity('c', { id: 'a3', activity: 'join', target: 'm1', authorId: 'd', timestamp: T0 + 3000, origin: { platform: 'mock', channelId: 'c' } });
    await d.appendActivity('c', { id: 'a1', activity: 'pin', target: 'm1', authorId: 'd', timestamp: T0 + 1000 });
    await d.appendActivity('c', { id: 'a2', activity: 'purge', target: 'm1', authorId: 'p', timestamp: T0 + 2000, origin: { platform: 'mock', channelId: 'c' }, authorEndpoint: 'p:activity' });
    await d.appendActivity('c', { id: 'a4', activity: 'seen', target: 'm1', authorId: 'd', timestamp: T0 + 2000 });
    const all = d.collectActivitiesSince('c', 0, null);
    assert.deepEqual(all.map(r => r.entry.id), ['a1', 'a4', 'a3'], '執行請求(a2,帶作者端點標記)不在;同時間戳以 id 排序');
    assert.ok(all.every(r => r.topicId === 't1'), '話題歸屬正確');
    // 游標 (ts, id) 表「收到過哪裡」:同 ts 的以 id 分;sinceId 為 null 時該時間戳起全含
    // (對端以活動 id 去重,重複是安全的 —— at-least-once)
    assert.deepEqual(d.collectActivitiesSince('c', T0 + 1000, null).map(r => r.entry.id), ['a1', 'a4', 'a3']);
    assert.deepEqual(d.collectActivitiesSince('c', T0 + 1000, 'a1').map(r => r.entry.id), ['a4', 'a3']);
    assert.deepEqual(d.collectActivitiesSince('c', T0 + 2000, 'a4').map(r => r.entry.id), ['a3']);
    assert.deepEqual(d.collectActivitiesSince('nope', 0, null), [], '沒有載入的頻道回空');
    // 活動事件不佔記憶體上界的便宜:回補不改變落檔
    assert.equal(d.getTopicContext('c', 't1', 10).length, 5, '一則訊息 + 四個活動都在');
});

test('IMPX 幀:編解碼往返;DLVR 的 backfill 標記往返', () => {
    const f = encodeFrame(FRAME.IMPX, { sinceTs: T0, sinceId: null });
    const back = decodeFrame(f);
    assert.equal(back.type, 'IMPX');
    assert.deepEqual(back.json, { sinceTs: T0, sinceId: null });
    assert.equal(back.layout, 2);
    const f2 = encodeFrame(FRAME.IMPX, { sinceTs: T0, sinceId: 'act-1', channelId: 'c' });
    assert.deepEqual(decodeFrame(f2).json, { sinceTs: T0, sinceId: 'act-1', channelId: 'c' });
    // 形狀不合格即拒
    assert.throws(() => encodeFrame(FRAME.IMPX, { sinceTs: 'x', sinceId: null }), e => e instanceof ProtocolError && e.code === AERR.BAD_FRAME);
    assert.throws(() => encodeFrame(FRAME.IMPX, {}), e => e instanceof ProtocolError && e.code === AERR.BAD_FRAME);
    // DLVR 的 backfill 標記
    const dlvr = encodeFrame(FRAME.DLVR, { correlationId: 'c-1', endpointId: 'echo', channelId: 'c', topicId: 't1', backfill: true },
        { entries: [say('a1', 'join', 0, { kind: 'activity', activity: 'join', target: 'm1' })] });
    assert.equal(decodeFrame(dlvr).json.backfill, true);
    const plain = decodeFrame(encodeFrame(FRAME.DLVR, { correlationId: 'c-1', endpointId: 'echo', channelId: 'c', topicId: 't1' },
        { entries: [say('a1', 'join', 0, { kind: 'activity', activity: 'join', target: 'm1' })] }));
    assert.equal('backfill' in plain.json, false, '沒有標記時不出現該鍵');
});
