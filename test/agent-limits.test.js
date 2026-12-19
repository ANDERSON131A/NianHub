// agent-limits.test.js — T8 逾時 · T9 預算 · T10 工具迴圈有界 · T11 參數驗證
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { startAgent, waitFor, tmpDir } from './_agent-harness.mjs';

const NOTICE_TIMEOUT = '⏱ 這一題沒能在期限內答完。';
const NOTICE_BUDGET = '模型呼叫額度已用完,稍後再試。';
const NOTICE_BUSY = '這個話題剛才的任務有點多,稍後再試。';
const NOTICE_STEPS = '工具步數用完,這一題沒答完。';

function tmpState(label) {
    return path.join(tmpDir(label), 'journal.jsonl');
}

function journalRecords(file) {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('T8 逾時:期限一到就結束,不寫回、通知一次、不留懸空的計時器', async () => {
    const file = tmpState('timeout');
    const h = await startAgent({ AGENT_DEADLINE_MS: '300', AGENT_STATE_DIR: path.dirname(file) });
    try {
        const started = Date.now();
        h.say('@agent #delay 5000 慢慢想', { id: 'm1' });
        await waitFor(() => h.direct().length > 0, 5000);
        const elapsed = Date.now() - started;
        assert.equal(h.direct()[0].content, NOTICE_TIMEOUT, '逾時通知走直接回覆');
        assert.equal(h.direct()[0].replyToId, 'm1');
        assert.ok(elapsed >= 280 && elapsed < 2500, `在期限附近結束(實測 ${elapsed} 毫秒)`);
        assert.deepEqual(h.replies(), [], '話題裡沒有半個答案');
        assert.equal(h.hook.stats.timeouts, 1);
        assert.equal(h.hook.stats.done, 0);
        assert.equal(h.hook.state.current, null);
        const last = journalRecords(file).at(-1);
        assert.deepEqual([last.t, last.ok, last.reason], ['end', false, 'timeout']);

        // 逾時之後恢復正常;同類通知一分鐘內不重複
        h.say('@agent #delay 5000 再一次', { id: 'm2' });
        await waitFor(() => h.hook.stats.timeouts === 2, 5000);
        await h.settle();
        assert.equal(h.direct().length, 1, '同一頻道、同一類失敗:一分鐘內只通知一次');
        h.say('@agent #echo 恢復', { id: 'm3' });
        assert.equal((await h.untilReplies())[0].content, '恢復');
    } finally {
        const t0 = Date.now();
        await h.close();
        assert.ok(Date.now() - t0 < 1500, '收尾沒有被懸空的等待拖住');
    }
});

test('T8 逾時之後不留懸空的等待:介面卡還在等的那段延遲,任務結束時就被中止', async () => {
    const timeouts = () => process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    const h = await startAgent({ AGENT_DEADLINE_MS: '300' });
    try {
        await pause(450);                         // 讓核心的防抖計時器走完,取得安靜時的基準
        const baseline = timeouts();
        h.say('@agent #delay 5000 慢慢想', { id: 'm1' });
        await waitFor(() => h.hook.stats.timeouts === 1);
        await pause(450);                         // 通知與防抖都走完;沒被中止的 5 秒等待這時候還數得到
        assert.equal(timeouts(), baseline, '任務結束後,作用中的計時器數回到基準');
        assert.equal(h.hook.state.current, null);
    } finally { await h.close(); }
});

test('T9 每小時呼叫額度:用完就停,模型不再被呼叫', async () => {
    const h = await startAgent({ AGENT_MAX_CALLS_PER_HOUR: '2', AGENT_MAX_TASKS_PER_TOPIC: '50' });
    try {
        // 一個任務用掉兩次呼叫(要求工具、看過觀察後作答)
        h.say('@agent #tool recall {"limit":2}', { id: 'm1' });
        const replies = await h.untilReplies();
        assert.equal(replies[0].content, '完成。');
        assert.equal(replies[0].meta.agent.steps, 2);
        assert.deepEqual(replies[0].meta.agent.tools, ['recall']);
        assert.equal(h.hook.requests.length, 2);

        h.say('@agent #echo 額度外的', { id: 'm2' });
        await waitFor(() => h.direct().length > 0);
        assert.equal(h.direct()[0].content, NOTICE_BUDGET);
        assert.equal(h.hook.requests.length, 2, '額度用完後模型零呼叫');
        assert.equal(h.hook.stats.failures, 1);
        assert.deepEqual(h.replies().length, 1);
    } finally { await h.close(); }
});

test('T9 單一話題的任務數:同一話題短時間內的任務有上限,別的話題照常', async () => {
    const h = await startAgent({ AGENT_MAX_TASKS_PER_TOPIC: '2' });
    try {
        h.say('@agent #echo 一', { id: 'm1' });
        await h.untilReplies(1);
        h.say('@agent #echo 二', { id: 'm2' });
        await h.untilReplies(2);
        h.say('@agent #echo 三', { id: 'm3' });
        await waitFor(() => h.direct().length > 0);
        assert.equal(h.direct()[0].content, NOTICE_BUSY);
        assert.equal(h.hook.requests.length, 2, '被擋下的任務不呼叫模型');
        // 換一個頻道:額度各自計算
        h.say('@agent #echo 別的頻道', { id: 'n1', channel: 'other' });
        const other = await waitFor(() => (h.replies('other').length >= 1 ? h.replies('other') : null));
        assert.equal(other[0].content, '別的頻道');
    } finally { await h.close(); }
});

test('T10 同一個工具呼叫重複:第二次就停,不無限循環', async () => {
    const h = await startAgent();
    try {
        h.say('@agent #loop recall {"limit":3}', { id: 'm1' });
        await waitFor(() => h.direct().length > 0);
        assert.equal(h.direct()[0].content, NOTICE_STEPS);
        assert.equal(h.hook.requests.length, 2, '第二步發現重複,不再往下');
        assert.equal(h.hook.stats.failures, 1);
        assert.deepEqual(h.replies(), []);
    } finally { await h.close(); }
});

test('T10 步數上限:用完步數就停', async () => {
    const h = await startAgent({ AGENT_MAX_STEPS: '1' });
    try {
        h.say('@agent #tool recall {"limit":2}', { id: 'm1' });
        await waitFor(() => h.direct().length > 0);
        assert.equal(h.direct()[0].content, NOTICE_STEPS);
        assert.equal(h.hook.requests.length, 1);
        assert.deepEqual(h.replies(), []);
    } finally { await h.close(); }
});

test('T11 參數驗證:不合格的參數不執行工具,觀察回報原因,模型有機會改正', async () => {
    const h = await startAgent();
    try {
        h.say('@agent #tool recall {"limit":"三"}', { id: 'm1' });
        const replies = await h.untilReplies();
        assert.equal(replies[0].content, '完成。');
        const observation = h.hook.requests[1].messages.at(-1);
        assert.equal(observation.role, 'tool');
        assert.equal(observation.content, '參數不合格:limit 須為整數', '工具沒有執行,原因回給模型');

        h.say('@agent #tool recall {"limit":2,"x":1}', { id: 'm2' });
        await h.untilReplies(2);
        assert.equal(h.hook.requests.at(-1).messages.at(-1).content, '參數不合格:未宣告的參數 x');

        h.say('@agent #tool teleport {}', { id: 'm3' });
        await h.untilReplies(3);
        assert.equal(h.hook.requests.at(-1).messages.at(-1).content, '未知工具。');
        assert.equal(h.hook.requests.at(-1).tools.includes('teleport'), false, '工具清單裡沒有它');
    } finally { await h.close(); }
});

test('T11 合格的工具呼叫:讀取類工具執行、結果有上限、統計留在 meta', async () => {
    const h = await startAgent();
    try {
        h.say('這是較早的一句話', { id: 'h1' });
        await h.settle();
        // 以回覆鏈指向那句話:同一個話題,回顧才看得到它
        h.say('@agent #tool recall {"limit":2}', { id: 'm1', replyToId: 'h1' });
        const replies = await h.untilReplies();
        assert.equal(replies[0].content, '完成。');
        const observation = h.hook.requests[1].messages.at(-1);
        assert.match(observation.content, /^owner: /m);
        assert.ok(observation.content.includes('這是較早的一句話'), '回顧看得到話題裡較早的內容');
        assert.ok(observation.content.length <= 2000, '觀察有長度上限');
        assert.deepEqual(replies[0].meta.agent.tools, ['recall']);

        h.say('@agent #tool list_topics {}', { id: 'm2' });
        const second = await h.untilReplies(2);
        assert.equal(second[1].content, '完成。');
        assert.match(h.hook.requests.at(-1).messages.at(-1).content, /t\d+\(\d+ 則/, 'list_topics 的觀察是話題摘要');
    } finally { await h.close(); }
});
