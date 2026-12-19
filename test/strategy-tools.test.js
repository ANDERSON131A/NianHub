// strategy-tools.test.js — 在核心之外寫的策略:契約檢查(strategy-check)、重放與量測的 --strategy
// 做法 A(2026-12-17):策略模組不必引用核心的原始檔;三支工具與插件走同一條採用規則(useStrategy)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { createLogger } from '../src/core/Logger.js';
import { digestOf, hushed, replay, structureOf } from '../tools/replay.mjs';
import { CONFIGS, FAMILIES, evaluate, parseArgs } from '../tools/cluster-eval.mjs';
import { checkStrategyModule, render } from '../tools/strategy-check.mjs';
import { loadStrategyModule, strategyLabel } from '../tools/strategy-module.mjs';
import { syntheticEntries } from './_synthetic.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = CONFIGS[0][0];
const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });   // 檔案結束時收掉本次的暫存目錄
const tmp = prefix => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
};
// 以內建規則的原樣包裝為底的策略:工廠拿到 (params, kit),不必引用核心的任何檔案
const BASELINE = `export default (params, kit) => new kit.DefaultRoutingStrategy(params);`;
const ALL_NEW = `export default { params: {}, coverage: () => 0, decide: () => ({ kind: 'new' }), planSplit: () => [] };`;
// 夾具:各種策略模組
const FIXTURES = {
    'baseline.mjs': BASELINE,
    'all-new.mjs': ALL_NEW,
    'named.mjs': `${fs.readFileSync(path.join(ROOT, 'examples/plugins/strategy.mjs'), 'utf8')}`,
    'teleport.mjs': `export default { params: {}, coverage: () => 0, decide: () => ({ kind: 'teleport' }), planSplit: () => [] };`,
    'join-no-id.mjs': `export default { params: {}, coverage: () => 0, decide: () => ({ kind: 'join' }), planSplit: () => [] };`,
    'no-decide.mjs': `export default { params: {}, coverage: () => 0, planSplit: () => [] };`,
    'no-params.mjs': `export default { coverage: () => 0, decide: () => ({ kind: 'new' }), planSplit: () => [] };`,
    'bad-plan.mjs': `export default { params: {}, coverage: () => 0, decide: () => ({ kind: 'new' }), planSplit: () => [{ novel: '甲乙' }] };`,
    'bad-coverage.mjs': `export default { params: {}, coverage: () => 2, decide: () => ({ kind: 'new' }), planSplit: () => [] };`,
    'random.mjs': `export default { params: {}, coverage: () => 0, decide: view => view.topics.size > 0 && Math.random() < 0.5 ? { kind: 'join', topicId: 't1' } : { kind: 'new' }, planSplit: () => [] };`,
    'plugin-only.mjs': `export default { id: 'x', ancp: '1.0', async setup(ctx) { ctx.provideStrategy({}); } };`,
    'not-strategy.mjs': `export default 42;`,
    'syntax.mjs': `export default (`
};
const fixtureDir = tmp('up70-test-strategy-tools-');
for (const [name, body] of Object.entries(FIXTURES)) fs.writeFileSync(path.join(fixtureDir, name), body);
const fixture = name => path.join(fixtureDir, name);
const statusOf = (result, label) => result.checks.find(c => c.label === label)?.status;
const noteOf = (result, label) => result.checks.find(c => c.label === label)?.note ?? '';

test('載入策略模組:default 是策略物件或工廠;具名匯出 strategy 優先(插件與策略同檔);其餘明確拒絕', async () => {
    assert.equal(typeof await loadStrategyModule(fixture('baseline.mjs')), 'function');
    assert.equal(typeof (await loadStrategyModule(fixture('all-new.mjs'))).decide, 'function');
    const named = await loadStrategyModule(fixture('named.mjs'));
    assert.equal(typeof named, 'function', '插件物件留給 default,策略取具名匯出');
    await assert.rejects(loadStrategyModule(fixture('plugin-only.mjs')), /default 是插件物件.*具名匯出 strategy/);
    await assert.rejects(loadStrategyModule(fixture('not-strategy.mjs')), /匯出不是策略/);
    await assert.rejects(loadStrategyModule(fixture('syntax.mjs')), /載入失敗\(syntax\.mjs\)/);
    await assert.rejects(loadStrategyModule(fixture('missing.mjs')), /載入失敗\(missing\.mjs\)/);
    assert.equal(strategyLabel('a/b/strict.mjs'), 'strict');
    assert.equal(strategyLabel('x.js'), 'x');
});

test('契約檢查:內建規則的原樣包裝 → 全部通過,而且與內建規則相同', async () => {
    const result = await checkStrategyModule(fixture('baseline.mjs'));
    assert.equal(result.name, 'baseline');
    assert.deepEqual(result.checks.map(c => c.label), ['載入', '形狀', '完整跑一遍', '決定', '拆分計畫', '覆蓋率', '可重現', '與內建規則']);
    assert.deepEqual(result.checks.map(c => c.status), ['pass', 'pass', 'pass', 'pass', 'pass', 'pass', 'pass', 'info']);
    assert.equal(result.failed, 0);
    assert.match(noteOf(result, '完整跑一遍'), /拆分 [1-9]\d* 次;決定即回即用/, '語料上確實拆分:拆分計畫的形狀才檢查得到');
    assert.match(noteOf(result, '拆分計畫'), /詢問 \d+ 次、計畫 [1-9]\d* 份/);
    assert.match(noteOf(result, '與內建規則'), /相同/);
    const text = render([result]);
    assert.match(text, /PASS  可重現/);
    assert.match(text, /1 支策略全部通過/);
});

test('契約檢查:一支自訂的策略(物件形式)通過,與內建規則不同;範例插件(具名匯出)也通過', async () => {
    const allNew = await checkStrategyModule(fixture('all-new.mjs'));
    assert.equal(allNew.failed, 0);
    assert.match(noteOf(allNew, '與內建規則'), /不同/);
    assert.match(noteOf(allNew, '形狀'), /物件;已由解複用器採用;params 沒有 archiveTtlMs\(永不歸檔\)/, '提醒:狀態機會讀的參數缺了 = 該項關閉');
    const named = await checkStrategyModule(fixture('named.mjs'));
    assert.equal(named.name, 'named');
    assert.equal(named.failed, 0);
    assert.match(noteOf(named, '形狀'), /^工廠;/);
    assert.match(noteOf(named, '與內建規則'), /不同/, '拆分加嚴:結構與內建不同');
});

test('契約檢查:違反契約的每一種情形都指出是哪一項', async () => {
    // 載入
    const notStrategy = await checkStrategyModule(fixture('not-strategy.mjs'));
    assert.equal(statusOf(notStrategy, '載入'), 'fail');
    assert.match(noteOf(notStrategy, '載入'), /匯出不是策略/);
    assert.deepEqual(notStrategy.checks.slice(1).map(c => c.status), Array(6).fill('skip'), '載入失敗:後面不檢查');
    // 形狀:缺成員 → 採用時被擋下
    for (const [file, rule] of [['no-decide.mjs', /策略必須實作 decide\(\)/], ['no-params.mjs', /策略必須有 params/]]) {
        const result = await checkStrategyModule(fixture(file));
        assert.equal(statusOf(result, '載入'), 'pass');
        assert.equal(statusOf(result, '形狀'), 'fail', file);
        assert.match(noteOf(result, '形狀'), rule);
        assert.deepEqual(result.checks.slice(2).map(c => c.status), Array(5).fill('skip'), `${file}:形狀不合格:後面不檢查`);
        assert.equal(result.failed, 1);
    }
    // 決定:種類不在契約上、缺少 topicId —— 解複用器明確拋錯,檢查同時指出是決定的問題
    for (const [file, rule] of [['teleport.mjs', /決定的種類不在契約上:teleport/], ['join-no-id.mjs', /join 決定缺少 topicId/]]) {
        const result = await checkStrategyModule(fixture(file));
        assert.equal(statusOf(result, '形狀'), 'pass', file);
        assert.equal(statusOf(result, '完整跑一遍'), 'fail', file);
        assert.equal(statusOf(result, '決定'), 'fail', file);
        assert.match(noteOf(result, '決定'), rule);
        assert.equal(statusOf(result, '可重現'), 'skip', `${file}:跑不完就不比可重現`);
    }
    // 拆分計畫:形狀不對(解複用器執行計畫時拋錯,所以「完整跑一遍」也未通過)
    const badPlan = await checkStrategyModule(fixture('bad-plan.mjs'));
    assert.equal(statusOf(badPlan, '拆分計畫'), 'fail');
    assert.match(noteOf(badPlan, '拆分計畫'), /novel 必須是非空的詞陣列/);
    assert.equal(statusOf(badPlan, '完整跑一遍'), 'fail');
    assert.equal(statusOf(badPlan, '決定'), 'pass');
    // 覆蓋率:超出 0 到 1(跑得完,所以只有這一項失敗)
    const badCoverage = await checkStrategyModule(fixture('bad-coverage.mjs'));
    assert.deepEqual(badCoverage.checks.map(c => c.status), ['pass', 'pass', 'pass', 'pass', 'pass', 'fail', 'pass', 'info']);
    assert.match(noteOf(badCoverage, '覆蓋率'), /必須回傳 0 到 1 的數/);
    // 可重現:帶隨機的策略,同一份語料跑兩次結構不同
    const random = await checkStrategyModule(fixture('random.mjs'));
    assert.equal(statusOf(random, '可重現'), 'fail');
    assert.match(noteOf(random, '可重現'), /兩次的結構摘要不同/);
    // 報表:未通過的項目數
    assert.match(render([random, badCoverage]), /結果:2 項未通過/);
});

test('契約檢查:CLI —— 用法 0、全部通過 0、有未通過 1、用法錯誤 2;--json 可解析;輸出不含語料的字句', () => {
    const TOOL = path.join(ROOT, 'tools/strategy-check.mjs');
    const run = args => spawnSync(process.execPath, [TOOL, ...args], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(run(['--help']).status, 0);
    for (const args of [[], ['--nope'], ['missing-file.mjs']]) {
        const bad = run(args);
        assert.equal(bad.status, 2, `${args.join(' ')} → 2`);
    }
    const ok = run([fixture('baseline.mjs'), fixture('all-new.mjs'), '--json']);
    assert.equal(ok.status, 0, ok.stderr);
    const parsed = JSON.parse(ok.stdout);
    assert.deepEqual(parsed.strategies.map(s => [s.name, s.failed]), [['baseline', 0], ['all-new', 0]]);
    const bad = run([fixture('baseline.mjs'), fixture('teleport.mjs')]);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /FAIL  決定/);
    for (const needle of ['種薄荷', '食譜', '晚安', '大家好', '回報結果']) {
        assert.ok(!bad.stdout.includes(needle) && !ok.stdout.includes(needle), `輸出不含「${needle}」`);
    }
});

test('重放的 --strategy:與插件同一條採用規則 —— 內建規則的原樣包裝與不給策略一字不差;--set 之後的參數餵得到工廠', async () => {
    const entries = syntheticEntries(4, { count: 120 });
    const plain = await replay(entries, { channelId: 'syn' });
    const same = await replay(entries, { channelId: 'syn', strategy: await loadStrategyModule(fixture('baseline.mjs')) });
    assert.equal(same.digest, plain.digest);
    assert.deepEqual(same.stats, plain.stats);
    const other = await replay(entries, { channelId: 'syn', strategy: await loadStrategyModule(fixture('all-new.mjs')) });
    assert.notEqual(other.digest, plain.digest);
    // 每則話語自成一話題(活動與重複不問策略)
    const speech = other.stats.routed - (other.stats.decisions.activity ?? 0) - (other.stats.decisions.dedup ?? 0);
    assert.equal(other.stats.decisions.new, speech);
    assert.equal(other.stats.topics.total, speech);
    // 工廠拿到的是 --set 之後的完整路由參數
    let seen = null;
    await replay(entries, { channelId: 'syn', params: { maxDepth: 1 }, strategy: (params, kit) => { seen = params; return new kit.DefaultRoutingStrategy(params); } });
    assert.equal(seen.maxDepth, 1);
    // 物件形式的策略:params 原樣使用 —— 經 useStrategy 與經建構選項,結果相同
    const noTtl = { params: {}, coverage: () => 0, decide: () => ({ kind: 'new' }), planSplit: () => [] };
    const viaCtor = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), strategy: noTtl });
    await hushed(async () => {
        for (const e of entries) await viaCtor.route('syn', e);
        await viaCtor.flushAll();
    });
    assert.equal(digestOf(await structureOf(viaCtor, 'syn')), other.digest, '經 useStrategy 與經建構選項相同');
    // 形狀不合格:在跑之前就擋下
    await assert.rejects(replay(entries, { strategy: { params: {}, decide() {}, planSplit() {} } }), TypeError);
});

test('重放的 CLI --strategy:報表多一行策略、JSON 多一個鍵;載入失敗或給兩次 → 2', async () => {
    const dir = tmp('up70-test-strategy-replay-');
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', dataDir: dir, logger: createLogger({ level: 'silent' }) });
    await hushed(async () => {
        for (const e of syntheticEntries(7, { count: 60 })) await demuxer.route('syn', e);
        await demuxer.flushAll();
    });
    const file = path.join(dir, 'syn.cbox');
    assert.ok(fs.existsSync(file));
    const TOOL = path.join(ROOT, 'tools/replay.mjs');
    const run = args => spawnSync(process.execPath, [TOOL, ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, UP70_DATA_DIR: dir } });
    const plain = JSON.parse(run([file, '--json']).stdout);
    const withStrategy = run([file, '--json', '--strategy', fixture('baseline.mjs')]);
    assert.equal(withStrategy.status, 0, withStrategy.stderr);
    const parsed = JSON.parse(withStrategy.stdout);
    assert.equal(parsed.strategy, 'baseline');
    assert.equal(parsed.digest, plain.digest, '原樣包裝:結構與內建相同');
    assert.equal(plain.strategy, undefined, '沒給 --strategy 時 JSON 不多這個鍵');
    const text = run([file, '--strategy', fixture('baseline.mjs')]).stdout;
    assert.match(text, /策略 {2,}baseline/);
    assert.equal(run([file, '--strategy', fixture('missing.mjs')]).status, 2);
    assert.equal(run([file, '--strategy', fixture('baseline.mjs'), '--strategy', fixture('all-new.mjs')]).status, 2);
});

test('量測的 --strategy:外部的策略各成一列;內建規則的原樣包裝與「現況」一字不差', async () => {
    const families = FAMILIES.slice(0, 2), configs = [CONFIGS[0]];
    const [plain] = await evaluate({ seeds: 2, families, configs });
    const [withStrategies] = await evaluate({
        seeds: 2, families, configs,
        strategies: [
            ['baseline', (params, kit) => new kit.DefaultRoutingStrategy(params)],
            ['all-new', await loadStrategyModule(fixture('all-new.mjs'))]
        ]
    });
    assert.deepEqual(Object.keys(withStrategies.rows), [BASE, 'baseline', 'all-new'], '外部的策略排在本來的設定之後');
    assert.deepEqual(withStrategies.rows.baseline, plain.rows[BASE], '原樣包裝的數字 = 現況');
    const allNew = withStrategies.rows['all-new'];
    assert.equal(allNew.worse, 2, '每則自成一話題:每一份語料都變差');
    assert.equal(allNew.splits, 0);
    // parseArgs:--strategy 可給多個
    assert.deepEqual(parseArgs(['--seeds', '7', '--json']), { seeds: 7, json: true, strategies: [], help: false });
    assert.deepEqual(parseArgs(['--strategy', 'a.mjs', '--strategy', 'b.mjs']).strategies, ['a.mjs', 'b.mjs']);
    assert.throws(() => parseArgs(['--strategy']), /--strategy 後面缺少/);
});

test('量測的 CLI --strategy:報表列得出策略、JSON 帶 strategies;載入失敗 → 2', () => {
    const TOOL = path.join(ROOT, 'tools/cluster-eval.mjs');
    const run = args => spawnSync(process.execPath, [TOOL, ...args], { cwd: ROOT, encoding: 'utf8' });
    const json = run(['--seeds', '1', '--json', '--strategy', fixture('baseline.mjs')]);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.deepEqual(parsed.strategies, ['baseline']);
    assert.deepEqual(Object.keys(parsed.families[0].rows).slice(-1), ['baseline']);
    assert.equal(parsed.families[0].rows.baseline.f1, parsed.families[0].rows[BASE].f1);
    const text = run(['--seeds', '1', '--strategy', fixture('baseline.mjs')]).stdout;
    assert.ok(text.includes('baseline') && text.includes('總計'));
    assert.equal(run(['--strategy']).status, 2);
    const bad = run(['--strategy', path.join(fixtureDir, 'missing.mjs')]);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /載入失敗\(missing\.mjs\)/);
});
