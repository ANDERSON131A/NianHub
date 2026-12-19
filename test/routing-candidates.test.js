// routing-candidates.test.js — 分群的可調整參數(roadmap 7.6、3.2):七項都是路由參數
// 四項自 2026-12-16 起是預設(子話題重建詞彙、拆分至少遷走 3 則、詞彙只取人類訊息、次數加權;LEGACY 回到採用前的行為),
// 三項仍是候選(預設值 = 現行行為)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { DefaultRoutingStrategy, ROUTING_DEFAULTS } from '../src/core/context/RoutingStrategy.js';
import { coverage, weightedCoverage } from '../src/core/context/terms.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { createLogger } from '../src/core/Logger.js';
import { SETTINGS, settingByKey, settingByOption, checkSetting, SettingsError } from '../src/core/settings.js';
import { CANDIDATES, TIE_SCRIPT, buildScript, runScript } from '../tools/cluster-eval.mjs';

const T0 = 1_700_000_000_000;
const QUIET = createLogger({ level: 'silent' });
const make = (options = {}) => new TopicDemuxer({ logger: QUIET, botId: 'ancraftbot', store: new MemoryTopicStore(), ...options });
const say = (id, content, at = 0, extra = {}) => ({ id, authorId: 'u', content, timestamp: T0 + at * 1000, replyToId: null, ...extra });
const keywordsOf = (d, topicId) => [...d.channels.get('c').topics.get(topicId).keywords];
const lastAtOf = (d, topicId, term) => d.channels.get('c').topics.get(topicId).termLastAt.get(term);

// 2026-12-16 採用的四項與採用前的值
const ADOPTED = ['childVocabularyRebuild', 'splitMinSize', 'humanOnlyKeywords', 'termCountWeighting'];
const LEGACY = { childVocabularyRebuild: 0, splitMinSize: 2, humanOnlyKeywords: 0, termCountWeighting: 0 };
// 仍是候選的三項:原本的行為
const ORIGINAL = { coverageNormalize: 0, keywordHalfLifeMs: 0, minSharedTerms: 1 };

// 平手實例的落點:'mint' = 薄荷話題(先建立)、'drone' = 無人機話題、'other' = 另開
async function tieLanding(params) {
    const d = make(params);
    const place = new Map();
    for (const step of TIE_SCRIPT) {
        const res = await d.route('c', { id: step.id, authorId: step.who, content: step.content, timestamp: step.at });
        place.set(step.id, res.topicId);
    }
    return place.get('a3') === place.get('a1') ? 'mint' : place.get('a3') === place.get('b1') ? 'drone' : 'other';
}

test('可調整的參數:設定表上各有一列,預設值與量測工具一致;名稱、範圍與環境變數名都對得上;說明寫明是候選還是已採用', () => {
    assert.deepEqual(CANDIDATES.map(([name]) => name).sort(), Object.keys(ROUTING_DEFAULTS).filter(k => !(k in {
        joinThreshold: 1, spawnThreshold: 1, archiveTtlMs: 1, maxDepth: 1, splitWindow: 1, coverageWindow: 1
    })).sort());
    assert.equal(CANDIDATES.filter(([name]) => ADOPTED.includes(name)).length, 4);
    for (const [option, def] of CANDIDATES) {
        const s = settingByOption(option);
        assert.ok(s, `${option} 在設定表上`);
        assert.equal(s.group, 'routing');
        assert.equal(s.via, 'demuxer');
        assert.equal(s.def, def, `${option} 的預設值`);
        assert.equal(ROUTING_DEFAULTS[option], def);
        assert.equal(s.about.startsWith('候選:'), !ADOPTED.includes(option), `${option} 的說明:候選寫明是候選,已採用的不寫`);
        if (!ADOPTED.includes(option)) assert.equal(def, ORIGINAL[option], `${option} 仍是候選:預設值就是原本的行為`);
        assert.match(s.key, /^UP70_[A-Z_]+$/);
        assert.ok(SETTINGS.some(x => x.key === s.key));
    }
    assert.equal(settingByKey('UP70_COVERAGE_NORMALIZE').option, 'coverageNormalize');
    assert.equal(settingByKey('UP70_KEYWORD_HALF_LIFE_MS').option, 'keywordHalfLifeMs');
    // 範圍
    const bad = [['coverageNormalize', 3], ['coverageNormalize', 0.5], ['termCountWeighting', 2], ['splitMinSize', 1], ['splitMinSize', 2.5],
        ['keywordHalfLifeMs', -1], ['humanOnlyKeywords', -1], ['minSharedTerms', 0]];
    for (const [option, value] of bad) assert.ok(checkSetting(settingByOption(option), value), `${option} = ${value} 應被擋下`);
    const ok = [['coverageNormalize', 2], ['termCountWeighting', 1], ['splitMinSize', 8], ['keywordHalfLifeMs', 0], ['humanOnlyKeywords', 0], ['minSharedTerms', 3]];
    for (const [option, value] of ok) assert.equal(checkSetting(settingByOption(option), value), null, `${option} = ${value} 合規`);
});

test('次數加權關著時走原本的覆蓋率;開著時每個詞次數都是 1 就與原本相同,次數多則證據力高;明確給預設值與不給,結構相同', async () => {
    const plain = new DefaultRoutingStrategy({ termCountWeighting: 0 });
    const topic = { keywords: new Map([['甲乙', 2], ['丙丁', 1]]), termLastAt: new Map(), lastActiveAt: T0 };
    for (const terms of [['甲乙', '戊己'], ['丙丁', '戊己', '庚辛'], ['戊己', '庚辛'], []]) {
        assert.equal(plain.coverage(terms, topic), coverage(terms, topic.keywords, plain.params.coverageWindow));
    }
    const weighted = new DefaultRoutingStrategy();
    assert.equal(weighted.coverage(['丙丁', '戊己', '庚辛'], topic), 1 / 3, '次數都是 1:與原本的覆蓋率相同');
    assert.ok(Math.abs(weighted.coverage(['甲乙', '戊己'], topic) - (1 + Math.log(2)) / (2 + Math.log(2))) < 1e-12, '甲乙出現 2 次:證據力 1 + ln 2');
    assert.equal(weighted.coverage(['戊己', '庚辛'], topic), 0);
    const script = TIE_SCRIPT;
    const explicit = Object.fromEntries(CANDIDATES);
    assert.deepEqual((await runScript(script, explicit)).structure, (await runScript(script, {})).structure);
});

test('加權覆蓋率:每個詞等重時與原本的覆蓋率相同(整則計與滑動窗口都是)', () => {
    let state = 11;
    const rnd = () => { state = (Math.imul(state, 48271) + 7) % 2147483647; return state / 2147483647; };
    const alphabet = Array.from({ length: 30 }, (_, i) => `詞${i}`);
    for (let trial = 0; trial < 300; trial++) {
        const n = 1 + Math.floor(rnd() * 60);
        const terms = Array.from({ length: n }, () => alphabet[Math.floor(rnd() * alphabet.length)]);
        const keywords = new Set(alphabet.filter(() => rnd() < 0.3));
        const map = new Map([...keywords].map(k => [k, 1]));
        for (const window of [0, 3, 8, 24]) {
            assert.equal(weightedCoverage(terms, map, window, null, false), coverage(terms, map, window));
            assert.equal(weightedCoverage(terms, map, window, term => map.get(term) ?? null, false), coverage(terms, map, window));
        }
    }
});

test('常態化:分數的分母乘上話題詞彙的長度;只在平手時決勝則不改分數', () => {
    const topic = { keywords: new Map([['甲乙', 1], ['丙丁', 1], ['戊己', 1]]), termLastAt: new Map(), lastActiveAt: T0 };
    const terms = ['甲乙', '庚辛', '壬癸'];
    const plain = new DefaultRoutingStrategy().coverage(terms, topic);
    const normalized = new DefaultRoutingStrategy({ coverageNormalize: 1 }).coverage(terms, topic);
    assert.equal(plain, 1 / 3);
    assert.ok(Math.abs(normalized - 1 / (Math.sqrt(3) * Math.sqrt(3))) < 1e-12);
    assert.equal(new DefaultRoutingStrategy({ coverageNormalize: 2 }).coverage(terms, topic), plain, '只在平手時決勝:覆蓋率本身不變');
    // 話題詞彙愈多,同樣的命中分數愈低
    const big = { keywords: new Map(Array.from({ length: 12 }, (_, i) => [`詞${i}`, 1])), termLastAt: new Map(), lastActiveAt: T0 };
    big.keywords.set('甲乙', 1);
    assert.ok(new DefaultRoutingStrategy({ coverageNormalize: 1 }).coverage(terms, big) < normalized);
});

test('平手實例:「圖傳延遲多少」—— 現況落在先建立的薄荷話題(採用的四項解不了它),常態化(分數或只在平手)落在無人機話題', async () => {
    assert.equal(await tieLanding({}), 'mint');
    assert.equal(await tieLanding(LEGACY), 'mint', '採用前也是落在先建立的話題');
    assert.equal(await tieLanding({ coverageNormalize: 1 }), 'drone');
    assert.equal(await tieLanding({ coverageNormalize: 2 }), 'drone');
    assert.equal(await tieLanding({ termCountWeighting: 1, coverageNormalize: 2 }), 'drone', '次數加權與平手決勝可以併用');
});

test('次數加權(預設):同樣各中一個詞,共用詞在話題裡出現愈多次的那一邊勝;全部命中時仍是 1', async () => {
    const script = [say('1', '甲題九九', 0), say('2', '丙題一一', 10), say('3', '丙題二二', 20), say('4', '丙題三三', 30), say('5', '丙題四四', 40), say('6', '甲題丙題戊戊', 50)];
    const landing = async params => {
        const d = make(params);
        let last = null;
        for (const m of script) last = await d.route('c', m);
        return last.topicId;
    };
    assert.equal(await landing({ termCountWeighting: 0 }), 't1', '關掉:1/4 對 1/4 平手,先建立的話題勝');
    assert.equal(await landing({}), 't2', '丙題在第二個話題出現 4 次,證據力較高');
    const topic = { keywords: new Map([['甲乙', 4], ['丙丁', 1]]), termLastAt: new Map(), lastActiveAt: T0 };
    const strategy = new DefaultRoutingStrategy();
    assert.equal(strategy.coverage(['甲乙', '丙丁'], topic), 1, '全部命中時是 1');
    assert.ok(Math.abs(strategy.coverage(['甲乙', '戊己', '庚辛'], topic) - (1 + Math.log(4)) / (2 + 1 + Math.log(4))) < 1e-12);
});

test('時間衰減:證據力以這個詞最近一次出現的時間起算,半衰期到了剩一半;每個詞的最後出現時間由訊息重建', async () => {
    const HALF = 30_000;
    const topic = { keywords: new Map([['甲乙', 1], ['丙丁', 1]]), termLastAt: new Map([['甲乙', T0], ['丙丁', T0 + HALF]]), lastActiveAt: T0 + HALF };
    const strategy = new DefaultRoutingStrategy({ keywordHalfLifeMs: HALF });
    const terms = ['甲乙', '戊己', '庚辛'];
    assert.ok(Math.abs(strategy.coverage(terms, topic, { now: T0 + HALF }) - 0.5 / (2 + 0.5)) < 1e-12, '甲乙過了一個半衰期:證據力剩一半');
    assert.equal(strategy.coverage(terms, topic, { now: T0 }), 1 / 3, '還沒衰減:與未加權相同');
    assert.equal(strategy.coverage(['丙丁', '戊己', '庚辛'], topic, { now: T0 + HALF }), 1 / 3, '剛出現的詞證據力是 1(與未加權相同)');
    // 整條路:兩個話題各中一個詞,現況平手 → 先建立的;衰減 → 詞還很新的那一個
    const script = [say('1', '甲題一一', 0), say('2', '乙題二二', 60), say('3', '甲題乙題戊戊', 61)];
    const landing = async params => {
        const d = make(params);
        let last = null;
        for (const m of script) last = await d.route('c', m);
        return last.topicId;
    };
    assert.equal(await landing({}), 't1');
    assert.equal(await landing({ keywordHalfLifeMs: HALF }), 't2');
    // termLastAt 跟著訊息走:落檔時更新、重新載入後由訊息重建
    const d = make({ keywordHalfLifeMs: HALF });
    await d.route('c', say('1', '甲題一一', 5));
    await d.route('c', say('2', '甲題二二', 25));
    assert.equal(lastAtOf(d, 't1', '甲題'), T0 + 25_000);
    await d.flushAll();
    const reloaded = make({ keywordHalfLifeMs: HALF, store: d._store });
    await reloaded.route('c', say('3', '丙題三三', 30));
    assert.equal(lastAtOf(reloaded, 't1', '甲題'), T0 + 25_000, '重新載入:由訊息的時間戳重建');
    assert.deepEqual(keywordsOf(reloaded, 't1'), keywordsOf(d, 't1'));
});

test('子話題重建詞彙(預設):拆分後子話題的詞彙由遷入的訊息重建(關掉則只有新詞,各計 1)', async () => {
    const script = [say('1', '甲題一一', 0), say('2', '甲題二二', 10), say('3', '甲題三三', 20), say('4', '甲題四四', 30),
        say('5', '甲題五五', 40), say('6', '甲題新詞子題', 50), say('7', '甲題子題新詞', 60)];
    const run = async params => {
        const d = make(params);
        const splits = [];
        d.onSplit = plan => splits.push(plan);
        for (const m of script) await d.route('c', m);
        return { d, splits };
    };
    // 新詞群只有兩則:回到兩則就拆,才拆得出子話題(預設要三則)
    const rebuilt = await run({ splitMinSize: 2 });
    assert.equal(rebuilt.splits.length, 1, '尾窗兩則共用新詞 → 拆出一個子話題');
    const novel = rebuilt.splits[0].novel;
    assert.ok(novel.length >= 2);
    const child = rebuilt.d.channels.get('c').topics.get('t2');
    assert.equal(child.keywords.get('甲題'), 2, '遷入的兩則都有的詞,次數是 2');
    assert.equal(child.keywords.get('題一'), undefined, '沒遷入的詞不會出現');
    assert.equal(lastAtOf(rebuilt.d, 't2', '甲題'), T0 + 60_000, '最後出現的時間取自遷入的訊息');
    const legacy = await run(LEGACY);
    assert.equal(legacy.splits.length, 1);
    assert.equal(legacy.splits[0].novel.length, novel.length, 'onSplit 事件裡的新詞不變');
    assert.deepEqual(legacy.d.channels.get('c').topics.get('t2').keywords, new Map(novel.map(t => [t, 1])), '關掉:子話題只有新詞');
    assert.equal((await run({})).splits.length, 0, '預設要遷走 3 則才拆:這裡只有兩則');
});

test('詞彙只取人類訊息(預設):端點寫進話題的回覆不進詞彙,也不參與拆分', async () => {
    const run = async params => {
        const d = make(params);
        const splits = [];
        d.onSplit = plan => splits.push(plan);
        for (const [i, text] of ['甲題一一', '甲題二二', '甲題三三'].entries()) await d.route('c', say(`m${i}`, text, i * 10));
        const topicId = d.channels.get('c').msgIndex.get('m0');
        d.append('c', topicId, { id: 'e1', authorId: 'bot', content: '範本文字一', timestamp: T0 + 40_000, authorEndpoint: 'echo:x' });
        d.append('c', topicId, { id: 'e2', authorId: 'bot', content: '範本文字二', timestamp: T0 + 50_000, authorEndpoint: 'echo:x' });
        return { d, splits, topicId };
    };
    const human = await run({ splitMinSize: 2 });
    assert.equal(human.splits.length, 0, '回覆對拆分靜默(即使兩則就拆)');
    assert.deepEqual(keywordsOf(human.d, human.topicId),
        [['甲題', 3], ['題一', 1], ['一一', 1], ['題二', 1], ['二二', 1], ['題三', 1], ['三三', 1]], '話題的詞彙只有三則人類訊息的詞');
    // 詞彙裡沒有範本的詞 → 只提到範本用語的訊息不會被這個話題吸走
    const next = await human.d.route('c', say('9', '範本文字', 70));
    assert.notEqual(next.topicId, human.topicId);
    // 採用前的兩次拆分:兩則回覆範本共用的新詞拆一次;兩則只靠「甲題」相連的人類訊息,各自獨有的詞也湊成一個「新詞群」再拆一次
    const legacy = await run(LEGACY);
    assert.equal(legacy.splits.length, 2, '採用前:回覆也算,兩則就拆');
    assert.ok(legacy.splits.some(plan => plan.novel.includes('範本')), '回覆範本的詞成了子話題的新詞');
    assert.ok(legacy.d.channels.get('c').topics.get('t2').keywords.has('範本') || legacy.d.channels.get('c').topics.get('t3').keywords.has('範本'));
});

test('拆分至少 N 則(預設 3):一次拆分要遷走滿 N 則才拆(關掉 = 兩則就拆;只靠舊詞相連的兩則同樣不算)', async () => {
    const head = ['甲題一一', '甲題二二', '甲題三三', '甲題四四', '甲題五五'];
    const run = async (params, texts) => {
        const d = make(params);
        const splits = [];
        d.onSplit = plan => splits.push(plan);
        let at = 0;
        for (const text of texts) await d.route('c', say(`m${at}`, text, at++ * 10));
        return splits;
    };
    const pair = ['甲題新詞子題', '甲題子題新詞'];
    assert.equal((await run({ splitMinSize: 2 }, [...head, ...pair])).length, 1, '兩則就拆:兩則帶著新詞就拆');
    assert.equal((await run({}, [...head, ...pair])).length, 0, '預設至少 3 則:兩則不拆');
    assert.equal((await run({}, [...head, ...pair, '甲題新詞子題六六'])).length, 1, '遷走三則就拆');
    // 只靠舊詞相連的兩則(各自獨有的詞不是共用的新詞):兩則就拆時照拆,起碼 3 則時不拆
    const anchorOnly = ['甲題一一', '甲題二二', '甲題三三', '一一四四', '題一六六'];
    assert.equal((await run({ splitMinSize: 2 }, anchorOnly)).length, 1, '尾窗裡兩則只靠「甲題」相連,各自獨有的詞被當成新詞群');
    assert.equal((await run({}, anchorOnly)).length, 0);
});

test('至少共用 N 個詞:只共用一個詞不再算重疊(現況 1 個就算)', async () => {
    const landing = async (params, content) => {
        const d = make(params);
        await d.route('c', say('1', '甲題一一', 0));
        return (await d.route('c', say('2', content, 10))).topicId;
    };
    assert.equal(await landing({}, '甲題二三'), 't1', '現況:共用「甲題」一個詞就歸併');
    assert.equal(await landing({ minSharedTerms: 2 }, '甲題二三'), 't2', '只共用一個詞:視為沒有重疊,另開話題');
    assert.equal(await landing({ minSharedTerms: 2 }, '一一甲題'), 't1', '共用「一一」「甲題」兩個詞:歸併');
});

test('判定快照多帶「共用幾個詞」;執行期可以調整這些參數,範圍由設定表把關', async () => {
    const d = make();
    const seen = [];
    d.onDecision = ({ scores }) => seen.push(scores);
    await d.route('c', say('1', '甲題一一', 0));
    await d.route('c', say('2', '甲題二三', 10));
    assert.deepEqual(seen[1], [{ topicId: 't1', coverage: 1 / 3, shared: 1 }]);
    d.configure({ coverageNormalize: 2, splitMinSize: 4, humanOnlyKeywords: 1, minSharedTerms: 2, termCountWeighting: 1, keywordHalfLifeMs: 5000, childVocabularyRebuild: 1 });
    assert.deepEqual([d.strategy.params.coverageNormalize, d.strategy.params.splitMinSize, d.settings().minSharedTerms], [2, 4, 2]);
    assert.throws(() => d.configure({ coverageNormalize: 3 }), error => error instanceof SettingsError && error.problems[0].key === 'coverageNormalize');
    assert.throws(() => d.configure({ splitMinSize: 1 }), /splitMinSize/);
});

test('參數全開時結果仍然確定:同一份腳本跑兩次,結構相同(含時間衰減);都給預設值就是現況', async () => {
    const params = { childVocabularyRebuild: 1, splitMinSize: 3, humanOnlyKeywords: 1, coverageNormalize: 2, termCountWeighting: 1, keywordHalfLifeMs: 30_000 };
    const script = buildScript({ themes: ['garden', 'drone', 'kitchen'], count: 60, seed: 3, bot: true, chat: 4 });
    const a = await runScript(script, params);
    assert.deepEqual(a.structure, (await runScript(script, params)).structure);
    const base = await runScript(script, {});
    assert.deepEqual(base.structure, (await runScript(script, Object.fromEntries(CANDIDATES))).structure, '參數都給預設值 = 現況');
    assert.notDeepEqual(base.structure.topics.map(t => t.msgIds.join()), a.structure.topics.map(t => t.msgIds.join()), '候選開著,結果會變(否則上面兩句什麼都沒證明)');
});
