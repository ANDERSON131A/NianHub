// split-index.test.js — 拆分檢查的增量索引(roadmap 2.8):結果與整份現算一字不差;每一則只取詞一次
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { createLogger } from '../src/core/Logger.js';
import { buildScript } from '../tools/cluster-eval.mjs';

const T0 = 1_700_000_000_000;
const QUIET = createLogger({ level: 'silent' });
const make = (options = {}) => new TopicDemuxer({ logger: QUIET, botId: 'ancraftbot', store: new MemoryTopicStore(), ...options });
const say = (id, content, at = 0) => ({ id, authorId: 'u', content, timestamp: T0 + at * 1000, replyToId: null });
const WHEEL = ['一一', '二二', '三三', '四四', '五五', '六六'];

// 每個頂層話題各算兩次:走增量索引的一次、整份現算的一次 —— 必須相同(計畫裡的詞、訊息與順序都一樣)
function assertBothWays(d) {
    const state = d.channels.get('c');
    const view = d._view(state);
    let checked = 0;
    for (const topic of state.topics.values()) {
        if (topic.depth !== 0 || topic.msgs.length === 0) continue;
        const index = d._splitIndexOf(state, topic, topic.msgs[topic.msgs.length - 1]);
        assert.deepEqual(d.strategy.planSplit(view, topic, index), d.strategy.planSplit(view, topic), `話題 ${topic.topicId}(${topic.msgs.length} 則)`);
        checked++;
    }
    return checked;
}

// 照模擬台的路走:人類訊息 route、端點的回覆 append;每一步之後兩條路都對一次
async function walk(d, script, { moveTo = null } = {}) {
    let checks = 0;
    for (const [n, step] of script.entries()) {
        if (step.kind === 'say') await d.route('c', { id: step.id, authorId: step.who, content: step.content, timestamp: step.at });
        else {
            const topicId = d.channels.get('c').msgIndex.get(step.to);
            d.append('c', topicId, { id: step.id, authorId: 'bot', content: step.content, timestamp: step.at, authorEndpoint: 'echo:x', replyToId: step.to });
        }
        checks += assertBothWays(d);
        if (moveTo && n === moveTo) {
            // 手動搬移:把某一則搬到別的話題,之後繼續路由 —— 兩個話題的索引都重建過
            const state = d.channels.get('c');
            const first = state.topics.get('t1');
            const other = [...state.topics.values()].find(t => t !== first && !t.archived);
            if (first.msgs.length > 5 && other) {
                await d.moveEntry('c', first.msgs[2].id, other.topicId);
                checks += assertBothWays(d);
            }
        }
    }
    return checks;
}

test('增量索引與整份現算一字不差:交錯的人群、端點的回覆、閒聊;拆分之後、手動搬移之後都對得上', async () => {
    // 種子 6:新預設(一次拆分至少遷走 3 則)下這份語料拆 4 次 —— 每次拆分之後父話題的索引都整份重建,兩條路都要對得上
    const script = buildScript({ themes: ['garden', 'drone', 'kitchen'], count: 90, seed: 6, bot: true, chat: 4 });
    const d = make();
    const splits = [];
    d.onSplit = plan => splits.push(plan);
    const checks = await walk(d, script, { moveTo: 60 });
    assert.ok(splits.length >= 2, `這份語料有拆分(實際 ${splits.length} 次)`);
    assert.ok(checks > 300, `逐步都比對過(${checks} 次)`);
});

test('增量索引與整份現算一字不差:靜默的規則不同時(詞彙只取人類訊息)也對得上;關掉之後索引整份重建', async () => {
    const script = buildScript({ themes: ['garden', 'drone'], count: 60, seed: 2, bot: true });
    const human = make({ humanOnlyKeywords: 1 });
    assert.ok((await walk(human, script)) > 100);
    const topic = human.channels.get('c').topics.get('t1');
    const botCount = topic.msgs.filter(m => m.authorEndpoint !== undefined).length;
    if (botCount) assert.ok(!human._splitIndex.get(topic).spoken.some(m => m.authorEndpoint !== undefined), '端點的回覆不在索引裡');
    // 執行期關掉:索引的靜默規則與參數不同 → 重建,端點的回覆回到索引裡
    human.configure({ humanOnlyKeywords: 0 });
    const state = human.channels.get('c');
    for (const t of state.topics.values()) {
        if (t.depth !== 0 || !t.msgs.length) continue;
        const rebuilt = human._splitIndexOf(state, t, t.msgs[t.msgs.length - 1]);
        assert.equal(rebuilt.humanOnly, false);
    }
    assertBothWays(human);
});

test('每一則只取詞一次:拆分檢查不再隨著話題變大而重新取詞(拆分之後重建索引也不重新取詞)', async () => {
    const d = make();
    let extractions = 0;
    const real = new WeakMap();
    d._terms = { get: key => real.get(key), set: (key, value) => { extractions++; real.set(key, value); } };
    let at = 0;
    for (let i = 0; i < 600; i++) await d.route('c', say(`m${i}`, `甲題${WHEEL[i % WHEEL.length]}`, at++));
    assert.equal(extractions, 600, '600 則就取 600 次詞');
    const topic = d.channels.get('c').topics.get('t1');
    assert.equal(d._splitIndex.get(topic).spoken.length, 600, '索引跟著話題長');
    assert.equal(d._splitIndex.get(topic).first.get('甲題'), 0);
    assert.equal(d._splitIndex.get(topic).first.get(WHEEL[3]), 3, '每個詞第一次出現的位置');
    // 尾窗三則帶著新詞 → 拆分(預設一次至少遷走 3 則,兩則不拆);父話題的索引被清掉,下一則落檔時整份重建 —— 取詞的結果都還在快取裡
    const splits = [];
    d.onSplit = plan => splits.push(plan);
    await d.route('c', say('n1', '甲題新詞子題', at++));
    await d.route('c', say('n2', '甲題子題新詞', at++));
    assert.equal(splits.length, 0, '兩則帶著新詞:不拆');
    await d.route('c', say('n3', '甲題新詞子題六六', at++));
    assert.equal(splits.length, 1);
    assert.equal(d._splitIndex.has(topic), false, '拆分遷移之後,父話題的索引等待重建');
    await d.route('c', say('n4', `甲題${WHEEL[0]}`, at++));
    assert.equal(extractions, 604, '重建索引沒有重新取詞');
    const index = d._splitIndex.get(topic);
    assert.equal(index.spoken.length, 601, '原本的 600 則(遷走的是另外三則)+ 後來的一則');
    assert.equal(index.msgsLength, topic.msgs.length);
    assertBothWays(d);
});

test('從儲存層載入的話題:索引在載入後第一次落檔時整份建立,之後只追加', async () => {
    const first = make();
    let at = 0;
    for (let i = 0; i < 40; i++) await first.route('c', say(`m${i}`, `甲題${WHEEL[i % WHEEL.length]}`, at++));
    await first.flushAll();
    const reloaded = make({ store: first._store });
    await reloaded.route('c', say('x1', '甲題一一', at++));     // 觸及頻道:從儲存層載入 40 則,再落檔這一則
    const topic = reloaded.channels.get('c').topics.get('t1');
    assert.equal(topic.msgs.length, 41);
    assert.equal(reloaded._splitIndex.get(topic).spoken.length, 41);
    await reloaded.route('c', say('x2', '甲題二二', at++));
    assert.equal(reloaded._splitIndex.get(topic).spoken.length, 42);
    assertBothWays(reloaded);
});
