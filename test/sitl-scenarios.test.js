// sitl-scenarios.test.js — 情境、報表與基線、指令語言
// (模擬台的本體見 sitl.test.js;網頁儀表板見 sitl-web.test.js)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離(模擬台的暫存目錄都放在這裡:跑完這裡必須是空的)
import { after } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { runAll, BASELINES_DIR } from '../tools/sitl/run.mjs';
import { baselineOf, compareBaselines, renderReport, renderSummary } from '../tools/sitl/report.mjs';
import { parseCommand, runCommand, HELP } from '../tools/sitl/commands.mjs';
import { createBench } from '../tools/sitl/bench.mjs';
import { crowd, CROWDS } from '../tools/sitl/crowd.mjs';
import { T0 } from '../tools/sitl/clock.mjs';
import scenarios from '../tools/sitl/scenarios/index.mjs';
import { TEST_DATA_DIR } from './_env.js';

after(() => fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }));

const IDS = ['hub', 'mention', 'split', 'limits', 'discipline', 'time', 'tour', 'archive', 'branch', 'threads'];
const JS_COUNT = 7;                                     // 其餘是資料情境(驗證與 --data 見 sitl-data.test.js)
// 模擬台的暫存目錄一律放在 TEST_DATA_DIR 之下:別的測試檔同時在跑也不會互相干擾這裡的判斷
const run = options => runAll({ tempRoot: TEST_DATA_DIR, ...options });
const leftovers = () => fs.readdirSync(TEST_DATA_DIR).sort().join('|');
const newBench = () => createBench({ tempRoot: TEST_DATA_DIR });

test('十個情境(七個 JS、三個資料):每一項期望都成立,而且與基線相同', async () => {
    const results = await run();
    assert.deepEqual(results.map(result => result.scenario.id), IDS, '情境清冊');
    for (const result of results) {
        const id = result.scenario.id;
        assert.deepEqual(result.failures, [], `${id}:執行中出錯`);
        assert.equal(Boolean(result.scenario.data), IDS.indexOf(id) >= JS_COUNT, `${id}:資料情境的標示`);
        assert.ok(result.checks.length >= (result.scenario.data ? 3 : 9), `${id}:檢查的項數(${result.checks.length})`);
        assert.deepEqual(result.checks.filter(check => !check.ok), [], `${id}:有期望不符`);
        assert.equal(result.comparison.status, 'same', `${id}:與基線不同 —— ${result.comparison.differences.join(';')}`);
        assert.equal(result.ok, true, id);
        assert.ok(result.ms < 5000, `${id}:跑得快(實際 ${result.ms} 毫秒)`);
    }
    assert.equal(leftovers(), '', '跑完沒有留下模擬台的暫存目錄');
    for (const id of IDS) {
        const file = JSON.parse(fs.readFileSync(path.join(BASELINES_DIR, `${id}.json`), 'utf8'));
        assert.equal(file.scenario, id);
        assert.equal(Object.hasOwn(file.baseline, 'channels'), true);
        assert.equal(file.baseline.channels && Object.keys(file.baseline.channels).length > 0, true);
        assert.equal(JSON.stringify(file).includes('content'), false, '基線只有指紋,沒有內容');
    }
});

test('基線是行為的指紋:同一個情境跑兩次,基線完全相同', async () => {
    const ids = ['hub', 'limits', 'discipline', 'tour'];
    const first = await run({ ids });
    const second = await run({ ids });
    assert.deepEqual(first.map(result => result.baseline), second.map(result => result.baseline));
    assert.equal(first.every(result => result.ok), true);
});

test('基線不同就會被報出來:摘要差一個字元、計數差一、多或少一個頻道,都列出來', async () => {
    const [result] = await run({ ids: ['hub'] });
    const mutated = structuredClone(result.baseline);
    const digest = mutated.channels.general.digest;
    mutated.channels.general.digest = `${digest.slice(0, -1)}${digest.endsWith('0') ? '1' : '0'}`;
    mutated.counters.hub.circuitBroken++;
    mutated.agent = { tasks: 1 };
    const comparison = compareBaselines(mutated, result.baseline);
    assert.equal(comparison.identical, false);
    const text = comparison.differences.join('\n');
    assert.match(text, /頻道 general:話題結構不同/);
    assert.match(text, /counters 不同/);
    assert.match(text, /agent 不同/);

    assert.equal(compareBaselines(result.baseline, structuredClone(result.baseline)).identical, true, '沒改就相同');
    assert.equal(compareBaselines(result.baseline, null).missing, true, '沒有基線時如實說「尚未建立」');
    const extra = structuredClone(result.baseline);
    extra.channels.elsewhere = { digest: 'x', topics: 1 };
    assert.match(compareBaselines(extra, result.baseline).differences.join('\n'), /頻道 elsewhere:這一次有、基線沒有/);
    assert.match(compareBaselines(result.baseline, extra).differences.join('\n'), /頻道 elsewhere:基線有、這一次沒有/);
    assert.deepEqual(baselineOf(result.snap), result.baseline, '全貌 → 基線 是純函數');
});

test('報表:通過與未通過都讀得出結果與原因', async () => {
    const [hub] = await run({ ids: ['hub'] });
    const text = renderReport({ scenario: hub.scenario, result: hub });
    assert.match(text, /^◆ 信息機場\(hub\)—— /);
    assert.match(text, /✓ 30 則訊息全部完成判定/);
    assert.match(text, /頻道 general:\d+ 個話題/);
    assert.match(text, /基線:相同/);
    assert.match(text, /結果:通過\(13\/13 項檢查\)/);

    const failed = {
        ...hub,
        checks: [...hub.checks, { ok: false, note: '某一項期望', detail: '1 ≠ 2' }],
        failures: ['執行中出錯的那一個'],
        comparison: { status: 'differs', differences: ['頻道 general:話題結構不同'] }
    };
    const failedText = renderReport({ scenario: hub.scenario, result: failed });
    assert.match(failedText, /✗ 某一項期望:1 ≠ 2/);
    assert.match(failedText, /✗ 執行中出錯:執行中出錯的那一個/);
    assert.match(failedText, /基線:不同 —— 頻道 general:話題結構不同/);
    assert.match(failedText, /結果:未通過/);
    assert.match(renderSummary([hub, failed]), /情境 2 個:1 個通過,1 個未通過\(hub\)/);
});

test('人群:固定種子產生固定對話;主題交錯;每個主題的第一句是開場白', () => {
    const first = crowd('mix', 12);
    assert.deepEqual(first, crowd('mix', 12), '同一個種子 → 同一份人群');
    assert.notDeepEqual(first, crowd('mix', 12, { seed: 8 }), '換了種子 → 另一份人群');
    assert.equal(first.length, 12);
    assert.deepEqual(first.slice(0, 2).map(line => line.theme), ['garden', 'drone'], '主題交錯');
    assert.equal(first[0].content, '想在陽台種薄荷', '花園的開場白');
    assert.equal(first[1].content, '無人機圖傳訊號斷線', '無人機的開場白');
    assert.equal(first.every(line => line.channel === 'general'), true);
    assert.equal(crowd('mix', 6, { channel: 'tech' }).every(line => line.channel === 'tech'), true);
    for (const name of Object.keys(CROWDS)) {
        const lines = crowd(name, 9);
        assert.equal(lines.length, 9);
        assert.ok(lines.every(line => line.who && line.content && line.theme), name);
    }
    assert.throws(() => crowd('nobody'), /沒有這份人群/);
    assert.equal(JSON.stringify(first).includes('undefined'), false, '句型裡的佔位都填上了');
});

test('指令語言:解析與每一個指令;不是模擬台指令的回 null(交給接入層)', async () => {
    const bench = await newBench();
    try {
        assert.deepEqual(parseCommand('/as alice'), { name: 'as', args: ['alice'] });
        assert.deepEqual(parseCommand('  /model slow 250  '), { name: 'model', args: ['slow', '250'] });
        assert.deepEqual(parseCommand('/join #tech'), { name: 'join', args: ['#tech'] }, '解析不看指令表:是不是模擬台的指令,由執行的時候決定');
        assert.equal(parseCommand('/'), null);
        assert.equal(parseCommand('你好'), null);
        assert.equal(parseCommand(null), null);
        assert.equal(HELP.length, 15);

        let speaker = 'owner';
        const context = { get speaker() { return speaker; }, setSpeaker: who => { speaker = who; }, channel: 'general' };
        const run = async line => {
            const parsed = parseCommand(line);
            return parsed ? runCommand(bench, parsed, context) : null;
        };

        assert.match((await run('/help'))[0], /模擬台的指令/);
        assert.match((await run('/as alice'))[0], /之後以 alice 的身分發言$/);
        assert.equal(speaker, 'alice');
        assert.match((await run('/as owner'))[0], /助手的擁有者/);
        assert.match((await run('/as bad name!'))[0], /用法:\/as/);
        assert.equal(speaker, 'owner', '名字不合格:身分不變');

        assert.match((await run('/time'))[0], /現在的模擬時間:/);
        assert.match((await run('/time +30m'))[0], /時間推進 \+30m → /);
        assert.equal(bench.clock.now(), T0 + 1_800_000);
        assert.match((await run('/time 很久'))[0], /看不懂的時間長度/);

        assert.match((await run('/model sleepy'))[0], /行為須為 normal \/ slow/);
        assert.equal(bench.model.behavior, 'normal');
        assert.match((await run('/model slow 250'))[0], /模擬模型:slow —— 想很久,超過任務期限\(思考時間 250 毫秒;任務期限 800 毫秒\)/);
        assert.equal(bench.model.behavior, 'slow');
        assert.equal(bench.model.delay(), 250);
        assert.match((await run('/model slow -1'))[0], /思考時間/);

        assert.match((await run('/crowd nobody'))[0], /人群:garden \/ drone/);
        assert.match((await run('/crowd garden 0'))[0], /則數須是 1~200 的整數/);
        assert.match((await run('/crowd garden 4'))[0], /倒入 4 則對話:單一主題:陽台種薄荷/);
        assert.equal(bench.kernel.demuxer.listTopics('general').length >= 1, true);

        const trace = (await run('/trace')).join('\n');
        assert.match(trace, /alice:「想在陽台種薄荷」→ new t1/, '判定列出作者、內容與落點');
        assert.match(trace, /t1 [█]{2,}[░]* \d+%/, '詞彙歸併附上覆蓋率條');
        assert.equal((await run('/trace 1')).join('\n').includes('想在了'), false);
        assert.match((await run('/trace 1')).join('\n'), /→ /);
        assert.match((await run('/trace 太多'))[0], /則數須是 1~200 的整數/);

        assert.match((await run('/topics'))[0], /#general:\d+ 個話題/);
        assert.match((await run('/topics *')).join('\n'), /#general/);
        assert.match((await run('/topics nowhere'))[0], /#nowhere:還沒有話題/);

        // 查詢與匯出:三個指令都只讀內核(listChannels / searchTopics / readTopic 的 Markdown)
        assert.deepEqual(await run('/channels'), ['  #general']);
        assert.match((await run('/channels 多餘的'))[0], /用法:\/channels/);
        assert.match((await run('/find'))[0], /用法:\/find <關鍵字…>/);
        assert.deepEqual(await run('/find 沒有這個詞QZ7'), ['(沒有符合的話題)']);
        assert.deepEqual(await run('/find @nobody'), ['(沒有符合的話題)']);
        assert.deepEqual(await run('/find @carol 種薄荷'), ['(沒有符合的話題)'], '作者與關鍵字要同時成立');
        const find = await run('/find 種薄荷');
        assert.match(find[0], /^  #general t1  命中 1 \/ \d+ 則 · 最後活動 \d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, '命中的話題:則數與最後活動');
        assert.deepEqual(find.slice(1), ['      alice:「想在陽台種薄荷」'], '附上命中各則的摘要');
        assert.match((await run('/find @alice 種薄荷'))[0], /  #general t1  命中 1 \/ /, '@名字 限定作者');
        // 摘要是單行:多行的內容壓成一行(版面不被撐開)
        await bench.say('第一行\n\n第二行', { who: 'alice' });
        const flat = await run('/find 第二行');
        assert.equal(flat.length, 2, '命中的話題一行,接著命中的一則');
        assert.deepEqual(flat[1], '      alice:「第一行 第二行」');
        const exported = await run('/export t1');
        assert.deepEqual(exported.slice(0, 2), ['# t1 —— 頻道 general', '']);
        assert.match(exported[2], /^\d+ 則 · (標籤:[^·]+ · )?參與者:.+ · 建立 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} · 最後活動 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, '事實一行:則數、(標籤)、參與者、建立與最後活動');
        assert.ok(exported.some(line => /^\*\*alice\*\*\(\d{2}:\d{2}:\d{2}\):想在陽台種薄荷$/.test(line)), '逐字稿:內核的 Markdown 呈現');
        assert.deepEqual(await run('/export'), ['用法:/export <話題> [頻道]']);
        assert.deepEqual(await run('/export t99'), ['找不到話題 t99(頻道 general)']);
        assert.deepEqual(await run('/export t1 nowhere'), ['找不到話題 t1(頻道 nowhere)']);

        // 話題標籤:重複出現的詞(內核推導的 tags);還沒有重複的詞就不標
        await bench.say('薄荷需要多少陽光', { who: 'erin', channel: 'garden' });
        assert.match((await run('/topics garden'))[1], /^  ■ t\d+  1 則 · erin$/, '單一則訊息:沒有標籤');
        await bench.say('薄荷要怎麼澆水', { who: 'erin', channel: 'garden' });
        assert.match((await run('/topics garden'))[1], /^  ■ t\d+  2 則 · 薄荷 · erin$/, '重複出現的詞成為標籤');

        const stats = (await run('/stats')).join('\n');
        assert.match(stats, /匯流排    送達 \d+ · 略過 0 · 逾時 0 · 熔斷 0 · 錯誤 0/);
        assert.match(stats, /助手      任務 0\(完成 0\)/);
        assert.match(stats, /模型      slow · 呼叫 0 次/);
        const log = (await run('/log')).join('\n');
        assert.match(log, /\[debug\] .*\[kernel:gateway\] 收到訊息 \| 頻道: general/, '管線日誌收得到核心的逐則追蹤(帶等級)');
        assert.doesNotMatch(log, /作者: |頻道名/, '逐則追蹤只有頻道 id,沒有作者名與頻道名');
        assert.match((await run('/log 200')).join('\n'), /\[info\] .*\[kernel\].*已載入 agent/, '也收得到內核日誌');
        assert.equal((await run('/log 3')).length, 3, '只列最後 n 行');
        assert.match((await run('/corelog on'))[0], /這個介面沒有核心訊息的開關/, '沒有這個開關的介面(例如情境)就說沒有');
        assert.match((await run('/corelog on 多餘的'))[0], /用法:\/corelog on\|off/);

        // 手動歸屬修正:/move <#序號|id> <話題> [頻道](序號見 /trace)
        assert.deepEqual(await run('/move'), ['用法:/move <#序號|id> <話題> [頻道]']);
        assert.deepEqual(await run('/move #999999 t1'), ['第 999999 號不是一則訊息(序號見 /trace)']);
        assert.deepEqual(await run('/move nope t1'), ['找不到要搬的訊息或目標話題(頻道 general)']);
        await bench.say('今晚吃火鍋好嗎', { who: 'erin', channel: 'garden' });       // garden 的第二個話題
        const decisions = bench.observer.of('decision');
        const mint = decisions.find(e => e.content === '薄荷需要多少陽光');
        const pot = decisions.at(-1);
        assert.notEqual(pot.topicId, mint.topicId);
        assert.deepEqual(await run(`/move #${mint.seq} ${pot.topicId} garden`), [`已搬移:${mint.topicId} → ${pot.topicId}`]);
        assert.deepEqual((await run('/topics garden')).slice(1), [`  ■ ${mint.topicId}  1 則 · erin`, `  ■ ${pot.topicId}  2 則 · erin`]);
        assert.deepEqual(await run(`/move #${mint.seq} ${pot.topicId} garden`), [`本來就在 ${pot.topicId}`]);
        assert.deepEqual(bench.observer.of('move').map(e => [e.channelId, e.entryId, e.from, e.to]), [['garden', mint.id, mint.topicId, pot.topicId]]);

        assert.equal(await run('/quit'), null, '接入層自己的指令:模擬台不處理');
        assert.equal(await run('/join #tech'), null);
    } finally { await bench.close(); }
});

test('情境檔的形狀:每一個都有 id、標題、說明、run 與 check', () => {
    for (const scenario of scenarios) {
        assert.equal(typeof scenario.id, 'string');
        assert.equal(typeof scenario.title, 'string');
        assert.equal(typeof scenario.description, 'string');
        assert.equal(typeof scenario.run, 'function');
        assert.equal(typeof scenario.check, 'function');
        assert.ok(scenario.description.length > 10, scenario.id);
    }
});
