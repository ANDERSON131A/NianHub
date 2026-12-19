// front-web.mjs — 網頁儀表板
//
// 一個只綁本機的 HTTP 服務,包著同一個模擬台:瀏覽器送來的每一行輸入走與終端機相同的指令語言,
// 內核的變化即時推到頁面。你看到的是生產同一條管線 —— 接入層 → 內核 → 第一方插件 → 回覆回到頁面。
//
// 與終端機體驗台相同的隔離:不載 .env、只載第一方目錄、模型是模擬的、資料在自清的暫存目錄。
// 服務本身零依賴(node:http + SSE),只綁 127.0.0.1,沒有驗證 —— 不要把它轉發到別的機器。
// 三道起碼的防護(別的網頁不能偷看、也不能偷送):
//   · Host 不是本機 → 拒絕(擋掉以本機之名轉址而來的請求)
//   · 帶了 Origin 而且不是同源 → 拒絕
//   · 寫入只收 application/json(跨源的表單與純文字送不進來)
//
// 用法:node tools/sitl/front-web.mjs        (或 sh play.sh web)
//   埠:UP70_SITL_PORT(預設 7789;0 = 系統挑一個)· Ctrl+C 關機
//   結束碼與 index.js 同一條契約:0 = 正常停止,1 = 非預期錯誤
//
//   GET  /            頁面(panel.html)
//   GET  /api/state   此刻的全貌:對話、判定、話題森林、日誌、統計、路由參數(值與設定表的說明)
//   POST /api/input   { "line": "…", "channel"?, "replyToId"? } —— 一則訊息,或一個模擬台的指令
//   POST /api/activity { "activity": "…", "target"?, "channel"? } —— 平台觀察到的活動(加入、釘選……),
//                     以目前的身分、在指定的頻道(預設 general)
//   POST /api/params  { "joinThreshold": …, … } —— 調路由參數(同一張設定表驗證;只影響之後的判定)
//   POST /api/replay  {} —— 把到目前為止的輸入在目前的參數下重放一次(只重放分群,不改變模擬台)
//   GET  /events      SSE:hello → 之後每次變化通知一聲(change),頁面再來取全貌

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ACTIVITY_KIND, MAX_ACTIVITY_CHARS, MAX_TARGET_CHARS } from '../../src/core/box/entryFields.js';
import { createBench } from './bench.mjs';
import { HELP, formatStats, parseCommand, runCommand } from './commands.mjs';
import { formatTime } from './clock.mjs';
import { ROUTING_INFO, ROUTING_PARAMS, previewOf, rerun, routingParams } from './rerun.mjs';
import { BEHAVIORS } from './sim-model.mjs';

export const HOST = '127.0.0.1';        // 只綁本機:沒有驗證的服務不出這台機器
export const DEFAULT_PORT = 7789;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PANEL_FILE = path.join(HERE, 'panel.html');
const MAX_LINE = 2000;                  // 一行輸入的上限(字元)
const MAX_BODY = 16 * 1024;             // 請求本文的上限(位元組)
const CHAT_LIMIT = 200;                 // 一次送給頁面的對話則數(最新的在後)
const LOG_LIMIT = 120;                  // 一次送給頁面的日誌行數
const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const CHANNEL_RE = /^[A-Za-z0-9_-]{1,64}$/;

const clip = (text, max) => {
    const chars = [...String(text)];
    return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
};

// 請求層的錯誤:帶著要回給瀏覽器的狀態碼
const fail = (status, message) => Object.assign(new Error(message), { status });

// 一行輸入的形狀:line 必填;頻道與回覆對象是選填
function parseInput(body) {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw fail(400, '請送一個 JSON 物件');
    const { line, channel, replyToId } = body;
    if (typeof line !== 'string' || !line.trim()) throw fail(400, 'line 必填,而且要是非空字串');
    if (line.length > MAX_LINE) throw fail(400, `一行最多 ${MAX_LINE} 個字元`);
    const where = channel === undefined || channel === null ? 'general' : channel;
    if (typeof where !== 'string' || !CHANNEL_RE.test(where)) throw fail(400, '頻道名稱須是 1~64 個英數字元、底線或連字號');
    const target = replyToId === undefined || replyToId === null ? null : replyToId;
    if (target !== null && (typeof target !== 'string' || target.length === 0 || target.length > 200)) throw fail(400, 'replyToId 須是不超過 200 個字元的字串');
    return { line: line.trim(), channel: where, replyToId: target };
}

export function createWebFront(bench) {
    const platform = bench?.platform;
    if (typeof platform?.say !== 'function' || !Array.isArray(platform.history) || !Array.isArray(platform.sent)) {
        throw new Error('網頁儀表板需要一個模擬台(createBench 的回傳值,而且用預設的模擬平台)');
    }
    let speaker = 'owner';
    let queue = Promise.resolve();
    let pending = null;                 // 併在一起的變更通知
    const clients = new Set();

    // ── 觀測:有事件、有回覆送達、有日誌 → 通知頁面 ──
    const push = (type, data) => {
        const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const res of clients) {
            if (res.writableEnded || res.destroyed) { clients.delete(res); continue; }
            try { res.write(payload); } catch { clients.delete(res); }
        }
    };
    // 一則訊息會連帶好幾個事件、好幾行日誌:三十毫秒之內的併成一聲,頁面再來取全貌
    const changed = () => {
        if (pending) return;
        pending = setTimeout(() => { pending = null; push('change', { now: bench.clock.now() }); }, 30);
    };
    const offEvent = bench.observer.onEvent(changed);
    platform.onSend = changed;

    // ── 輸入:與終端機相同的指令語言,排在同一條佇列上 ──
    async function handle({ line, channel, replyToId }) {
        const command = parseCommand(line);
        if (command) {
            const lines = await runCommand(bench, command, {
                speaker, setSpeaker: who => { speaker = who; }, channel, coreLog: null
            });
            if (lines === null) return { kind: 'unknown', lines: [`沒有這個指令:/${command.name}(清單見 /help)`] };
            return { kind: 'command', name: command.name, lines };
        }
        // 訊息:「>>內容」回覆該頻道的最後一則(與終端機接入層相同的語法);明確指定對象時以它為準
        let content = line;
        let target = replyToId;
        if (content.startsWith('>>')) {
            content = content.slice(2).trim();
            target ??= platform.lastOf(channel);
        }
        if (!content) return { kind: 'empty', lines: ['(回覆是空的)'] };
        await bench.say(content, { who: speaker, channel, replyToId: target });
        return { kind: 'message', lines: [] };
    }

    // 請求同時進來也是一個處理完才換下一個:助手的回覆先送達,下一則才進核心
    function submit(input) {
        const run = queue.then(() => handle(input), () => handle(input));
        queue = run.then(() => undefined, () => undefined);
        return run;
    }

    // ── 活動:平台觀察到的(加入、釘選……),以目前的身分在指定的頻道;排在同一條佇列上 ──
    function parseActivity(body) {
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw fail(400, '請送一個 JSON 物件');
        const { activity, target, channel } = body;
        if (typeof activity !== 'string' || !activity.trim()) throw fail(400, 'activity 必填,而且要是非空字串');
        if (activity.length > MAX_ACTIVITY_CHARS) throw fail(400, `activity 最多 ${MAX_ACTIVITY_CHARS} 個字元`);
        const where = channel === undefined || channel === null ? 'general' : channel;
        if (typeof where !== 'string' || !CHANNEL_RE.test(where)) throw fail(400, '頻道名稱須是 1~64 個英數字元、底線或連字號');
        const what = target === undefined || target === null ? null : target;
        if (what !== null && typeof what !== 'string' && typeof what !== 'number') throw fail(400, 'target 須是字串或數字');
        if (typeof what === 'string' && what.length > MAX_TARGET_CHARS) throw fail(400, `target 最多 ${MAX_TARGET_CHARS} 個字元`);
        return { activity: activity.trim(), target: what, channel: where };
    }
    function activity(input) {
        const send = () => bench.activity({ who: speaker, channel: input.channel, activity: input.activity, target: input.target });
        const run = queue.then(send, send);
        queue = run.then(() => undefined, () => undefined);
        return run;
    }

    // ── 路由參數:只有滑桿上的那幾個;值由同一張設定表驗證,不合格回 400(訊息只有名稱與規則、不含值) ──
    async function setParams(body) {
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw fail(400, '請送一個 JSON 物件');
        const foreign = Object.keys(body).filter(key => !ROUTING_PARAMS.includes(key));
        if (foreign.length) throw fail(400, `這裡只調路由參數:${ROUTING_PARAMS.join(' / ')}`);
        try {
            bench.kernel.demuxer.configure(body);
        } catch (error) {
            if (error?.code === 'ERR_UP70_SETTINGS') throw fail(400, error.message);
            throw error;
        }
        changed();                                     // 別的頁面也來取新的參數
        return { ok: true, params: routingParams(bench.kernel.demuxer), state: await state() };
    }

    // ── 重放:排在佇列上,輸入處理完才重放(重放讀的是到目前為止的輸入)──
    function replay() {
        const run = queue.then(() => rerun(bench), () => rerun(bench));
        queue = run.then(() => undefined, () => undefined);
        return run;
    }

    // ── 全貌 ──
    // 時間線:人類訊息、活動與送達的回覆,依發生的順序(對話欄的資料來源)
    function chat(snap) {
        const { history, sent } = platform;
        const places = new Map();
        for (const [channel, info] of Object.entries(snap.channels)) {
            for (const topic of info.structure.topics) {
                for (const id of topic.msgIds) places.set(`${channel}\u0000${id}`, topic.topicId);
            }
        }
        const topicOf = (channel, id) => id == null ? null : places.get(`${channel}\u0000${id}`) ?? null;
        return [
            ...history.map(r => (r.kind === 'activity'
                ? { n: r.order, channel: r.channel, kind: 'activity', who: r.who, text: r.activity, target: r.target ?? null, at: r.at }
                : { n: r.order, channel: r.channel, kind: 'message', id: r.id, who: r.who, text: r.content, replyTo: r.replyToId ?? null, topic: topicOf(r.channel, r.id), at: r.at })),
            ...sent.map(({ entry, channelId, topicId, at, order }) => (entry.kind === ACTIVITY_KIND
                ? { n: order, channel: channelId, kind: 'activity', who: entry.authorEndpoint ?? 'platform', text: entry.activity ?? '(活動)', at }
                : {
                    n: order, channel: channelId, kind: 'reply', id: entry.id ?? null, who: entry.authorId ?? 'bot',
                    endpoint: entry.authorEndpoint ?? null, text: String(entry.content), replyTo: entry.replyToId ?? null,
                    topic: topicId === null ? null : (entry.id == null ? topicId : topicOf(channelId, entry.id)), at
                }))
        ].sort((a, b) => a.n - b.n).slice(-CHAT_LIMIT);
    }

    // 最近的判定(新的在前):誰說了什麼、落在哪裡、憑什麼(覆蓋率最高的前六名)
    const decisions = () => bench.observer.of('decision').slice(-12).reverse().map(e => ({
        seq: e.seq, channel: e.channelId, author: e.author, content: clip(e.content, 60),
        decision: e.decision, topicId: e.topicId, terms: e.terms.slice(0, 10),
        scores: [...e.scores].sort((a, b) => b.coverage - a.coverage).slice(0, 6)
    }));
    const splits = () => bench.observer.of('split').slice(-6).map(e => ({
        seq: e.seq, channel: e.channelId, parent: e.parent, child: e.child, novel: e.novel.slice(0, 6), moved: e.moved
    }));
    const moves = () => bench.observer.of('move').slice(-6).map(e => ({
        seq: e.seq, channel: e.channelId, entryId: e.entryId, from: e.from, to: e.to
    }));

    async function state() {
        const snap = await bench.snapshot();
        const channels = {};
        for (const [name, info] of Object.entries(snap.channels)) {
            channels[name] = {
                topics: info.topics.map(t => ({
                    ...t,
                    // 活動事件也帶著 kind / activity / target:頁面以不同的樣式呈現
                    msgs: bench.kernel.demuxer.getTopicContext(name, t.topicId, 30).map(previewOf)
                }))
            };
        }
        return {
            now: snap.now, time: formatTime(snap.now),
            plugins: snap.plugins, endpoints: snap.endpoints,
            speaker, behaviors: BEHAVIORS, model: snap.model, agent: snap.agent,
            counters: snap.counters, tally: snap.tally,
            // 路由參數:目前的值(params)與設定表的說明(paramInfo:名稱、預設、用途)—— 頁面的滑桿據此排
            params: routingParams(bench.kernel.demuxer), paramInfo: ROUTING_INFO,
            chat: chat(snap), decisions: decisions(), splits: splits(), moves: moves(),
            logs: bench.observer.logs.slice(-LOG_LIMIT).map(l => ({ level: l.level, source: l.source, line: clip(l.line, 200) })),
            channels, stats: formatStats(snap), help: HELP
        };
    }

    // ── HTTP ──
    const json = (res, code, body) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
    };
    const readBody = req => new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let tooBig = false;
        req.on('data', chunk => {
            size += chunk.length;
            // 超過上限就不再收,但把請求讀完 —— 才回得了 413
            if (size > MAX_BODY) { tooBig = true; chunks.length = 0; return; }
            if (!tooBig) chunks.push(chunk);
        });
        req.on('end', () => (tooBig ? reject(fail(413, '請求本文太大')) : resolve(Buffer.concat(chunks))));
        req.on('error', () => reject(fail(400, '請求中斷')));
    });
    const readJson = async req => {
        // 累積完再一次轉碼:多位元組字元不會被跨塊切壞
        const text = (await readBody(req)).toString('utf8');
        try { return JSON.parse(text); }
        catch { throw fail(400, '請求本文不是合法的 JSON'); }
    };

    async function route(req, res) {
        let url;
        try { url = new URL(req.url, `http://${HOST}`); } catch { throw fail(400, '看不懂的請求路徑'); }
        // 只服務本機:Host 不是本機、或者帶了別的網站的 Origin —— 一律拒絕
        if (!LOCAL_HOST.test(String(req.headers.host ?? ''))) throw fail(403, '只服務本機');
        const origin = req.headers.origin;
        if (origin !== undefined && String(origin).toLowerCase() !== `http://${String(req.headers.host).toLowerCase()}`) {
            throw fail(403, '不接受跨源請求');
        }

        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
            res.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                'cache-control': 'no-store',
                'x-content-type-options': 'nosniff',
                // 頁面不載入任何外部資源;腳本與樣式就寫在這一頁裡
                'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'"
            });
            return res.end(fs.readFileSync(PANEL_FILE));
        }
        if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, await state());
        // 送東西進來的端點一律只收 application/json(跨源的表單與純文字送不進來)
        const jsonBody = async () => {
            if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw fail(415, '只收 application/json');
            return readJson(req);
        };
        if (req.method === 'POST' && url.pathname === '/api/input') {
            const result = await submit(parseInput(await jsonBody()));
            return json(res, 200, { ok: true, ...result, state: await state() });
        }
        if (req.method === 'POST' && url.pathname === '/api/activity') {
            await activity(parseActivity(await jsonBody()));
            return json(res, 200, { ok: true, state: await state() });
        }
        if (req.method === 'POST' && url.pathname === '/api/params') return json(res, 200, await setParams(await jsonBody()));
        if (req.method === 'POST' && url.pathname === '/api/replay') {
            await jsonBody();
            return json(res, 200, { ok: true, replay: await replay() });
        }
        if (req.method === 'GET' && url.pathname === '/events') {
            res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no'
            });
            res.write(`event: hello\ndata: ${JSON.stringify({ now: bench.clock.now() })}\n\n`);
            clients.add(res);
            req.on('close', () => clients.delete(res));
            return;
        }
        throw fail(404, '沒有這個路徑');
    }

    // 啟動 HTTP 服務:一律綁 HOST;port = 0 由系統挑。回傳實際的埠與網址
    async function listen({ port = DEFAULT_PORT } = {}) {
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`埠須是 0~65535 的整數(收到 ${port})`);
        const server = http.createServer((req, res) => {
            route(req, res).catch(error => {
                if (res.headersSent) return res.end();
                if (error.status) return json(res, error.status, { error: error.message });
                json(res, 500, { error: `處理失敗:${error?.code ?? error?.name}` });
            });
        });
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, HOST, () => { server.off('error', reject); resolve(); });
        });
        const actual = server.address().port;
        return { server, port: actual, url: `http://${HOST}:${actual}` };
    }

    // 關閉:不再收請求、通知全部斷開、佇列裡的工作跑完。模擬台本身由呼叫端關(bench.close)
    async function close({ server } = {}) {
        if (pending) { clearTimeout(pending); pending = null; }
        offEvent();
        platform.onSend = null;
        for (const res of clients) res.end();
        clients.clear();
        if (server) {
            const closed = new Promise(resolve => server.close(resolve));
            server.closeAllConnections?.();
            await closed;
        }
        await queue;
    }

    return {
        handle: submit, state, route, listen, close, touch: changed,
        setParams, replay, activity, parseActivity,
        get speaker() { return speaker; }
    };
}

async function main() {
    const port = Number(process.env.UP70_SITL_PORT ?? DEFAULT_PORT);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('UP70_SITL_PORT 須是 0~65535 的整數');

    let front = null;
    let bench = null;
    let served = null;
    try {
        bench = await createBench({
            clockMode: 'real',           // 時間跟著真實時間走;/time 可以瞬間跳到一小時後
            start: Date.now(),           // 起點就是現在(要在時鐘接管之前取)
            sink: (level, line) => { if (level === 'warn' || level === 'error') process.stdout.write(`${line}\n`); },
            onLog: () => front?.touch()       // 日誌也在全貌裡:有新的一行就通知頁面來取
        });
        front = createWebFront(bench);
        served = await front.listen({ port });
    } catch (error) {
        if (front) await front.close(served).catch(() => {});
        if (bench) await bench.close().catch(() => {});
        if (error?.code === 'EADDRINUSE') throw new Error(`無法綁 ${HOST}:${port}(可能已經有一個儀表板在跑)`);
        throw error;
    }
    const { server, url } = served;

    process.stdout.write(`〔軟體在環模擬台〕網頁儀表板 → ${url}\n`);
    process.stdout.write(`  已載入:${bench.plugins.join('、')}(只載第一方目錄)· 不載 .env · 模型是模擬的 · 只綁本機 · Ctrl+C 關機\n`);

    let stopping = false;
    async function shutdown(signal) {
        if (stopping) return;
        stopping = true;
        try {
            await front.close({ server });
            await bench.close();     // 確定性關機:卸載插件 → 還原接管的一切 → 刪掉暫存目錄
            process.stdout.write(`〔軟體在環模擬台〕已關閉(${signal})\n`);
            process.exit(0);
        } catch {
            process.stderr.write('〔體驗台〕關機收尾失敗\n');
            process.exit(1);
        }
    }
    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

// 直接執行時才啟動(被測試匯入時不動作);Windows 的磁碟機代號不分大小寫
const norm = url => (process.platform === 'win32' ? url.toLowerCase() : url);
if (process.argv[1] && norm(import.meta.url) === norm(pathToFileURL(path.resolve(process.argv[1])).href)) {
    main().catch(error => {
        process.stderr.write(`〔體驗台〕啟動失敗:${error?.message ?? error}\n`);
        process.exitCode = 1;
    });
}
