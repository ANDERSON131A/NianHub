// append-idempotent.test.js — 寫入的兩條規則(agent.md §11 的 K-d、K-e,2026-12-16;插件 API 1.8):
//   K-d:append 依 id 冪等 —— id 已存在就略過(與 route、活動事件、APND 一致),次數留在狀態摘要
//   K-e:deliver 之外、沒帶作者標記的寫入,一律給預設標記「<插件 id>:plugin」—— 不留寫入人類訊息的後門
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore, FileTopicStore } from '../src/core/context/TopicStore.js';
import { createLogger } from '../src/core/Logger.js';
import EndpointsHub from '../src/core/endpoints/EndpointsHub.js';
import { PluginContext, PLUGIN_API_VERSION } from '../src/core/plugins/PluginContext.js';
import { logSink } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

const T0 = 1_700_000_000_000;
const QUIET = createLogger({ level: 'silent' });
const make = (options = {}) => new TopicDemuxer({ logger: QUIET, store: new MemoryTopicStore(), ...options });
const say = (id, content, extra = {}) => ({ id, authorId: 'u', content, timestamp: T0, replyToId: null, ...extra });
const idsOf = (d, topicId = 't1') => d.getTopicContext('c', topicId, 20).map(e => e.id);
const tmp = prefix => fs.mkdtempSync(path.join(TEST_DATA_DIR, prefix));
after(() => fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }));

test('K-d:append 遇到已有的 id 就略過 —— 不重複落檔、不重複派發;回傳 false,次數計在狀態摘要', async () => {
    const sink = logSink();
    const d = make({ logger: sink.logger });
    const dispatched = [];
    d.onAppend = (channelId, topicId, entries) => dispatched.push(entries.map(e => e.id));
    await d.route('c', say('m1', '甲題一一'));
    assert.equal(d.append('c', 't1', say('e1', '甲題的回覆', { authorEndpoint: 'mod:main' })), true);
    assert.equal(d.append('c', 't1', say('e1', '甲題的回覆', { authorEndpoint: 'mod:main' })), false, '同一個 id 的第二次寫入略過');
    assert.equal(d.append('c', 't1', say('e1', '內容不同的第二次', { authorEndpoint: 'mod:main' })), false, 'id 相同、內容不同:同樣略過(id 是 entry 的身分)');
    assert.deepEqual(idsOf(d), ['m1', 'e1']);
    assert.deepEqual(dispatched, [['m1'], ['e1']], '略過的寫入不派發');
    assert.deepEqual(d.persistStatus().duplicateAppends, 2);
    // 日誌說明略過,但只帶頻道與話題 —— 沒有 entry 的 id、沒有內容
    const skipped = sink.lines.filter(l => l.includes('id 已存在'));
    assert.equal(skipped.length, 2);
    for (const line of skipped) assert.equal(/e1|回覆|第二次/.test(line), false, '日誌不含 entry 的 id 與內容');
});

test('K-d:id 相同而指定的話題不同,一樣略過(第一次的落點為準);id 是 null 的寫入不檢查', async () => {
    const d = make();
    await d.route('c', say('m1', '甲題一一'));
    await d.route('c', say('m2', '乙題二二'));
    assert.equal(d.append('c', 't2', say('e1', '回覆', { authorEndpoint: 'x:main' })), true);
    assert.equal(d.append('c', 't1', say('e1', '回覆', { authorEndpoint: 'x:main' })), false, 'e1 已在 t2:指定 t1 也略過');
    assert.deepEqual(idsOf(d, 't1'), ['m1']);
    assert.deepEqual(idsOf(d, 't2'), ['m2', 'e1']);
    assert.equal((await d.route('c', say('e1', '回覆'))).deduplicated, true, 'route 與 append 看的是同一份索引');
    // id 是 null:沒有身分可比,照寫
    assert.equal(d.append('c', 't1', say(null, '沒有 id 的回覆', { authorEndpoint: 'x:main' })), true);
    assert.equal(d.append('c', 't1', say(null, '也沒有 id 的回覆', { authorEndpoint: 'x:main' })), true);
    assert.deepEqual(idsOf(d, 't1'), ['m1', null, null]);
    assert.equal(d.persistStatus().duplicateAppends, 1);
    // 數字的 id 也一樣(索引以字串記)
    await d.route('c', say(7, '丙題三三'));
    const numeric = d.channels.get('c').msgIndex.get('7');
    assert.equal(d.append('c', numeric, say(7, '回覆', { authorEndpoint: 'x:main' })), false, 'route 進來的 id 是數字:append 同一個 id 也略過');
    assert.equal(d.persistStatus().duplicateAppends, 2);
});

test('K-d:先 append 再 route,同一個 id 一樣只留一筆(route 回 deduplicated,落在 append 的落點)', async () => {
    const d = make();
    await d.route('c', say('m1', '甲題一一'));
    await d.route('c', say('m2', '乙題二二'));
    d.append('c', 't2', say('e1', '先寫進來的', { authorEndpoint: 'x:main' }));
    const again = await d.route('c', say('e1', '先寫進來的'));
    assert.deepEqual([again.topicId, again.deduplicated, again.decision], ['t2', true, 'dedup']);
    assert.deepEqual(idsOf(d, 't2'), ['m2', 'e1']);
    assert.equal(d.persistStatus().duplicateAppends, 0, '略過的是 route,不是 append');
});

test('K-d:重新載入之後一樣認得 —— id 的索引由容器檔重建', async () => {
    const store = new FileTopicStore({ dataDir: tmp('append-'), logger: QUIET });
    const first = make({ store });
    await first.route('c', say('m1', '甲題一一'));
    first.append('c', 't1', say('e1', '回覆', { authorEndpoint: 'x:main' }));
    await first.flushAll();
    const reloaded = make({ store });
    await reloaded.ensureChannel('c');
    assert.deepEqual(idsOf(reloaded), ['m1', 'e1']);
    assert.equal(reloaded.append('c', 't1', say('e1', '回覆', { authorEndpoint: 'x:main' })), false);
    assert.equal(reloaded.persistStatus().duplicateAppends, 1);
});

test('K-e:deliver 之外、沒帶作者標記的寫入,一律標記「<插件 id>:plugin」—— 明寫 null 也是;活動事件仍是「:activity」', async () => {
    const ctx = new PluginContext({ pluginId: 'mod', hub: new EndpointsHub(), demuxer: make(), log: () => {} });
    assert.equal(PLUGIN_API_VERSION, '1.10');
    assert.equal(ctx.api, '1.10');
    const { topicId } = await ctx.ingest('c', say('m1', '甲題一一'));
    assert.equal(ctx.getTopicContext('c', topicId, 10)[0].authorEndpoint, undefined, 'ingest 寫的是人類訊息:沒有標記');
    assert.equal(ctx.appendTopicEntry('c', topicId, { content: '沒有標記的寫入' }), true);
    assert.equal(ctx.appendTopicEntry('c', topicId, { content: '明寫 null', authorEndpoint: null }), true);
    assert.equal(ctx.appendTopicEntry('c', topicId, { content: '明寫 undefined', authorEndpoint: undefined }), true);
    assert.equal(ctx.appendTopicEntry('c', topicId, { content: '明寫別的標記', authorEndpoint: 'other:main' }), true);
    assert.equal(ctx.appendTopicEntry('c', topicId, { id: 'act1', kind: 'activity', activity: 'pin', target: 'm1' }), true);
    assert.deepEqual(ctx.getTopicContext('c', topicId, 10).map(e => e.authorEndpoint),
        [undefined, 'mod:plugin', 'mod:plugin', 'mod:plugin', 'other:main', 'mod:activity']);
});

test('K-e:插件在 deliver 之外寫入的 entry 不再被當成人類訊息 —— 端點看得出它是插件寫的,也不進路由詞彙', async () => {
    const d = make();
    const hub = new EndpointsHub();
    d.onAppend = (channelId, topicId, entries) => hub.dispatch(channelId, topicId, entries);
    const ctx = new PluginContext({ pluginId: 'mod', hub, demuxer: d, log: () => {} });
    const seen = [];
    ctx.registerEndpoint({ id: 'listener', deliver: (channelId, topicId, entries) => { seen.push(entries.map(e => [e.id, e.authorEndpoint])); } });
    const { topicId } = await ctx.ingest('c', say('m1', '甲題一一'));
    await hub.drain();
    ctx.appendTopicEntry('c', topicId, { id: 'p1', content: '乙題二二' });        // deliver 之外、沒有標記
    await hub.drain();
    assert.deepEqual(seen, [[['m1', undefined]], [['p1', 'mod:plugin']]], '端點收得到它,而且看得出是插件寫的');
    // 路由詞彙只取人類訊息(預設):這則不進詞彙
    assert.equal(d.channels.get('c').topics.get(topicId).keywords.has('乙題'), false);
    // 同一個 id 經插件 API 寫兩次:第二次回 false
    assert.equal(ctx.appendTopicEntry('c', topicId, { id: 'p1', content: '乙題二二' }), false);
    assert.equal(d.persistStatus().duplicateAppends, 1);
});
