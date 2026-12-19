// activity.test.js — 活動事件(kind = 'activity'):形狀與邊界、落盤、落點、靜默、訂閱、入向、終端機示範
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import ContextBoxFile, { ROLE } from '../src/core/box/ContextBoxFile.js';
import {
    ACTIVITY_KIND, activityContent, activityShapeOk, entryExtFromTmdt, sanitizeExt, validateActivity
} from '../src/core/box/entryFields.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore, FileTopicStore } from '../src/core/context/TopicStore.js';
import EndpointsHub from '../src/core/endpoints/EndpointsHub.js';
import Endpoint from '../src/core/endpoints/Endpoint.js';
import PlatformEndpoint from '../src/core/endpoints/PlatformEndpoint.js';
import { PluginContext } from '../src/core/plugins/PluginContext.js';
import StandardMessage from '../src/core/StandardMessage.js';
import { createKernel } from '../src/core/Kernel.js';
import MockCliCatch from '../src/adapters/mock-cli/MockCliCatch.js';
import { fakeStdMsg, FakeHistoryProvider } from './_helpers.js';

const T0 = 1_700_000_000_000;
const quiet = () => {};
const tmpDir = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// 接入層觀察到的活動 → 標準化訊息(不帶 content:以「動詞 對象」為內容)
const activityMsg = ({ channel = 'ch1', who = 'alice', activity = 'join', target = null, platform = 'test' } = {}) => new StandardMessage({
    id: `act-${Math.random().toString(36).slice(2)}`,
    platform,
    author: { id: who, tag: who },
    channel: { id: channel },
    content: null,
    timestamp: Date.now(),
    reply: async () => {},
    kind: ACTIVITY_KIND,
    activity,
    target
});

// ── 欄位形狀(純函數)──────────────────────────────────────────
test('entryFields:活動欄位的形狀判定、嚴格與寬鬆兩種邊界、預設內容', () => {
    assert.equal(activityShapeOk({ kind: 'activity', activity: 'join', target: 'u1' }), true);
    assert.equal(activityShapeOk({ kind: 'activity', activity: 'join' }), true, 'target 可省略');
    assert.equal(activityShapeOk({ kind: 'activity', activity: 'pin', target: 42 }), true, 'target 可為數字');
    assert.equal(activityShapeOk({ kind: 'activity', activity: '   ' }), false, 'activity 必須非空');
    assert.equal(activityShapeOk({ kind: 'activity', activity: 'join', target: { id: 1 } }), false, 'target 只能是字串或數字');
    assert.equal(activityShapeOk({ kind: 'notice' }), false, 'kind 目前只有 activity');
    assert.equal(activityShapeOk({ activity: 'join' }), false, '缺 kind 就不是活動事件');

    // 嚴格邊界:不帶 kind 的一般訊息直接放行;帶了就必須合格
    validateActivity(undefined);
    validateActivity({});
    validateActivity({ kind: null, activity: 'join' });
    assert.throws(() => validateActivity({ kind: 'notice', activity: 'join' }), /僅支援/);
    assert.throws(() => validateActivity({ kind: 'activity', activity: '' }), /非空的 activity/);
    assert.throws(() => validateActivity({ kind: 'activity', activity: 'join', target: true }), /target 必須是字串、數字或省略/);

    assert.equal(activityContent('join', 'alice'), 'join alice');
    assert.equal(activityContent('join'), 'join');

    // 寬鬆邊界:合格的活動原樣帶出;不合格的活動欄位整組放下(該則回復為一般訊息)
    assert.deepEqual(sanitizeExt({ kind: 'activity', activity: 'join', target: 'u1', meta: { via: 'x' } }),
        { kind: 'activity', activity: 'join', target: 'u1', meta: { via: 'x' } });
    assert.deepEqual(sanitizeExt({ kind: 'activity', activity: '', meta: 'bad' }), { meta: undefined });
    assert.deepEqual(sanitizeExt({ kind: 'activity', target: 'u1' }), { meta: undefined }, '缺 activity:整組放下');

    // 磁碟 / wire:只帶出形狀正確者;target 一律轉為字串
    assert.deepEqual(entryExtFromTmdt({ kind: 'activity', activity: 'pin', target: 123 }), { kind: 'activity', activity: 'pin', target: '123' });
    assert.deepEqual(entryExtFromTmdt({ kind: 'activity', target: 'x' }), {});
    assert.deepEqual(entryExtFromTmdt({ kind: 'other', activity: 'x' }), {});
});

// ── 落盤 ────────────────────────────────────────────────────
test('entryBox / decodeEntry:活動事件以 roleCode = 2(system)落盤,kind / activity / target roundtrip;一般訊息維持 0 / 1', () => {
    const roleOf = entry => ContextBoxFile.encodeEntry(entry)[24];   // TMSG(8)+ TMDH 表頭(8)+ timestamp(8)之後即 roleCode
    const activity = { id: 'a1', authorId: 'alice', content: 'pin m1', timestamp: T0, kind: 'activity', activity: 'pin', target: 'm1' };
    assert.equal(roleOf(activity), ROLE.system);
    assert.equal(roleOf({ authorId: 'alice', content: '人類訊息', timestamp: T0 }), ROLE.user);
    assert.equal(roleOf({ authorId: 'bot', content: '端點回覆', timestamp: T0, authorEndpoint: 'p:main' }), ROLE.assistant);

    const decoded = ContextBoxFile.decodeEntry(ContextBoxFile.encodeEntry(activity).subarray(8));
    assert.deepEqual([decoded.kind, decoded.activity, decoded.target], ['activity', 'pin', 'm1']);
    assert.equal(decoded.content, 'pin m1');

    const bare = ContextBoxFile.decodeEntry(ContextBoxFile.encodeEntry({ authorId: 'u2', content: 'x', timestamp: T0 }).subarray(8));
    assert.deepEqual(Object.keys(bare).sort(), ['authorEndpoint', 'authorId', 'content', 'id', 'origin', 'replyToId', 'timestamp'], '一般訊息不多出任何鍵');
});

test('落盤:活動事件寫進 .cbox,重啟後還在,且對重啟後的歸屬同樣靜默', async () => {
    const dataDir = tmpDir('up70-activity-');
    try {
        const d1 = new TopicDemuxer({ botId: 'ancraftbot', store: new FileTopicStore({ dataDir }) });
        await d1.classify('disk', { id: 'm1', authorId: 'alice', content: '週末去爬山看日出', timestamp: T0 });
        await d1.appendActivity('disk', { id: 'x1', activity: 'join', target: 'alice', authorId: 'carol', content: 'carol 加入了露營揪團', timestamp: T0 + 1000 });
        await d1.flushAll();

        // 磁碟上的角色碼:人類 0、活動 2
        const file = ContextBoxFile.filePath('disk', dataDir);
        const { FdRandomReader } = await import('../src/core/box/RandomReader.js');
        const { default: BoxReader } = await import('../src/core/box/BoxReader.js');
        const reader = await FdRandomReader.open(file);
        const roles = [];
        try {
            const br = BoxReader.fromReader(reader, file);
            const root = (await br.scanLevel()).find(b => b.boxType === 'CBOX');
            for (const topicBox of (await br.enter(root)).filter(b => b.boxType === 'TOPC')) {
                for (const msgBox of (await br.enter(topicBox)).filter(b => b.boxType === 'TMSG')) {
                    const [head] = await br.enter(msgBox);
                    const con = await br.read(head.contentOffset, head.boxSize - head.headerSize);
                    roles.push(ContextBoxFile.decodeTmsg(con).role);
                }
            }
        } finally {
            reader.close();
        }
        assert.deepEqual(roles, ['user', 'system']);

        // 重啟:活動還在話題裡
        const d2 = new TopicDemuxer({ botId: 'ancraftbot', store: new FileTopicStore({ dataDir }) });
        await d2.ensureChannel('disk');
        assert.deepEqual(
            d2.getTopicContext('disk', 't1', 10).map(e => [e.kind ?? 'message', e.activity ?? null]),
            [['message', null], ['activity', 'join']]
        );

        // 重啟後的歸屬:活動的內容仍然不貢獻詞彙、活動的作者仍然沒有作者落點
        const r = await d2.route('disk', { id: 'm2', authorId: 'dave', content: '露營揪團還有位子嗎', timestamp: T0 + 9000 });
        assert.equal(r.decision, 'new');
        const tag = await d2.route('disk', { id: 'm3', authorId: 'erin', content: '@carol 你好呀', timestamp: T0 + 10000 });
        assert.notEqual(tag.decision, 'tag');
        await d2.flushAll();
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

// ── 落點 ────────────────────────────────────────────────────
test('appendActivity 落點:指定 topicId → target 是訊息 id → target 是發過言的作者 → 頻道最後落點 →(尚無話語時)前一則活動的落點 → 新話題', async () => {
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    const a = await d.classify('ch', { id: 'm-a', authorId: 'alice', content: '今晚的月亮好圓', timestamp: T0 });
    const b = await d.classify('ch', { id: 'm-b', authorId: 'bob', content: '明天要開會準備簡報', timestamp: T0 + 1000 });
    assert.notEqual(a, b, '兩則無重疊的訊息各自成話題');

    // 1) 指定的話題(此時頻道最後落點是 b)
    assert.deepEqual(await d.appendActivity('ch', { id: 'x1', activity: 'pin', topicId: a }), { topicId: a, deduplicated: false });
    // 2) target 是訊息 id
    assert.equal((await d.appendActivity('ch', { id: 'x2', activity: 'pin', target: 'm-a' })).topicId, a);
    // 3) target 是發過言的作者
    assert.equal((await d.appendActivity('ch', { id: 'x3', activity: 'join', target: 'alice' })).topicId, a);
    // 4) target 認不得 → 頻道最後落點
    assert.equal((await d.appendActivity('ch', { id: 'x4', activity: 'join', target: 'newcomer' })).topicId, b);
    // 5) 指定的話題不存在 → 新話題
    const fresh = await d.appendActivity('ch', { id: 'x5', activity: 'join', topicId: 't-nope' });
    assert.ok(![a, b].includes(fresh.topicId));

    const kindsOf = tid => d.getTopicContext('ch', tid, 20).map(e => e.kind ?? 'message');
    assert.deepEqual(kindsOf(a), ['message', 'activity', 'activity', 'activity']);
    assert.deepEqual(kindsOf(b), ['message', 'activity']);
    assert.deepEqual(kindsOf(fresh.topicId), ['activity']);

    // 預設內容是「動詞 對象」;呼叫端可覆蓋
    const x4 = d.getTopicContext('ch', b, 20)[1];
    assert.deepEqual([x4.kind, x4.activity, x4.target, x4.content], ['activity', 'join', 'newcomer', 'join newcomer']);
    await d.appendActivity('ch', { id: 'x6', activity: 'purge', target: 'm-a', topicId: a, content: '已刪除 3 則' });
    assert.equal(d.getTopicContext('ch', a, 20).at(-1).content, '已刪除 3 則');

    // id 已存在 → deduplicated,不重複歸檔(與 route 相同的至少送達一次語義)
    assert.deepEqual(await d.appendActivity('ch', { id: 'x4', activity: 'join', target: 'newcomer' }), { topicId: b, deduplicated: true });
    assert.equal(d.getTopicContext('ch', b, 20).length, 2);

    // 全新頻道(還沒有任何話語):沒有可依循的線索 → 該頻道的第一個話題;
    // 之後對象同樣認不得的活動接續在同一個話題,不會各開一個新話題
    const empty = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    assert.deepEqual(await empty.appendActivity('new', { id: 'y1', activity: 'join', target: 'someone' }), { topicId: 't1', deduplicated: false });
    assert.deepEqual(await empty.appendActivity('new', { id: 'y2', activity: 'join', target: 'someone-else' }), { topicId: 't1', deduplicated: false });
    assert.equal(empty.listTopics('new').length, 1);
    // 但只要頻道裡有話語,活動就跟著話語的落點走,不跟著前一則活動
    await empty.classify('new', { id: 'y3', authorId: 'alice', content: '有人在嗎', timestamp: T0 });
    assert.equal((await empty.appendActivity('new', { id: 'y4', activity: 'join', target: 'someone' })).topicId, 't2');

    assert.throws(() => d.appendActivity('ch', { activity: '' }), /非空字串/);
    await d.flushAll();
    await empty.flushAll();
});

// ── 靜默 ────────────────────────────────────────────────────
test('靜默:活動不貢獻詞彙、不列參與者、不更新活躍時間 —— 之後的訊息不因活動的內容被歸入', async () => {
    const decisions = [];
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), onDecision: x => decisions.push(x) });
    const a = await d.classify('ch', { id: 'm1', authorId: 'alice', content: '週末去爬山看日出', timestamp: T0 });
    await d.appendActivity('ch', {
        id: 'x1', activity: 'join', target: 'carol', authorId: 'carol',
        content: 'carol 加入了露營揪團', timestamp: T0 + 1000
    });

    const after = d.listTopics('ch')[0];
    assert.deepEqual([after.participants, after.lastActiveAt], [['alice'], T0], '活動的作者不是參與者,活躍時間停在最後一則訊息');

    // 活動的內容若被取詞,這則訊息會靠「露營 / 揪團」被歸入同一話題
    const r = await d.route('ch', { id: 'm2', authorId: 'dave', content: '露營揪團還有位子嗎', timestamp: T0 + 2000 });
    assert.equal(r.decision, 'new');
    assert.notEqual(r.topicId, a);
    assert.deepEqual(decisions.map(x => x.msg.id), ['m1', 'm2'], '活動本身沒有判定紀錄');
    await d.flushAll();
});

test('靜默:活動不打斷問答鏈、不建立作者落點 —— 之後的回答與 @ 的歸屬不變', async () => {
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    const b = await d.classify('ch', { id: 'm1', authorId: 'bob', content: '我昨天去看了一部電影', timestamp: T0 });
    const a = await d.classify('ch', { id: 'm2', authorId: 'alice', content: '有人知道貓咪為什麼一直叫嗎', timestamp: T0 + 1000 });
    assert.notEqual(a, b);
    // 活動落在另一個話題:若它更新了頻道最後落點,bob 的回答就會被判定為「被插話」而另起話題
    await d.appendActivity('ch', { id: 'x1', activity: 'join', target: 'newcomer', authorId: 'newcomer', topicId: b, timestamp: T0 + 2000 });

    const answer = await d.route('ch', { id: 'm3', authorId: 'bob', content: '可能是肚子餓了', timestamp: T0 + 3000 });
    assert.deepEqual([answer.decision, answer.topicId], ['answer', a], '問答鏈沒有被活動打斷');

    // 活動的作者沒有因此取得「作者落點」:@newcomer 不構成 tag 信號
    const tagged = await d.route('ch', { id: 'm4', authorId: 'dave', content: '@newcomer 你好呀', timestamp: T0 + 4000 });
    assert.equal(tagged.decision, 'new');
    await d.flushAll();
});

// ── 訂閱 ────────────────────────────────────────────────────
test('訂閱:活動只派給 activities = true 的端點;平台端點預設訂閱;遞迴防護對活動同樣生效', async () => {
    const hub = new EndpointsHub();
    const got = {};
    const mount = (id, activities) => {
        const ep = new Endpoint(id, 'test', { activities });
        ep.deliver = async (channelId, topicId, entries) => { (got[id] ??= []).push(...entries); };
        hub.register(ep);
    };
    mount('plain', false);
    mount('sub', true);
    mount('author', true);
    const sent = [];
    hub.register(new PlatformEndpoint('mock-cli', async (entry, channelId) => { sent.push([entry.id, channelId]); }));
    hub.register(new PlatformEndpoint('other-place', async () => { sent.push(['other']); }));
    assert.deepEqual(hub.list().map(e => [e.id, e.activities]), [
        ['plain', false], ['sub', true], ['author', true],
        ['platform:mock-cli', true], ['platform:other-place', true]
    ]);

    const origin = { platform: 'mock-cli', channelId: 'c1' };
    const human = { id: 'm1', authorId: 'alice', content: '你好', timestamp: T0, origin };
    const activity = { id: 'a1', authorId: 'author', content: 'purge m1', timestamp: T0, origin, authorEndpoint: 'author', kind: 'activity', activity: 'purge', target: 'm1' };
    hub.dispatch('c1', 't1', [human, activity]);
    await hub.drain();

    assert.deepEqual(got.plain.map(e => e.id), ['m1'], '未訂閱的端點:批次不含活動');
    assert.deepEqual(got.sub.map(e => e.id), ['m1', 'a1'], '訂閱的端點:話語與活動都收到');
    assert.deepEqual(got.author.map(e => e.id), ['m1'], '遞迴防護:端點不收到自己發出的活動');
    assert.deepEqual(sent, [['a1', 'c1']], '平台端點認領自己頻道的活動;人類訊息不送達(平台已經顯示過)');
});

test('端點匯流排:話題裡的活動只送到訂閱的端點 —— 只回應話語的端點對活動無反應', async () => {
    const hub = new EndpointsHub();
    const got = { plain: [], sub: [] };
    for (const id of Object.keys(got)) {
        const ep = new Endpoint(id, 'test', { activities: id === 'sub' });
        ep.deliver = async (channelId, topicId, entries) => { got[id].push(...entries); };
        hub.register(ep);
    }
    const d = new TopicDemuxer({
        botId: 'ancraftbot', store: new MemoryTopicStore(),
        onAppend: (channelId, topicId, entries) => { hub.dispatch(channelId, topicId, entries); }
    });
    await d.route('ch', { id: 'm1', authorId: 'alice', content: '想在陽台種薄荷', timestamp: T0 });
    await d.appendActivity('ch', { id: 'x1', activity: 'join', target: 'alice', authorId: 'carol', timestamp: T0 + 1000 });
    await hub.drain();
    assert.deepEqual(got.plain.map(e => e.id), ['m1']);
    assert.deepEqual(got.sub.map(e => e.id), ['m1', 'x1']);
    await d.flushAll();
});

// ── 入向:插件 API ───────────────────────────────────────────
test('PluginContext:emitActivity 的作者標記與嚴格檢查;appendTopicEntry 與 ingest 也可攜帶活動', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    const hub = new EndpointsHub();
    const ctx = new PluginContext({ pluginId: 'mod', hub, demuxer, log: quiet });
    const seeded = await ctx.ingest('mail', { id: 'm1', authorId: 'alice', content: '週末去爬山看日出' });
    const topicId = seeded.topicId;

    // deliver 之外:作者標記為「<插件>:activity」
    const emitted = await ctx.emitActivity('mail', { id: 'x1', activity: 'pin', target: 'm1', meta: { via: 'panel' } });
    assert.deepEqual(emitted, { topicId, deduplicated: false });
    const [x1] = ctx.getTopicContext('mail', topicId, 10).slice(1);
    assert.deepEqual(
        [x1.kind, x1.activity, x1.target, x1.authorEndpoint, x1.meta],
        ['activity', 'pin', 'm1', 'mod:activity', { via: 'panel' }]
    );

    // deliver 之內:標記為該端點(與遞迴防護的比對值一致)
    ctx.registerEndpoint({ id: 'main', deliver: async () => { await ctx.emitActivity('mail', { id: 'x2', activity: 'seen', target: 'm1' }); } });
    hub.dispatch('mail', topicId, [{ id: 'm9', authorId: 'bob', content: '哈囉', timestamp: T0 }]);
    await hub.drain();
    assert.equal(ctx.getTopicContext('mail', topicId, 10).find(e => e.id === 'x2').authorEndpoint, 'mod:main');

    // 嚴格邊界:錯誤回到呼叫端
    assert.throws(() => ctx.emitActivity('mail', { activity: '' }), /非空的 activity/);
    assert.throws(() => ctx.emitActivity('mail', { activity: 'pin', target: {} }), /target 必須是字串、數字或省略/);
    assert.throws(() => ctx.emitActivity('mail', { activity: 'pin', meta: '字串' }), /純物件/);
    assert.throws(() => ctx.emitActivity('', { activity: 'pin' }), /channelId/);

    // appendTopicEntry:活動可不帶 content(以「動詞 對象」為內容);不合格的欄位拋錯
    assert.equal(ctx.appendTopicEntry('mail', topicId, { id: 'x3', kind: 'activity', activity: 'purge', target: 'm1' }), true);
    const x3 = ctx.getTopicContext('mail', topicId, 10).find(e => e.id === 'x3');
    assert.deepEqual([x3.content, x3.authorEndpoint], ['purge m1', 'mod:activity']);
    assert.throws(() => ctx.appendTopicEntry('mail', topicId, { id: 'x4', kind: 'notice', activity: 'x' }), /僅支援/);
    assert.throws(() => ctx.appendTopicEntry('mail', topicId, { id: 'x5', kind: 'activity', target: 'm1' }), /非空的 activity/);
    assert.equal(ctx.appendTopicEntry('mail', topicId, { id: 'x6' }), false, '沒有 content 的一般訊息維持拒絕');

    // ingest:活動走活動的落點規則(decision = 'activity'),不計入使用者統計
    const stats = [];
    const counted = new PluginContext({
        pluginId: 'stat', hub, demuxer, log: quiet,
        userService: { updateUserRecord: async m => { stats.push(m); } }
    });
    const ingested = await counted.ingest('mail', { id: 'x7', kind: 'activity', activity: 'join', target: 'alice', content: 'alice 加入了' });
    assert.deepEqual([ingested.decision, ingested.topicId], ['activity', topicId]);
    assert.equal(stats.length, 0);
    await assert.rejects(counted.ingest('mail', { content: '一般內容', kind: 'bogus' }), /僅支援/);
    await demuxer.flushAll();
});

// ── 入向:對話管線 ───────────────────────────────────────────
test('Gateway:接入層的活動事件判型為 ACTV,歸檔進話題、不計入使用者統計', async () => {
    const dataDir = tmpDir('up70-activity-gw-');
    const kernel = createKernel({ dataDir });
    try {
        await kernel.gateway.forward(fakeStdMsg({ content: '想在陽台種薄荷', channel: 'home', who: 'alice' }));
        await kernel.gateway.forward(activityMsg({ channel: 'home', who: 'bob', activity: 'join', target: 'bob' }));
        await kernel.gateway.whenIdle();

        assert.deepEqual(Object.keys(kernel.userService.getUserData().users).sort(), ['alice'], '活動不是使用者打的字,不計');
        const ctx = kernel.demuxer.getTopicContext('home', 't1', 10);
        assert.deepEqual(
            ctx.map(e => [e.kind ?? 'message', e.activity ?? null, e.content]),
            [['message', null, '想在陽台種薄荷'], ['activity', 'join', 'join bob']],
            '活動歸入頻道最後落點,內容為「動詞 對象」'
        );
    } finally {
        await kernel.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('冷啟動:頻道的第一個事件是接入層的活動時,歷史照樣重建,活動落在還原後的話題', async () => {
    const origin = { platform: 'test', channelId: 'cold-act' };
    const base = new FakeHistoryProvider({ 'cold-act': [
        { id: 'h1', authorId: 'alice', content: '想在陽台種薄荷', timestamp: T0, origin },
        { id: 'h2', authorId: 'bob', content: '薄荷需要多少陽光', timestamp: T0 + 1000, origin }
    ] });
    const fetched = [];
    const kernel = createKernel({
        store: new MemoryTopicStore(), logLevel: 'silent',
        historyProvider: {
            fetchRecentMessages: (channelId, limit) => { fetched.push(channelId); return base.fetchRecentMessages(channelId, limit); }
        }
    });
    try {
        // 頻道沒有本地容器,第一個觸及它的是活動(pin)。重建的機會只有這一次:
        // 頻道狀態一旦由活動建立,之後的話語就不會再觸發重播
        await kernel.gateway.forward(activityMsg({ channel: 'cold-act', who: 'bob', activity: 'pin', target: 'h2' }));
        await kernel.gateway.whenIdle();

        assert.deepEqual(fetched, ['cold-act'], '歷史已向平台拉取:重建不因為先抵達的是活動而錯過');
        const topics = kernel.demuxer.listTopics('cold-act');
        assert.equal(topics.length, 1, '歷史還原為一個話題;活動落在 target 所在的同一個話題,沒有另開新話題');
        const ctx = kernel.demuxer.getTopicContext('cold-act', topics[0].topicId, 10);
        assert.deepEqual(
            ctx.map(e => [e.kind ?? 'message', e.content]),
            [['message', '想在陽台種薄荷'], ['message', '薄荷需要多少陽光'], ['activity', 'pin h2']]
        );
    } finally {
        await kernel.stop();
    }
});

test('StandardMessage:沒有 id 的訊息(活動事件常見)id 為 null —— 兩則無 id 的活動不會共用 "undefined" 這個 id 而被當成重送', async () => {
    const kernel = createKernel({ store: new MemoryTopicStore() });
    try {
        const noId = () => new StandardMessage({
            platform: 'test', author: { id: 'alice', tag: 'alice' }, channel: { id: 'c' },
            content: null, timestamp: Date.now(), reply: async () => {},
            kind: ACTIVITY_KIND, activity: 'join', target: 'a'
        });
        assert.equal(noId().id, null);
        await kernel.gateway.forward(noId());
        await kernel.gateway.forward(noId());
        await kernel.gateway.whenIdle();
        // id 若是字串 "undefined":兩則活動共用同一個 id,第二則會被當成重送而略過
        assert.equal(kernel.demuxer.getTopicContext('c', 't1', 10).length, 2);
    } finally {
        await kernel.stop();
    }
});

// ── 終端機示範 ───────────────────────────────────────────────
test('mock-cli:/join 發出 join 活動事件、/pin 釘選該頻道最後一則;活動不寫入頻道歷史', async () => {
    const mc = new MockCliCatch({ defaultChannel: 'general' });
    const received = [];
    mc.on('newMessage', m => received.push(m));

    mc.handleLine('/join #room');
    const [join] = received;
    assert.deepEqual(
        [join.kind, join.activity, join.target, join.channel.id, join.author.id, join.content],
        ['activity', 'join', 'user', 'room', 'user', 'join user']
    );
    assert.equal((await mc.getHistoryProvider().fetchRecentMessages('room', 10)).length, 0);

    mc.handleLine('/pin');                               // 該頻道還沒有訊息 → 不發出活動
    assert.equal(received.length, 1);

    mc.handleLine('這則要被釘選');
    const lastId = mc.lastMsgId.get('room');
    mc.handleLine('/pin');
    assert.deepEqual([received[2].kind, received[2].activity, received[2].target], ['activity', 'pin', lastId]);
    assert.equal((await mc.getHistoryProvider().fetchRecentMessages('room', 10)).length, 1, '活動不是訊息,不寫入頻道歷史');
    assert.equal(mc.lastMsgId.get('room'), lastId, '活動不佔用「最後一則訊息」');
});

test('終端機示範:插件以活動表達平台動作 → 平台端點認領執行;活動留在話題裡,不寫入頻道歷史', async () => {
    const dataDir = tmpDir('up70-activity-cli-');
    const kernel = createKernel({ dataDir });
    try {
        const mc = new MockCliCatch();
        kernel.attachAdapter(mc);
        const sent = [];
        const send = mc.endpoint.send;
        mc.endpoint.send = async (entry, channelId) => { sent.push(entry); await send(entry, channelId); };
        const ctx = new PluginContext({ pluginId: 'mod', hub: kernel.hub, demuxer: kernel.demuxer, log: quiet });
        const seen = [];
        ctx.registerEndpoint({ id: 'main', deliver: async (c, t, entries) => { seen.push(...entries); } });

        mc.receiveMessage({ id: 'general', name: 'general' }, mc.getUser('alice'), '週末去爬山看日出');
        await kernel.gateway.whenIdle();
        const lastId = mc.lastMsgId.get('general');

        // 平台不賦予意義的活動(pin):平台端點只呈現、不動頻道歷史。
        // 有實際副作用的活動(purge 的刪除)另由 test/commands.test.js 驗證
        await ctx.emitActivity('general', {
            activity: 'pin', target: lastId,
            origin: { platform: 'mock-cli', channelId: 'general' }, meta: { note: 'demo' }
        });
        await kernel.hub.drain();

        assert.deepEqual(sent.map(e => [e.kind, e.activity, e.target, e.meta]), [['activity', 'pin', lastId, { note: 'demo' }]],
            '平台端點認領自己頻道的活動,交給 send 執行');
        assert.deepEqual(seen.map(e => e.id), [lastId], '未訂閱的插件端點只收到話語');
        assert.equal((await mc.getHistoryProvider().fetchRecentMessages('general', 10)).length, 1, '活動不寫入頻道歷史');
        assert.equal(mc.lastMsgId.get('general'), lastId, '活動不佔用「最後一則訊息」');
        assert.deepEqual(
            kernel.demuxer.getTopicContext('general', 't1', 10).map(e => [e.kind ?? 'message', e.authorEndpoint ?? null]),
            [['message', null], ['activity', 'mod:activity']]
        );
    } finally {
        await kernel.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
