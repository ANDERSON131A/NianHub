// cluster-eval.test.js — 分群量測工具:確定、可重跑;釘住現況的數字與幾個結論;CLI 的結束碼
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import main, { CANDIDATES, CONFIGS, FAMILIES, evaluate, tieExample, buildScript, runScript, scoreScript, rootPlacement, parseArgs, render } from '../tools/cluster-eval.mjs';
import { DEFAULTS } from '../src/core/settings.js';

const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tools/cluster-eval.mjs');
const BASE = '現況(預設)';

test('量測工具:確定 —— 同樣的種子跑兩次,數字一字不差', async () => {
    const a = await evaluate({ seeds: 2, families: FAMILIES.slice(0, 2), configs: CONFIGS.slice(0, 3) });
    const b = await evaluate({ seeds: 2, families: FAMILIES.slice(0, 2), configs: CONFIGS.slice(0, 3) });
    assert.deepEqual(a, b);
    assert.equal(a.length, 2);
    assert.ok(Object.keys(a[0].rows).length === 3);
});

// 2026-12-16 採用四項之後的現況(子話題重建詞彙、拆分至少遷走 3 則、詞彙只取人類訊息、次數加權):
// 同一份語料的 F1 從 0.656 升到 0.71、話題 11.333 → 8.667、拆分 6.667 → 3.333
test('量測工具:釘住現況的數字(預設行為變了,這裡就會紅 —— 提醒重新量測)', async () => {
    const [family] = await evaluate({ seeds: 3, families: FAMILIES.slice(0, 1), configs: CONFIGS.slice(0, 1) });
    assert.equal(family.family, '兩主題 40 則');
    assert.equal(family.steps, 40);
    const base = family.rows[BASE];
    assert.deepEqual([base.f1, base.precision, base.recall, base.splits], [0.71, 1, 0.56, 3.333]);
    assert.deepEqual([base.better, base.same, base.worse], [0, 3, 0]);
});

test('量測工具:平手實例的落點 —— 現況落在先建立的話題,常態化落在無人機話題,至少共用 2 個詞則另開', async () => {
    const tie = await tieExample();
    assert.equal(tie[BASE], 'mint');
    assert.equal(tie['常態化(分數)'], 'drone');
    assert.equal(tie['常態化(只在平手)'], 'drone');
    assert.equal(tie['舊預設(採用的四項全關)'], 'mint', '採用前也是落在先建立的話題:四項都解不了這個平手');
    assert.equal(tie['舊預設 + 平手決勝'], 'drone');
    assert.equal(tie['至少共用 2 個詞'], 'other');
    assert.deepEqual(Object.keys(tie), CONFIGS.map(([label]) => label), '每一個設定都有結果,順序同設定表');
});

test('量測工具:幾個結論在每一種語料上都成立 —— 「至少共用 2 個詞」逐份變差;關掉「拆分至少遷走 3 則」之後話題變多', async () => {
    const result = await evaluate({ seeds: 3, configs: [CONFIGS[0], CONFIGS[2], CONFIGS[8]] });
    for (const { family, rows } of result) {
        const base = rows[BASE], strict = rows['至少共用 2 個詞'];
        assert.equal(strict.worse, 3, `${family}:每一份都變差`);
        assert.ok(base.f1 - strict.f1 > 0.15, `${family}:差得多`);
        assert.ok(rows['關掉:拆分至少遷走 3 則'].topics > base.topics, `${family}:回到兩則就拆,話題變多`);
    }
    const busy = result.find(r => r.family === '四主題 + 端點回覆').rows;
    assert.equal(busy[BASE].splits, 4.333);
});

test('量測工具:語料與分數的形狀 —— 端點的回覆寫進它回覆的那一則所在的話題;閒聊不計分;子話題併回頂層', async () => {
    // 短語料不會觸發拆分:回覆與它回覆的那一則最後還在同一個話題
    const short = buildScript({ themes: ['garden', 'drone'], count: 4, seed: 1, bot: true });
    assert.equal(short.filter(s => s.kind === 'reply').length, 4);
    const byId = new Map((await runScript(short)).structure.topics.flatMap(t => t.msgIds.map(id => [id, t])));
    for (const step of short.filter(s => s.kind === 'reply')) {
        assert.equal(byId.get(step.id), byId.get(step.to), '回覆落在它回覆的那一則所在的話題');
    }
    const script = buildScript({ themes: ['garden', 'drone'], count: 12, seed: 1, chat: 4 });
    assert.equal(script.filter(s => s.kind === 'say' && s.theme !== 'chat').length, 12);
    const { structure } = await runScript(script);
    const place = rootPlacement(structure);
    for (const t of structure.topics) for (const id of t.msgIds) {
        if (!t.parentId) continue;
        assert.notEqual(place.get(id), t.topicId, '子話題裡的訊息以頂層話題計');
    }
    const score = scoreScript(script, { structure, splits: [] });
    assert.ok(score.f1 >= 0 && score.f1 <= 1 && score.chats === 2 && score.absorbed <= 2);
});

test('量測工具:可調整的參數與設定的對照 —— 清單上的預設值就是設定表的預設值;每個設定都真的調整了某一項', () => {
    const defaults = Object.fromEntries(CANDIDATES);
    assert.equal(Object.keys(defaults).length, 7);
    for (const [key, value] of Object.entries(defaults)) assert.equal(DEFAULTS[key], value, `${key}:量測工具的預設值與設定表不同`);
    for (const [label, params] of CONFIGS) {
        for (const [key, value] of Object.entries(params)) {
            assert.ok(key in defaults, `${label}:${key} 是可調整的參數`);
            assert.notEqual(value, defaults[key], `${label}:${key} 的確調整了`);
        }
    }
    assert.equal(CONFIGS[0][0], BASE);
    assert.deepEqual(CONFIGS[0][1], {});
});

test('量測工具:CLI —— 用法 0、完成 0、參數錯誤 2;報表只有統計', async () => {
    const run = args => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });
    const help = run(['--help']);
    assert.equal(help.status, 0);
    assert.ok(help.stdout.includes('--seeds'));
    for (const args of [['--seeds', '0'], ['--seeds', 'x'], ['--nope']]) {
        const bad = run(args);
        assert.equal(bad.status, 2, `${args.join(' ')} → 2`);
        assert.ok(bad.stderr.includes('用法'));
    }
    const json = run(['--seeds', '1', '--json']);
    assert.equal(json.status, 0);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.families.length, FAMILIES.length);
    assert.equal(parsed.seeds, 1);
    assert.deepEqual(Object.keys(parsed.tie), CONFIGS.map(([label]) => label));
    const text = run(['--seeds', '1']);
    assert.equal(text.status, 0);
    for (const [label] of CONFIGS) assert.ok(text.stdout.includes(label), `報表列得出 ${label}`);
    assert.ok(text.stdout.includes('總計') && text.stdout.includes('平手實例'));
    // 報表只有統計:語料的字句一律不出現(標題裡的平手實例是 roadmap 記下的那一句,刻意外露)
    for (const needle of ['種薄荷', '食譜', '晚安', '大家好', '回報結果']) assert.ok(!text.stdout.includes(needle), `報表不含「${needle}」`);
    assert.deepEqual(parseArgs(['--seeds', '7', '--json']), { seeds: 7, json: true, strategies: [], help: false });
    assert.throws(() => parseArgs(['--seeds', '101']), /1 到 100/);
    const code = await main(['--seeds', '1']);
    assert.equal(code, 0);
});

test('量測工具:render 的欄位對齊、JSON 可解析', async () => {
    const result = await evaluate({ seeds: 1, families: FAMILIES.slice(5), configs: CONFIGS.slice(0, 2) });
    const text = render({ result, tie: { [BASE]: 'mint' }, seeds: 1 });
    assert.ok(text.includes('閒聊入題') && text.includes('■ 總計'));
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});
