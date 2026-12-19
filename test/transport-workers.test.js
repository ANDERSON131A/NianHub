// transport-workers.test.js — 參考 worker(Node / Python)的端對端測試
// 受測對象:workers/echo.mjs(經 AncpSession 的 Node 參考實作)與 workers/echo.py
// (只靠 docs/ancp.md、只用 Python 標準庫的獨立實作)。兩支必須是同一個 worker:
// 交握(§8.4)、註冊、DLVR 寫回 / 回執、PING / PONG、QURY 的錯誤回報、SHUT 的優雅結束,
// 而且在相同的輸入位元組下送出「逐位元組相同」的幀(wire 格式凍結,fixture 見下方)。
// 另一位同事的 plugins.d/transport/stdio.js 不在本工作樹:stdio ↔ Duplex 的小幫手自備於本檔。
import './_no-net-loopback.js';   // 離線守衛(放行 127.0.0.1 迴圈:listen 模式的測試需要)
import './_env.js';              // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';

import StreamBoxFramer from '../src/core/box/StreamBoxFramer.js';
import { AERR, FRAME, ProtocolError, encodeFrame, decodeFrame } from '../src/core/transport/protocol.js';
import { AncpSession } from '../src/core/transport/session.js';

const WORKER_MJS = fileURLToPath(new URL('../workers/echo.mjs', import.meta.url));
const WORKER_PY = fileURLToPath(new URL('../workers/echo.py', import.meta.url));
const T0 = 1700000000000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 輪詢直到條件成立;逾時即讓測試轉紅(訊息帶最後一次的狀態,方便診斷)
async function waitFor(fn, timeout = 10000, interval = 15, what = '條件') {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        try { const v = fn(); if (v) return v; } catch { /* 繼續等 */ }
        await sleep(interval);
    }
    throw new Error(`waitFor 逾時:${what}`);
}

// ── stdio ↔ Duplex 小幫手(依 plugins.d/transport/contract.js 的串流契約)──
// 寫入側 _write 把完成通知交給底層(子進程的 stdin 積壓時 write() 回傳 false,之後發
// 'drain');讀取側 _read 只放行佇列 —— 如實傳遞背壓。刻意不用 Duplex.from({ writable,
// readable }):它不會如實傳遞背壓,契約明文禁用。
class ChildDuplex extends Duplex {
    constructor(child) {
        super({ highWaterMark: 16 * 64 * 1024 });
        this.child = child;
        this.stderrText = '';
        this._chunks = [];
        child.stdout.on('data', chunk => { this._chunks.push(chunk); this._pump(); });
        // 延後一輪事件循環才結束讀端:最後一批 data 排出的非同步續行先完成,
        // session 才看到串流結束(CLOSED),在途的請求不會被提早拒絕
        child.stdout.once('end', () => setImmediate(() => this.push(null)));
        child.stderr.on('data', chunk => { this.stderrText += chunk.toString(); });
        child.stdin.once('error', () => { /* 子進程先離開時的 EPIPE:交由 exit 處理 */ });
        child.once('close', () => { if (!this.readableEnded) setImmediate(() => this.push(null)); });
    }

    _write(chunk, encoding, cb) { this.child.stdin.write(chunk, encoding, cb); }
    _final(cb) { this.child.stdin.end(cb); }
    _read() { this._pump(); }
    _pump() {
        while (this._chunks.length > 0) {
            if (!this.push(this._chunks.shift())) return;    // push 回傳 false:等下一次 _read
        }
    }
}

// 以子進程拉起 worker,把 stdio 接成 AncpSession 的串流;frames 收服務端送來的每一幀。
// token = 核心端 session 的交握密鑰;envToken = 注入子進程環境的 UP70_WORKER_TOKEN
// (預設剝掉:worker 的 token 只來自測試明確給的來源,不受機器環境影響)
function startWorker(command, args, { ackTimeoutMs = 10000, token = null, envToken = null } = {}) {
    const env = { ...process.env };
    delete env.UP70_WORKER_TOKEN;
    if (envToken !== null) env.UP70_WORKER_TOKEN = envToken;
    const child = spawn(command, args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'], env });
    const stream = new ChildDuplex(child);
    const session = new AncpSession({ stream, heartbeatMs: 0, ackTimeoutMs, token });
    const frames = [];
    session.on('frame', frame => frames.push(frame));
    return { child, stream, session, frames, exitPromise: once(child, 'exit') };
}

// 收尾:送 SHUT、等子進程離開(至多 2 秒),沒走就補刀;回傳 exit 資訊 [code, signal]
async function stopWorker(handle) {
    const { session, child, exitPromise } = handle;
    try { await session.close('DONE'); } catch { /* 已關閉 */ }
    const exit = await Promise.race([exitPromise, sleep(2000).then(() => [null, 'timeout'])]);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    return exit;
}

// ── Python 可用性:找不到 python、或 python -c "import sys" 失敗 → 測試 SKIP ──
let pythonOk = null;
async function pythonAvailable() {
    if (pythonOk !== null) return pythonOk;
    pythonOk = await new Promise(resolve => {
        let child;
        try {
            child = spawn('python', ['-c', 'import sys'], { shell: false, stdio: 'ignore' });
        } catch {
            return resolve(false);                       // spawn 同步失敗(罕見)
        }
        child.once('error', () => resolve(false));       // ENOENT 等:找不到 python
        child.once('exit', code => resolve(code === 0));
    });
    return pythonOk;
}

// ── 基本流程:交握 → REGP → DLVR 寫回 → 直接回覆 → PING → QURY ─────────────
const HUMAN = { id: 'm-1', authorId: 'alice', content: '你好', timestamp: T0, replyToId: null, origin: { platform: 'mock', channelId: 'ch1' } };
const ECHO_REPLY = {
    id: 'echo:m-1', authorId: 'echo', content: 'echo: 你好', timestamp: T0 + 1,
    replyToId: 'm-1', origin: { platform: 'mock', channelId: 'ch1' }, meta: { via: 'stdio' }
};

async function basicFlow(command, args) {
    const w = startWorker(command, args);
    try {
        // 交握:核心端先送 HELO(worker 等到了才回自己的)
        const peer = await w.session.open();
        assert.equal(peer.role, 'service');
        assert.equal(peer.serviceId, 'echo');
        assert.equal(peer.ancp, '1.x');
        assert.equal(peer.heartbeatMs, 0);
        assert.match(peer.instanceId, /^echo-\d+$/);
        assert.equal(peer.token, undefined);

        // 註冊
        await waitFor(() => w.frames.some(f => f.type === FRAME.REGP), 10000, 10, 'REGP');
        const regp = w.frames.find(f => f.type === FRAME.REGP);
        assert.deepEqual(regp.json, { endpointId: 'echo', kind: 'echo', activities: false });

        // DLVR(人類訊息)→ APND 寫回 + ACKN 回執;ACKN 解析時 APND 一定已經上線
        // (worker 先寫回再回執,核心端按序解幀)
        const ack = await w.session.request(
            FRAME.DLVR,
            { correlationId: 'c-1', endpointId: 'echo', channelId: 'ch1', topicId: 't1' },
            { entries: [HUMAN] }
        );
        assert.deepEqual(ack.json, { correlationId: 'c-1' });
        assert.deepEqual(ack.entries, []);
        const apnds = w.frames.filter(f => f.type === FRAME.APND);
        assert.equal(apnds.length, 1);
        assert.deepEqual(apnds[0].json, { endpointId: 'echo', channelId: 'ch1', topicId: 't1' });
        assert.deepEqual(apnds[0].entries, [ECHO_REPLY]);

        // 直接回覆(topicId 為 null)→ 只有 ACKN,不寫回
        const before = w.frames.filter(f => f.type === FRAME.APND).length;
        const ack2 = await w.session.request(
            FRAME.DLVR,
            { correlationId: 'c-2', endpointId: 'echo', channelId: 'ch1', topicId: null },
            { entries: [HUMAN] }
        );
        assert.deepEqual(ack2.json, { correlationId: 'c-2' });
        assert.equal(w.frames.filter(f => f.type === FRAME.APND).length, before);

        // PING → PONG(回一樣的 seq;sentAt 用當前時間,斷言留餘裕)
        const beforePing = Date.now();
        const pong = await w.session.request(FRAME.PING, { seq: 5, sentAt: T0 });
        assert.equal(pong.type, FRAME.PONG);
        assert.equal(pong.json.seq, 5);
        assert.ok(pong.json.sentAt >= beforePing - 50, `PONG.sentAt 應為當前時間:${pong.json.sentAt}`);

        // QURY → 帶 error 的 QRES(INTERNAL「不提供查詢」)
        await assert.rejects(
            w.session.request(FRAME.QURY, { correlationId: 'q-1', op: 'listTopics', channelId: 'ch1' }),
            e => e instanceof ProtocolError && e.code === AERR.INTERNAL && e.message.includes('echo worker 不提供查詢')
        );
        assert.equal(w.session.closed, false);           // 錯誤回報是正常往返,不是斷線
    } finally {
        const exit = await stopWorker(w);
        assert.equal(exit[0], 0, `worker 應以 0 結束(收到 ${exit[0]},stderr:${w.stream.stderrText})`);
    }
}

test('Node worker:交握、註冊、DLVR 寫回、直接回覆、PING、QURY', () => basicFlow('node', [WORKER_MJS]));

test('Python worker:同一套流程(python -I;無 python 時 SKIP)', async t => {
    if (!(await pythonAvailable())) return t.skip('本機沒有可用的 python');
    await basicFlow('python', ['-I', WORKER_PY]);
});

// ── 凍結的 wire fixture(登記方式同 docs/ancp.md §8.7;版次 2)──────────────
// 來源:對 echo worker 餵入 §8.7 的 DLVR 變體(topicId 為 't1'),輸入為
//   [FIXD]{endpointId:"echo",channelId:"ch1",topicId:"t1"}
//   [TMSG](版次 2){ id:"m-1", authorId:"alice", content:"你好", timestamp:1700000000000,
//           replyToId:null, origin:{platform:"mock",channelId:"ch1"} }
// 兩支參考 worker(經 AncpSession 的 Node 版、只讀規格的 Python 版)都必須送出這串 APND:
//
// APND(190 位元組):
//   000000be 41504e44                                    幀:190 位元組,APND
//     00000017 46495844                                  FIXD:23 位元組
//     {"endpointId":"echo","channelId":"ch1","topicId":"t1"}
//     00000092 544d5347                                  TMSG:146 位元組(版次 2)
//       00000017 544d4448                                TMDH:23 位元組(去內容)
//       0000018bcfe56801 00 0004 6563686f                時間戳 1700000000001、role 0(user)、
//                                                        speaker 長度 4、echo
//       00000014 54455854                                TEXT:內容「echo: 你好」
//       00000010 4d534944                                MSID:「echo:m-1」
//       0000000b 5245544f                                RETO:「m-1」
//       0000002d 4f52474e                                ORGN:{"platform":"mock","channelId":"ch1"}
//       00000017 504d4554                                PMET:{"via":"stdio"}
//     0000000d 43484b53                                  CHKS:總和檢查(涵蓋幀內 CHKS 之前的全部位元組)
const APND_FIXTURE = '000000be41504e44000000174649584400046563686f00036368310002743100000092544d534700000017544d44480000018bcfe568010000046563686f00000014544558546563686f3a20e4bda0e5a5bd000000104d5349446563686f3a6d2d310000000b5245544f6d2d310000002d4f52474e7b22706c6174666f726d223a226d6f636b222c226368616e6e656c4964223a22636831227d00000017504d45547b22766961223a22737464696f227d0000000d43484b5301cdd60b62';

// 相同的輸入位元組(兩支 worker 餵同一份 Buffer);每幀輸入等它的回應幀出現才送下一幀 ——
// 兩支都逐幀依序處理,輸出幀序因此完全可比
const FIXTURE_INPUT = [
    encodeFrame(FRAME.HELO, { role: 'kernel', serviceId: 'kernel', ancp: '1.x', instanceId: 'fixture-kernel', heartbeatMs: 0, layout: 2 }),
    encodeFrame(FRAME.DLVR, { correlationId: 'c-1', endpointId: 'echo', channelId: 'ch1', topicId: 't1' }, { entries: [HUMAN] }),
    encodeFrame(FRAME.PING, { seq: 3, sentAt: T0 }),
    encodeFrame(FRAME.QURY, { correlationId: 'q-1', op: 'listTopics', channelId: 'ch1' })
];
const FIXTURE_EXPECTS = [[FRAME.HELO, FRAME.REGP], [FRAME.APND, FRAME.ACKN], [FRAME.PONG], [FRAME.QRES]];
const FIXTURE_TYPES = ['HELO', 'REGP', 'APND', 'ACKN', 'PONG', 'QRES'];

// 不經 AncpSession 的原始交換:直接寫 stdin、用解幀器切 stdout —— wire 層的淨觀察
async function collectFrames(command, args) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
        const framer = new StreamBoxFramer();
        const raw = [];
        const types = () => raw.map(r => r.subarray(4, 8).toString('latin1'));
        child.stdout.on('data', chunk => {
            try { raw.push(...framer.push(chunk)); } catch (e) { reject(e); }
        });
        let stderrText = '';
        child.stderr.on('data', chunk => { stderrText += chunk.toString(); });
        child.on('error', reject);
        (async () => {
            for (let i = 0; i < FIXTURE_INPUT.length; i++) {
                child.stdin.write(FIXTURE_INPUT[i]);
                const wants = FIXTURE_EXPECTS[i];
                await waitFor(() => wants.every(t => types().includes(t)), 15000, 10, `回應 ${wants}`);
            }
            child.stdin.end();
        })().catch(e => { child.kill(); reject(e); });
        child.on('close', code => resolve({ code, raw, leftover: framer.bufferedBytes, stderrText }));
    });
}

test('跨語言一致性:相同輸入位元組,REGP / APND / ACKN / PONG / QRES 欄位相同、APND 逐位元組凍結', async t => {
    if (!(await pythonAvailable())) return t.skip('本機沒有可用的 python —— 跨語言比對需要兩支 worker');
    const node = await collectFrames('node', [WORKER_MJS]);
    const py = await collectFrames('python', ['-I', WORKER_PY]);
    assert.equal(node.code, 0, `node worker 異常結束,stderr:${node.stderrText}`);
    assert.equal(py.code, 0, `python worker 異常結束,stderr:${py.stderrText}`);

    // 兩支的幀序相同,而且 stdout 上除了幀沒有別的(解幀器零殘料)
    const types = raw => raw.map(r => r.subarray(4, 8).toString('latin1'));
    assert.deepEqual(types(node.raw), FIXTURE_TYPES);
    assert.deepEqual(types(py.raw), FIXTURE_TYPES);
    assert.equal(node.leftover, 0);
    assert.equal(py.leftover, 0);

    const decoded = raw => Object.fromEntries(types(raw).map((t, i) => [t, decodeFrame(raw[i])]));
    const n = decoded(node.raw), p = decoded(py.raw);
    const rawOf = (raw, t) => raw[types(raw).indexOf(t)];

    // HELO 只比對 role / serviceId / ancp / heartbeatMs(instanceId 含 pid 不比)
    for (const f of [n.HELO, p.HELO]) {
        assert.deepEqual(
            { role: f.json.role, serviceId: f.json.serviceId, ancp: f.json.ancp, heartbeatMs: f.json.heartbeatMs },
            { role: 'service', serviceId: 'echo', ancp: '1.x', heartbeatMs: 0 }
        );
    }
    // REGP / ACKN / QRES:欄位完全相同
    assert.deepEqual(n.REGP.json, { endpointId: 'echo', kind: 'echo', activities: false });
    assert.deepEqual(p.REGP.json, n.REGP.json);
    assert.deepEqual(n.ACKN.json, { correlationId: 'c-1' });
    assert.deepEqual(p.ACKN.json, n.ACKN.json);
    assert.deepEqual(n.QRES.json, { correlationId: 'q-1', error: { code: 'INTERNAL', message: 'echo worker 不提供查詢' } });
    assert.deepEqual(p.QRES.json, n.QRES.json);
    // PONG:seq 相同;sentAt 是各自的當前時間(只檢查合理性,留下餘裕)
    assert.equal(n.PONG.json.seq, 3);
    assert.equal(p.PONG.json.seq, n.PONG.json.seq);
    assert.ok(n.PONG.json.sentAt >= T0 && p.PONG.json.sentAt >= T0);

    // APND 的欄位與寫回規則逐欄核對,兩支相同
    assert.deepEqual(n.APND.json, { endpointId: 'echo', channelId: 'ch1', topicId: 't1' });
    assert.deepEqual(p.APND.json, n.APND.json);
    assert.deepEqual(n.APND.entries, [ECHO_REPLY]);
    assert.deepEqual(p.APND.entries, n.APND.entries);

    // wire 格式凍結:REGP / ACKN / QRES 兩支逐位元組相同;APND 兩支都等於登記的 fixture
    assert.ok(rawOf(node.raw, 'REGP').equals(rawOf(py.raw, 'REGP')), 'REGP 位元組不同');
    assert.ok(rawOf(node.raw, 'ACKN').equals(rawOf(py.raw, 'ACKN')), 'ACKN 位元組不同');
    assert.ok(rawOf(node.raw, 'QRES').equals(rawOf(py.raw, 'QRES')), 'QRES 位元組不同');
    assert.equal(rawOf(node.raw, 'APND').toString('hex'), APND_FIXTURE, 'node APND 偏離凍結 fixture');
    assert.equal(rawOf(py.raw, 'APND').toString('hex'), APND_FIXTURE, 'python APND 偏離凍結 fixture');
});

// ── 冪等與多則 + SHUT 的優雅結束 ───────────────────────────────────────────
const BOT = { id: 'm-2', authorId: 'bot', content: '嗨', timestamp: T0 + 1000, replyToId: 'm-1', origin: null, authorEndpoint: 'transport:echo/main' };
const ACTIVITY = {
    id: 'a-1', authorId: 'commands:admin', content: 'purge m-9', timestamp: T0 + 2000, replyToId: null,
    origin: { platform: 'mock', channelId: 'ch1' }, authorEndpoint: 'commands:admin',
    kind: 'activity', activity: 'purge', target: 'm-9', meta: { count: 5 }
};
const ANON = { id: null, authorId: 'bob', content: '匿名一則', timestamp: T0 + 10, replyToId: null, origin: null };

async function multiEntryFlow(command, args) {
    const w = startWorker(command, args);
    try {
        await w.session.open();
        await waitFor(() => w.frames.some(f => f.type === FRAME.REGP), 10000, 10, 'REGP');

        // 一幀 DLVR 帶 3 則:人類、機器人、活動事件 → 只為人類訊息寫回一則
        const ack = await w.session.request(
            FRAME.DLVR,
            { correlationId: 'c-3', endpointId: 'echo', channelId: 'ch1', topicId: 't2' },
            { entries: [HUMAN, BOT, ACTIVITY] }
        );
        assert.deepEqual(ack.json, { correlationId: 'c-3' });
        const apnds = w.frames.filter(f => f.type === FRAME.APND);
        assert.equal(apnds.length, 1);
        assert.deepEqual(apnds[0].entries, [ECHO_REPLY]);

        // id 為 null 且 origin 缺值 → id「echo:anonymous」、replyToId 省略、origin 省略
        await w.session.request(
            FRAME.DLVR,
            { correlationId: 'c-4', endpointId: 'echo', channelId: 'ch1', topicId: 't2' },
            { entries: [ANON] }
        );
        const all = w.frames.filter(f => f.type === FRAME.APND);
        assert.equal(all.length, 2);
        assert.deepEqual(all[1].entries, [{
            id: 'echo:anonymous', authorId: 'echo', content: 'echo: 匿名一則', timestamp: T0 + 11,
            replyToId: null, origin: null, meta: { via: 'stdio' }
        }]);
    } finally {
        // SHUT 的優雅結束:核心端送 SHUT,worker 正常離開(exit 0)
        const exit = await stopWorker(w);
        assert.equal(exit[0], 0, `worker 應以 0 結束(收到 ${exit[0]},stderr:${w.stream.stderrText})`);
    }
}

test('Node worker 冪等與多則:機器人與活動事件不寫回;SHUT 後 exit 0', () => multiEntryFlow('node', [WORKER_MJS]));

test('Python worker 冪等與多則;SHUT 後 exit 0(無 python 時 SKIP)', async t => {
    if (!(await pythonAvailable())) return t.skip('本機沒有可用的 python');
    await multiEntryFlow('python', ['-I', WORKER_PY]);
});

// ── token:--token 與 UP70_WORKER_TOKEN 都進 HELO(核心端以同一密鑰完成交握);都不帶則沒有 ──
async function tokenFlow(command, args) {
    // 帶旗標:核心端設同一把 token → 交握通過,HELO 上帶著它(§8.6)
    const withToken = startWorker(command, [...args, '--token', 's3cret'], { token: 's3cret' });
    try {
        const peer = await withToken.session.open();
        assert.equal(peer.token, 's3cret');
        await waitFor(() => withToken.frames.some(f => f.type === FRAME.REGP), 10000, 10, 'REGP');
    } finally {
        await stopWorker(withToken);
    }

    // 不帶旗標、環境變數給了:UP70_WORKER_TOKEN 同樣進 HELO
    const withEnv = startWorker(command, args, { token: 's3cret', envToken: 's3cret' });
    try {
        const peer = await withEnv.session.open();
        assert.equal(peer.token, 's3cret');
    } finally {
        await stopWorker(withEnv);
    }

    // 不帶旗標、環境變數已剝掉:HELO 上沒有 token
    const noToken = startWorker(command, args);
    try {
        const peer = await noToken.session.open();
        assert.equal(peer.token, undefined);
    } finally {
        await stopWorker(noToken);
    }
}

test('Node worker token:--token 與 UP70_WORKER_TOKEN 進 HELO、都不帶則沒有', () => tokenFlow('node', [WORKER_MJS]));

test('Python worker token:--token 與 UP70_WORKER_TOKEN 進 HELO、都不帶則沒有(無 python 時 SKIP)', async t => {
    if (!(await pythonAvailable())) return t.skip('本機沒有可用的 python');
    await tokenFlow('python', ['-I', WORKER_PY]);
});

// ── listen 模式(echo.mjs --listen):LISTENING <port> → TCP 上的同一套行為 ──
test('Node worker listen 模式:LISTENING <port> 後以 TCP 交握與一次往返(meta.via = tcp)', async () => {
    const child = spawn('node', [WORKER_MJS, '--listen', 'tcp://127.0.0.1:0'], { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderrText = '';
    child.stderr.on('data', chunk => { stderrText += chunk.toString(); });
    let socket = null;
    try {
        // 先等 LISTENING 行取得實際埠(port 0 → 由核心配置)
        const port = await waitFor(() => {
            const m = /LISTENING (\d+)/.exec(stderrText);
            return m ? Number(m[1]) : null;
        }, 15000, 25, 'LISTENING 行');
        assert.ok(port > 0 && port < 65536);

        socket = net.connect({ host: '127.0.0.1', port });
        const session = new AncpSession({ stream: socket, heartbeatMs: 0, ackTimeoutMs: 10000 });
        const frames = [];
        session.on('frame', frame => frames.push(frame));
        const peer = await session.open();
        assert.equal(peer.role, 'service');
        assert.equal(peer.serviceId, 'echo');
        await waitFor(() => frames.some(f => f.type === FRAME.REGP), 10000, 10, 'REGP');

        const ack = await session.request(
            FRAME.DLVR,
            { correlationId: 'c-1', endpointId: 'echo', channelId: 'ch1', topicId: 't1' },
            { entries: [HUMAN] }
        );
        assert.deepEqual(ack.json, { correlationId: 'c-1' });
        const apnds = frames.filter(f => f.type === FRAME.APND);
        assert.equal(apnds.length, 1);
        assert.deepEqual(apnds[0].entries[0], { ...ECHO_REPLY, meta: { via: 'tcp' } });

        await session.close('DONE');
        const [code] = await Promise.race([once(child, 'exit'), sleep(3000).then(() => [null])]);
        assert.equal(code, 0, `listen 模式的 worker 應以 0 結束(收到 ${code})`);
    } finally {
        if (socket) socket.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill();
    }
});
