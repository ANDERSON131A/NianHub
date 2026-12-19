// sitl-data.test.js — 資料情境:驗證規則、資料 → 情境的轉換、實跑與基線、--data 指令
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { DataScenarioError, checkExpectations, dataScenario, loadDataScenarioFile, loadDataScenarios, lookupCounter, validateDataScenario } from '../tools/sitl/data-scenario.mjs';
import { runAll, BASELINES_DIR } from '../tools/sitl/run.mjs';
import { renderReport } from '../tools/sitl/report.mjs';
import scenarios from '../tools/sitl/scenarios/index.mjs';
import { TEST_DATA_DIR } from './_env.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const ENV = { ...process.env };
delete ENV.NODE_TEST_CONTEXT;
const DATA_IDS = ['archive', 'branch', 'threads'];
const CONTENT_MARK = '內容標記-阿伯查得';                 // 訊息內容:錯誤訊息裡絕不能出現

// 最小的一份合法資料
const minimal = () => ({
    id: 'sample', title: '樣本', description: '一份最小的合法資料情境,說明要夠長。',
    script: [{ who: 'alice', id: 'a1', say: CONTENT_MARK }],
    expect: { groups: { general: [['a1']] } }
});

// 改壞一份資料,驗證必須以 DataScenarioError 拒絕,而且訊息指出位置與規則、不含內容
function rejected(mutate, pattern) {
    const data = minimal();
    mutate(data);
    assert.throws(() => validateDataScenario(data, 'x.json'), error => {
        assert.ok(error instanceof DataScenarioError);
        assert.match(error.message, pattern);
        assert.equal(error.message.includes(CONTENT_MARK), false, '錯誤訊息不含訊息內容');
        return true;
    });
}

test('驗證:頂層、id、標題、選項、腳本的規則;訊息說位置與規則,不帶內容', () => {
    assert.throws(() => validateDataScenario([], 'x.json'), /x\.json:必須是 JSON 物件/);
    rejected(d => { d.extra = 1; }, /x\.json 的 \(頂層\):不認得的鍵/);
    rejected(d => { d.id = 'Bad Id'; }, / 的 id:必須是 2–32 個/);
    rejected(d => { d.title = '  '; }, / 的 title:必須是非空字串/);
    rejected(d => { d.description = undefined; }, / 的 description:必須是非空字串/);
    rejected(d => { d.options = []; }, / 的 options:必須是物件/);
    rejected(d => { d.options = { clock: {} }; }, / 的 options:只接受 agent/);
    rejected(d => { d.options = { agent: 'yes' }; }, / 的 options\.agent:必須是布林值/);
    rejected(d => { d.options = { config: { A: 1 } }; }, / 的 options\.config:必須是「字串 → 字串」/);
    rejected(d => { d.script = []; }, / 的 script:必須是非空陣列/);
    rejected(d => { d.script[0] = 'say'; }, / 的 script\[0\]:必須是物件/);
    rejected(d => { d.script[0].advance = '1m'; }, / 的 script\[0\]:要恰好有 say/);
    rejected(d => { delete d.script[0].say; }, / 的 script\[0\]:要恰好有/);
    rejected(d => { d.script[0].target = 'a1'; }, / 的 script\[0\]:say 只接受 who/);
    rejected(d => { d.script[0].who = ''; }, / 的 script\[0\]\.who:必須是非空字串/);
    rejected(d => { d.script[0].id = 'a b'; }, / 的 script\[0\]\.id:必須是 1–64 個/);
    rejected(d => { d.script[0].id = 'x'; d.script.push({ id: 'x', say: '另一則' }); }, / 的 script\[1\]\.id:重複/);
    rejected(d => { d.script[0].say = ' '; }, / 的 script\[0\]\.say:必須是非空字串/);
    rejected(d => { d.script[0].replyTo = 'zz'; }, / 的 script\[0\]\.replyTo:必須指向這一步之前/);
    rejected(d => { d.script.push({ id: 'a2', say: 'b', replyTo: 'a2' }); d.expect.groups.general[0].push('a2'); }, / 的 script\[1\]\.replyTo:必須指向這一步之前/);
    rejected(d => { d.script.push({ activity: '' }); }, / 的 script\[1\]\.activity:必須是非空字串/);
    rejected(d => { d.script.push({ activity: 'pin', target: 'nope' }); }, / 的 script\[1\]\.target:必須指向這一步之前/);
    rejected(d => { d.script.push({ activity: 'pin', id: 'x9' }); }, / 的 script\[1\]:activity 只接受/);
    for (const bad of [-1, 'soon', null, '1x']) rejected(d => { d.script.push({ advance: bad }); }, / 的 script\[1\]\.advance:必須是不為負的毫秒數/);
    rejected(d => { d.script.push({ model: 'turbo' }); }, / 的 script\[1\]\.model:必須是 normal/);
    rejected(d => { d.script.push({ model: 'slow', delayMs: -5 }); }, / 的 script\[1\]\.delayMs:必須是不為負的數/);
    rejected(d => { d.script.push({ queue: [] }); }, / 的 script\[1\]\.queue:必須是非空的物件陣列/);
    rejected(d => { d.script.push({ queue: ['text'] }); }, / 的 script\[1\]\.queue:必須是非空的物件陣列/);
    // 合法的各種步驟都通過,原樣保留
    const ok = minimal();
    ok.script.push(
        { activity: 'pin', target: 'a1', who: 'erin', channel: 'room' },
        { advance: '11m' }, { advance: 0 }, { model: 'slow', delayMs: 1500 }, { queue: [{ text: '好' }, { calls: 2 }] },
        { label: '中途', expectNow: { archived: { general: [] } } }
    );
    ok.options = { agent: false, agentConfig: { AGENT_NAME: 'agent' }, config: { X: '1' }, demuxerOptions: { joinThreshold: 0 } };
    assert.equal(validateDataScenario(ok, 'x.json').script.length, 7);
    assert.equal(validateDataScenario(ok, 'x.json').expect.groups.general[0][0], 'a1');
});

test('驗證:期望的規則 —— 沒有期望、不認得的鍵、引用腳本以外的 id、不為負的整數、計數的開頭', () => {
    rejected(d => { delete d.expect; }, / 的 expect:沒有 expect 時/);
    rejected(d => { d.expect = {}; }, / 的 expect:至少要有一項期望/);
    rejected(d => { d.expect = { color: 'red' }; }, / 的 expect:只接受 decisions/);
    rejected(d => { d.expect = { decisions: ['a1'] }; }, / 的 expect\.decisions\[0\]:格式是「id:判定」/);
    rejected(d => { d.expect = { decisions: ['zz:new'] }; }, / 的 expect\.decisions\[0\]:只能引用腳本裡有 id 的訊息/);
    rejected(d => { d.expect = { groups: { general: [] } }; }, / 的 expect\.groups\.general:必須是非空的陣列/);
    rejected(d => { d.expect = { groups: { general: [[]] } }; }, / 的 expect\.groups\.general\[0\]:必須是非空的 id 陣列/);
    rejected(d => { d.expect = { groups: { general: [['a1'], ['ghost']] } }; }, / 的 expect\.groups\.general\[1\]:只能引用/);
    rejected(d => { d.expect = { topics: { general: { t1: 'a1' } } }; }, / 的 expect\.topics\.general\.t1:必須是非空字串的陣列/);
    rejected(d => { d.expect = { archived: { general: [1] } }; }, / 的 expect\.archived\.general:必須是話題 id 的陣列/);
    rejected(d => { d.expect = { tree: { general: { t2: 1 } } }; }, / 的 expect\.tree\.general:必須是「子話題 → 父話題」/);
    rejected(d => { d.expect = { splits: -1 }; }, / 的 expect\.splits:必須是不為負的整數/);
    rejected(d => { d.expect = { counters: { 'hub.errors': 0.5 } }; }, / 的 expect\.counters\.hub\.errors:必須是不為負的整數/);
    rejected(d => { d.expect = { counters: { channels: 1 } }; }, / 的 expect\.counters\.channels:開頭必須是 hub/);
    rejected(d => { d.expect = { tally: { new: -2 } }; }, / 的 expect\.tally\.new:必須是不為負的整數/);
    // 跑到一半的檢查:同一套規則,位置寫 script[n].expectNow;label 必須是非空字串
    rejected(d => { d.script.push({ expectNow: {} }); }, / 的 script\[1\]\.expectNow:至少要有一項期望/);
    rejected(d => { d.script.push({ label: '', expectNow: { splits: 0 } }); }, / 的 script\[1\]\.label:必須是非空字串/);
    rejected(d => { d.script.push({ expectNow: { decisions: ['zz:new'] } }); }, / 的 script\[1\]\.expectNow\.decisions\[0\]:只能引用/);
    // 只有 expectNow、沒有 expect:可以
    const onlyInline = minimal();
    onlyInline.script.push({ expectNow: { splits: 0 } });
    delete onlyInline.expect;
    assert.equal(validateDataScenario(onlyInline, 'x.json').expect, null);
});

// 假的模擬台:記下每一個呼叫
function fakeBench() {
    const calls = [];
    const checks = [];
    const record = (ok, note, detail = '') => checks.push({ ok, note, detail });
    const text = value => (typeof value === 'string' ? value : JSON.stringify(value));
    const bench = {
        calls,
        async say(...args) { calls.push(['say', ...args]); },
        async activity(...args) { calls.push(['activity', ...args]); },
        async advance(...args) { calls.push(['advance', ...args]); },
        async idle() { calls.push(['idle']); },
        async snapshot() {
            calls.push(['snapshot']);
            return { channels: { general: { structure: { topics: [{ topicId: 't1', msgIds: ['a1'], depth: 0, archived: false }] } } }, tally: {}, counters: { hub: { errors: 0 }, gates: { claimed: 0 } }, model: { calls: 0 }, agent: null };
        },
        model: { set: (...args) => calls.push(['model', ...args]), queue: (...args) => calls.push(['queue', ...args]) },
        observer: { of: type => (type === 'decision' ? [{ id: 'a1', decision: 'new' }, { id: 'agent-x', decision: 'join' }] : [{ parent: 't1' }]) }
    };
    const checker = {
        checks,
        ok: (value, note) => record(Boolean(value), note),
        equal: (actual, expected, note) => record(Object.is(actual, expected), note, `${text(actual)} ≠ ${text(expected)}`),
        deepEqual: (actual, expected, note) => record(JSON.stringify(actual) === JSON.stringify(expected), note, `${text(actual)} ≠ ${text(expected)}`),
        match: (value, pattern, note) => record(pattern.test(value), note, '')
    };
    return { bench, checker };
}

test('轉換:腳本的每一種步驟對到模擬台的呼叫;期望對到檢查項(預設值、前綴、只看腳本裡的 id)', async () => {
    const { bench, checker } = fakeBench();
    const scenario = dataScenario({
        ...minimal(),
        options: { agent: false },
        script: [
            { who: 'alice', id: 'a1', say: CONTENT_MARK, channel: 'room' },
            { activity: 'pin', target: 'a1' },
            { advance: '11m' },
            { model: 'slow', delayMs: 1500 },
            { queue: [{ text: '好' }, { calls: 2 }] },
            { label: '中途', expectNow: { splits: 1 } },
            { id: 'a2', say: '沒指定身分' }
        ],
        expect: {
            decisions: ['a1:new'],
            groups: { general: [['a1', 'a2']] },
            topics: { general: { t1: ['a1'] } },
            archived: { general: [] },
            tree: { general: {} },
            splits: 1,
            counters: { 'hub.errors': 0, 'gates.claimed': 0, 'model.calls': 0 },
            tally: { new: 0, tag: 0 }
        }
    }, { source: 'x.json' });
    assert.deepEqual([scenario.id, scenario.title, scenario.data, scenario.source, typeof scenario.run, typeof scenario.check], ['sample', '樣本', true, 'x.json', 'function', 'function']);
    assert.deepEqual(scenario.options, { agent: false });

    await scenario.run(bench, checker);
    assert.deepEqual(bench.calls, [
        ['say', CONTENT_MARK, { who: 'alice', channel: 'room', id: 'a1', replyToId: null }],
        ['activity', { who: 'owner', channel: 'general', activity: 'pin', target: 'a1' }],
        ['advance', '11m'],
        ['model', 'slow', { delayMs: 1500 }],
        ['queue', { text: '好' }, { calls: 2 }],
        ['idle'], ['snapshot'],
        ['say', '沒指定身分', { who: 'owner', channel: 'general', id: 'a2', replyToId: null }]
    ]);
    assert.deepEqual(checker.checks.map(check => [check.ok, check.note]), [[true, '中途 —— 拆分發生的次數']]);

    // 最後的期望:假的全貌裡 a2 不在 t1 → 歸屬那一項不通過,其餘逐項成立
    checker.checks.length = 0;
    await scenario.check(checker, bench, await bench.snapshot());
    assert.deepEqual(checker.checks.map(check => `${check.ok ? '✓' : '✗'} ${check.note}`), [
        '✓ 判定依序(只列腳本裡有 id 的訊息)',
        '✗ 歸屬(general):同一組的訊息落在同一個話題、不同組的不相混 —— t1=["a1"]',
        '✓ 話題的內容(general):話題編號、順序與每一則都相同',
        '✓ 已歸檔的話題(general)',
        '✓ 話題的父子關係(general)',
        '✓ 拆分發生的次數',
        '✓ 計數 hub.errors', '✓ 計數 gates.claimed', '✓ 計數 model.calls',
        '✓ 判定的次數:new', '✓ 判定的次數:tag'
    ]);
    // 計數的路徑不存在就明講,不悄悄當成 0
    assert.throws(() => lookupCounter(await0(), 'hub.nope'), /expect\.counters\.hub\.nope:沒有這個計數/);
    assert.throws(() => lookupCounter(await0(), 'x.y'), /expect\.counters\.x\.y:開頭必須是/);
});

const await0 = () => ({ counters: { hub: {}, gates: {} }, model: {}, agent: null });
test('checkExpectations:歸屬不看順序、只看腳本裡的 id;話題的內容則連順序都要對', () => {
    const snap = { channels: { general: { structure: { topics: [
        { topicId: 't2', msgIds: ['b1', 'act-9-1', 'agent-7'], depth: 1, parentId: 't1', archived: false },
        { topicId: 't1', msgIds: ['a1', 'c1'], depth: 0, archived: true }
    ] } } }, tally: { new: 2 }, counters: { hub: { errors: 0 }, gates: {} }, model: { calls: 0 }, agent: null };
    const run = expect => { const { bench, checker } = fakeBench(); checkExpectations(expect, checker, bench, snap, { ids: new Set(['a1', 'b1', 'c1']) }); return checker.checks; };
    assert.equal(run({ groups: { general: [['b1'], ['c1', 'a1']] } })[0].ok, true);
    assert.equal(run({ groups: { general: [['a1', 'b1'], ['c1']] } })[0].ok, false);
    assert.equal(run({ topics: { general: { t1: ['c1', 'a1'], t2: ['b1'] } } })[0].ok, false, '順序不同就不算相同');
    assert.equal(run({ archived: { general: ['t1'] }, tree: { general: { t2: 't1' } }, tally: { new: 2, reply: 0 } }).every(check => check.ok), true);
});

test('目錄裡的資料情境:依檔名排序;id 重複即拒絕;讀不到、不是 JSON 都說清楚', () => {
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'data-'));
    try {
        fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ ...minimal(), id: 'second' }));
        fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ ...minimal(), id: 'first' }));
        fs.writeFileSync(path.join(dir, 'notes.txt'), '不是情境');
        assert.deepEqual(loadDataScenarios(dir).map(scenario => [scenario.id, scenario.source]), [['first', 'a.json'], ['second', 'b.json']]);
        fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify({ ...minimal(), id: 'first' }));
        assert.throws(() => loadDataScenarios(dir), /c\.json:情境 id 重複\(first\)/);
        fs.writeFileSync(path.join(dir, 'c.json'), '{oops');
        assert.throws(() => loadDataScenarios(dir), /c\.json:不是合法的 JSON/);
        fs.rmSync(path.join(dir, 'c.json'));
        assert.throws(() => loadDataScenarioFile(path.join(dir, 'missing.json')), /missing\.json:讀不到檔案/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    // repo 裡的情境清冊:七個 JS 情境在前、三個資料情境在後
    assert.deepEqual(scenarios.map(scenario => [scenario.id, Boolean(scenario.data)]), [
        ['hub', false], ['mention', false], ['split', false], ['limits', false], ['discipline', false], ['time', false], ['tour', false],
        ...DATA_IDS.map(id => [id, true])
    ]);
});

test('實跑:三個資料情境都通過、與基線相同,而且跑兩次指紋相同;基線只有指紋', async () => {
    const results = await runAll({ ids: DATA_IDS, tempRoot: TEST_DATA_DIR });
    assert.deepEqual(results.map(result => result.scenario.id), DATA_IDS);
    for (const result of results) {
        assert.deepEqual(result.failures, [], result.scenario.id);
        assert.deepEqual(result.checks.filter(check => !check.ok), [], result.scenario.id);
        assert.equal(result.comparison.status, 'same', `${result.scenario.id}:${result.comparison.differences.join(';')}`);
        assert.ok(result.checks.length >= 3);
        const file = fs.readFileSync(path.join(BASELINES_DIR, `${result.scenario.id}.json`), 'utf8');
        assert.equal(file.includes('content'), false);
        assert.equal(file.includes('薄荷'), false, '基線不含訊息的文字');
    }
    const again = await runAll({ ids: ['archive'], tempRoot: TEST_DATA_DIR });
    assert.deepEqual(again[0].baseline, results[0].baseline);
    // 報表讀得出來:跑到一半的檢查帶著前綴
    const report = renderReport({ scenario: results[0].scenario, result: results[0] });
    assert.match(report, /✓ 推進 11 分鐘後來了新訊息 —— 已歸檔的話題\(general\)/);
    assert.match(report, /基線:相同/);
});

const runCli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'sitl', 'run.mjs'), ...args], { cwd: ROOT, env: ENV, encoding: 'utf8', timeout: 60000 });

test('--data:臨時跑一份不在 repo 裡的資料情境 —— 通過 0、期望不符 1、檔案不合格 2、與其他選項併用 2', () => {
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'adhoc-'));
    try {
        const file = path.join(dir, 'mine.json');
        const data = { ...minimal(), script: [{ who: 'alice', id: 'a1', say: '想在陽台種薄荷' }, { who: 'bob', id: 'b1', say: '無人機圖傳訊號斷線' }], expect: { groups: { general: [['a1'], ['b1']] }, counters: { 'hub.errors': 0 } } };
        fs.writeFileSync(file, JSON.stringify(data));
        const pass = runCli(['--data', file, '--quiet']);
        assert.equal(pass.status, 0, pass.stdout + pass.stderr);
        assert.match(pass.stdout, /基線:\(臨時的資料情境,不比對\)/);
        assert.doesNotMatch(pass.stdout, /薄荷/);

        data.expect.groups = { general: [['a1', 'b1']] };
        fs.writeFileSync(file, JSON.stringify(data));
        const fail = runCli(['--data', file]);
        assert.equal(fail.status, 1);
        assert.match(fail.stdout, /✗ 歸屬\(general\)/);
        assert.match(fail.stdout, /有情境未通過/);

        data.expect.counters = { 'hub.nope': 0 };
        fs.writeFileSync(file, JSON.stringify(data));
        const noCounter = runCli(['--data', file, '--json']);
        assert.equal(noCounter.status, 1);
        assert.deepEqual(JSON.parse(noCounter.stdout)[0].failures, ['expect.counters.hub.nope:沒有這個計數']);

        fs.writeFileSync(file, JSON.stringify({ ...data, expect: { splits: -1 } }));
        const invalid = runCli(['--data', file]);
        assert.equal(invalid.status, 2);
        assert.match(invalid.stdout, /mine\.json 的 expect\.splits:必須是不為負的整數/);
        fs.writeFileSync(file, '{oops');
        assert.equal(runCli(['--data', file]).status, 2);
        assert.equal(runCli(['--data', path.join(dir, 'missing.json')]).status, 2);
        assert.equal(runCli(['--data', file, '--all']).status, 2);
        assert.equal(runCli(['--data']).status, 2);
        assert.match(runCli(['--help']).stdout, /--data <檔\.json>/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
