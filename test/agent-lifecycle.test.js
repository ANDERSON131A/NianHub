// agent-lifecycle.test.js — T12 關機中的任務 · T12b 關機預告 · T13 日誌隱私 · T16 熱重載 · 中斷復原(任務日誌)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import { startAgent, captureConsole, waitFor, tmpDir } from './_agent-harness.mjs';

function records(file) {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('T12 關機中的任務:關機等任務在 deliver 裡寫完,回覆進得了容器檔', async () => {
    const h = await startAgent({}, { fileStore: true });
    try {
        h.say('@agent #delay 250 關機前的回答', { id: 'm1' });
        const started = Date.now();
        await h.kernel.stop('test');
        const elapsed = Date.now() - started;
        assert.ok(elapsed >= 200, `關機等到了任務(實測 ${elapsed} 毫秒)`);
        assert.ok(elapsed < 2000, `也沒有等到逾時(實測 ${elapsed} 毫秒)`);
        const { topics } = await ContextBoxFile.loadTopics('general', { dataDir: h.dir });
        const contents = topics.flatMap(t => t.msgs).map(m => String(m.content));
        assert.ok(contents.includes('關機前的回答'), '回覆在容器檔裡');
        const reply = topics.flatMap(t => t.msgs).find(m => String(m.content) === '關機前的回答');
        assert.equal(reply.authorEndpoint, 'agent:main', '落盤的回覆帶作者標記');
        assert.equal(reply.authorId, 'agent');
        // 停止之後:不再接受任務
        h.say('@agent #echo 關機之後', { id: 'm2' });
        await h.settle();
        assert.equal(h.hook.stats.tasks, 1);
    } finally { await h.close(); }
});

test('T12b 關機預告(K-a):長的任務在寬限結束時安靜地中止 —— 關機不必等任務的期限;不寫回、不通知、不算中斷', async () => {
    const stateDir = path.join(tmpDir('t12b'), 'state');
    const h = await startAgent({ AGENT_DEADLINE_MS: '5000', AGENT_STATE_DIR: stateDir }, { fileStore: true });
    try {
        h.say('@agent #echo 關機前的回答', { id: 'm0' });
        await h.untilReplies(1);
        h.say('@agent #delay 20000 來不及的回答', { id: 'm1' });
        await waitFor(() => h.hook.state.current, 8000, 5);

        const started = Date.now();
        await h.kernel.stop('test');
        const elapsed = Date.now() - started;
        assert.ok(elapsed >= 400, `寬限期間沒有提前掐掉任務(實測 ${elapsed} 毫秒)`);
        assert.ok(elapsed < 2000, `關機沒有等任務的期限(實測 ${elapsed} 毫秒;期限 5000 毫秒、寬限 500 毫秒)`);
        const { topics } = await ContextBoxFile.loadTopics('general', { dataDir: h.dir });
        const contents = topics.flatMap(t => t.msgs).map(m => String(m.content));
        assert.ok(contents.includes('關機前的回答'), '關機前寫完的回覆在容器檔裡');
        assert.equal(contents.includes('來不及的回答'), false, '寬限結束時在途的任務不寫回');
        assert.equal(h.hook.stats.timeouts, 0, '收手不是逾時');
        assert.equal(h.hook.stats.failures, 0);
        assert.equal(h.direct().length, 0, '收手不留通知');
        // 任務日誌:兩個任務都有結束紀錄,第二個是 aborted —— 下一次啟動不會把它算成中斷
        const ends = records(path.join(stateDir, 'journal.jsonl')).filter(r => r.t === 'end');
        assert.deepEqual(ends.map(r => r.ok), [true, false]);
        assert.equal(ends[1].reason, 'aborted');
        // 停止之後:不再接受任務
        h.say('@agent #echo 關機之後', { id: 'm2' });
        await h.settle();
        assert.equal(h.hook.stats.tasks, 2);
    } finally { await h.close(); }
});

test('T13 日誌隱私:主控台、內核日誌、任務日誌裡都找不到訊息內容', async () => {
    const stateDir = path.join(tmpDir('priv'), 'state');
    const capture = captureConsole();
    let h = null;
    try {
        // 期限要讓「會完成」的第一個任務在整套測試同時跑、機器負載高時也來得及(300 毫秒曾讓它被計成逾時,
        // 第一則回覆因此等不到);第二個任務的延遲遠大於期限,註定逾時
        h = await startAgent({ AGENT_STATE_DIR: stateDir, AGENT_DEADLINE_MS: '3000' });
        h.say('@agent #delay 50 日誌哨兵XYZ123', { id: 'm1' });
        await h.untilReplies(1);
        h.say('@agent #delay 50000 逾時哨兵ABC', { id: 'm2' });
        await waitFor(() => h.hook.stats.timeouts === 1, 10000);
        h.say('@agent status', { id: 'c1' });
        h.say('@agent #echo 拒絕哨兵DEF', { who: 'stranger' });
        await h.settle();
        await h.close();                                   // 收尾期間的輸出也要算進來
        const logs = h.logs;
        const journal = fs.readFileSync(path.join(stateDir, 'journal.jsonl'), 'utf8');
        const everything = [...capture.lines, ...logs, journal].join('\n');
        for (const sentinel of ['日誌哨兵XYZ123', '逾時哨兵ABC', '拒絕哨兵DEF', '#delay', '#echo']) {
            assert.equal(everything.includes(sentinel), false, `輸出裡出現了:${sentinel}`);
        }
        // 該留的線索還是在:錯誤類別與次數
        assert.ok(logs.some(line => line.includes('任務結束:timeout')), '內核日誌記了類別');
        assert.ok(journal.includes('"reason":"timeout"'), '任務日誌記了類別');
        assert.ok(!journal.includes('owner'), '任務日誌連作者 id 都不記');
    } finally {
        capture.stop();
        if (h) await h.close();
    }
});

test('T16 熱重載:舊實例收手、端點與閘門重新註冊、在途任務不寫回、新實例照常', async () => {
    const h = await startAgent();
    try {
        h.say('@agent #echo 第一', { id: 'm1' });
        await h.untilReplies(1);
        const old = h.hook;

        h.say('@agent #delay 600 舊實例的回答', { id: 'm2' });
        await waitFor(() => old.state.current);
        const reloaded = await h.kernel.services.get('plugins').reload();
        const entry = reloaded.find(p => p.id === 'agent');
        assert.deepEqual(entry.endpoints, ['agent:main']);
        assert.deepEqual(entry.gates, ['agent:control']);
        assert.equal(old.state.stopped, true, '舊實例已經收手');
        assert.notEqual(globalThis.__up70AgentPlugin, old, '測試掛鉤換成新實例');

        await h.settle(900);
        assert.equal(h.replies().length, 1, '舊實例的在途任務沒有寫回');
        h.say('@agent #echo 新實例', { id: 'm3' });
        assert.equal((await h.untilReplies(2))[1].content, '新實例');
        assert.equal(h.kernel.hub.endpoints.has('agent:main'), true);
        assert.equal(h.kernel.gates.gates.has('agent:control'), true);
    } finally { await h.close(); }
});

test('中斷復原:上一回留下「開始」卻沒有「結束」的任務,開檔時補上中斷紀錄並計數一次', async () => {
    const dir = tmpDir('journal');
    const file = path.join(dir, 'journal.jsonl');
    fs.writeFileSync(file, [
        JSON.stringify({ t: 'start', id: 'a', at: 2, topic: 't1' }),
        JSON.stringify({ t: 'start', id: 'b', at: 3, topic: 't1' }),
        JSON.stringify({ t: 'end', id: 'b', at: 4, ok: true }),
        '{壞掉的一行'
    ].join('\n') + '\n');

    const first = await startAgent({ AGENT_STATE_DIR: dir });
    try {
        assert.equal(first.hook.stats.interrupted, 1);
        assert.ok(first.logs.some(line => line.includes('上一回有 1 個任務未結束')));
        assert.deepEqual(records(file).filter(r => r.t === 'interrupted').map(r => r.id), ['a']);
        first.say('@agent status', { id: 'c1' });
        await first.settle();
        assert.match(first.direct()[0].content, /中斷 1/);
    } finally { await first.close(); }

    const second = await startAgent({ AGENT_STATE_DIR: dir });
    try { assert.equal(second.hook.stats.interrupted, 0, '同一筆中斷只計一次'); } finally { await second.close(); }
});

test('任務日誌:只記 id、狀態、次數與時間;超過大小就只留尾部', async () => {
    const dir = tmpDir('compact');
    const file = path.join(dir, 'journal.jsonl');
    const filler = Array.from({ length: 6000 }, (_, i) => JSON.stringify({ t: 'end', id: `old-${i}`, at: i, ok: true, steps: 1, ms: 5 }));
    fs.writeFileSync(file, `${filler.join('\n')}\n`);
    assert.ok(fs.statSync(file).size > 262144, '起始檔案超過門檻');
    const h = await startAgent({ AGENT_STATE_DIR: dir });
    try {
        h.say('@agent #tool recall {"limit":1}', { id: 'm1' });
        await h.untilReplies(1);
        await h.settle();
        const lines = records(file);
        assert.ok(lines.length <= 402, `只留尾部(實測 ${lines.length} 行)`);
        const startRec = lines.find(r => r.t === 'start');
        assert.ok(startRec, '這一輪的任務有留下開始紀錄');
        const mine = lines.filter(r => r.id === startRec.id);
        assert.deepEqual(mine.map(r => r.t), ['start', 'end']);
        assert.deepEqual(Object.keys(mine[0]).sort(), ['at', 'id', 't', 'topic']);
        assert.deepEqual(Object.keys(mine[1]).sort(), ['at', 'id', 'ms', 'ok', 'steps', 't']);
        assert.equal(mine[1].ok, true);
        assert.equal(mine[1].steps, 2);
        assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.tmp')), false, '壓縮用的暫存檔已改名');
    } finally { await h.close(); }
});

test('任務日誌寫不進去:說一次,Agent 照常運作', async () => {
    const dir = tmpDir('nojournal');
    const blocker = path.join(dir, '不是目錄');
    fs.writeFileSync(blocker, 'x');
    const h = await startAgent({ AGENT_STATE_DIR: path.join(blocker, 'state') });
    try {
        assert.ok(h.logs.some(line => line.includes('任務日誌無法使用')));
        h.say('@agent #echo 照常', { id: 'm1' });
        assert.equal((await h.untilReplies(1))[0].content, '照常');
        assert.equal(h.hook.stats.interrupted, 0);
    } finally { await h.close(); }
});
