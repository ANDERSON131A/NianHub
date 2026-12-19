// meta.test.js — entry.meta:選填擴充欄位的白名單、兩種邊界、落盤與轉發
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';

import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import { pickEntryExt, validateMeta, sanitizeMeta, DEFAULT_META_MAX_BYTES } from '../src/core/box/entryFields.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore, FileTopicStore } from '../src/core/context/TopicStore.js';
import { PluginContext } from '../src/core/plugins/PluginContext.js';
import StandardMessage from '../src/core/StandardMessage.js';
import { fakeStdMsg } from './_helpers.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const T0 = 1_700_000_000_000;
const META = { attachments: 2, tags: ['文件', '草稿'], nested: { reply: { depth: 3 } } };
const quiet = () => {};

// ── 白名單模組(純函數)──────────────────────────────────────────
test('entryFields:pickEntryExt 只帶出有值的擴充欄位;白名單之外的鍵一律略過', () => {
    assert.deepEqual(pickEntryExt({ id: 'x', content: 'c', meta: { a: 1 }, secret: '不帶' }), { meta: { a: 1 } });
    assert.deepEqual(pickEntryExt({ meta: null, kind: undefined, activity: 'join' }), { activity: 'join' });
    assert.deepEqual(pickEntryExt({ id: 'x', content: '一般訊息沒有擴充欄位' }), {});
    assert.deepEqual(pickEntryExt(null), {});
});

test('entryFields:validateMeta(API 嚴格)與 sanitizeMeta(入向/wire 寬鬆)', () => {
    assert.deepEqual(validateMeta(META), META);
    assert.equal(validateMeta(undefined), undefined);
    assert.equal(validateMeta(null), undefined);
    assert.throws(() => validateMeta('字串'), /純物件/);
    assert.throws(() => validateMeta([1, 2]), /純物件/);
    assert.throws(() => validateMeta(() => {}), /純物件/);
    assert.throws(() => validateMeta({ tooBig: 'x'.repeat(DEFAULT_META_MAX_BYTES) }), /超過上限/);
    assert.throws(() => validateMeta({ ok: 12 }, 8), /超過上限/, '上限可由呼叫端指定');
    assert.throws(() => validateMeta({ a: 1n }), /純物件/, '無法序列化的值在 API 邊界被拒');

    assert.deepEqual(sanitizeMeta(META), { meta: META, dropped: false });
    assert.deepEqual(sanitizeMeta(undefined), { meta: undefined, dropped: false });
    assert.deepEqual(sanitizeMeta('字串'), { meta: undefined, dropped: true });
    assert.deepEqual(sanitizeMeta({ tooBig: 'x'.repeat(100) }, 32), { meta: undefined, dropped: true });
});

// ── 編解碼 ────────────────────────────────────────────────────
test('encodeEntry / decodeEntry:meta roundtrip(含 CJK 與巢狀);沒有 meta 時形狀與以往相同', () => {
    const decoded = ContextBoxFile.decodeEntry(ContextBoxFile.encodeEntry({
        id: 'id-1', authorId: 'u1', content: '附上一份文件', timestamp: T0, meta: META
    }).subarray(8));
    assert.deepEqual(decoded.meta, META);

    const bare = ContextBoxFile.decodeEntry(ContextBoxFile.encodeEntry({ authorId: 'u2', content: 'x', timestamp: T0 }).subarray(8));
    assert.equal(bare.meta, undefined);
    assert.deepEqual(Object.keys(bare).sort(), ['authorEndpoint', 'authorId', 'content', 'id', 'origin', 'replyToId', 'timestamp'], '一般訊息不多出任何鍵');

    // TMDT 內 meta 形狀不正確(磁碟上的舊資料或外來實作):放下 meta、保留 entry
    const inner = ContextBoxFile.encodeEntry({ authorId: 'u3', content: '本體', timestamp: T0 }).subarray(8);
    const payload = Buffer.from('{"meta":"not-an-object"}');
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + payload.length, 0);
    header.write('TMDT', 4, 'ascii');
    const d = ContextBoxFile.decodeEntry(Buffer.concat([inner, header, payload]));
    assert.equal(d.content, '本體');
    assert.equal(d.meta, undefined);
});

// ── 兩種邊界:本地 API 嚴格、入向與 wire 寬鬆 ─────────────────────
test('本地 API:append 帶合格 meta 可用;不合格即拋錯;metaMaxBytes 可調', async () => {
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    const tid = await d.classify('api', { id: 'm1', authorId: 'alice', content: '想在陽台種薄荷', timestamp: T0 });

    assert.equal(d.append('api', tid, { id: 'r1', authorId: 'bot', content: '回覆', meta: { model: 'x' } }), true);
    assert.deepEqual(d.getTopicContext('api', tid, 10)[1].meta, { model: 'x' });

    assert.throws(() => d.append('api', tid, { id: 'r2', authorId: 'bot', content: '回覆', meta: '字串' }), /純物件/);
    assert.throws(() => d.append('api', tid, { id: 'r3', authorId: 'bot', content: '回覆', meta: { big: 'x'.repeat(DEFAULT_META_MAX_BYTES) } }), /超過上限/);
    assert.equal(d.listTopics('api')[0].msgCount, 2, '拋錯的寫入沒有留下 entry');

    const small = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), metaMaxBytes: 16 });
    const tid2 = await small.classify('api', { id: 'm2', authorId: 'alice', content: '另一個頻道的訊息', timestamp: T0 });
    assert.throws(() => small.append('api', tid2, { authorId: 'bot', content: '回覆', meta: { a: '1234567890' } }), /超過上限/);
});

test('入向:route 帶不合格 meta 時放下 meta、訊息照常歸檔(接入層的錯不該弄丟一則訊息)', async () => {
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    const ok = await d.route('in', { id: 'a', authorId: 'alice', content: '想架一台伺服器', timestamp: T0, meta: { via: 'web' } });
    const bad = await d.route('in', { id: 'b', authorId: 'bob', content: '我也想架一台伺服器', timestamp: T0 + 1000, meta: ['不是物件'] });
    assert.equal(bad.deduplicated, false);
    assert.equal(bad.topicId, ok.topicId);
    const [first, second] = d.getTopicContext('in', ok.topicId, 10);
    assert.deepEqual(first.meta, { via: 'web' });
    assert.equal(second.meta, undefined);
});

test('wire:importTopic 遇到超限 meta 時保留 entry、放下 meta 並回報 droppedMeta;合格的 meta 原樣帶入', async () => {
    const src = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), metaMaxBytes: 1_000_000 });
    const tid = await src.classify('s', { id: 'm1', authorId: 'alice', content: '跨系統同步的第一則', timestamp: T0, meta: { hop: 1 } });
    src.append('s', tid, { id: 'm2', authorId: 'bob', content: '跨系統同步的第二則', timestamp: T0 + 1000, meta: { huge: 'x'.repeat(DEFAULT_META_MAX_BYTES + 1) } });
    const bytes = src.serializeTopic('s', tid);

    const dst = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    const result = await dst.importTopic('inbox', bytes, { source: 'remote' });
    assert.deepEqual({ added: result.added, droppedMeta: result.droppedMeta }, { added: 2, droppedMeta: 1 });
    const ctx = dst.getTopicContext('inbox', result.topicId, 10);
    assert.equal(ctx.length, 2, '超限的 entry 仍然進來了');
    assert.deepEqual(ctx[0].meta, { hop: 1 });
    assert.equal(ctx[1].meta, undefined);
});

// ── 落盤與插件 API ────────────────────────────────────────────
test('落盤:meta 寫進 .cbox,重新啟動後還在', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-meta-'));
    try {
        const d1 = new TopicDemuxer({ botId: 'ancraftbot', store: new FileTopicStore({ dataDir }) });
        const tid = await d1.classify('disk', { id: 'm1', authorId: 'alice', content: '附上會議紀錄', timestamp: T0, meta: { files: ['紀錄.pdf'] } });
        await d1.flushAll();

        const d2 = new TopicDemuxer({ botId: 'ancraftbot', store: new FileTopicStore({ dataDir }) });
        await d2.classify('disk', { id: 'warm', authorId: 'bob', content: '喚醒頻道', timestamp: T0 + 5000 });
        assert.deepEqual(d2.getTopicContext('disk', tid, 10)[0].meta, { files: ['紀錄.pdf'] });
        // 排程中的落盤先做完:留著計時器,它會在目錄收掉之後又把檔案寫回來
        await d2.flushAll();
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('PluginContext:appendTopicEntry 與 ingest 攜帶 meta;不合格的 meta 在插件 API 拋錯', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    const ctx = new PluginContext({ pluginId: 'ext', hub: { register() {} }, demuxer, log: quiet });

    const ingested = await ctx.ingest('mail', { id: 'x1', authorId: 'sender', content: '來自外部的信件內容', meta: { subject: '公告' } });
    assert.deepEqual(ctx.getTopicContext('mail', ingested.topicId, 10)[0].meta, { subject: '公告' });

    assert.equal(ctx.appendTopicEntry('mail', ingested.topicId, { authorId: 'ext', content: '已收件', meta: { ok: true } }), true);
    assert.deepEqual(ctx.getTopicContext('mail', ingested.topicId, 10)[1].meta, { ok: true });
    assert.throws(() => ctx.appendTopicEntry('mail', ingested.topicId, { authorId: 'ext', content: '壞的', meta: '字串' }), /純物件/);
    assert.equal(ctx.getTopicContext('mail', ingested.topicId, 10).length, 2);
});

test('StandardMessage.meta 經對話管線原樣進入話題', async () => {
    const { default: TalkHandler } = await import('../src/core/handlers/TalkHandler/TalkHandler.js');
    const { default: EndpointsHub } = await import('../src/core/endpoints/EndpointsHub.js');
    const hub = new EndpointsHub();
    const handler = new TalkHandler({ hub, botId: 'ancraftbot' });

    const message = fakeStdMsg({ content: '看看這則附件', channel: 'pipe', who: 'alice' });
    assert.equal(message.meta, null, '未提供時為 null');
    const withMeta = new StandardMessage({
        id: 'm-9', platform: 'test', author: { id: 'alice', tag: 'alice' }, channel: { id: 'pipe' },
        content: '看看這則附件', timestamp: T0, meta: { attachments: ['a.png'] }
    });
    await handler.handleTalk(withMeta);
    await hub.drain();
    assert.deepEqual(handler.demuxer.getTopicContext('pipe', 't1', 10)[0].meta, { attachments: ['a.png'] });
});
