// endpoint.test.js — 端點匯流排、插件載入器、ANCP 序列化/匯入(零網路)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { after } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import EndpointsHub from '../src/core/endpoints/EndpointsHub.js';
import Endpoint from '../src/core/endpoints/Endpoint.js';
import PlatformEndpoint from '../src/core/endpoints/PlatformEndpoint.js';
import TalkHandler from '../src/core/handlers/TalkHandler/TalkHandler.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import PluginLoader from '../src/core/plugins/PluginLoader.js';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import HeaderParser from '../src/core/box/HeaderParser.js';
import BoxWriter from '../src/core/box/BoxWriter.js';
import { BufferRandomReader } from '../src/core/box/RandomReader.js';
import { fakeStdMsg, waitFor, settle, FakeEndpoint, mountResponder } from './_helpers.js';

const T0 = 1_700_000_000_000;

// ═══════════ 內核純度:這是整個重構的核心承諾 ═══════════
test('內核零 LLM 詞彙:src/、第一方插件目錄 plugins.d/ 與型別宣告 types/ 不含任何特定外部服務的知識', () => {
    const forbidden = [/\bllm\b/i, /chat[.\-_]?completions/i, /openai/i, /anthropic/i, /discord/i, /telegram/i, /gpt-\d/i, /responses?\s*api/i];
    const offenders = [];
    const walk = (dir, root) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) { walk(p, root); continue; }
            if (!/\.(js|mjs|ts)$/.test(e.name)) continue;
            const text = fs.readFileSync(p, 'utf8');
            for (const re of forbidden) if (re.test(text)) offenders.push(`${path.relative(root, p)} ← ${re}`);
        }
    };
    // 第一方插件隨內核進版控、隨 dist 一起部署:外服知識同樣留在版控之外;
    // 型別宣告是對外發布的介面,同樣不帶任何外部服務的詞彙
    for (const root of ['src', 'plugins.d', 'types']) walk(root, root);
    assert.deepEqual(offenders, [], `內核、第一方插件與型別宣告不得出現外部服務詞彙:\n${offenders.join('\n')}`);
});

test('內核不含 ChatProvider / chatProvider(舊契約已完全移除)', () => {
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
        e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
    for (const f of walk('src').filter(f => f.endsWith('.js'))) {
        assert.ok(!/ChatProvider|chatProvider/.test(fs.readFileSync(f, 'utf8')), `${f} 仍引用 ChatProvider`);
    }
    assert.ok(!fs.existsSync('src/core/chat'), 'src/core/chat 應已移除');
    assert.ok(!fs.existsSync('src/adapters/llm'), 'src/adapters/llm 應已移除');
});

// ═══════════ EndpointsHub ═══════════
test('Hub:註冊 / 列出 / 註銷;重複 id 拒絕', async () => {
    const hub = new EndpointsHub();
    hub.register(new FakeEndpoint({ id: 'a', kind: 'llm' }));
    hub.register(new FakeEndpoint({ id: 'b' }));
    assert.deepEqual(hub.list(), [
        { id: 'a', kind: 'llm', activities: false, direct: false }, { id: 'b', kind: 'fake', activities: false, direct: false }
    ]);
    assert.throws(() => hub.register(new FakeEndpoint({ id: 'a' })), /重複/);
    assert.throws(() => hub.register({}), /缺少 id/);
    let disposed = false;
    hub.register({ id: 'c', kind: 'x', deliver() {}, async dispose() { disposed = true; } });
    assert.equal(await hub.unregister('c'), true);
    assert.equal(disposed, true);
    assert.equal(await hub.unregister('nope'), false);
});

test('Hub:unregisterAll 清空', async () => {
    const hub = new EndpointsHub();
    hub.register(new FakeEndpoint({ id: 'a' }));
    hub.register(new FakeEndpoint({ id: 'b' }));
    await hub.unregisterAll();
    assert.equal(hub.list().length, 0);
    assert.equal(hub.dispatch('c', 't', [{ content: 'x' }]), 0);
});

test('PlatformEndpoint:只認領自己平台的 entry,略過人類訊息,送達端點回覆', async () => {
    const sent = [];
    const ep = new PlatformEndpoint('webpanel', async (entry, channelId) => sent.push({ channelId, content: entry.content }));
    const origin = { platform: 'webpanel', channelId: 'ch' };
    await ep.deliver('ch', 't', [
        { authorId: 'u', content: '人類訊息', origin, authorEndpoint: undefined },      // 人類:平台自己已顯示 → 略過
        { authorId: 'llm', content: '回覆', origin, authorEndpoint: 'llm:main' },        // 端點回覆 → 送達
        { authorId: 'x', content: '別的平台的', origin: { platform: 'discord', channelId: 'ch' }, authorEndpoint: 'x' }   // 不是我的 → 略過
    ]);
    assert.deepEqual(sent, [{ channelId: 'ch', content: '回覆' }]);
});

// ═══════════ ANCP 序列化 / 匯入(§6)═══════════
function buildSampleTree(handler) {
    // 造一個有父子結構的話題:頂層 t + 子話題(由 _maybeSplit 自然產生,或直接以 append 建)
    return (async () => {
        const d = handler.demuxer;
        await d.classify('src', { id: 'm1', authorId: 'u1', content: '想架一台新的伺服器來跑服務', timestamp: T0, origin: { platform: 'test', channelId: 'src' } });
        await d.classify('src', { id: 'm2', authorId: 'u2', content: '伺服器主機規格要怎麼選', timestamp: T0 + 1000, origin: { platform: 'test', channelId: 'src' } });
        await d.classify('src', { id: 'm3', authorId: 'u3', content: '伺服器機櫃也要整理一下', timestamp: T0 + 2000, origin: { platform: 'test', channelId: 'src' } });
        await d.classify('src', { id: 'm4', authorId: 'u4', content: '伺服器系統用哪個發行版', timestamp: T0 + 3000, origin: { platform: 'test', channelId: 'src' } });
        // 人為掛一個子話題,驗證子樹序列化
        const topId = d.listTopics('src').find(t => t.depth === 0).topicId;
        d._newTopic(d.channels.get('src'), { topicId: 'child-x', depth: 1, parentId: topId, timestamp: T0 + 4000 });
        d.append('src', 'child-x', { id: 'm5', authorId: 'u5', content: '子話題的訊息', timestamp: T0 + 4000, origin: { platform: 'test', channelId: 'src' } });
        return topId;
    })();
}

// 不依賴落盤的測試用隔離的處理器:資料目錄在測試檔內共用,先前測試的頻道會在防抖
// (300ms)後落盤 —— 同頻道同 id 的訊息因此被 route() 的 id 去重導向舊話題,結果隨時機改變
function isolatedHandler(hub = new EndpointsHub()) {
    return new TalkHandler({ hub, botId: 'bot', demuxerOptions: { store: new MemoryTopicStore() } });
}

test('ANCP wire format:serializeTopic 產出合法的 TOPC box,HeaderParser 可讀', async () => {
    const handler = isolatedHandler();
    const topId = await buildSampleTree(handler);
    const bytes = handler.demuxer.serializeTopic('src', topId);
    assert.ok(Buffer.isBuffer(bytes) && bytes.length > 8);

    const head = await HeaderParser.fromReader(BufferRandomReader.from(bytes), 0);
    assert.equal(head.boxType, 'TOPC');
    assert.equal(head.boxSize, bytes.length);                  // 根 box 涵蓋全部位元組
});

test('ANCP roundtrip:serialize → deserialize,entry 的 origin/replyToId/authorEndpoint 完整保留', async () => {
    const hub = new EndpointsHub();
    const handler = isolatedHandler(hub);
    mountResponder(hub, handler.demuxer, { id: 'llm', reply: '回覆內容' });
    await handler.handleTalk(fakeStdMsg({ content: '問題', channel: 'rt', id: 'q1' }));
    await waitFor(() => handler.demuxer.listTopics('rt')[0].msgCount === 2);

    const topId = handler.demuxer.listTopics('rt')[0].topicId;
    const tree = await handler.demuxer.deserializeTopic(handler.demuxer.serializeTopic('rt', topId));
    assert.equal(tree.entries.length, 2);
    assert.deepEqual(tree.entries[0].origin, { platform: 'test', channelId: 'rt' });
    assert.equal(tree.entries[0].authorEndpoint, undefined);
    assert.equal(tree.entries[1].authorEndpoint, 'llm');
    assert.equal(tree.entries[1].replyToId, 'q1');
    assert.equal(tree.entries[1].content, '回覆內容');
});

test('ANCP roundtrip:子話題隨子樹一起序列化(套娃)', async () => {
    const handler = isolatedHandler();
    const topId = await buildSampleTree(handler);
    const tree = await handler.demuxer.deserializeTopic(handler.demuxer.serializeTopic('src', topId));
    assert.equal(tree.children.length, 1);
    assert.equal(tree.children[0].topic.topicId, 'child-x');
    assert.equal(tree.children[0].topic.parentId, topId);
    assert.equal(tree.children[0].entries[0].content, '子話題的訊息');
});

test('deserializeTopic:垃圾位元組回 null,不拋錯', async () => {
    const handler = isolatedHandler();
    assert.equal(await handler.demuxer.deserializeTopic(Buffer.from('not a box at all')), null);
    assert.equal(await handler.demuxer.deserializeTopic(Buffer.alloc(0)), null);
    assert.equal(await handler.demuxer.deserializeTopic(Buffer.from([0, 0, 0, 8])), null);   // 合法 size 但無 TOPC
});

// ═══════════ 匯入:套娃收納 + 遞迴 ═══════════
test('importTopic:遠端話題收納為 imp:{source}-{id},子樹完整,內容一致', async () => {
    const a = isolatedHandler();
    const topId = await buildSampleTree(a);
    const bytes = a.demuxer.serializeTopic('src', topId);

    const b = isolatedHandler();
    const { topicId: localId, added } = await b.demuxer.importTopic('inbox', bytes, { source: 'sys-a' });

    assert.equal(localId, `imp:sys-a-${topId}`);
    assert.equal(added, 5);                                      // 頂層 4 則 + 子話題 1 則(整棵子樹)
    const topics = b.demuxer.listTopics('inbox');
    assert.equal(topics.filter(t => t.depth === 0).length, 1);
    assert.equal(topics.filter(t => t.depth === 1).length, 1);          // 子話題一起搬過來
    const imported = b.demuxer.getTopicContext('inbox', localId, 100);
    assert.equal(imported.length, 4);
    assert.ok(imported.every(e => e.origin?.channelId === 'src'));      // 原始 origin 保留(provenance)
    const child = b.demuxer.getTopicContext('inbox', `imp:sys-a-child-x`, 10);
    assert.equal(child[0].content, '子話題的訊息');
});

test('importTopic 冪等:同一份 bytes 匯入兩次,不重複建立', async () => {
    const a = isolatedHandler();
    const topId = await buildSampleTree(a);
    const bytes = a.demuxer.serializeTopic('src', topId);
    const b = isolatedHandler();
    const first = await b.demuxer.importTopic('inbox', bytes, { source: 'sys-a' });
    const second = await b.demuxer.importTopic('inbox', bytes, { source: 'sys-a' });
    assert.equal(first.topicId, second.topicId);
    assert.equal(first.added, 5);                                // 含子話題
    assert.equal(second.added, 0, '完全相同的快照再匯入一次:零新增');
    assert.equal(b.demuxer.getTopicContext('inbox', first.topicId, 1000).length, 4);   // 沒有翻倍
});

test('importTopic 是 upsert:話題增長後的快照會補上新 entry,而非停在第一版', async () => {
    // 這是快照式轉發的核心語義:同一話題會被反覆送來,內容持續增長。
    // 若做成「只取第一次」,下游永遠停在最初版本 —— 真實三實例測試曾暴露此缺陷。
    const a = isolatedHandler();
    const b = isolatedHandler();
    const d = a.demuxer;
    await d.classify('s', { id: 'e1', authorId: 'u1', content: '想架一台新的伺服器來跑服務', timestamp: T0 });
    const topId = d.listTopics('s')[0].topicId;

    const r1 = await b.demuxer.importTopic('inbox', d.serializeTopic('s', topId), { source: 'a' });
    assert.equal(r1.added, 1);

    await d.classify('s', { id: 'e2', authorId: 'u2', content: '伺服器主機規格要怎麼選', timestamp: T0 + 1000, replyToId: 'e1' });
    const r2 = await b.demuxer.importTopic('inbox', d.serializeTopic('s', topId), { source: 'a' });
    assert.equal(r2.topicId, r1.topicId, '同一個本地話題');
    assert.equal(r2.added, 1, '只補上新增的那一則');
    const ctx = b.demuxer.getTopicContext('inbox', r1.topicId, 100);
    assert.equal(ctx.length, 2);                                // ★ 下游跟上最新版本
    assert.equal(ctx[1].content, '伺服器主機規格要怎麼選');
    assert.equal(ctx[1].replyToId, 'imp:e1');                   // reply 鏈在匯入後仍成立
});

test('importTopic:匯入的活動只歸檔、不派發 —— 平台端點不會重新執行轉發而來的 purge;一般訊息的匯入照舊派發', async () => {
    // 轉發而來的活動是別處「已經發生」的紀錄。活動是「讓平台做一件事」的請求,
    // 再派發一次等於在本機重新執行 —— 匯入的 purge 會讓本地平台再刪一輪
    const origin = { platform: 'web', channelId: 'src' };
    const a = isolatedHandler();
    await a.demuxer.classify('src', { id: 'm1', authorId: 'u1', content: '想架一台新的伺服器來跑服務', timestamp: T0, origin });
    await a.demuxer.appendActivity('src', { activity: 'purge', target: 'm1', authorId: 'cmd', origin, authorEndpoint: 'cmd:main' });
    const bytes = a.demuxer.serializeTopic('src', a.demuxer.listTopics('src')[0].topicId);

    const b = isolatedHandler();
    const sent = [];                                             // 平台端點被要求送達 / 執行的 entry
    b.hub.register(new PlatformEndpoint('web', async entry => { sent.push(entry); }));
    const subscriber = new FakeEndpoint({ id: 'sub:main' });
    subscriber.activities = true;                                // 訂閱活動的端點:即使訂閱,也不該收到匯入的活動
    b.hub.register(subscriber);

    const { topicId, added } = await b.demuxer.importTopic('src', bytes, { source: 'sys-a', authorEndpoint: 'fwd:in' });
    await b.hub.drain();

    assert.equal(added, 2, '兩則都歸檔:活動也是話題的上下文');
    assert.deepEqual(
        b.demuxer.getTopicContext('src', topicId, 10).map(e => [e.kind ?? 'message', e.content]),
        [['message', '想架一台新的伺服器來跑服務'], ['activity', 'purge m1']]
    );
    assert.deepEqual(sent.map(e => e.kind ?? 'message'), ['message'], '平台端點只收到一般訊息(既有語義:匯入照舊派發);purge 活動沒有被派發');
    assert.deepEqual(subscriber.calls.flatMap(c => c.entries.map(e => e.kind ?? 'message')), ['message'], '訂閱活動的端點同樣收不到匯入的活動');

    // 對照:本地即時發出的 purge 活動照舊派發(平台是活動的執行者)
    await b.demuxer.appendActivity('src', { activity: 'purge', target: 'imp:m1', authorId: 'cmd', origin, authorEndpoint: 'cmd:main' });
    await b.hub.drain();
    assert.deepEqual(sent.map(e => e.kind ?? 'message'), ['message', 'activity'], '本地活動照舊送達平台端點');
});

test('多跳轉發的去重:同一則訊息走三跳不膨脹、id 前綴不堆疊、原樣重送零新增', async () => {
    // 真實三實例測試曾暴露:以 entry id 去重時,前綴每跳多一層(m1 → imp:m1 → imp:imp:m1),
    // 導致同一則被誤判為新內容而重複收納(「收到 8 則、新增 13 則」)。
    // 去重鍵必須是與 id 無關的內容指紋。
    const mk = () => isolatedHandler().demuxer;
    const A = mk(), B = mk(), C = mk(), D = mk();
    await A.classify('s', { id: 'm1', authorId: 'u1', content: '想架一台新的伺服器來跑服務', timestamp: T0 });
    const topA = A.listTopics('s')[0].topicId;

    const r1 = await B.importTopic('i', A.serializeTopic('s', topA), { source: 'A' });
    const r2 = await C.importTopic('i', B.serializeTopic('i', r1.topicId), { source: 'B' });
    const r3 = await D.importTopic('i', C.serializeTopic('i', r2.topicId), { source: 'C' });
    assert.deepEqual([r1.added, r2.added, r3.added], [1, 1, 1], '每一跳只收納一則');
    assert.equal(B.getTopicContext('i', r1.topicId, 9)[0].id, 'imp:m1');
    assert.equal(C.getTopicContext('i', r2.topicId, 9)[0].id, 'imp:m1', 'imp: 前綴不堆疊');
    assert.equal(D.getTopicContext('i', r3.topicId, 9)[0].id, 'imp:m1');

    // 話題增長:下游只補上新增的那一則
    await A.classify('s', { id: 'm2', authorId: 'u2', content: '伺服器主機規格要怎麼選', timestamp: T0 + 1000, replyToId: 'm1' });
    assert.equal((await B.importTopic('i', A.serializeTopic('s', topA), { source: 'A' })).added, 1);
    assert.equal((await C.importTopic('i', B.serializeTopic('i', r1.topicId), { source: 'B' })).added, 1);
    assert.equal(B.getTopicContext('i', r1.topicId, 9).length, 2);
    assert.equal(C.getTopicContext('i', r2.topicId, 9).length, 2);
    const replyChain = C.getTopicContext('i', r2.topicId, 9)[1].replyToId;
    assert.equal(replyChain, 'imp:m1', 'reply 鏈跨跳仍指向同一則');

    // 原樣重送:零新增
    let dup = 0;
    for (let k = 0; k < 3; k++) dup += (await B.importTopic('i', A.serializeTopic('s', topA), { source: 'A' })).added;
    assert.equal(dup, 0);
    assert.equal(B.getTopicContext('i', r1.topicId, 9).length, 2);
});

test('遞迴轉發:A → B → C,provenance 由 topicId 鏈累積(套娃可再套娃)', async () => {
    const mk = () => isolatedHandler();
    const A = mk(), B = mk(), C = mk();
    const topA = await buildSampleTree(A);

    const { topicId: topB } = await B.demuxer.importTopic('inbox', A.demuxer.serializeTopic('src', topA), { source: 'a' });
    assert.equal(topB, `imp:a-${topA}`);

    // B 把「已收納的話題」再轉發出去 —— 它已經是一個普通的本地話題
    const { topicId: topC } = await C.demuxer.importTopic('inbox', B.demuxer.serializeTopic('inbox', topB), { source: 'b' });
    assert.equal(topC, `imp:b-imp:a-${topA}`);                // ★ 鏈:看得出經過 a 再經過 b
    assert.equal(C.demuxer.getTopicContext('inbox', topC, 100).length, 4);
    assert.equal(C.demuxer.listTopics('inbox').filter(t => t.depth === 1).length, 1);
});

test('importTopic 匯入的 entry 會廣播給其他端點(匯入的內容參與本地對話),但匯入者自己不收到', async () => {
    const hub = new EndpointsHub();
    const handler = isolatedHandler(hub);
    const a = isolatedHandler();
    const topId = await buildSampleTree(a);
    const bytes = a.demuxer.serializeTopic('src', topId);

    const { seen } = mountResponder(hub, handler.demuxer, { id: 'llm', reply: null });
    const importer = new FakeEndpoint({ id: 'fwd' });
    hub.register(importer);

    await handler.demuxer.importTopic('inbox', bytes, { source: 'a', authorEndpoint: 'fwd' });
    await hub.drain();

    assert.ok(seen.length >= 4, 'LLM 端點收到每一則匯入的 entry');
    assert.equal(importer.calls.length, 0, '匯入者(作者端點)不收到自己匯入的內容 —— 遞迴防護');
});

// ═══════════ PluginLoader ═══════════
// 一次性的插件目錄:測試檔結束時全部收掉,不留在系統暫存
const pluginDirs = [];
function makePluginsDir(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-plugins-'));
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    pluginDirs.push(dir);
    return dir;
}
after(() => { for (const dir of pluginDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const quiet = () => {};
const mkLoader = pluginsDir => {
    const hub = new EndpointsHub();
    const handler = isolatedHandler(hub);
    const loader = new PluginLoader({ pluginsDir, hub, demuxer: handler.demuxer, log: quiet, config: process.env });
    return { hub, handler, loader };
};

test('PluginLoader:掃描、驗證 ANCP 宣告、setup 並註冊端點', async () => {
    const dir = makePluginsDir({
        'alpha.mjs': `export default { id: 'alpha', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'main', kind: 'llm', deliver() {} }); } };`
    });
    const { hub, loader } = mkLoader(dir);
    const list = await loader.loadAll();
    assert.equal(list.length, 1);
    assert.deepEqual(list[0], {
        id: 'alpha', ancp: '1.0',
        version: '0.0.0', description: '', capabilities: [],       // 未宣告的中繼資料回到預設值
        endpoints: ['alpha:main'], gates: [],
        audit: { declared: [], declaredButUnused: [], used: ['endpoints'], usedButUndeclared: ['endpoints'] }
    });
    assert.deepEqual(hub.list(), [{ id: 'alpha:main', kind: 'llm', activities: false, direct: false }]);
});

test('PluginLoader:拒絕不相容 / 不合格的插件,且一個壞插件不影響其他插件', async () => {
    const dir = makePluginsDir({
        'bad-version.mjs': `export default { id: 'bv', ancp: '2.0', async setup() {} };`,
        'no-id.mjs':       `export default { ancp: '1.0', async setup() {} };`,
        'no-ancp.mjs':     `export default { id: 'na', async setup() {} };`,
        'no-setup.mjs':    `export default { id: 'ns', ancp: '1.0' };`,
        'setup-throws.mjs':`export default { id: 'st', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'x', deliver() {} }); throw new Error('boom'); } };`,
        'syntax.mjs':      `export default { id: 'sx', ancp: '1.0', async setup() { this is not valid js`,
        'good.mjs':        `export default { id: 'good', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'm', deliver() {} }); } };`,
        'notes.txt':       `not a plugin`
    });
    const { hub, loader } = mkLoader(dir);
    const list = await loader.loadAll();

    assert.deepEqual(list.map(p => p.id), ['good']);          // 只有好的載入
    const errs = Object.fromEntries(loader.errors.map(e => [e.file, e.message]));
    assert.match(errs['bad-version.mjs'], /主版本不相容/);
    assert.match(errs['no-id.mjs'], /缺少字串 id/);
    assert.match(errs['no-ancp.mjs'], /缺少 ancp/);
    assert.match(errs['no-setup.mjs'], /缺少 setup/);
    assert.match(errs['setup-throws.mjs'], /setup 拋錯/);
    assert.match(errs['syntax.mjs'], /import 失敗/);
    assert.equal(loader.errors.length, 6);
    assert.deepEqual(hub.list().map(e => e.id), ['good:m']);  // setup 拋錯者的端點已回滾,不留半套
});

test('PluginLoader:插件可透過 ctx 讀話題 / 寫 entry,且寫入的 entry 自動標記作者端點', async () => {
    const dir = makePluginsDir({
        'echo.mjs': `export default { id: 'echo', ancp: '1.0', async setup(ctx) {
            ctx.registerEndpoint({ id: 'main', kind: 'llm', deliver(channelId, topicId, entries) {
                const last = entries[entries.length - 1];
                ctx.appendTopicEntry(channelId, topicId, { id: 'r-' + Date.now(), authorId: 'echo', content: '回:' + last.content, origin: last.origin });
            } });
        } };`
    });
    const { hub, handler, loader } = mkLoader(dir);
    await loader.loadAll();

    await handler.handleTalk(fakeStdMsg({ content: '你好', channel: 'plug', platform: 'webpanel' }));
    await waitFor(() => handler.demuxer.listTopics('plug')[0].msgCount === 2);
    await hub.drain();

    const ctx = handler.demuxer.getTopicContext('plug', handler.demuxer.listTopics('plug')[0].topicId, 10);
    assert.equal(ctx.length, 2);                              // ★ 恰好一問一答:插件沒有收到自己的回覆
    assert.equal(ctx[1].content, '回:你好');
    assert.equal(ctx[1].authorEndpoint, 'echo:main');        // 自動標記為「端點 id」(與 hub 的比對值一致)
    assert.deepEqual(ctx[1].origin, { platform: 'webpanel', channelId: 'plug' });   // 沿用原訊息的 origin
});

test('PluginLoader:熱重載 —— unloadAll 後重新掃描,移除的插件消失、新的插件生效', async () => {
    const dir = makePluginsDir({ 'one.mjs': `export default { id: 'one', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'm', deliver() {} }); } };` });
    const { hub, loader } = mkLoader(dir);
    await loader.loadAll();
    assert.deepEqual(hub.list().map(e => e.id), ['one:m']);

    fs.unlinkSync(path.join(dir, 'one.mjs'));
    fs.writeFileSync(path.join(dir, 'two.mjs'), `export default { id: 'two', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'm', deliver() {} }); } };`);
    await loader.reload();

    assert.deepEqual(loader.list().map(p => p.id), ['two']);
    assert.deepEqual(hub.list().map(e => e.id), ['two:m']);  // 舊端點已註銷
});

test('PluginLoader:熱重載會重新執行模組(繞過 ESM 快取)—— 改了插件原始碼立即生效', async () => {
    let version = 1;
    const dir = makePluginsDir({ 'v.mjs': `export default { id: 'v', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'm' + ${version}, deliver() {} }); } };` });
    const { hub, loader } = mkLoader(dir);
    await loader.loadAll();
    assert.deepEqual(hub.list().map(e => e.id), ['v:m1']);

    version = 2;
    fs.writeFileSync(path.join(dir, 'v.mjs'), `export default { id: 'v', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'm' + ${version}, deliver() {} }); } };`);
    await loader.reload();
    assert.deepEqual(hub.list().map(e => e.id), ['v:m2']);
});

test('PluginLoader:插件 id 重複 → 後者拒絕', async () => {
    const dir = makePluginsDir({
        'a.mjs': `export default { id: 'same', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'x', deliver() {} }); } };`,
        'b.mjs': `export default { id: 'same', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'y', deliver() {} }); } };`
    });
    const { loader } = mkLoader(dir);
    await loader.loadAll();
    assert.equal(loader.list().length, 1);
    assert.match(loader.errors[0].message, /id 重複/);
});

test('PluginLoader:plugins 目錄不存在 = 零插件,不報錯', async () => {
    const { loader } = mkLoader(path.join(os.tmpdir(), 'definitely-not-here-' + Date.now()));
    assert.deepEqual(await loader.loadAll(), []);
    assert.deepEqual(loader.errors, []);
});

test('EndpointsHub.drain:排空期間才排入的派發也會等到(端點回覆 → 忙碌中的其他端點)', async () => {
    const hub = new EndpointsHub();
    const slowPeer = new Endpoint('slow:main', 'busy');     // 第一次交付就佔住序列鏈一段時間
    const done = [];
    slowPeer.deliver = async (_ch, _tid, entries) => {
        await new Promise(r => setTimeout(r, 60));
        done.push(entries[entries.length - 1].content);
    };
    const replier = new Endpoint('replier:main', 'worker'); // 收到後隔一下才寫回回覆
    replier.deliver = async (channelId, topicId, entries) => {
        const last = entries[entries.length - 1];
        await new Promise(r => setTimeout(r, 20));
        hub.dispatch(channelId, topicId, [{
            id: 'r1', authorId: 'replier', content: '回覆',
            authorEndpoint: 'replier:main', origin: last.origin
        }]);
    };
    hub.register(slowPeer);
    hub.register(replier);

    hub.dispatch('ch', 't1', [{ id: 'm1', authorId: 'u', content: '問題', origin: { platform: 'test', channelId: 'ch' } }]);
    await hub.drain();

    // 回覆在 slow:main 仍忙碌時排入其序列鏈:只取一次快照的排空會漏等它
    assert.deepEqual(done, ['問題', '回覆'], 'drain 回傳時,排空期間才排入的派發也已完成');
});

test('PluginContext.importTopic 遞迴防護:deliver 內自動對齊端點 ID;外部單端點自動、多端點以 { as } 指定', async () => {
    // 產一份遠端話題 ANCP bytes
    const src = isolatedHandler();
    const srcTid = await src.demuxer.classify('s', { id: 'm1', authorId: 'alice', content: '跨系統同步測試訊息', timestamp: T0 });
    const bytes = src.demuxer.serializeTopic('s', srcTid);

    // 1) deliver 內呼叫 importTopic:作者自動標記為執行 deliver 的端點 ID,自己不重收,其他端點收到
    {
        const hub = new EndpointsHub();
        const handler = isolatedHandler(hub);
        const selfSeen = [];
        const peer = new FakeEndpoint({ id: 'peer:main' });
        hub.register(peer);

        const { default: PluginContext } = await import('../src/core/plugins/PluginContext.js');
        const ctx = new PluginContext({ pluginId: 'mirror', hub, demuxer: handler.demuxer, log: quiet });
        ctx.registerEndpoint({
            id: 'sync', kind: 'mirror',
            deliver: async (channelId, topicId, entries) => {
                selfSeen.push({ channelId, topicId, entries });
                if (channelId === 'trigger') {
                    await ctx.importTopic('inbox', bytes, { source: 'remote' });
                }
            }
        });

        await handler.demuxer.classify('trigger', { id: 'tr1', authorId: 'bob', content: '觸發鏡像匯入', timestamp: T0 + 1000 });
        await hub.drain();

        const inboxCallsSelf = selfSeen.filter(c => c.channelId === 'inbox');
        const inboxCallsPeer = peer.calls.filter(c => c.channelId === 'inbox');
        assert.equal(inboxCallsSelf.length, 0, '在 deliver 內匯入的端點不應收到自己匯入的 entry');
        assert.equal(inboxCallsPeer.length, 1, '其他端點應收到匯入的 entry');
        assert.equal(inboxCallsPeer[0].entries[0].authorEndpoint, 'mirror:sync');
    }

    // 2) deliver 之外呼叫:單端點插件自動採唯一端點 ID;多端點中繼插件以 { as: "in" } 精準區分 in/out
    {
        const hub = new EndpointsHub();
        const handler = isolatedHandler(hub);
        const { default: PluginContext } = await import('../src/core/plugins/PluginContext.js');

        // 單端點插件(外部事件匯入)
        const singleSeen = [];
        const singleCtx = new PluginContext({ pluginId: 'solo', hub, demuxer: handler.demuxer, log: quiet });
        singleCtx.registerEndpoint({ id: 'only', deliver: (ch, tid, es) => singleSeen.push({ ch, tid, es }) });

        // 多端點中繼插件(in + out)
        const inSeen = [], outSeen = [];
        const relayCtx = new PluginContext({ pluginId: 'relay', hub, demuxer: handler.demuxer, log: quiet });
        relayCtx.registerEndpoint({ id: 'in', deliver: (ch, tid, es) => inSeen.push({ ch, tid, es }) });
        relayCtx.registerEndpoint({ id: 'out', deliver: (ch, tid, es) => outSeen.push({ ch, tid, es }) });

        // 多端點未指定 { as } → 拒絕(避免靜默破壞遞迴防護)
        await assert.rejects(() => relayCtx.importTopic('c1', bytes, { source: 'x' }), /多個端點/);
        // 指定未註冊 / 他人端點 → 拒絕
        await assert.rejects(() => relayCtx.importTopic('c1', bytes, { source: 'x', as: 'solo:only' }), /尚未由插件/);

        // 單端點外部匯入 → 自動標記 solo:only,自己不收、relay:in 與 relay:out 收到
        await singleCtx.importTopic('c-solo', bytes, { source: 's1' });
        await hub.drain();
        assert.equal(singleSeen.length, 0, '單端點外部匯入自動避開自己');
        assert.equal(outSeen.filter(c => c.ch === 'c-solo')[0]?.es[0].authorEndpoint, 'solo:only');

        // 多端點中繼以 { as: 'in' } 匯入 → relay:in 不收、relay:out 收到(中繼傳播成立)
        await relayCtx.importTopic('c-relay', bytes, { source: 's2', as: 'in' });
        await hub.drain();
        assert.equal(inSeen.filter(c => c.ch === 'c-relay').length, 0, 'in 端點不收到自己匯入的 entry');
        const relayed = outSeen.filter(c => c.ch === 'c-relay');
        assert.equal(relayed.length, 1, 'out 端點收到 in 匯入的 entry 以便下游轉發');
        assert.equal(relayed[0].es[0].authorEndpoint, 'relay:in');
    }
});

// ═══════════ ANCP entry 編解碼細節 ═══════════
test('encodeEntry / decodeEntry:roundtrip 含 CJK、origin、authorEndpoint;各選填欄位各自一個箱(4.7(b) 版次 2)', () => {
    const full = ContextBoxFile.encodeEntry({
        id: 'id-1', authorId: 'u1', content: '哈囉世界 🌏', timestamp: T0,
        replyToId: 'r0', origin: { platform: 'p', channelId: 'c' }, authorEndpoint: 'ep:1'
    });
    const decoded = ContextBoxFile.decodeEntry(full.subarray(8));   // 去掉 TMSG 自身的 8B header
    assert.equal(decoded.content, '哈囉世界 🌏');
    assert.deepEqual(decoded.origin, { platform: 'p', channelId: 'c' });
    assert.equal(decoded.authorEndpoint, 'ep:1');
    assert.equal(decoded.id, 'id-1');
    assert.equal(decoded.replyToId, 'r0');

    const bare = ContextBoxFile.encodeEntry({ authorId: 'u2', content: 'x', timestamp: T0 });
    // encodeEntry 回傳完整 TMSG box:[8B header][TMDH(去內容)][TEXT];2026-12-16(4.7(b))起內容有自己的箱
    assert.ok(Buffer.isBuffer(bare));
    assert.equal(bare.readUInt32BE(0), bare.length);          // size 涵蓋整個 box
    assert.equal(bare.toString('ascii', 4, 8), 'TMSG');
    assert.equal(bare.readUInt32BE(8) + bare.readUInt32BE(8 + bare.readUInt32BE(8)), bare.length - 8, '兩個子箱(TMDH + TEXT)佔滿容器');
    assert.equal(bare.toString('ascii', 12, 16), 'TMDH');
    const tmdhSize = bare.readUInt32BE(8);
    assert.equal(bare.toString('ascii', 8 + tmdhSize + 4, 8 + tmdhSize + 8), 'TEXT');
    const d = ContextBoxFile.decodeEntry(bare.subarray(8));   // decodeEntry 吃的是 TMSG 的 con
    assert.equal(d.authorId, 'u2');
    assert.equal(d.authorEndpoint, undefined);
    assert.equal(d.origin, null);
});

test('decodeEntry:相容升級前的平面 TMSG 佈局', () => {
    // 手工組平面佈局:[8B ts][1B role][2B speakerLen][speaker][content]
    const speaker = Buffer.from('u9', 'utf8'), content = Buffer.from('舊格式', 'utf8');
    const buf = Buffer.alloc(11);
    buf.writeBigUInt64BE(BigInt(T0), 0); buf.writeUInt8(0, 8); buf.writeUInt16BE(speaker.length, 9);
    const d = ContextBoxFile.decodeEntry(Buffer.concat([buf, speaker, content]));
    assert.equal(d.authorId, 'u9');
    assert.equal(d.content, '舊格式');
    assert.equal(d.authorEndpoint, undefined);
});

test('ANCP 前向相容:帶有未知 4CC 子 box 的 entry 仍可解讀(未知者略過)', () => {
    const entry = ContextBoxFile.encodeEntry({ authorId: 'u', content: '本體', timestamp: T0 });
    // 在 TMSG 容器內多塞一個未來才定義的子 box
    const inner = entry.subarray(8);                           // TMSG 的 con
    const future = BoxWriter.encode(BoxWriter.leaf('FUTR', Buffer.from('來自未來的欄位')));
    const d = ContextBoxFile.decodeEntry(Buffer.concat([inner, future]));   // 直接餵 con(多一個未知子 box)
    assert.equal(d.content, '本體');                          // 本體不受影響
});
