// strategy-timeout.test.js — 三個期限的預設:非同步分群策略的決定有期限(strategyTimeoutMs,預設 5000;
// 逾時退回內建規則、遲來的決定略過)、派發的期限預設開啟(deliverTimeoutMs,預設 30000)、
// 關機的期限在 lifecycle-guard.test.js。status().guards.strategyTimeouts 看得到逾時的次數
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createKernel } from '../src/core/Kernel.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { createLogger } from '../src/core/Logger.js';
import { DEFAULTS } from '../src/core/settings.js';
import { fakeStdMsg, waitFor } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

const T0 = 1_700_000_000_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const msg = (id, content) => ({ id, authorId: 'alice', content, timestamp: T0 + Number(String(id).replace(/\D/g, '')) * 1000, replyToId: null });
// 以自訂的 decide 建一個解複用器(策略物件:其餘成員給最簡單的實作)
const make = (decide, extra = {}) => new TopicDemuxer({
    botId: 'ancraftbot', store: new MemoryTopicStore(), strategyTimeoutMs: 40,
    strategy: { params: {}, coverage: () => 0, decide, planSplit: () => [] },
    ...extra
});

test('預設值:strategyTimeoutMs = 5000、deliverTimeoutMs = 30000(三個期限的預設都開)', async () => {
    assert.equal(DEFAULTS.strategyTimeoutMs, 5000);
    assert.equal(DEFAULTS.deliverTimeoutMs, 30000);
    assert.equal(new TopicDemuxer({ store: new MemoryTopicStore() }).settings().strategyTimeoutMs, 5000, '直接建構的解複用器用同一份預設');
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'st-defaults-'));
    try {
        const kernel = createKernel({ dataDir: dir, config: {}, pluginsDirs: [], store: new MemoryTopicStore(), logLevel: 'silent' });
        assert.equal(kernel.settings.deliverTimeoutMs, 30000);
        assert.equal(kernel.hub.deliverTimeoutMs, 30000, '端點匯流排拿到的是 30 秒,不是 0');
        assert.equal(kernel.settings.stopTimeoutMs, 8000);
        assert.equal(kernel.demuxer.settings().strategyTimeoutMs, 5000);
        assert.deepEqual(kernel.status().guards, { strategyTimeouts: 0, lastStop: null });
        await kernel.stop();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('非同步策略逾時 → 退回內建規則當下的決定;計數 +1;一行日誌(有時鐘與頻道 id、不含訊息內容)', async () => {
    const logs = [];
    const logger = createLogger({ level: 'warn', prefix: 't', stream: { write: line => logs.push(String(line).trim()) } });
    const d = make(() => new Promise(() => {}), { logger });
    const res = await d.route('room', msg('m1', '祕密內容-XYZ 想架一台伺服器?'));
    assert.equal(res.decision, 'new', '內建規則的第一則 = 開新話題');
    assert.equal(d.listTopics('room').length, 1);
    assert.equal(d.listTopics('room')[0].msgCount, 1);
    assert.equal(d.strategyTimeouts, 1);
    const warns = logs.filter(line => line.includes('分群策略逾時'));
    assert.equal(warns.length, 1, '只記一行');
    assert.ok(warns[0].includes('room'), '帶著頻道 id');
    assert.ok(warns[0].includes('40ms'), '帶著期限');
    assert.equal(warns[0].includes('祕密內容-XYZ'), false, '日誌不含訊息內容');
    assert.equal(logs.length, 1);
});

test('逾時之後遲來的決定略過(不套用、不重複落檔);遲來的拒絕不成為無人處理的拒絕', async () => {
    // 遲來的決定指向內建規則剛建立的話題(如果被套用,會多一則 entry)
    const d = make(() => new Promise(resolve => setTimeout(() => resolve({ kind: 'reply', topicId: d.listTopics('room')[0]?.topicId ?? 't1' }), 120)), { strategyTimeoutMs: 30 });
    const first = await d.route('room', msg('m1', '第一則:內建規則開新話題'));
    assert.equal(first.decision, 'new');
    assert.equal(d.strategyTimeouts, 1);
    await sleep(200);
    assert.equal(d.listTopics('room').length, 1);
    assert.equal(d.listTopics('room')[0].msgCount, 1, '遲來的決定沒有再落一則');

    // 遲來的拒絕:逾時已經讓這一則走完,後來的拒絕由核心吸收
    const late = make(() => new Promise((_, reject) => setTimeout(() => reject(new Error('策略遲來的失敗')), 80)), { strategyTimeoutMs: 30 });
    const second = await late.route('room', msg('m2', '第二種情況:策略後來才拒絕'));
    assert.equal(second.decision, 'new');
    assert.equal(late.strategyTimeouts, 1);
    await sleep(150);
    assert.equal(late.listTopics('room').length, 1);
});

test('strategyTimeoutMs = 0:不限時 —— 慢的策略照常套用,不計逾時', async () => {
    let calls = 0;
    const d = make(async () => { await sleep(60); calls++; return { kind: 'new' }; }, { strategyTimeoutMs: 0 });
    const began = Date.now();
    const res = await d.route('room', msg('m1', '慢但是會回的策略'));
    assert.equal(res.decision, 'new');
    assert.equal(calls, 1, '等到了策略自己的決定');
    assert.equal(d.strategyTimeouts, 0);
    assert.ok(Date.now() - began >= 45, '有等策略(不是逾時退回)');
});

test('內建策略是同步的:不受期限影響、不計逾時(設定什麼期限都一樣)', async () => {
    const builtin = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), strategyTimeoutMs: 1 });
    const res = await builtin.route('room', msg('m1', '內建策略的一則訊息'));
    assert.equal(res.decision, 'new');
    assert.equal(builtin.strategyTimeouts, 0);
});

test('configure({ strategyTimeoutMs }):執行期調整、設定表驗證;環境變數與 demuxerOptions 送達解複用器', async () => {
    const d = make(() => ({ kind: 'new' }), { strategyTimeoutMs: 500 });
    assert.equal(d.settings().strategyTimeoutMs, 500);
    assert.equal(d.configure({ strategyTimeoutMs: 120 }).strategyTimeoutMs, 120);
    assert.throws(() => d.configure({ strategyTimeoutMs: -1 }), error => error.code === 'ERR_UP70_SETTINGS' && error.problems[0].key === 'strategyTimeoutMs');
    assert.throws(() => d.configure({ strategyTimeoutMs: 1.5 }), error => error.code === 'ERR_UP70_SETTINGS');
    assert.equal(d.settings().strategyTimeoutMs, 120, '不合格的調整沒有套用');

    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'st-env-'));
    try {
        const fromEnv = createKernel({ dataDir: dir, config: { UP70_STRATEGY_TIMEOUT_MS: '250', UP70_DELIVER_TIMEOUT_MS: '900' }, pluginsDirs: [], store: new MemoryTopicStore(), logLevel: 'silent' });
        assert.equal(fromEnv.demuxer.settings().strategyTimeoutMs, 250);
        assert.equal(fromEnv.hub.deliverTimeoutMs, 900);
        await fromEnv.stop();
        const explicit = createKernel({ dataDir: dir, config: {}, demuxerOptions: { strategyTimeoutMs: 120 }, pluginsDirs: [], store: new MemoryTopicStore(), logLevel: 'silent' });
        assert.equal(explicit.demuxer.settings().strategyTimeoutMs, 120, '明確的選項優先');
        await explicit.stop();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('插件提供的非同步策略逾時:退回內建規則(訊息照樣歸檔),status().guards.strategyTimeouts 看得到', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'st-plugin-'));
    const plug = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'st-plugin-plug-'));
    fs.writeFileSync(path.join(plug, 'slow-strategy.mjs'), `
export default {
    id: 'slow-strategy', ancp: '1.0', capabilities: ['strategy'],
    setup(ctx) {
        ctx.provideStrategy({ params: {}, coverage: () => 0, decide: () => new Promise(() => {}), planSplit: () => [] });
    }
};
`);
    try {
        const kernel = createKernel({
            dataDir: dir, pluginsDirs: [plug], store: new MemoryTopicStore(), logLevel: 'silent',
            demuxerOptions: { strategyTimeoutMs: 50 }
        });
        await kernel.start();
        assert.equal(kernel.demuxer.strategySource, 'slow-strategy');
        assert.equal(kernel.status().guards.strategyTimeouts, 0);
        await kernel.gateway.forward(fakeStdMsg({ content: '策略卡住時的一則訊息', channel: 'room' }));
        await waitFor(() => kernel.demuxer.listTopics('room').length === 1, 3000);
        assert.equal(kernel.demuxer.listTopics('room')[0].msgCount, 1, '退回內建規則:訊息照樣歸檔');
        assert.equal(kernel.demuxer.strategyTimeouts, 1);
        assert.equal(kernel.status().guards.strategyTimeouts, 1, '狀態摘要看得到次數');
        await kernel.stop('done');
        assert.equal(kernel.status().phase, 'stopped');
        assert.equal(kernel.status().guards.lastStop.clean, true, '策略逾時不影響關機');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(plug, { recursive: true, force: true });
    }
});
