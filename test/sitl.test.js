// sitl.test.js — 軟體在環模擬台的本體:時鐘、隔離、確定性、觀測、關閉
// (情境與報表見 sitl-scenarios.test.js;網頁儀表板見 sitl-web.test.js)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { after } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBench, normalizeStructure, SIM_MODEL, FIRST_PARTY_DIR } from '../tools/sitl/bench.mjs';
import { createClock, parseDuration, T0 } from '../tools/sitl/clock.mjs';
import { ROUTING_PARAMS, rerun } from '../tools/sitl/rerun.mjs';
import { PLATFORM } from '../tools/sitl/sim-platform.mjs';
import * as model from '../tools/sitl/sim-model.mjs';
import Endpoint from '../src/core/endpoints/Endpoint.js';
import { SETTINGS } from '../src/core/settings.js';
import { TEST_DATA_DIR } from './_env.js';

const REPO = fileURLToPath(new URL('../', import.meta.url));
after(() => fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }));

// 模擬台給插件的設定:從零列舉,一個不多
const EXPECTED_CONFIG = [
    'AGENT_ADAPTER', 'AGENT_ADAPTER_MODULE', 'AGENT_DEADLINE_MS', 'AGENT_ENABLED', 'AGENT_NAME',
    'AGENT_OWNER_IDS', 'AGENT_SETTLE_MS', 'AGENT_STATE_DIR', 'AGENT_TEST_HOOKS'
];

const repliesOf = (bench, channel = 'general') => bench.kernel.demuxer.listTopics(channel)
    .flatMap(t => bench.kernel.demuxer.getTopicContext(channel, t.topicId, 100))
    .filter(e => e.authorEndpoint === 'agent:main')
    .sort((a, b) => a.timestamp - b.timestamp);

// 同一份劇本:人類的對話、點名助手、推進時間之後的新話題
async function runScript(bench) {
    await bench.say('想在陽台種薄荷', { who: 'alice', id: 'a1' });
    await bench.say('薄荷需要多少陽光', { who: 'alice', id: 'a2' });
    await bench.say('無人機圖傳訊號斷線', { who: 'bob', id: 'b1' });
    await bench.advance('5m');
    await bench.say('@agent 薄荷要怎麼照顧?', { who: 'owner', id: 'q1' });
    await bench.advance('11m');
    await bench.say('晚餐吃什麼', { who: 'dave', id: 'd1' });
}

test('時鐘:manual 凍結在起點、advance 才動;real 跟著真實時間走並疊上跳躍;restore 之後 Date.now 回到原樣', async () => {
    const real = Date.now;
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

    const manual = createClock({ start: 1000, mode: 'manual' });
    manual.install();
    try {
        assert.equal(Date.now(), 1000);
        await pause(15);
        assert.equal(Date.now(), 1000, 'manual:真實時間走了,模擬時間不動');
        assert.equal(manual.advance(60_000), 61_000);
        assert.equal(Date.now(), 61_000);
        assert.throws(() => manual.advance(-1), /只往前走|不小於 0/);
        assert.throws(() => manual.install(), /已經接管/);
    } finally { assert.equal(manual.restore(), true); }
    assert.equal(Date.now, real, 'restore 之後 Date.now 是原本那個函數');
    assert.equal(manual.restore(), false, '重複 restore 沒有副作用');

    const live = createClock({ start: 5000, mode: 'real' });
    live.install();
    try {
        const first = Date.now();
        await pause(15);
        assert.ok(Date.now() - first >= 10, 'real:跟著真實時間走');
        live.advance(3_600_000);
        assert.ok(Date.now() - first >= 3_600_000, 'real:跳躍疊在上面');
    } finally { assert.equal(live.restore(), true); }
    assert.throws(() => createClock({ mode: 'warp' }), /須為 manual 或 real/);
});

test('parseDuration:看懂得 +30m、1h30m、90s、2d 與純毫秒;其餘回 null', () => {
    assert.equal(parseDuration('+30m'), 1_800_000);
    assert.equal(parseDuration('1h30m'), 5_400_000);
    assert.equal(parseDuration('90s'), 90_000);
    assert.equal(parseDuration('2d'), 172_800_000);
    assert.equal(parseDuration('1500'), 1500);
    for (const bad of ['', '   ', '30x', 'abc', '-5m', '1h說', null, undefined]) {
        assert.equal(parseDuration(bad), null, `「${bad}」應該看不懂`);
    }
});

// 子路徑是否位於 parent 之下(Windows 的磁碟機代號不分大小寫)
function inside(parent, child) {
    const relative = path.relative(parent, child);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

test('隔離:只載入第一方三支、插件看到的設定就是模擬台給的那一份、資料只在暫存目錄與記憶體', async () => {
    const bench = await createBench({ tempRoot: TEST_DATA_DIR });
    try {
        assert.deepEqual(bench.plugins, ['agent', 'commands', 'transport'], '只載入第一方目錄');
        assert.equal(FIRST_PARTY_DIR, path.join(REPO, 'plugins.d'));
        assert.deepEqual(bench.kernel.hub.list().map(e => e.id).sort(), ['agent:main', 'platform:sitl']);
        assert.equal(SIM_MODEL, path.join(REPO, 'tools', 'sitl', 'sim-model.mjs'));
        assert.deepEqual(Object.keys(bench.config).sort(), EXPECTED_CONFIG, '設定從零列舉');
        assert.deepEqual(bench.model.configKeys(), EXPECTED_CONFIG, '介面卡模組經插件的 ctx.config 看到同一份設定');
        for (const key of Object.keys(process.env)) {
            assert.equal(Object.hasOwn(bench.config, key), false, `環境變數 ${key} 沒有流進插件的設定`);
        }

        // 資料只落在暫存目錄或記憶體:內核的資料目錄、任務日誌、儲存,沒有一樣指向 repo 的資料目錄
        assert.ok(bench.dir.startsWith(os.tmpdir()), '模擬台的目錄在系統暫存');
        assert.equal(inside(TEST_DATA_DIR, bench.dir), true, '模擬台的目錄在指定的暫存根目錄之下');
        assert.equal(inside(bench.dir, bench.kernel.dataDir), true, '內核的資料目錄在暫存目錄之下');
        assert.equal(inside(bench.dir, bench.config.AGENT_STATE_DIR), true, '任務日誌在暫存目錄之下');
        assert.equal(bench.kernel.store.constructor.name, 'MemoryTopicStore', '記憶體儲存:不落盤');
        await bench.say('想在陽台種薄荷', { who: 'alice' });
        await bench.say('@agent 你好', { id: 'q1' });
        assert.equal(fs.existsSync(path.join(bench.config.AGENT_STATE_DIR, 'journal.jsonl')), true, '任務日誌真的寫在暫存');
    } finally { await bench.close(); }
    assert.equal(fs.existsSync(bench.dir), false, '暫存目錄已刪除');
});

test('確定性:同一份劇本跑兩次,話題結構、判定、統計與模型的呼叫完全相同', async () => {
    const runs = [];
    for (let i = 0; i < 2; i++) {
        const bench = await createBench();
        try {
            await runScript(bench);
            runs.push({
                snap: await bench.snapshot(),
                model: bench.model.calls(),
                // 事件只比對「發生了什麼」:助手的 entry id 帶隨機的任務 id,不比對
                events: bench.observer.events.map(e => ({
                    type: e.type, at: e.at, channelId: e.channelId, topicId: e.topicId ?? undefined,
                    decision: e.decision ?? undefined, author: e.author ?? undefined,
                    entries: e.entries?.map(x => ({ author: x.author, endpoint: x.endpoint, replyToId: x.replyToId }))
                }))
            });
        } finally { await bench.close(); }
    }
    const [first, second] = runs;
    assert.equal(first.snap.now, T0 + 16 * 60_000, '模擬時間只由 advance 推進');
    assert.equal(first.snap.channels.general.digest, second.snap.channels.general.digest, '話題結構的摘要相同');
    assert.deepEqual(first.snap.tally, second.snap.tally);
    assert.deepEqual(first.snap.counters, second.snap.counters);
    assert.deepEqual(first.snap.agent, second.snap.agent);
    assert.deepEqual(first.model, second.model);
    assert.deepEqual(first.events, second.events);
    assert.equal(first.snap.agent.done, 1, '助手回答了一次');
    assert.equal(first.snap.channels.general.topics.filter(t => t.archived).length >= 1, true, '推進時間之後有話題歸檔');
});

test('結構摘要的正規化:助手的 entry id 換成佔位名,其餘原樣保留', () => {
    const structure = { topics: [{ topicId: 't1', depth: 0, msgIds: ['a1', 'agent-k3x9f1-1', 'q1', 'agent-zz9999-1'] }] };
    assert.deepEqual(normalizeStructure(structure), {
        topics: [{ topicId: 't1', depth: 0, msgIds: ['a1', 'agent@1', 'q1', 'agent@2'] }]
    });
    assert.deepEqual(structure.topics[0].msgIds, ['a1', 'agent-k3x9f1-1', 'q1', 'agent-zz9999-1'], '輸入不被修改');
});

test('額度視窗跟著模擬時間走:用完就停,推進一小時之後恢復', async () => {
    const bench = await createBench({ agentConfig: { AGENT_MAX_CALLS_PER_HOUR: '2' } });
    try {
        await bench.say('@agent 第一題', { id: 'q1' });
        await bench.say('@agent 第二題', { id: 'q2' });
        await bench.say('@agent 第三題', { id: 'q3' });
        await bench.say('@agent 第四題', { id: 'q4' });
        assert.equal(bench.model.calls().length, 2, '額度用完後模型零呼叫');
        assert.equal(repliesOf(bench).length, 2);
        const notices = bench.platform.sent.filter(s => s.topicId === null).map(s => s.entry.content);
        assert.deepEqual(notices, ['模型呼叫額度已用完,稍後再試。'], '通知走直接回覆,同類一分鐘內只一次');

        await bench.advance('61m');
        await bench.say('@agent 新的一小時', { id: 'q5' });
        assert.equal(bench.model.calls().length, 3, '時間窗過了,額度恢復');
        assert.equal(repliesOf(bench).length, 3);
    } finally { await bench.close(); }
});

test('時間推進會等進行中的工作:回覆在推進之前寫下,時間戳是推進前的時刻', async () => {
    const bench = await createBench();
    try {
        bench.model.queue({ hold: 120, text: '慢慢想完的答案' });
        await Promise.all([bench.say('@agent 慢慢想', { id: 'q1' }), bench.advance('1h')]);
        assert.equal(bench.clock.now(), T0 + 3_600_000);
        const reply = repliesOf(bench)[0];
        assert.equal(reply.content, '慢慢想完的答案');
        assert.equal(reply.timestamp, T0, '回覆在時間推進之前寫下');
        assert.deepEqual(bench.model.calls().map(call => call.at), [T0]);
        await assert.rejects(bench.advance('很久'), /看不懂的時間長度/);
        await assert.rejects(bench.advance(-5), /看不懂的時間長度/);
        assert.equal(bench.clock.now(), T0 + 3_600_000, '看不懂的時間長度不動時鐘');
    } finally { await bench.close(); }
});

test('觀測:判定與寫入依序進到事件環,拆分有事件,主控台與內核的輸出收得到', async () => {
    const bench = await createBench({ agent: false });
    try {
        assert.equal(bench.agentHook(), null, '助手停用時沒有測試掛鉤');
        await bench.say('薄荷陽台陽光', { who: 'alice', channel: 'garden', id: 's1' });
        await bench.say('薄荷澆水土壤', { who: 'alice', channel: 'garden', id: 's2' });
        await bench.say('陽台陽光肥料', { who: 'alice', channel: 'garden', id: 's3' });
        await bench.say('衛星空間望遠鏡', { who: 'bob', channel: 'garden', id: 's4', replyToId: 's1' });
        await bench.say('衛星軌道星系', { who: 'bob', channel: 'garden', id: 's5', replyToId: 's1' });
        await bench.say('望遠鏡星系軌道', { who: 'bob', channel: 'garden', id: 's6', replyToId: 's1' });

        const decisions = bench.observer.of('decision');
        assert.deepEqual(decisions.map(e => e.decision), ['new', 'join', 'join', 'reply', 'reply', 'reply'],
            '回覆鏈是最強的信號:三則回覆都先落在被回覆的話題');
        assert.deepEqual(decisions[1].scores, [{ topicId: 't1', coverage: 0.2 }], '覆蓋率是判定當下的快照');
        const splits = bench.observer.of('split');
        assert.equal(splits.length, 1, '新詞群自成一個子話題(拆分發生在歸檔之後)');
        assert.equal(splits[0].channelId, 'garden');
        assert.equal(splits[0].parent, 't1');
        assert.deepEqual(splits[0].movedMsgIds, ['s4', 's5', 's6'], '屬於新詞群的三則遷到子話題(預設一次拆分至少遷走 3 則:兩則時不拆,第三則進來才拆)');
        assert.deepEqual(bench.observer.tally('garden'), { new: 1, join: 2, reply: 3 });
        assert.equal(bench.observer.of('append').length, 6, '每一則訊息各有一筆寫入事件');
        assert.equal(bench.observer.events.every((e, i, all) => i === 0 || e.seq > all[i - 1].seq), true, '事件依序編號');

        assert.ok(bench.observer.logs.some(l => l.line.includes('話題拆分')), '核心的日誌收得到');
        assert.ok(bench.observer.logs.some(l => l.level === 'info' && l.source === 'kernel' && l.line.includes('已載入 agent')), '內核日誌帶著等級與來源');
        assert.ok(bench.observer.logs.some(l => l.level === 'debug' && l.source === 'kernel' && l.line.includes('收到訊息')), '逐則追蹤(debug)也收得到');
        const snap = await bench.snapshot();
        assert.deepEqual(snap.plugins, ['agent', 'commands', 'transport']);
        assert.equal(snap.agent, null);
        assert.equal(snap.counters.hub.circuitBroken, 0);
        assert.equal(snap.channels.garden.topics.find(t => t.topicId === 't2').depth, 1);
    } finally { await bench.close(); }
});

test('關閉:Date.now、主控台、模擬模型都還原,暫存目錄刪除,助手不留測試掛鉤', async () => {
    const realNow = Date.now;
    const realLog = console.log;
    const bench = await createBench({ sink: () => {} });
    try {
        bench.model.set('down');
        assert.notEqual(Date.now, realNow);
        assert.notEqual(console.log, realLog);
        await bench.say('@agent 你好', { id: 'q1' });
        assert.ok(globalThis.__up70AgentPlugin, '助手啟用時留有測試掛鉤');
        assert.equal(bench.agentHook().stats.failures, 1);
        assert.deepEqual(bench.model.calls().map(call => call.behavior), ['down']);
    } finally { await bench.close(); }
    assert.equal(Date.now, realNow);
    assert.equal(console.log, realLog);
    assert.equal(model.behavior(), 'normal');
    assert.deepEqual(model.calls(), []);
    assert.equal(globalThis.__up70AgentPlugin, undefined);
    assert.equal(fs.existsSync(bench.dir), false);
});

test('啟動失敗:接管的一切照樣還原,暫存目錄不留下', async () => {
    const realNow = Date.now;
    const realLog = console.log;
    const before = fs.readdirSync(TEST_DATA_DIR).sort().join('|');
    await assert.rejects(createBench({
        tempRoot: TEST_DATA_DIR,
        adapter: { getHistoryProvider() { throw new Error('接入層壞了'); } }
    }), /接入層壞了/);
    assert.equal(Date.now, realNow);
    assert.equal(console.log, realLog);
    assert.equal(fs.readdirSync(TEST_DATA_DIR).sort().join('|'), before, '啟動失敗的暫存目錄已刪除');
});

test('模擬模型的行為:不認得的名稱拒絕;指定的回覆先進先用,用完回到行為', async () => {
    const bench = await createBench();
    try {
        assert.throws(() => bench.model.set('sleepy'), /須為 normal/);
        bench.model.set('tools');
        await bench.say('@agent 先看看之前說了什麼', { id: 'q1' });
        const reply = repliesOf(bench)[0];
        assert.match(reply.content, /^我回顧了話題裡較早的 \d+ 則/);
        assert.equal(reply.meta.agent.steps, 2, '先要求工具、看過觀察再作答');
        assert.deepEqual(reply.meta.agent.tools, ['recall']);
        assert.deepEqual(bench.model.calls().map(call => call.behavior), ['tools', 'tools']);

        bench.model.queue({ text: '指定的答案' });
        await bench.say('@agent 這一次照劇本回答', { id: 'q2' });
        assert.equal(repliesOf(bench).at(-1).content, '指定的答案');
        await bench.say('@agent 回到行為', { id: 'q3' });
        assert.equal(repliesOf(bench).at(-1).meta.agent.steps, 2, '指定回覆用完,回到 tools 行為');
    } finally { await bench.close(); }
});

test('重放(rerun):與線上同一條路 —— 分段的回覆跟著第一段、閘門認領的不重演、平台沒看到的列為只在即時', async () => {
    const bench = await createBench({ agentConfig: { AGENT_MAX_CHUNK_CHARS: '80' } });
    try {
        assert.deepEqual(ROUTING_PARAMS, SETTINGS.filter(s => s.group === 'routing').map(s => s.option), '滑桿上的參數就是設定表「分群」組的全體');
        await bench.say('薄荷陽台陽光', { who: 'alice', id: 'a1' });
        await bench.say('薄荷澆水土壤', { who: 'alice', id: 'a2' });
        await bench.say('無人機圖傳訊號斷線', { who: 'bob', id: 'b1' });
        await bench.activity({ who: 'alice', channel: 'general', activity: 'join', target: 'a1' });
        bench.model.queue({ text: '第一段的重點是薄荷與陽光。'.repeat(5) + '\n\n' + '第二段的重點是澆水與土壤。'.repeat(5) });
        await bench.say('@agent 請給我一個很長的答案', { who: 'owner', id: 'q1' });
        assert.deepEqual(repliesOf(bench).map(e => [e.replyToId, e.content.startsWith('第一段')]), [['q1', true], [null, false]],
            '長回覆分兩段寫回:只有第一段帶回覆對象');

        const same = { identical: true, topicsA: 3, topicsB: 3, moved: 0, onlyA: 0, onlyB: 0, samePartition: true };
        const counts = { messages: 4, activities: 1, replies: 2, unplaced: 0, skipped: 0 };
        // 路由參數的預設值:設定表「分群」組的全體(順序同設定表)
        const defaultParams = Object.fromEntries(SETTINGS.filter(s => s.group === 'routing').map(s => [s.option, s.def]));
        let result = await rerun(bench);
        assert.deepEqual(result.compare, { general: same }, '參數沒動:訊息、活動與兩段回覆的落點都與線上相同');
        assert.deepEqual(result.counts, counts);
        assert.deepEqual(result.params, defaultParams);
        assert.equal(result.upTo, bench.platform.order, '時間線的位置記到最後一則');
        assert.equal(result.moveSeq, null, '還沒有手動搬移過');

        // 被閘門認領的指令不歸檔:平台的歷史裡有它,線上的話題裡沒有 —— 重演時略過;直接回覆不在時間線上
        await bench.say('!ping', { who: 'owner', id: 'p1' });
        await bench.say(';purge 3', { who: 'owner', id: 'c1' });
        assert.equal(bench.platform.sent.filter(s => s.topicId === null).length, 2, '指令的回覆是直接回覆,不屬於任何話題');
        result = await rerun(bench);
        assert.deepEqual(result.counts, { ...counts, skipped: 2 });
        assert.deepEqual(result.compare, { general: same });

        // 平台端點在別種接入層下也可能收到人類訊息的回聲(沒有作者標記):它已在 history 裡,不再進時間線
        bench.platform.sent.push({ entry: { id: 'a1', authorId: 'alice', content: '薄荷陽台陽光', timestamp: Date.now() },
            channelId: 'general', topicId: 't1', at: Date.now(), order: ++bench.platform.order });
        result = await rerun(bench);
        assert.deepEqual(result.counts, { ...counts, skipped: 2 });
        assert.equal(result.upTo, bench.platform.order, '時間線的位置記到最後一則');

        // 別的來源寫進話題的內容:不帶平台的 origin,平台沒看到,不在時間線上;
        // 帶了平台的 origin、卻認不出回覆對象的,計入 unplaced。兩者線上都有,比較時都列為「只在即時」(A = 即時)。
        // 插件發的活動(target 是觸發它的那一則)照活動的落點規則重演,落在同一個話題
        const writer = (id, extra, fields = {}) => new (class extends Endpoint {
            constructor() { super(id, 'test'); }
            async deliver(channelId, topicId, entries) {
                for (const entry of entries) {
                    if (entry.authorEndpoint !== undefined) continue;          // 只回應人類訊息
                    bench.kernel.demuxer.append(channelId, topicId, {
                        id: `${id}-1`, authorId: id, content: '端點寫進話題的', timestamp: Date.now(), authorEndpoint: id, ...extra, ...fields
                    });
                }
            }
        })();
        bench.kernel.hub.register(writer('ghost:x', {}));
        bench.kernel.hub.register(writer('early:x', { origin: { platform: PLATFORM, channelId: 'general' }, replyToId: 'later-1' }));
        bench.kernel.hub.register(writer('plug:x', { origin: { platform: PLATFORM, channelId: 'general' } },
            { kind: 'activity', activity: 'purge', target: 'd1', meta: { count: 3 } }));
        await bench.say('晚餐吃什麼', { who: 'dave', id: 'd1' });
        await bench.kernel.hub.unregister('ghost:x');
        await bench.kernel.hub.unregister('early:x');
        await bench.kernel.hub.unregister('plug:x');
        result = await rerun(bench);
        assert.deepEqual(result.counts, { ...counts, messages: 5, activities: 2, unplaced: 1, skipped: 2 });
        assert.deepEqual(result.compare, { general: { ...same, identical: false, topicsA: 4, topicsB: 4, onlyA: 2, samePartition: false } });

        bench.kernel.demuxer.configure({ spawnThreshold: 0.4 });
        result = await rerun(bench);
        assert.deepEqual(result.params, { ...defaultParams, spawnThreshold: 0.4 },
            '重放用的是分群器目前的有效參數');
    } finally { await bench.close(); }
});
