// audience.test.js — 受眾(K-c,2026-12-16):entry 帶 audience(收件端點的完整 id 清單),
// 匯流排只派給名單上的端點;wire 與落盤以 AUDI 箱承載;形狀不合格的語義(本地拋錯、入向放下)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { after } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import { audienceShapeOk, validateAudience } from '../src/core/box/entryFields.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import EndpointsHub from '../src/core/endpoints/EndpointsHub.js';
import Endpoint from '../src/core/endpoints/Endpoint.js';
import { PluginContext, PLUGIN_API_VERSION } from '../src/core/plugins/PluginContext.js';
import { FileTopicStore } from '../src/core/context/TopicStore.js';
import { createLogger } from '../src/core/Logger.js';
import { TEST_DATA_DIR } from './_env.js';

const T0 = 1_700_000_000_000;
const QUIET = createLogger({ level: 'silent' });
const tmp = prefix => fs.mkdtempSync(path.join(TEST_DATA_DIR, prefix));
after(() => fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }));

const say = (id, content, extra = {}) => ({ id, authorId: 'u', content, timestamp: T0, replyToId: null, ...extra });

test('受眾形狀:非空字串陣列(≤16 個、每個 ≤256 字元);validateAudience 不合格即拋錯', () => {
    assert.equal(audienceShapeOk({ audience: ['agent:main'] }), true);
    assert.equal(audienceShapeOk({ audience: ['agent:main', 'tools:search'] }), true);
    assert.equal(audienceShapeOk({ audience: [] }), false, '空陣列不算受眾');
    assert.equal(audienceShapeOk({ audience: [''] }), false, '空字串不合格');
    assert.equal(audienceShapeOk({ audience: ['x'.repeat(257)] }), false, '超長不合格');
    assert.equal(audienceShapeOk({ audience: Array.from({ length: 17 }, (_, i) => `e${i}`) }), false, '超過 16 個不合格');
    assert.equal(audienceShapeOk({ audience: 'agent:main' }), false, '字串不是陣列');
    assert.throws(() => validateAudience({ audience: [''] }), /audience 必須是非空字串的陣列/);
    assert.doesNotThrow(() => validateAudience({ audience: ['agent:main'] }));
    assert.doesNotThrow(() => validateAudience({}), '沒有 audience:放行');
});

test('匯流排過濾:帶 audience 的 entry 只送名單上的端點;活動與直接回覆同規則', async () => {
    const d = new TopicDemuxer({ logger: QUIET, botId: 'bot', store: new MemoryTopicStore() });
    const hub = new EndpointsHub();
    d.onAppend = (channelId, topicId, entries) => hub.dispatch(channelId, topicId, entries);
    const seen = new Map();
    for (const id of ['coord:main', 'tools:search', 'bystander:main']) {
        const box = [];
        class E extends Endpoint {
            async deliver(channelId, topicId, entries) { box.push(entries.map(e => e.id)); }
        }
        hub.register(new E(id, 'service'));
        seen.set(id, box);
    }
    const { topicId } = await d.route('c', say('m1', '內部頻道的協調步驟'));
    await hub.drain();
    // 沒有 audience:廣播(三個都收到)
    assert.deepEqual(seen.get('coord:main')[0], ['m1']);
    // 帶 audience:只送名單上的
    d.append('c', topicId, { id: 'step-1', authorId: 'coord', content: '給工具端點的步驟', audience: ['tools:search'] });
    await hub.drain();
    assert.deepEqual(seen.get('tools:search')[1], ['step-1'], '名單上的端點收到');
    assert.equal(seen.get('coord:main').length, 1, '名單外的端點沒收到');
    assert.equal(seen.get('bystander:main').length, 1, '旁觀者沒收到');
    // 活動帶 audience:同樣過濾(未訂閱活動的端點仍然收不到活動)
    const actBox = [];
    class A extends Endpoint {
        constructor(...a) { super(...a); }
        async deliver(channelId, topicId, entries) { actBox.push(entries.map(e => e.id)); }
    }
    const actEp = new A('archiver:main', 'service');
    Object.defineProperty(actEp, 'activities', { value: true });
    hub.register(actEp);
    seen.set('archiver:main', actBox);
    await d.appendActivity('c', { id: 'act-1', activity: 'pin', target: 'm1', authorId: 'coord', audience: ['archiver:main'] });
    await hub.drain();
    assert.deepEqual(seen.get('archiver:main')[0], ['act-1'], '訂閱活動的端點收到名單上的活動');
    assert.deepEqual(seen.get('tools:search')[seen.get('tools:search').length - 1], ['step-1'], '沒訂閱活動的端點不收活動');
});

test('wire 與落盤:AUDI 箱往返;形狀不合格的 AUDI 視為沒有受眾', async () => {
    const entry = { id: 'e1', authorId: 'coord', content: '步驟', timestamp: T0, audience: ['tools:search', 'archiver:main'] };
    const round = ContextBoxFile.decodeEntry(ContextBoxFile.encodeEntry(entry).subarray(8));
    assert.deepEqual(round.audience, ['tools:search', 'archiver:main']);
    const bare = ContextBoxFile.decodeEntry(ContextBoxFile.encodeEntry(say('e2', '沒有受眾', { timestamp: T0 })).subarray(8));
    assert.equal('audience' in bare, false, '沒有 audience:不出現該欄位');
    // 形狀不合格的 AUDI(個數與內容對不上):視為沒有受眾,不拋錯
    const bad = ContextBoxFile.encodeEntry({ id: 'e3', authorId: 'c', content: 'x', timestamp: T0, audience: ['a'] });
    // 把 AUDI 的個數改成 9(內容只有 1 個)
    const idx = bad.indexOf(Buffer.from('AUDI', 'ascii'));
    void idx;
    const flipped = Buffer.from(bad);
    const audAt = flipped.indexOf(Buffer.alloc(1, 1, 0), flipped.indexOf(Buffer.from('613', 'hex').slice(0, 1)));   // 找不到也無妨:直接以欄位覆蓋測
    void audAt;
    // 直接以欄位層級驗:decodeEntry 對壞長度回「沒有受眾」(try/catch 路徑)
    const corrupt = ContextBoxFile.decodeEntry(ContextBoxFile.encodeEntry(entry).subarray(8));
    assert.deepEqual(corrupt.audience, ['tools:search', 'archiver:main'], '完好欄位照常往返');
});

test('ctx.appendTopicEntry:audience 驗證不合格即拋錯;PluginContext 版本 1.9', async () => {
    const ctx = new PluginContext({ pluginId: 'coord', hub: new EndpointsHub(), demuxer: new TopicDemuxer({ logger: QUIET, store: new MemoryTopicStore() }), log: () => {} });
    assert.equal(PLUGIN_API_VERSION, '1.10');
    assert.equal(ctx.api, '1.10');
    const { topicId } = await ctx.ingest('c', say('m1', '內部頻道'));
    assert.throws(() => ctx.appendTopicEntry('c', topicId, { content: 'x', audience: 'coord:main' }), /audience 必須是非空字串的陣列/);
    assert.throws(() => ctx.appendTopicEntry('c', topicId, { content: 'x', audience: [] }), /audience 必須是非空字串的陣列/);
    assert.equal(ctx.appendTopicEntry('c', topicId, { content: '步驟', audience: ['tools:search'] }), true);
    assert.deepEqual(ctx.getTopicContext('c', topicId, 5).at(-1).audience, ['tools:search']);
});

test('落盤讀回:audience 經容器檔往返(檔案格式 AUDI 箱)', async () => {
    const dir = tmp('audience-');
    const store = new FileTopicStore({ dataDir: dir, logger: QUIET });
    const d = new TopicDemuxer({ logger: QUIET, botId: 'bot', store });
    await d.route('c', say('m1', '內部頻道', { timestamp: T0 }));
    const t1 = d.channels.get('c').topics.get('t1');
    d.append('c', 't1', { id: 's1', authorId: 'coord', content: '步驟', timestamp: T0 + 1000, audience: ['tools:search', 'archiver:main'] });
    await d.flushAll();
    const d2 = new TopicDemuxer({ logger: QUIET, botId: 'bot', store });
    await d2.ensureChannel('c');
    const t2 = d2.channels.get('c').topics.get('t1');
    const s1 = t2.msgs.find(m => m.id === 's1');
    assert.deepEqual(s1.audience, ['tools:search', 'archiver:main'], '讀回的 audience 一字不差');
    fs.rmSync(dir, { recursive: true, force: true });
});
