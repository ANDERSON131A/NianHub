// sitl-web.test.js — 網頁儀表板:只綁本機的 HTTP 服務、與終端機相同的指令語言、SSE、入口
import './_no-net-loopback.js';   // 離線守衛(只放行迴圈位址)
import './_env.js';               // 資料目錄隔離
import { after } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createBench } from '../tools/sitl/bench.mjs';
import { createWebFront, HOST, DEFAULT_PORT } from '../tools/sitl/front-web.mjs';
import { HELP } from '../tools/sitl/commands.mjs';
import { T0 } from '../tools/sitl/clock.mjs';
import { SETTINGS } from '../src/core/settings.js';
import { TEST_DATA_DIR } from './_env.js';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const FRONT = path.join(REPO, 'tools', 'sitl', 'front-web.mjs');
after(() => fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }));
const leftovers = () => fs.readdirSync(TEST_DATA_DIR).sort().join('|');

// 起一個儀表板:埠 = 0(系統挑),暫存目錄在測試目錄之下
async function open() {
    const bench = await createBench({ tempRoot: TEST_DATA_DIR });
    const front = createWebFront(bench);
    const served = await front.listen({ port: 0 });
    const base = `http://${HOST}:${served.port}`;
    const call = (method, route, body, headers = {}) => fetch(base + route, {
        method,
        headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const input = async (line, extra = {}) => (await call('POST', '/api/input', { line, ...extra })).json();
    return { ...served, base, front, call, input, close: async () => { await front.close(served); await bench.close(); } };
}

// 不經 fetch 的請求(要自訂 Host、Origin 或送原始本文的時候用)
function raw(port, { method = 'GET', route = '/api/state', headers = {}, body = null }) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: HOST, port, method, path: route, headers }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8')
            }));
        });
        req.setTimeout(10_000, () => req.destroy(new Error('請求等太久')));
        req.on('error', reject);
        req.end(body ?? undefined);
    });
}

// SSE 的下一幀:event: 名稱 + data: JSON
async function frames(res) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    return async () => {
        for (;;) {
            const end = buffer.indexOf('\n\n');
            if (end >= 0) {
                const frame = buffer.slice(0, end);
                buffer = buffer.slice(end + 2);
                const event = /^event: (\S+)/m.exec(frame)?.[1];
                const data = /^data: (.*)$/m.exec(frame)?.[1] ?? '{}';
                return { event, data: JSON.parse(data) };
            }
            const { value, done } = await reader.read();
            if (done) throw new Error('事件流提前結束');
            buffer += decoder.decode(value, { stream: true });
        }
    };
}

// 啟動入口(子進程)。它是一般的程式,暫存目錄建在「系統暫存」之下 ——
// 把系統暫存指到測試目錄,就能確定它有沒有清乾淨
function launchFront(env) {
    const child = spawn(process.execPath, [FRONT], {
        env: { ...process.env, TEMP: TEST_DATA_DIR, TMP: TEST_DATA_DIR, TMPDIR: TEST_DATA_DIR, ...env },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    const out = { stdout: '', stderr: '' };
    child.stdout.on('data', chunk => { out.stdout += chunk; });
    child.stderr.on('data', chunk => { out.stderr += chunk; });
    out.done = new Promise(resolve => child.on('exit', code => { out.code = code; resolve(out); }));
    return { child, out };
}
async function until(read, { timeout = 20_000, every = 50 } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
        const value = await read().catch(() => null);
        if (value) return value;
        if (Date.now() > end) throw new Error('等太久');
        await new Promise(resolve => setTimeout(resolve, every));
    }
}
// 清掉子進程留下的暫存目錄(Windows 上 kill 是強制結束,程式來不及自己收)
const sweepSitlDirs = () => {
    for (const name of fs.readdirSync(TEST_DATA_DIR)) {
        if (name.startsWith('up70-sitl-')) fs.rmSync(path.join(TEST_DATA_DIR, name), { recursive: true, force: true });
    }
};

test('網頁儀表板:只綁 127.0.0.1;頁面自足;全貌有插件、模型、日誌與統計', async () => {
    const web = await open();
    try {
        assert.equal(HOST, '127.0.0.1');
        assert.equal(DEFAULT_PORT, 7789);
        assert.equal(web.server.address().address, '127.0.0.1', '只綁本機');
        assert.match(web.base, /^http:\/\/127\.0\.0\.1:\d+$/);

        const page = await fetch(`${web.base}/`);
        assert.equal(page.status, 200);
        assert.match(page.headers.get('content-type') ?? '', /^text\/html; charset=utf-8/);
        assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'self'/, '頁面只准載入自己的東西');
        const html = await page.text();
        assert.match(html, /<meta charset="utf-8">/);
        assert.match(html, /軟體在環模擬台/);
        assert.equal((html.match(/class="col"/g) ?? []).length, 3, '三欄:對話 · 判定與話題森林 · 日誌與統計');
        for (const id of ['chatList', 'textInput', 'sendBtn', 'who', 'channel', 'actVerb', 'actTarget', 'actBtn', 'decVerdict', 'decHistory',
            'forest', 'tabLive', 'tabReplay', 'paneLive', 'paneReplay', 'paramPanel', 'replayBtn', 'replayCompare', 'forestReplay', 'logList', 'statsBody']) {
            assert.equal(html.includes(`id="${id}"`), true, `頁面有 #${id}`);
        }
        assert.equal(html.includes('id="paneReplay" class="pane" hidden'), true, '重放分頁預設收著');
        assert.equal(/https?:\/\//.test(html), false, '頁面不引用任何網址');
        assert.equal(/<script[^>]+src=|<(link|img|iframe)\b/.test(html), false, '不載入外部資源');
        assert.equal(/\son[a-z]+="/.test(html), false, '沒有行內的事件處理(資料不拼進屬性)');
        assert.equal(html.includes('.topic .ttags'), true, '話題盒有標籤的樣式');

        const res = await fetch(`${web.base}/api/state`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('access-control-allow-origin'), null, '不給任何跨源授權');
        const state = await res.json();
        assert.deepEqual(state.plugins, ['agent', 'commands', 'transport']);
        assert.deepEqual([...state.endpoints].sort(), ['agent:main', 'platform:sitl']);
        assert.equal(state.speaker, 'owner');
        assert.deepEqual(state.model, { behavior: 'normal', calls: 0 });
        assert.deepEqual(state.behaviors.length, 6);
        assert.deepEqual([state.chat, state.decisions, state.splits, state.channels], [[], [], [], {}]);
        assert.deepEqual(state.help, HELP);
        assert.equal(typeof state.time, 'string');
        assert.ok(state.logs.some(l => l.level === 'info' && l.source === 'kernel' && l.line.includes('已載入 agent')), '內核日誌在(帶等級與來源)');
        assert.match(state.stats.join('\n'), /助手      任務 0\(完成 0\)/);
        assert.deepEqual(state.counters, {
            hub: { delivered: 0, dropped: 0, timedOut: 0, circuitBroken: 0, errors: 0 },
            gates: { asked: 0, claimed: 0, timedOut: 0 }
        }, '統計另外給結構化的數字(頁面排成表格)');
        assert.deepEqual(state.tally, {});
        assert.deepEqual(state.moves, []);
        assert.deepEqual(state.params, Object.fromEntries(SETTINGS.filter(s => s.group === 'routing').map(s => [s.option, s.def])), '全貌帶著路由參數(預設值)');
        assert.deepEqual(state.paramInfo, SETTINGS.filter(s => s.group === 'routing').map(s => ({ name: s.option, def: s.def, about: s.about })),
            '每個路由參數的預設與說明來自設定表');
        for (const { name } of state.paramInfo) assert.equal(html.includes(`${name}: {`), true, `設定表的 ${name} 在頁面上有滑桿`);

        assert.equal((await fetch(`${web.base}/nowhere`)).status, 404);
        assert.equal((await fetch(`${web.base}/panel.html`)).status, 404, '頁面只從根路徑給,不當檔案伺服器');
        assert.equal((await fetch(`${web.base}/api/input`)).status, 404, '讀取不打輸入端點');
    } finally { await web.close(); }
    assert.equal(leftovers(), '', '關閉後沒有留下模擬台的暫存目錄');
});

test('活動、參數與重放:只重放歸檔的內容,不改動即時話題', async () => {
    const web = await open();
    try {
        await web.input('!ping');
        await web.input('@agent 薄荷需要多少陽光?');
        const activity = await web.call('POST', '/api/activity', { activity: 'join', target: 'alice' });
        assert.equal(activity.status, 200);
        let state = (await activity.json()).state;
        assert.ok(state.channels.general.topics.flatMap(t => t.msgs).some(m => m.kind === 'activity' && m.activity === 'join'));
        assert.equal(state.chat.find(m => m.text === '!ping').topic, null, '未歸檔的指令沒有可搬移的話題');

        const params = await web.call('POST', '/api/params', { joinThreshold: 0.2 });
        assert.equal(params.status, 200);
        state = (await params.json()).state;
        assert.equal(state.params.joinThreshold, 0.2);
        assert.equal((await web.call('POST', '/api/params', { joinThreshold: -1 })).status, 400);
        assert.equal((await web.call('POST', '/api/params', { unknown: 1 })).status, 400);
        assert.equal((await web.call('POST', '/api/activity', { activity: '' })).status, 400);

        const res = await web.call('POST', '/api/replay', {});
        assert.equal(res.status, 200);
        const { replay } = await res.json();
        assert.deepEqual(replay.counts, { messages: 1, activities: 1, replies: 1, unplaced: 0, skipped: 1 });
        assert.equal(replay.params.joinThreshold, 0.2);
        assert.equal(replay.compare.general.onlyB, 0, '被閘門認領的指令沒有進入重放話題');
        assert.equal(replay.compare.general.samePartition, true, '訊息、活動與助手回覆的歸屬與即時相同');
        const previews = replay.channels.general.topics.flatMap(t => t.msgs);
        assert.ok(previews.some(m => m.kind === 'activity' && m.activity === 'join'));
        assert.ok(previews.some(m => m.endpoint === 'agent:main'), '助手回覆也在重放結果');
        assert.ok(previews.every(m => m.content !== '!ping'));
        const after = await (await web.call('GET', '/api/state')).json();
        assert.deepEqual(after.channels, state.channels, '重放沒有改動即時話題');
        assert.equal(after.model.calls, state.model.calls, '重放沒有呼叫模型');
    } finally { await web.close(); }
});

test('重放不重演手動搬移,比較會顯示歸屬的差異', async () => {
    const web = await open();
    try {
        await web.input('薄荷需要陽光');
        await web.input('薄荷需要澆水');
        const before = (await web.input('無人機訊號斷線')).state;
        const mint = before.channels.general.topics.find(t => t.msgs.some(m => m.content.includes('薄荷')));
        const drone = before.channels.general.topics.find(t => t.msgs.some(m => m.content.includes('無人機')));
        assert.ok(mint && drone && mint.topicId !== drone.topicId);
        const id = before.chat.find(m => m.text === '薄荷需要澆水').id;
        const moved = (await web.input(`/move ${id} ${drone.topicId} general`)).state;
        assert.equal(moved.chat.find(m => m.id === id).topic, drone.topicId, '對話欄顯示搬移後的落點');
        const { replay } = await (await web.call('POST', '/api/replay', {})).json();
        assert.equal(replay.moveSeq, moved.moves.at(-1).seq);
        assert.equal(replay.compare.general.samePartition, false);
        assert.equal(replay.compare.general.moved, 1);
    } finally { await web.close(); }
});

test('活動端點:以目前的身分、在指定的頻道送進核心,落在它對象所在的話題;不是一則判定', async () => {
    const web = await open();
    try {
        const rejected = async (body, headers, status, pattern) => {
            const res = await web.call('POST', '/api/activity', body, headers);
            assert.equal(res.status, status, `應回 ${status}`);
            assert.match((await res.json()).error, pattern);
        };
        await rejected({}, {}, 400, /activity 必填/);
        await rejected({ activity: '   ' }, {}, 400, /activity 必填/);
        await rejected({ activity: 'x'.repeat(65) }, {}, 400, /activity 最多 64 個字元/);
        await rejected({ activity: 'pin', target: {} }, {}, 400, /target 須是字串或數字/);
        await rejected({ activity: 'pin', target: 'x'.repeat(257) }, {}, 400, /target 最多 256 個字元/);
        await rejected({ activity: 'pin', channel: 'bad channel' }, {}, 400, /頻道名稱/);
        await rejected(['join'], {}, 400, /JSON 物件/);
        await rejected(null, {}, 400, /JSON 物件/);
        await rejected({ activity: 'join' }, { 'content-type': 'text/plain' }, 415, /application\/json/);
        let state = await fetch(`${web.base}/api/state`).then(r => r.json());
        assert.deepEqual([state.chat, state.channels], [[], {}], '不合格的活動一則都沒進核心');

        await web.input('/as alice');
        const stateOf = promise => promise.then(r => r.state);
        let r = await stateOf(web.call('POST', '/api/activity', { activity: 'join', target: 'dave', channel: 'garden' }).then(x => x.json()));
        const seen = item => (({ kind, who, channel, text, target }) => ({ kind, who, channel, text, target }))(item);
        assert.deepEqual(r.chat.map(seen), [{ kind: 'activity', who: 'alice', channel: 'garden', text: 'join', target: 'dave' }]);
        const [quiet] = r.channels.garden.topics;
        assert.deepEqual([quiet.participants, quiet.msgs],
            [[], [{ author: 'alice', endpoint: null, content: 'join dave', kind: 'activity', activity: 'join', target: 'dave' }]],
            '頻道裡還沒有話語:活動自己開一個話題,不算參與者');

        r = await stateOf(web.input('薄荷要怎麼照顧'));
        const question = r.chat.at(-1).id;
        const topic = r.channels.general.topics[0].topicId;
        const decisions = r.decisions.length;
        // 對象是訊息的 id:落在那一則所在的話題;認不得的對象:接在頻道的最後落點
        const act = body => stateOf(web.call('POST', '/api/activity', body).then(x => x.json()));
        r = await act({ activity: 'pin', target: question });
        r = await act({ activity: 'purge', target: 7 });
        assert.deepEqual(r.chat.slice(-2).map(seen), [
            { kind: 'activity', who: 'alice', channel: 'general', text: 'pin', target: question },
            { kind: 'activity', who: 'alice', channel: 'general', text: 'purge', target: 7 }]);
        assert.deepEqual(r.channels.general.topics.map(t => [t.topicId, t.msgCount]), [[topic, 3]]);
        assert.deepEqual(r.channels.general.topics[0].msgs.map(m => [m.kind, m.activity, m.target, m.content]), [
            [null, null, null, '薄荷要怎麼照顧'], ['activity', 'pin', question, `pin ${question}`], ['activity', 'purge', '7', 'purge 7']],
            '歸檔進話題的活動帶著動詞與對象(對象一律存成字串)');
        assert.equal(r.decisions.length, decisions, '活動對歸屬靜默:沒有判定');
        r = await stateOf(web.input('我家的薄荷一直長不好', { channel: 'garden' }));
        assert.deepEqual(r.channels.garden.topics.map(t => [t.msgCount, t.participants]), [[1, []], [1, ['alice']]],
            '活動過後,頻道裡的第一句話仍然自己開話題');
    } finally { await web.close(); }
});

test('重放與參數:參數沒動時與即時相同,調了就看得到差別;這裡只收路由參數,由設定表驗證', async () => {
    const web = await open();
    try {
        const post = async (route, body) => (await web.call('POST', route, body)).json();
        const shape = state => Object.entries(state.channels).map(([name, info]) => [name, info.topics.map(t => `${t.topicId}/${t.depth}/${t.msgCount}`)]);
        const say = async (line, extra) => (await web.input(line, extra)).state;
        let last = null;
        // 帶著新詞的追問要三則才拆(預設):端點的回覆對拆分靜默,所以三則都由人類說
        for (const line of ['薄荷陽台陽光', '/as alice', '薄荷澆水土壤', '陽台陽光肥料', '/as owner', '@agent 薄荷要怎麼照顧?', '>>衛星空間望遠鏡', '>>衛星軌道星系', '>>衛星軌道速度']) {
            last = await say(line);
        }
        assert.deepEqual(shape(last), [['general', ['t1/0/5', 't2/1/3']]], '人群聊出一個話題;點名之後追問三句,拆出一個子話題');
        assert.equal(last.splits.length, 1);

        let r = await post('/api/replay', {});
        assert.equal(r.ok, true);
        const same = { identical: true, topicsA: 2, topicsB: 2, moved: 0, onlyA: 0, onlyB: 0, samePartition: true };
        assert.deepEqual(r.replay.compare, { general: same }, '參數沒動:重放與即時相同');
        assert.deepEqual(r.replay.counts, { messages: 7, activities: 0, replies: 1, unplaced: 0, skipped: 0 });
        assert.deepEqual(r.replay.params, last.params);
        assert.deepEqual(shape(r.replay), shape(last), '重放給出另一份同形狀的話題清單(含訊息預覽)');
        assert.equal(r.replay.upTo, last.chat.at(-1).n, '時間線的位置記到最後一則');
        assert.deepEqual(await post('/api/replay', {}), r, '重放是確定的');
        const untouched = await fetch(`${web.base}/api/state`).then(x => x.json());
        assert.deepEqual([untouched.counters, untouched.decisions.length, untouched.chat.length, untouched.model.calls],
            [last.counters, last.decisions.length, last.chat.length, last.model.calls], '重放不改變模擬台');

        r = await post('/api/params', { maxDepth: 1 });
        assert.equal(r.ok, true);
        assert.deepEqual(r.params, { ...last.params, maxDepth: 1 });
        assert.equal(r.state.params.maxDepth, 1, '全貌帶著調整後的參數');
        r = await post('/api/replay', {});
        assert.deepEqual(r.replay.compare, {
            general: { identical: false, topicsA: 2, topicsB: 1, moved: 3, onlyA: 0, onlyB: 0, samePartition: false }
        }, '不產生子話題:同一份輸入只分出一個話題(比較的 A 是即時、B 是重放)');
        assert.deepEqual(shape(r.replay), [['general', ['t1/0/8']]]);

        // 訊息只有名稱與規則,不含值;不是滑桿上的參數(哪怕是分群器收的設定)一律不收
        const rejected = async (body, pattern) => {
            const res = await web.call('POST', '/api/params', body);
            assert.equal(res.status, 400, '應回 400');
            const { error } = await res.json();
            assert.match(error, pattern);
            return error;
        };
        await rejected({ spawnThreshold: 5 }, /^設定錯誤:spawnThreshold 必須是 0 到 1 之間的數字$/);
        await rejected({ splitWindow: 0 }, /splitWindow 必須是 1 以上的整數/);
        await rejected({ maxDepth: 0 }, /^設定錯誤:maxDepth 必須是 1 以上的整數$/);
        await rejected({ maxDepth: '2' }, /maxDepth 必須是 1 以上的整數/);
        await rejected({ joinThreshold: null }, /joinThreshold 必須是 0 到 1 之間的數字/);
        await rejected({ nope: 1 }, /只調路由參數/);
        assert.equal((await rejected({ persistDelayMs: 5000 }, /只調路由參數/)).includes('5000'), false, '訊息不含值');
        await rejected(null, /JSON 物件/);
        await rejected([], /JSON 物件/);
        for (const route of ['/api/params', '/api/replay', '/api/activity']) {
            assert.equal((await web.call('POST', route, {}, { 'content-type': 'text/plain' })).status, 415, `${route}:只收 application/json`);
            const cross = await raw(web.port, { method: 'POST', route, body: '{}', headers: { 'content-type': 'application/json', origin: 'null' } });
            assert.equal(cross.status, 403, `${route}:別的網站送不進來`);
            assert.equal((await fetch(`${web.base}${route}`)).status, 404, `${route}:讀取不打寫入端點`);
        }
        const tuned = { ...last.params, maxDepth: 1 };
        assert.deepEqual((await fetch(`${web.base}/api/state`).then(x => x.json())).params, tuned, '不合格的參數一個都沒套用');

        // 調過參數之後的新訊息用新參數判定:線上的子話題還在(回覆鏈),重放裡沒有子話題可落
        last = await say('>>衛星導航系統');
        r = await post('/api/replay', {});
        assert.equal(r.replay.upTo, last.chat.at(-1).n, '有新輸入之後,時間線的位置跟著走');
        assert.deepEqual(r.replay.compare.general, { identical: false, topicsA: 2, topicsB: 1, moved: 4, onlyA: 0, onlyB: 0, samePartition: false });
    } finally { await web.close(); }
});

test('輸入:訊息進核心、回覆回到對話;指令與終端機同一套;回覆可以指向某一則', async () => {
    const web = await open();
    try {
        let r = await web.input('@agent 薄荷要怎麼照顧?');
        assert.equal(r.ok, true);
        assert.equal(r.kind, 'message');
        assert.deepEqual(r.lines, []);
        let chat = r.state.chat;
        assert.equal(chat.length, 2, '一則提問、一則回覆');
        assert.deepEqual(
            (({ kind, who, channel, text, replyTo }) => ({ kind, who, channel, text, replyTo }))(chat[0]),
            { kind: 'message', who: 'owner', channel: 'general', text: '@agent 薄荷要怎麼照顧?', replyTo: null });
        assert.equal(chat[1].kind, 'reply');
        assert.equal(chat[1].endpoint, 'agent:main');
        assert.equal(chat[1].replyTo, chat[0].id, '回覆指向觸發它的那一則');
        assert.match(chat[1].text, /^關於「薄荷要怎麼照顧/);
        assert.equal(typeof chat[1].topic, 'string');
        assert.equal(chat[0].n < chat[1].n, true, '時間線依發生順序');
        assert.equal(r.state.agent.done, 1);
        assert.equal(r.state.model.calls, 1);
        assert.equal(r.state.decisions[0].decision, 'new');
        assert.equal(r.state.decisions[0].author, 'owner');
        assert.ok(r.state.decisions[0].terms.length > 0, '判定帶著取到的詞彙');
        assert.equal(r.state.channels.general.topics.length >= 1, true);
        assert.ok(r.state.channels.general.topics.every(t => Array.isArray(t.msgs)), '話題帶著訊息預覽');
        assert.ok(r.state.channels.general.topics.every(t => t.msgs.every(m => [...m.content].length <= 25)), '預覽有長度上限');
        assert.ok(r.state.decisions.every(d => [...d.content].length <= 61), '判定裡的內容有長度上限');

        r = await web.input('/crowd garden 4');
        assert.equal(r.kind, 'command');
        assert.equal(r.name, 'crowd');
        assert.match(r.lines[0], /^倒入 4 則對話/);
        assert.equal(r.state.chat.length, 6, '倒入的 4 則都在對話裡');

        r = await web.input('/as alice');
        assert.equal(r.state.speaker, 'alice');
        r = await web.input('我家的薄荷一直長不好', { channel: 'garden' });
        assert.equal(r.state.chat.at(-1).who, 'alice', '以 alice 的身分');
        assert.equal(r.state.chat.at(-1).channel, 'garden');
        assert.equal(Array.isArray(r.state.channels.garden.topics), true, '新頻道出現在全貌裡');
        r = await web.input('薄荷需要多少陽光', { channel: 'garden' });
        assert.deepEqual(r.state.channels.garden.topics.flatMap(t => t.tags), ['薄荷'], '重複出現的詞成為標籤(話題摘要帶著 tags)');

        // 手動歸屬修正:/move <id> <話題> [頻道];全貌帶著搬移紀錄
        r = await web.input('今晚吃火鍋好嗎', { channel: 'garden' });
        const pot = r.state.channels.garden.topics.find(t => t.msgCount === 1).topicId;
        const mintTopic = r.state.channels.garden.topics.find(t => t.msgCount === 2).topicId;
        const movedId = r.state.chat.find(item => item.channel === 'garden').id;
        r = await web.input(`/move ${movedId} ${pot} garden`);
        assert.equal(r.name, 'move');
        assert.deepEqual(r.lines, [`已搬移:${mintTopic} → ${pot}`]);
        assert.deepEqual(r.state.moves.map(m => [m.channel, m.entryId, m.from, m.to]), [['garden', movedId, mintTopic, pot]]);

        r = await web.input('/as owner');
        r = await web.input('/time +30m');
        assert.equal(r.state.now, T0 + 1_800_000);
        assert.match(r.lines[0], /時間推進 \+30m → /);

        // 查詢與匯出:與終端機同一套指令語言
        r = await web.input('/channels');
        assert.equal(r.kind, 'command');
        assert.deepEqual(r.lines, ['  #garden', '  #general']);
        r = await web.input('/find 種薄荷');
        assert.equal(r.name, 'find');
        assert.match(r.lines[0], /  #general t1  命中 \d+ \/ \d+ 則 · 最後活動 /);
        r = await web.input('/export t1');
        assert.equal(r.name, 'export');
        assert.equal(r.lines[0], '# t1 —— 頻道 general');

        // 明確指定回覆對象(頁面上點某一則的 ↩):回覆助手的訊息也是一種點名,助手會再答一次
        const answer = chat[1];
        const before = r.state.chat.length;
        r = await web.input('謝謝,再追問一句', { replyToId: answer.id });
        assert.equal(r.state.chat.length, before + 2, '追問,以及助手對追問的回覆');
        const followUp = r.state.chat[before];
        assert.equal(followUp.replyTo, answer.id);
        assert.equal(r.state.decisions[0].decision, 'reply', '回覆鏈是最強的信號');
        assert.equal(r.state.decisions[0].topicId, answer.topic, '追問落在回覆所屬的話題');
        assert.equal(r.state.chat[before + 1].replyTo, followUp.id, '回覆指向觸發它的那一則');
        assert.equal(r.state.agent.done, 2);

        // 「>>內容」:回覆該頻道的最後一則訊息(與終端機接入層相同的語法)
        r = await web.input('>>我也是');
        assert.equal(r.state.chat.at(-1).text, '我也是', '>> 不算進內容');
        assert.equal(r.state.chat.at(-1).replyTo, followUp.id);
        r = await web.input('>>');
        assert.equal(r.kind, 'empty');
        assert.deepEqual(r.lines, ['(回覆是空的)']);

        // 模型太慢:逾時通知走直接回覆(不屬於任何話題)
        r = await web.input('/model slow 5000');
        assert.match(r.lines[0], /模擬模型:slow/);
        r = await web.input('@agent 這一題會逾時');
        const notice = r.state.chat.at(-1);
        assert.equal(notice.kind, 'reply');
        assert.equal(notice.topic, null);
        assert.equal(notice.text, '⏱ 這一題沒能在期限內答完。');
        assert.equal(r.state.agent.timeouts, 1);
        assert.match(r.state.stats.join('\n'), /模型      slow · 呼叫 3 次/);

        // 不是模擬台指令的 /開頭:不進核心,說清楚
        const count = r.state.chat.length;
        r = await web.input('/join #tech');
        assert.equal(r.kind, 'unknown');
        assert.match(r.lines[0], /沒有這個指令:\/join/);
        assert.equal(r.state.chat.length, count);
        r = await web.input('/trace 3');
        assert.equal(r.lines.length, 3);
        assert.equal(r.lines.every(line => line.includes('→ ')), true);
        r = await web.input('/corelog off');
        assert.match(r.lines[0], /這個介面沒有核心訊息的開關/);
        // 逐則追蹤是內核日誌的 debug 行:頁面據此決定顯不顯示(「核心逐則訊息」勾選框)
        r = await web.input('想在陽台種薄荷');
        assert.ok(r.state.logs.some(l => l.level === 'debug' && l.source === 'kernel' && l.line.includes('收到訊息 | 頻道: general')), '逐則追蹤帶著 debug 等級與來源進全貌');
    } finally { await web.close();
    }
});

test('防護:不合格的輸入回 400;純文字回 415;太大回 413;別的網站與別的 Host 回 403', async () => {
    const web = await open();
    try {
        const rejected = async (body, headers, status, pattern) => {
            const res = await web.call('POST', '/api/input', body, headers);
            assert.equal(res.status, status, `應回 ${status}`);
            assert.match((await res.json()).error, pattern);
        };
        await rejected({ line: '   ' }, {}, 400, /line 必填/);
        await rejected({ line: 123 }, {}, 400, /line 必填/);
        await rejected({}, {}, 400, /line 必填/);
        await rejected({ line: 'x'.repeat(2001) }, {}, 400, /一行最多 2000/);
        await rejected({ line: '你好', channel: 'bad channel' }, {}, 400, /頻道名稱/);
        await rejected({ line: '你好', replyToId: 5 }, {}, 400, /replyToId/);
        await rejected(['你好'], {}, 400, /JSON 物件/);
        await rejected('你好', {}, 400, /JSON 物件/);
        await rejected({ line: '你好' }, { 'content-type': 'text/plain' }, 415, /application\/json/);
        const big = JSON.stringify({ line: 'x'.repeat(20_000) });
        const tooBig = await raw(web.port, { method: 'POST', route: '/api/input', body: big, headers: { 'content-type': 'application/json' } });
        assert.equal(tooBig.status, 413);
        assert.match(JSON.parse(tooBig.text).error, /太大/);
        const broken = await raw(web.port, { method: 'POST', route: '/api/input', body: '{ "line": ', headers: { 'content-type': 'application/json' } });
        assert.equal(broken.status, 400);
        assert.match(JSON.parse(broken.text).error, /不是合法的 JSON/);

        const hostHeader = `${HOST}:${web.port}`;
        // 別的網站:沒有源(null)、同主機不同通訊協定或不同埠,都算跨源
        for (const origin of ['null', `https://${hostHeader}`, `http://${HOST}:${web.port + 1}`]) {
            const res = await raw(web.port, { headers: { host: hostHeader, origin } });
            assert.equal(res.status, 403, `Origin ${origin} → 拒絕`);
            assert.match(JSON.parse(res.text).error, /跨源/);
        }
        assert.equal((await raw(web.port, { headers: { host: 'somewhere-else' } })).status, 403, 'Host 不是本機 → 拒絕');
        assert.equal((await raw(web.port, { headers: { host: `${HOST}` } })).status, 200, '本機的 Host 不帶埠也行');
        assert.equal((await raw(web.port, { headers: { host: `localhost:${web.port}` } })).status, 200, 'localhost 也是本機');
        const same = await raw(web.port, { method: 'POST', route: '/api/input', body: JSON.stringify({ line: '你好' }),
            headers: { 'content-type': 'application/json', origin: `http://${hostHeader}` } });
        assert.equal(same.status, 200, '同源的寫入放行');
        assert.equal(JSON.parse(same.text).ok, true);

        // 路徑本身解析不了:回 400,不讓服務倒下
        await assert.rejects(web.front.route({ method: 'GET', url: '//', headers: { host: hostHeader } }, {}), error => error.status === 400);
    } finally { await web.close(); }
});

test('SSE:連上先打招呼,之後有變化就通知一聲;別的網站拿不到事件流', { timeout: 30_000 }, async () => {
    const web = await open();
    const ac = new AbortController();
    try {
        const res = await fetch(`${web.base}/events`, { signal: ac.signal });
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
        const next = await frames(res);
        const hello = await next();
        assert.equal(hello.event, 'hello');
        assert.equal(typeof hello.data.now, 'number');
        const waiting = next();
        await web.input('想在陽台種薄荷');
        const frame = await waiting;
        assert.equal(frame.event, 'change');
        assert.equal(typeof frame.data.now, 'number');
        const denied = await raw(web.port, { route: '/events', headers: { origin: 'null' } });
        assert.equal(denied.status, 403);
    } finally {
        ac.abort();
        await web.close();
    }
});

test('同時進來的請求一個處理完才換下一個:每一題的回覆都先送達,下一題才進核心', async () => {
    const web = await open();
    try {
        await web.input('/model slow 120');
        const channels = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'];
        const results = await Promise.all(channels.map(channel => web.input(`@agent ${channel} 的問題`, { channel })));
        assert.equal(results.every(r => r.ok && r.kind === 'message'), true);
        const state = await fetch(`${web.base}/api/state`).then(r => r.json());
        const chat = state.chat;
        const replies = chat.filter(item => item.kind === 'reply');
        assert.equal(replies.length, 6, '六題都答了');
        for (const reply of replies) {
            const index = chat.indexOf(reply);
            assert.equal(chat[index - 1].kind, 'message', '回覆緊接在它的題目後面');
            assert.equal(reply.replyTo, chat[index - 1].id);
            assert.equal(reply.channel, chat[index - 1].channel);
        }
        assert.equal(state.agent.done, 6);
    } finally { await web.close(); }
});

test('入口:埠由 UP70_SITL_PORT 決定(0 = 系統挑);埠被占用時說清楚、結束碼 1、不留暫存目錄', { timeout: 60_000 }, async () => {
    const bad = launchFront({ UP70_SITL_PORT: '七千' });
    const badOut = await bad.out.done;
    assert.equal(badOut.code, 1);
    assert.match(badOut.stderr, /UP70_SITL_PORT 須是 0~65535 的整數/);
    assert.equal(leftovers(), '', '還沒起模擬台就擋下:沒有暫存目錄');

    const web = await open();
    try {
        const mine = leftovers();                       // 這個服務自己的暫存目錄
        const taken = launchFront({ UP70_SITL_PORT: String(web.port) });
        const takenOut = await taken.out.done;
        assert.equal(takenOut.code, 1, `結束碼(主控台:${takenOut.stderr})`);
        assert.match(takenOut.stderr, /無法綁 127\.0\.0\.1:\d+\(可能已經有一個儀表板在跑\)/);
        assert.equal(leftovers(), mine, '啟動失敗的子進程沒有留下暫存目錄');
    } finally { await web.close(); }
    assert.equal(leftovers(), '', '關閉之後測試目錄是空的');

    const live = launchFront({ UP70_SITL_PORT: '0' });
    try {
        // 子進程在印出網址之前就結束(啟動失敗)→ 把它的主控台內容帶出來;否則等到網址出現
        const shown = await Promise.race([
            until(async () => /127\.0\.0\.1:(\d+)/.exec(live.out.stdout)?.[1]),
            live.out.done.then(out => { throw new Error(`入口提前結束(結束碼 ${out.code}):${out.stderr}`); })
        ]).catch(error => {
            throw new Error(`${error.message}(子進程的主控台:${JSON.stringify(live.out.stdout.slice(0, 200))} ${JSON.stringify(live.out.stderr.slice(0, 300))})`);
        });
        const port = Number(shown);
        const base = `http://${HOST}:${port}`;
        const state = await until(() => fetch(`${base}/api/state`).then(r => (r.ok ? r.json() : null)));
        assert.deepEqual(state.plugins, ['agent', 'commands', 'transport']);
        assert.match(live.out.stdout, /不載 \.env · 模型是模擬的 · 只綁本機/);
        assert.equal((await fetch(`${base}/`)).status, 200);
        const posted = await fetch(`${base}/api/input`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ line: '@agent 你好' })
        }).then(r => r.json());
        assert.equal(posted.state.agent.done, 1, '入口起來的服務走的是同一條管線');
    } finally {
        live.child.kill();
        await live.out.done;
        sweepSitlDirs();
    }
    if (process.platform !== 'win32') assert.equal(live.out.code, 0, 'POSIX 上收到終止訊號是正常關機');
    assert.equal(leftovers(), '', '子進程結束後,測試目錄裡沒有留下任何東西');
});
