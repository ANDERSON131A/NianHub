// topic-query.test.js — 查詢與匯出(4.6):儲存層列頻道、頻道清單、搜尋、話題 → Markdown / JSON
// 原則:都是純讀取 —— 不改分群狀態、不排程落盤、不寫日誌;搜尋只找已載入的頻道(載入有副作用)。
// 條件不合格時的訊息只有規則、不帶值:關鍵字是使用者打的字,不該因為打錯而進入日誌
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { after } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createKernel } from '../src/core/Kernel.js';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import { TopicDemuxer } from '../src/core/context/TopicDemuxer.js';
import { FileTopicStore, MemoryTopicStore } from '../src/core/context/TopicStore.js';
import {
    EXPORT_FORMATS, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX, makeMatcher, topicToJson, topicToMarkdown
} from '../src/core/context/topicQuery.js';
import PluginContext, { PLUGIN_API_VERSION, PLUGIN_CAPABILITIES } from '../src/core/plugins/PluginContext.js';
import { logSink } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

const T = 1_700_000_000_000;                    // 2023-11-15 06:13:20(Asia/Taipei)
const tmp = prefix => fs.mkdtempSync(path.join(TEST_DATA_DIR, prefix));
const QUIET = logSink({ level: 'silent' }).logger;
const ids = hits => hits.map(h => `${h.channelId}/${h.topicId}`);
after(() => fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }));

// 一個記憶體儲存的分群器;離開前把排程中的落盤做完
async function withDemuxer(run, store = new MemoryTopicStore()) {
    const d = new TopicDemuxer({ botId: 'ancraftbot', store, logger: QUIET });
    try { await run(d); } finally { await d.flushAll(); }
}
const msg = (id, authorId, content, at, replyToId = null) => ({ id, authorId, content, timestamp: T + at, replyToId });

// ── 儲存層:列頻道 ────────────────────────────────────────────
test('FileTopicStore.channels():列資料目錄裡的 *.cbox 與舊式 *_cab.json;保留檔不算;目錄不存在回空', async () => {
    const dir = tmp('query-');
    assert.deepEqual(await new FileTopicStore({ dataDir: path.join(dir, 'not-yet') }).channels(), []);
    assert.deepEqual(await new FileTopicStore({ dataDir: dir }).channels(), [], '空的目錄');
    for (const name of ['b.cbox', 'a.cbox', 'general.cbox.damaged-20261213-101010', 'general.cbox.unreadable-20261213-101010',
        'notes.txt', 'planted.bin', 'old_cab.json']) {
        fs.writeFileSync(path.join(dir, name), 'x');
    }
    assert.deepEqual(await new FileTopicStore({ dataDir: dir }).channels(), ['a', 'b', 'old']);
    assert.deepEqual(new MemoryTopicStore().channels(), [], '記憶體儲存:還沒有頻道');
});

// ── 分群器:頻道清單 ──────────────────────────────────────────
test('listChannels():已載入的 ∪ 儲存層看得到的,依頻道排序並標示 loaded;只列表、不載入', async () => {
    const dir = tmp('query-');
    // 磁碟上先有一個頻道的容器(上一回的行程留下的),這一回還沒碰過它
    await ContextBoxFile.saveTopics('disk-only', [{ topicId: 't1', depth: 0, parentId: '', createdAt: T, lastActiveAt: T, participants: [], msgs: [] }], T, { dataDir: dir });
    await withDemuxer(async d => {
        await d.route('live', msg('m1', 'amy', '你好', 1000));
        assert.deepEqual(await d.listChannels(), [{ channelId: 'disk-only', loaded: false }, { channelId: 'live', loaded: true }]);
        assert.deepEqual(d.listTopics('disk-only'), [], '只列表:磁碟上的頻道沒有被載入');
        assert.equal(d.channels.has('disk-only'), false);
    }, new FileTopicStore({ dataDir: dir, logger: QUIET }));

    // 儲存層沒有提供 channels():只列已載入的
    await withDemuxer(async d => {
        await d.route('x', msg('m1', 'amy', '你好', 1000));
        assert.deepEqual(await d.listChannels(), [{ channelId: 'x', loaded: true }]);
    }, { load: async () => ({ meta: null, topics: [] }), save: async () => {} });
});

test('listChannels():儲存層列目錄失敗 —— 記一行 error(帶錯誤代號)、只回已載入的,不拋錯', async () => {
    const sink = logSink();
    const broken = {
        load: async () => ({ meta: null, topics: [] }), save: async () => {},
        channels: async () => { throw Object.assign(new Error('路徑細節不該進日誌'), { code: 'EACCES' }); }
    };
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: broken, logger: sink.logger });
    try {
        await d.route('x', msg('m1', 'amy', '你好', 1000));
        assert.deepEqual(await d.listChannels(), [{ channelId: 'x', loaded: true }]);
    } finally { await d.flushAll(); }
    assert.equal(sink.lines.length, 1, '只記一行');
    assert.match(sink.lines[0], /\[ERROR\] \[kernel\] 列頻道失敗 \(EACCES: /, '等級 error;原因照日誌器的慣例:代號 + 訊息');
});

// ── 分群器:搜尋 ──────────────────────────────────────────────
test('searchTopics:關鍵字(子字串、不分大小寫)、作者、時間;條件同時成立;最近活動的在前', async () => {
    await withDemuxer(async d => {
        await d.route('garden', msg('g1', 'amy', '想在陽台種薄荷', 1000));
        await d.route('garden', msg('g2', 'ben', '薄荷陽光 Mint needs Sunlight', 2000));
        await d.route('garden', msg('g3', 'amy', '我家的貓今天很吵', 3000));
        await d.route('kitchen', msg('k1', 'cal', '薄荷拿鐵好喝', 4000));
        // 話題 id 是整個分群器連號的(不是每個頻道各自從 t1 開始);garden 依序是 t1(薄荷)、t2(貓)
        const K = `kitchen/${d.listTopics('kitchen')[0].topicId}`;

        assert.deepEqual(ids(d.searchTopics({ keyword: '薄荷' })), [K, 'garden/t1']);
        assert.deepEqual(ids(d.searchTopics({ keyword: 'mint' })), ['garden/t1'], '不分大小寫');
        assert.deepEqual(ids(d.searchTopics({ keyword: ['薄荷', '陽光'] })), ['garden/t1'], '多個關鍵字:全部都要出現在同一則裡');
        assert.deepEqual(ids(d.searchTopics({ keyword: '沒有這個詞QZ7' })), []);
        assert.deepEqual(ids(d.searchTopics({ author: 'cal' })), [K]);
        assert.deepEqual(ids(d.searchTopics({ author: ['ben', 'cal'] })), [K, 'garden/t1'], '多個作者:其中之一');
        assert.deepEqual(ids(d.searchTopics({ since: T + 3000 })), [K, 'garden/t2']);
        assert.deepEqual(ids(d.searchTopics({ since: new Date(T + 3000) })), [K, 'garden/t2'], 'since 也接受 Date');
        assert.deepEqual(ids(d.searchTopics({ keyword: '薄荷', author: 'amy' })), ['garden/t1'], '條件同時成立');
        assert.deepEqual(ids(d.searchTopics({ keyword: '薄荷', channelId: 'kitchen' })), [K], 'channelId 限定頻道');
        assert.deepEqual(ids(d.searchTopics({ channelId: 'nowhere' })), []);
        assert.deepEqual(ids(d.searchTopics({})), [K, 'garden/t2', 'garden/t1'], '沒給條件:每個有內容的話題都是命中');

        // 命中的形狀:話題摘要 + matched(全部命中的則數)+ entries(依序)
        const [hit] = d.searchTopics({ keyword: '薄荷', channelId: 'garden' });
        assert.equal(hit.matched, 2);
        assert.equal(hit.msgCount, 2);
        assert.deepEqual(hit.entries.map(e => e.id), ['g1', 'g2']);
        assert.deepEqual(Object.keys(hit).sort(), ['archived', 'channelId', 'depth', 'entries', 'lastActiveAt', 'matched', 'msgCount', 'parentId', 'participants', 'tags', 'topicId'].sort());

        // 筆數上限:每個話題最多帶 limit 則最近的;matched 仍是全部
        const limited = d.searchTopics({ keyword: '薄荷', limit: 1 });
        assert.deepEqual(limited.map(h => [h.matched, h.entries.length]), [[1, 1], [2, 1]]);
        assert.deepEqual(limited[1].entries.map(e => e.id), ['g2'], '帶的是最近的那一則');
        assert.equal(SEARCH_LIMIT_DEFAULT, 20);
        assert.equal(d.searchTopics({ keyword: '薄荷', limit: SEARCH_LIMIT_MAX }).length, 2);
    });
});

test('searchTopics:只找已載入的頻道 —— 磁碟上有、還沒載入的頻道不是命中;活動也找得到;過程不寫日誌', async () => {
    const dir = tmp('query-');
    await ContextBoxFile.saveTopics('disk-only', [{
        topicId: 't1', depth: 0, parentId: '', createdAt: T, lastActiveAt: T, participants: ['zed'],
        msgs: [msg('d1', 'zed', '薄荷在磁碟上', 0)]
    }], T, { dataDir: dir });
    const sink = logSink();
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: new FileTopicStore({ dataDir: dir, logger: sink.logger }), logger: sink.logger });
    try {
        await d.route('live', msg('l1', 'amy', '薄荷在記憶體裡', 1000));
        await d.appendActivity('live', { id: 'act1', activity: 'join', target: 'dave', authorId: 'dave', timestamp: T + 2000 });
        await d.flushAll();
        const before = sink.lines.length;
        assert.deepEqual(await d.listChannels(), [{ channelId: 'disk-only', loaded: false }, { channelId: 'live', loaded: true }]);
        assert.deepEqual(ids(d.searchTopics({ keyword: '薄荷' })), ['live/t1'], '磁碟上的那一則不算:頻道還沒載入');
        assert.deepEqual(ids(d.searchTopics({ keyword: 'join' })), ['live/t1'], '活動事件的內容找得到');
        assert.deepEqual(d.searchTopics({ author: 'dave' })[0].entries.map(e => [e.kind, e.activity, e.target]), [['activity', 'join', 'dave']]);
        assert.equal(d.channels.has('disk-only'), false, '搜尋沒有順便載入');
        assert.equal(d.channels.get('live').persistTimer, null, '純讀取:沒有排程落盤');
        assert.equal(sink.lines.length, before, '過程不寫日誌');
    } finally { await d.flushAll(); }
});

test('searchTopics:條件不合格就拋 TypeError;訊息只有規則、不帶值', async () => {
    await withDemuxer(async d => {
        const LIMIT = /limit 必須是 1~1000 的整數/;
        const bad = [
            [null, /必須提供一個物件/], [[], /必須提供一個物件/], ['薄荷', /必須提供一個物件/],
            [{ keywords: '薄荷' }, /不認得的條件/],
            [{ keyword: '' }, /keyword 必須是非空字串/], [{ keyword: ['薄荷', ''] }, /keyword 必須是非空字串/],
            [{ keyword: 42 }, /keyword 必須是非空字串/], [{ keyword: [] }, /keyword 必須是非空字串/],
            [{ author: '' }, /author 必須是非空字串/], [{ author: [7] }, /author 必須是非空字串/], [{ author: {} }, /author 必須是非空字串/],
            [{ since: '昨天' }, /since 必須是毫秒時間戳/], [{ since: NaN }, /since 必須是毫秒時間戳/],
            [{ since: Infinity }, /since 必須是毫秒時間戳/], [{ since: {} }, /since 必須是毫秒時間戳/],
            [{ channelId: '' }, /channelId 必須是非空字串/], [{ channelId: 5 }, /channelId 必須是非空字串/],
            [{ limit: 0 }, LIMIT], [{ limit: SEARCH_LIMIT_MAX + 1 }, LIMIT], [{ limit: 1.5 }, LIMIT], [{ limit: '5' }, LIMIT]
        ];
        for (const [query, expect] of bad) {
            assert.throws(() => d.searchTopics(query), err => err instanceof TypeError && expect.test(err.message), `查詢:${JSON.stringify(query)}`);
        }
        // 打錯的值不會因為錯誤訊息而進入日誌
        for (const query of [{ author: '私密字串QZ7' }, { since: '私密字串QZ7' }, { channelId: '私密字串QZ7' }]) {
            assert.throws(() => d.searchTopics({ keyword: ['私密字串QZ7', 1], ...query }), err => !err.message.includes('私密字串QZ7'));
        }
        assert.deepEqual(ids(d.searchTopics({ keyword: '薄荷', limit: SEARCH_LIMIT_MAX })), []);
    });
});

test('makeMatcher:比對的是 ANCP entry;沒給的條件不看', () => {
    const entry = { id: 'e1', authorId: 'amy', content: '薄荷需要多少陽光', timestamp: T };
    assert.equal(makeMatcher({})(entry), true);
    assert.equal(makeMatcher({ keyword: '陽光' })(entry), true);
    assert.equal(makeMatcher({ keyword: '陽光 薄荷' })(entry), false, '單一字串是整段子字串,不拆字');
    assert.equal(makeMatcher({ keyword: ['陽光', '薄荷'] })(entry), true);
    assert.equal(makeMatcher({ keyword: ['陽光', '貓'] })(entry), false);
    assert.equal(makeMatcher({ author: 'Amy' })(entry), false, '作者 id 分大小寫');
    assert.equal(makeMatcher({ since: T })(entry), true, '含邊界');
    assert.equal(makeMatcher({ since: T + 1 })(entry), false);
    assert.equal(makeMatcher({ keyword: '薄荷', author: 'ben' })(entry), false);
});

// ── 分群器:讀取子樹、匯出 ────────────────────────────────────
test('readTopic:話題子樹含依序的全部 entry 與子話題;找不到回 null;純讀取', async () => {
    await withDemuxer(async d => {
        // 薄荷的三則自成 t1;n1、n2 的新詞群在尾窗裡成群 → 拆出子話題;
        // n3 在拆分之後才到,回覆 n1(鏈跟著問句走)→ 落在子話題
        await d.route('lp', msg('a1', 'alice', '薄荷陽台陽光', 1000));
        await d.route('lp', msg('a2', 'alice', '薄荷澆水土壤', 2000));
        await d.route('lp', msg('a3', 'alice', '陽台陽光肥料', 3000));
        await d.route('lp', msg('n1', 'bob', '衛星空間望遠鏡', 4000, 'a1'));
        await d.route('lp', msg('n2', 'bob', '衛星空間望遠鏡', 5000, 'a1'));
        await d.route('lp', msg('n3', 'bob', '衛星空間望遠鏡', 6000, 'n1'));
        // 端點的回覆(多行、帶回覆鏈)與一則活動
        assert.ok(d.append('lp', 't1', { id: 'r1', authorId: 'bot', content: '第一行\n第二行', timestamp: T + 7000, replyToId: 'a1', authorEndpoint: 'echo:main' }));
        await d.appendActivity('lp', { id: 'act1', activity: 'pin', target: 'a1', authorId: 'amy', timestamp: T + 8000 });
        await d.flushAll();

        const tree = d.readTopic('lp', 't1');
        assert.equal(tree.channelId, 'lp');
        assert.equal(tree.topic.topicId, 't1');
        assert.equal(tree.topic.createdAt, T + 1000);
        assert.deepEqual(tree.entries.map(e => e.id), ['a1', 'a2', 'a3', 'r1', 'act1']);
        assert.deepEqual(tree.children.map(c => [c.topic.topicId, c.topic.depth, c.topic.parentId, c.entries.map(e => e.id)]),
            [['t2', 1, 't1', ['n1', 'n2', 'n3']]]);
        assert.deepEqual(d.readTopic('lp', 't2').children, [], '子話題底下沒有更深的');
        assert.equal(d.readTopic('lp', 't9'), null);
        assert.equal(d.readTopic('nowhere', 't1'), null);
        assert.equal(d.channels.get('lp').persistTimer, null, '讀取沒有排程落盤');
    });
});

test('Markdown:話題是標題、事實一行;訊息、回覆、活動、多行內容;子話題跟在後面', async () => {
    await withDemuxer(async d => {
        await d.route('lp', msg('a1', 'alice', '想在陽台種薄荷', 1000));
        await d.route('lp', msg('a2', 'bob', '薄荷需要多少陽光', 2000, 'a1'));
        assert.ok(d.append('lp', 't1', { id: 'r1', authorId: 'bot', content: '第一行\n第二行', timestamp: T + 3000, replyToId: 'a1', authorEndpoint: 'echo:main' }));
        await d.appendActivity('lp', { id: 'act1', activity: 'pin', target: 'a1', authorId: 'amy', timestamp: T + 4000 });
        await d.route('lp', msg('a3', 'alice', '薄荷陽台陽光', 5000, 'a1'));
        await d.route('lp', msg('n1', 'carl', '衛星空間望遠鏡', 6000, 'a1'));
        await d.route('lp', msg('n2', 'carl', '衛星軌道星系', 7000, 'a1'));
        await d.route('lp', msg('n3', 'carl', '望遠鏡星系軌道', 8000, 'a1'));
        await d.flushAll();

        const md = topicToMarkdown(d.readTopic('lp', 't1'));
        const lines = md.split('\n');
        assert.equal(lines[0], '# t1 —— 頻道 lp');
        // 預設一次拆分至少要遷走 3 則:a2、a3 兩則薄荷的追問留在頂層,三則衛星訊息才拆出子話題
        assert.match(lines[2], /^5 則 · 標籤:薄荷、陽台、陽光 · 參與者:.+ · 建立 2023-11-15 06:13:21 · 最後活動 2023-11-15 06:13:28$/, '事實:則數、標籤、參與者、建立與最後活動(Asia/Taipei)');
        assert.ok(md.includes('\n**alice**(06:13:21):想在陽台種薄荷\n'), '訊息:**作者**(時間):內容');
        assert.ok(md.includes('\n**bob**(06:13:22,回覆 a1):薄荷需要多少陽光\n'), '回覆標出被回覆的訊息 id');
        assert.ok(md.includes('\n**echo:main**(06:13:23,回覆 a1):\n\n    第一行\n    第二行\n'), '端點的回覆以端點為發言者;多行的內容縮排成區塊');
        assert.ok(md.includes('\n> 〔活動〕pin a1 —— amy(06:13:24)\n'), '活動是引用塊');
        assert.ok(md.includes('\n## t2\n'), '子話題跟在父話題之後,標題降一級');
        assert.ok(md.includes('3 則 · 上層話題 t1 · 標籤:衛星、望遠、遠鏡、軌道、星系 · 參與者:carl · '), '子話題標出上層,標籤是它自己的詞');
        assert.ok(md.indexOf('## t2') > md.indexOf('**alice**(06:13:21)'), '子話題的內容排在父話題的內容之後');
        assert.ok(md.endsWith('\n') && !md.endsWith('\n\n'), '以單一換行結尾');
        assert.equal(md.includes('\r'), false);
    });
});

test('JSON:純資料(channel、話題摘要、ANCP entry、子話題),解析得回來', async () => {
    await withDemuxer(async d => {
        await d.route('lp', msg('a1', 'alice', '想在陽台種薄荷', 1000));
        // 端點的回覆對拆分靜默(預設),尾窗要靠人類訊息才湊得滿:a2 讓窗前有舊訊息,三則衛星訊息湊成新詞群 → 子話題
        await d.route('lp', msg('a2', 'bob', '薄荷需要多少陽光', 1500, 'a1'));
        await d.route('lp', msg('n1', 'carl', '衛星空間望遠鏡', 2000, 'a1'));
        await d.route('lp', msg('n2', 'carl', '衛星軌道星系', 3000, 'a1'));
        await d.route('lp', msg('n3', 'carl', '望遠鏡星系軌道', 4000, 'a1'));
        assert.ok(d.append('lp', 't1', { id: 'r1', authorId: 'bot', content: '回覆', timestamp: T + 5000, replyToId: 'a1', authorEndpoint: 'echo:main', meta: { hop: 1 } }));
        await d.appendActivity('lp', { id: 'act1', activity: 'pin', target: 'a1', authorId: 'amy', timestamp: T + 6000 });
        await d.flushAll();

        const text = topicToJson(d.readTopic('lp', 't1'));
        const json = JSON.parse(text);
        assert.deepEqual(Object.keys(json), ['channelId', 'topic', 'entries', 'children']);
        assert.equal(json.channelId, 'lp');
        assert.deepEqual(Object.keys(json.topic).sort(), ['archived', 'createdAt', 'depth', 'lastActiveAt', 'msgCount', 'parentId', 'participants', 'tags', 'topicId'].sort());
        assert.deepEqual(json.entries.map(e => e.id), ['a1', 'a2', 'r1', 'act1']);
        assert.deepEqual(json.entries[2], {
            id: 'r1', authorId: 'bot', content: '回覆', timestamp: T + 5000, origin: null, replyToId: 'a1', authorEndpoint: 'echo:main', meta: { hop: 1 }
        }, 'entry 的欄位與 ANCP §3 相同');
        assert.deepEqual([json.entries[3].kind, json.entries[3].activity, json.entries[3].target], ['activity', 'pin', 'a1']);
        assert.deepEqual(json.children.map(c => [c.topic.topicId, c.topic.parentId, c.entries.map(e => e.id)]), [['t2', 't1', ['n1', 'n2', 'n3']]]);
        assert.ok(text.endsWith('\n'));
    });
});

// ── 插件 API ─────────────────────────────────────────────────
test('ctx(API 1.7):listChannels、searchTopics、exportTopic;匯出格式不合格就拋錯', async () => {
    const kernel = createKernel({ dataDir: tmp('query-'), pluginsDirs: [], logger: QUIET });
    const ctx = new PluginContext({ pluginId: 'probe', hub: kernel.hub, demuxer: kernel.demuxer, log: () => {} });
    try {
        await kernel.start();
        await kernel.demuxer.route('c1', msg('m1', 'amy', '薄荷需要多少陽光', 1000));
        assert.equal(PLUGIN_API_VERSION, '1.10');
        assert.equal(ctx.api, PLUGIN_API_VERSION);
        for (const name of ['listChannels', 'searchTopics', 'exportTopic']) assert.ok(PLUGIN_CAPABILITIES.topics.split(' / ').includes(name), `能力詞彙列了 ${name}`);

        assert.deepEqual(await ctx.listChannels(), [{ channelId: 'c1', loaded: true }]);
        assert.deepEqual(ctx.searchTopics({ keyword: '薄荷' }).map(h => [h.channelId, h.topicId]), [['c1', 't1']]);
        assert.match(ctx.exportTopic('c1', 't1'), /^# t1 —— 頻道 c1\n/, '預設是 Markdown');
        assert.equal(JSON.parse(ctx.exportTopic('c1', 't1', { format: 'json' })).channelId, 'c1');
        assert.equal(ctx.exportTopic('c1', 't9'), null, '話題不存在回 null');
        assert.throws(() => ctx.exportTopic('c1', 't1', { format: 'yaml' }), TypeError);
        assert.deepEqual(EXPORT_FORMATS, ['markdown', 'json']);
    } finally { await kernel.stop(); }
});
