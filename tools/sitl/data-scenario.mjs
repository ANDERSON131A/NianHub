// data-scenario.mjs — 資料情境:情境用資料寫(訊息腳本 + 期望的歸屬),不必寫 JS
//
// 一個 JSON 檔就是一個情境:
//   {
//     "id": "threads", "title": "…", "description": "…", "options": { "agent": false },
//     "script": [
//       { "who": "alice", "id": "a1", "say": "想在陽台種薄荷" },
//       { "who": "dave", "id": "d1", "say": ">>我也遇到斷線", "replyTo": "b1" },   // 回覆鏈:指向之前有 id 的訊息
//       { "advance": "11m" },                                    // 推進模擬時間
//       { "activity": "pin", "target": "a1", "who": "erin" },   // 平台觀察到的活動
//       { "model": "slow", "delayMs": 1500 },                   // 模擬模型的行為
//       { "queue": [{ "text": "指定的回覆" }] },                  // 模型接下來的表現
//       { "label": "推進 11 分鐘之後", "expectNow": { "archived": { "general": ["t1"] } } }   // 跑到這裡就檢查
//     ],
//     "expect": {
//       "decisions": ["a1:new", "b1:new", "d1:reply"],          // 每一則的判定(依序)
//       "groups": { "general": [["a1", "c1"], ["b1", "d1"]] },  // 期望的歸屬:同一組 = 同一個話題
//       "topics": { "general": { "t1": ["a1", "c1"] } },        // 嚴格版:話題編號與順序都要對
//       "archived": { "general": ["t1"] },                      // 已歸檔的話題
//       "tree": { "general": { "t2": "t1" } },                  // 子話題 → 父話題
//       "splits": 1,                                            // 拆分發生的次數
//       "counters": { "hub.errors": 0, "model.calls": 2 },      // 計數(hub.* / gates.* / model.* / agent.*)
//       "tally": { "new": 2, "join": 1, "reply": 1 }            // 判定種類 → 次數
//     }
//   }
// 每一項期望就是報表上的一項檢查:expect 在劇本跑完時檢查,expectNow 在走到那一步時檢查。
// 驗證不通過時說明規則與位置(例如 script[3]),不帶訊息內容。
// 放在 scenarios/*.json 的檔案會自動成為情境(與基線比對);
// node tools/sitl/run.mjs --data <檔> 則臨時跑一份不在 repo 裡的資料情境,不比對基線。

import fs from 'node:fs';
import path from 'node:path';
import { BEHAVIORS } from './sim-model.mjs';
import { parseDuration } from './clock.mjs';

export class DataScenarioError extends Error {
    constructor(message) { super(message); this.name = 'DataScenarioError'; }
}
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim() !== '';
const ID_PATTERN = /^[^\s:#]{1,64}$/;
const TOP_KEYS = ['id', 'title', 'description', 'options', 'script', 'expect'];
const OPTION_KEYS = ['agent', 'agentConfig', 'config', 'demuxerOptions'];
const EXPECT_KEYS = ['decisions', 'groups', 'topics', 'archived', 'tree', 'splits', 'counters', 'tally'];
const ACTIONS = ['say', 'activity', 'advance', 'model', 'queue', 'expectNow'];
const STEP_KEYS = {
    say: ['who', 'id', 'channel', 'replyTo'], activity: ['who', 'channel', 'target'], advance: [], model: ['delayMs'],
    queue: [], expectNow: ['label']
};
const COUNTER_ROOTS = ['hub', 'gates', 'model', 'agent'];

// 期望的形狀(expect 與 expectNow 共用)。ids:腳本裡出現過的訊息 id;期望只能引用它們
function validateExpect(expect, where, fail, ids) {
    if (!isObject(expect) || Object.keys(expect).length === 0) fail(where, '至少要有一項期望');
    for (const key of Object.keys(expect)) if (!EXPECT_KEYS.includes(key)) fail(where, `只接受 ${EXPECT_KEYS.join(' / ')}`);
    const needId = (id, at) => { if (typeof id !== 'string' || !ids.has(id)) fail(at, '只能引用腳本裡有 id 的訊息'); };
    if (expect.decisions !== undefined) {
        if (!Array.isArray(expect.decisions)) fail(`${where}.decisions`, '必須是陣列');
        expect.decisions.forEach((item, i) => {
            const at = `${where}.decisions[${i}]`;
            if (typeof item !== 'string' || !/^[^:\s]+:[^:\s]+$/.test(item)) fail(at, '格式是「id:判定」');
            needId(item.slice(0, item.indexOf(':')), at);
        });
    }
    for (const key of ['groups', 'topics', 'archived', 'tree']) {
        if (expect[key] === undefined) continue;
        if (!isObject(expect[key])) fail(`${where}.${key}`, '必須是「頻道 → …」的物件');
        for (const [channel, value] of Object.entries(expect[key])) {
            const at = `${where}.${key}.${channel}`;
            if (key === 'groups') {
                if (!Array.isArray(value) || value.length === 0) fail(at, '必須是非空的陣列(每一組是一個 id 陣列)');
                value.forEach((group, i) => {
                    if (!Array.isArray(group) || group.length === 0) fail(`${at}[${i}]`, '必須是非空的 id 陣列');
                    group.forEach(id => needId(id, `${at}[${i}]`));
                });
            } else if (key === 'topics') {
                if (!isObject(value)) fail(at, '必須是「話題 → id 陣列」的物件');
                for (const [topicId, list] of Object.entries(value)) {
                    if (topicId === '') fail(at, '話題的鍵必須是非空字串');
                    if (!Array.isArray(list) || !list.every(id => isText(id))) fail(`${at}.${topicId}`, '必須是非空字串的陣列');
                }
            } else if (key === 'archived') {
                if (!Array.isArray(value) || !value.every(isText)) fail(at, '必須是話題 id 的陣列');
            } else if (!Object.entries(value).every(([child, parent]) => child !== '' && isText(parent))) {
                fail(at, '必須是「子話題 → 父話題」的物件');
            }
        }
    }
    if (expect.splits !== undefined && !(Number.isSafeInteger(expect.splits) && expect.splits >= 0)) fail(`${where}.splits`, '必須是不為負的整數');
    for (const key of ['counters', 'tally']) {
        if (expect[key] === undefined) continue;
        if (!isObject(expect[key])) fail(`${where}.${key}`, '必須是物件');
        for (const [name, value] of Object.entries(expect[key])) {
            if (!(Number.isSafeInteger(value) && value >= 0)) fail(`${where}.${key}.${name}`, '必須是不為負的整數');
            if (key === 'counters' && !COUNTER_ROOTS.includes(name.split('.')[0])) fail(`${where}.counters.${name}`, `開頭必須是 ${COUNTER_ROOTS.join(' / ')} 之一`);
        }
    }
}

// 驗證一份資料;回傳正規化的 { id, title, description, options, script, expect }
export function validateDataScenario(data, source = '資料情境') {
    const fail = (where, rule) => { throw new DataScenarioError(`${source} 的 ${where}:${rule}`); };
    if (!isObject(data)) throw new DataScenarioError(`${source}:必須是 JSON 物件`);
    for (const key of Object.keys(data)) if (!TOP_KEYS.includes(key)) fail('(頂層)', `不認得的鍵;可用的是 ${TOP_KEYS.join(' / ')}`);
    if (typeof data.id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(data.id)) fail('id', '必須是 2–32 個小寫英數或連字號');
    for (const key of ['title', 'description']) if (!isText(data[key])) fail(key, '必須是非空字串');
    if (data.options !== undefined) {
        if (!isObject(data.options)) fail('options', '必須是物件');
        for (const key of Object.keys(data.options)) if (!OPTION_KEYS.includes(key)) fail('options', `只接受 ${OPTION_KEYS.join(' / ')}`);
        const { agent, agentConfig, config, demuxerOptions } = data.options;
        if (agent !== undefined && typeof agent !== 'boolean') fail('options.agent', '必須是布林值');
        for (const [name, value] of [['agentConfig', agentConfig], ['config', config]]) {
            if (value !== undefined && (!isObject(value) || !Object.values(value).every(v => typeof v === 'string'))) fail(`options.${name}`, '必須是「字串 → 字串」的物件');
        }
        if (demuxerOptions !== undefined && !isObject(demuxerOptions)) fail('options.demuxerOptions', '必須是物件');
    }
    if (!Array.isArray(data.script) || data.script.length === 0) fail('script', '必須是非空陣列');

    const ids = new Set();                                     // 腳本裡的訊息 id(replyTo / target 與期望只能引用它們)
    const earlier = new Set();                                 // 已經出現過的 id:replyTo / target 只能指向更早的
    data.script.forEach((step, index) => {
        const at = `script[${index}]`;
        if (!isObject(step)) fail(at, '必須是物件');
        const used = ACTIONS.filter(action => Object.hasOwn(step, action));
        if (used.length !== 1) fail(at, `要恰好有 ${ACTIONS.join(' / ')} 之中的一個`);
        const [action] = used;
        const allowed = STEP_KEYS[action];
        for (const key of Object.keys(step)) {
            if (key !== action && !allowed.includes(key)) fail(at, `${action} 只接受 ${allowed.length ? allowed.join(' / ') : '自己的值'}`);
        }
        for (const key of allowed) {
            if (['who', 'channel', 'label'].includes(key) && step[key] !== undefined && !isText(step[key])) fail(`${at}.${key}`, '必須是非空字串');
        }
        if (allowed.includes('id')) {
            if (step.id !== undefined && (typeof step.id !== 'string' || !ID_PATTERN.test(step.id))) fail(`${at}.id`, '必須是 1–64 個不含空白、冒號與 # 的字元');
            if (step.id !== undefined && ids.has(step.id)) fail(`${at}.id`, '重複(同一份腳本裡 id 必須唯一)');
        }
        if (action === 'say') {
            if (!isText(step.say)) fail(`${at}.say`, '必須是非空字串');
            if (step.replyTo !== undefined && !earlier.has(step.replyTo)) fail(`${at}.replyTo`, '必須指向這一步之前、有 id 的訊息');
        } else if (action === 'activity') {
            if (!isText(step.activity)) fail(`${at}.activity`, '必須是非空字串');
            if (step.target !== undefined && !earlier.has(step.target)) fail(`${at}.target`, '必須指向這一步之前、有 id 的訊息');
        } else if (action === 'advance') {
            // 看不懂的時間長度回傳 null:null >= 0 在 JavaScript 裡成立,所以先確認是數字
            const ms = typeof step.advance === 'string' ? parseDuration(step.advance) : step.advance;
            if (!(typeof ms === 'number' && ms >= 0)) fail(`${at}.advance`, '必須是不為負的毫秒數,或看得懂的時間長度(例 11m、1h30m、90s)');
        } else if (action === 'model') {
            if (!BEHAVIORS.includes(step.model)) fail(`${at}.model`, `必須是 ${BEHAVIORS.join(' / ')} 之一`);
            if (step.delayMs !== undefined && !(Number.isFinite(step.delayMs) && step.delayMs >= 0)) fail(`${at}.delayMs`, '必須是不為負的數');
        } else if (action === 'queue') {
            if (!Array.isArray(step.queue) || step.queue.length === 0 || !step.queue.every(isObject)) fail(`${at}.queue`, '必須是非空的物件陣列(每一步是 { text } / { calls } / { fail } / { hold, text })');
        }
        if (step.id !== undefined) { ids.add(step.id); earlier.add(step.id); }
    });
    let inline = 0;
    data.script.forEach((step, index) => {
        if (!isObject(step) || step.expectNow === undefined) return;
        validateExpect(step.expectNow, `script[${index}].expectNow`, fail, ids);
        inline++;
    });
    if (data.expect !== undefined) validateExpect(data.expect, 'expect', fail, ids);
    if (inline === 0 && data.expect === undefined) fail('expect', '沒有 expect 時,腳本裡至少要有一步 expectNow');
    return { id: data.id, title: data.title, description: data.description, options: data.options ?? {}, script: data.script, expect: data.expect ?? null };
}

// 資料 → 情境(與 JS 情境同一個形狀:run 倒劇本,check 對全貌檢查期望)
export function dataScenario(data, { source = '資料情境' } = {}) {
    const spec = validateDataScenario(data, source);
    const ids = new Set(spec.script.filter(step => step.id !== undefined).map(step => step.id));
    return {
        id: spec.id,
        title: spec.title,
        description: spec.description,
        options: spec.options,
        data: true,                                           // 標示:這是資料情境
        source,
        async run(bench, checker) {
            for (const step of spec.script) {
                if (step.say !== undefined) {
                    await bench.say(step.say, { who: step.who ?? 'owner', channel: step.channel ?? 'general', id: step.id ?? null, replyToId: step.replyTo ?? null });
                } else if (step.activity !== undefined) {
                    await bench.activity({ who: step.who ?? 'owner', channel: step.channel ?? 'general', activity: step.activity, target: step.target ?? null });
                } else if (step.advance !== undefined) {
                    await bench.advance(step.advance);
                } else if (step.model !== undefined) {
                    bench.model.set(step.model, { delayMs: step.delayMs ?? null });
                } else if (step.queue !== undefined) {
                    bench.model.queue(...step.queue);
                } else {
                    await bench.idle();
                    checkExpectations(step.expectNow, checker, bench, await bench.snapshot(), { label: step.label, ids });
                }
            }
        },
        async check(t, bench, snap) {
            if (spec.expect) checkExpectations(spec.expect, t, bench, snap, { ids });
        }
    };
}

// 分組的正規形:組內排序、組間依首個 id 排序 —— 比的是「哪些訊息在同一組」,不管順序
const canonical = groups => groups.map(group => [...group].sort()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
const show = value => JSON.stringify(value);
const topicsOf = (snap, channel) => snap.channels[channel]?.structure.topics ?? [];

// 計數的路徑:hub.* / gates.* 在 snap.counters 之下,其餘(model.* / agent.*)是全貌的頂層。
// 路徑上沒有這個欄位就明講 —— 不悄悄當成 0(拼錯欄位而期望剛好是 0 時,會假通過)
export function lookupCounter(snap, path) {
    const [root, ...rest] = path.split('.');
    if (!COUNTER_ROOTS.includes(root)) throw new DataScenarioError(`expect.counters.${path}:開頭必須是 ${COUNTER_ROOTS.join(' / ')} 之一`);
    let value = root === 'hub' || root === 'gates' ? snap.counters[root] : snap[root];
    for (const key of rest) {
        if (value === null || value === undefined) throw new DataScenarioError(`expect.counters.${path}:沒有這個計數`);
        value = value[key];
    }
    if (value === null || value === undefined || typeof value === 'object') throw new DataScenarioError(`expect.counters.${path}:沒有這個計數`);
    return value;
}

// 期望 → 檢查項。label:跑到一半的檢查所帶的前綴(說明這是哪個時刻)
export function checkExpectations(expect, t, bench, snap, { label = '', ids = null } = {}) {
    const note = text => (label ? `${label} —— ` : '') + text;
    if (expect.decisions !== undefined) {
        const wanted = new Set(expect.decisions.map(item => item.slice(0, item.indexOf(':'))));
        const actual = bench.observer.of('decision').filter(e => wanted.has(e.id)).map(e => `${e.id}:${e.decision}`);
        t.deepEqual(actual, expect.decisions, note('判定依序(只列腳本裡有 id 的訊息)'));
    }
    for (const [channel, groups] of Object.entries(expect.groups ?? {})) {
        // 只看腳本裡的 id:活動事件與助手的回覆(不帶腳本裡的 id)不計入分組
        const actual = topicsOf(snap, channel)
            .map(topic => ({ topicId: topic.topicId, ids: topic.msgIds.filter(id => ids.has(id)) }))
            .filter(topic => topic.ids.length > 0);
        t.equal(show(canonical(actual.map(topic => topic.ids))), show(canonical(groups)),
            note(`歸屬(${channel}):同一組的訊息落在同一個話題、不同組的不相混 —— ${actual.map(topic => `${topic.topicId}=${show(topic.ids)}`).join(' ')}`));
    }
    for (const [channel, wanted] of Object.entries(expect.topics ?? {})) {
        t.deepEqual(Object.fromEntries(topicsOf(snap, channel).map(topic => [topic.topicId, topic.msgIds])), wanted, note(`話題的內容(${channel}):話題編號、順序與每一則都相同`));
    }
    for (const [channel, wanted] of Object.entries(expect.archived ?? {})) {
        t.deepEqual(topicsOf(snap, channel).filter(topic => topic.archived).map(topic => topic.topicId).sort(), [...wanted].sort(), note(`已歸檔的話題(${channel})`));
    }
    for (const [channel, wanted] of Object.entries(expect.tree ?? {})) {
        t.deepEqual(Object.fromEntries(topicsOf(snap, channel).filter(topic => topic.depth > 0).map(topic => [topic.topicId, topic.parentId])), wanted, note(`話題的父子關係(${channel})`));
    }
    if (expect.splits !== undefined) t.equal(bench.observer.of('split').length, expect.splits, note('拆分發生的次數'));
    for (const [path, value] of Object.entries(expect.counters ?? {})) t.equal(lookupCounter(snap, path), value, note(`計數 ${path}`));
    for (const [kind, value] of Object.entries(expect.tally ?? {})) t.equal(snap.tally[kind] ?? 0, value, note(`判定的次數:${kind}`));
}

// 讀一個 JSON 檔;讀不到、不是合法的 JSON、驗證不過,都以 DataScenarioError 說明
export function loadDataScenarioFile(file) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) { throw new DataScenarioError(`${file}:讀不到檔案(${error.code ?? error.name})`); }
    let data;
    try { data = JSON.parse(text); } catch { throw new DataScenarioError(`${file}:不是合法的 JSON`); }
    return dataScenario(data, { source: path.basename(file) });
}

// 目錄裡的 *.json 都是資料情境(依檔名排序);id 不可重複
export function loadDataScenarios(dir) {
    const seen = new Set();
    return fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort().map(name => {
        const scenario = loadDataScenarioFile(path.join(dir, name));
        if (seen.has(scenario.id)) throw new DataScenarioError(`${name}:情境 id 重複(${scenario.id})`);
        seen.add(scenario.id);
        return scenario;
    });
}
