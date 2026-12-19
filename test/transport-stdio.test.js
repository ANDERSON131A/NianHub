// transport-stdio.test.js — stdio 子進程傳輸(plugins.d/transport/stdio.js)
// 從核心端的角度驅動:transport.start() 交出 Duplex → AncpSession 交握 → REGP / DLVR / ACKN / APND 往返;
// 另以 fixture worker 證明崩潰、協議汙染、背壓、stderr 分流、守衛與 spawn 失敗的處置。
// 所有 fixture worker 一律帶 --import ./test/_guard-child.mjs 啟動(離線守衛,fail-closed)。
// 這件事本身就是「正常 stdio worker 在守衛下照常運作」的證明:守衛只攔 connect / listen,
// stdio 的管道是 spawn 時就接好的既有 handle,不受影響 —— 全往返測試即證據。
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import path from 'node:path';

import { AncpSession, FRAME, AERR, encodeFrame } from '../src/core/transport/index.js';

import { createStdioTransport } from '../plugins.d/transport/stdio.js';
import { assertTransport, assertStream } from '../plugins.d/transport/contract.js';
import { waitFor } from './_helpers.js';

// 本測試檔位於 repo 根下一層(test/),repo 根 = dirname 的上一層
const ROOT = path.resolve(import.meta.dirname, '..');
const GUARD = './test/_guard-child.mjs';              // 相對 repo 根;spawn 的 cwd 就是 repo 根
const workerPath = name => path.join(ROOT, 'test', 'fixtures', 'workers', `${name}.mjs`);

// stdio spec:command 是本行程的 node,worker 帶守衛預載,cwd 為 repo 根(--import 的相對路徑據此解析)
const spec = (name, args = []) => ({
    name, command: process.execPath,
    args: ['--import', GUARD, workerPath(name), ...args],
    cwd: ROOT
});

// 逐級錄音的 logger:斷言 child.stderr 的行只走 logger,生命週期走 debug
function captureLogger() {
    const calls = { debug: [], info: [], warn: [], error: [] };
    const logger = {};
    for (const level of Object.keys(calls)) logger[level] = (...args) => calls[level].push(args.map(String).join(' '));
    return { logger, calls };
}

const T0 = 1700000000000;
const human = { id: 'm-1', authorId: 'alice', content: '你好', timestamp: T0, replyToId: null, origin: { platform: 'mock', channelId: 'ch1' } };

// 標準外框:每個測試用自己的 transport,離場時 stop() 保證子進程被收拾(即使斷言失敗)
async function withTransport(worker, fn, { logger } = {}) {
    const transport = createStdioTransport(spec(worker), { logger });
    try {
        return await fn(transport);
    } finally {
        await transport.stop();
    }
}

// 核心端的標準接線:transport.start() → AncpSession(role 預設 kernel),幀與結案都錄下來
async function connectKernel(transport, { timeoutMs } = {}) {
    const stream = await transport.start();
    const session = new AncpSession({ stream, heartbeatMs: 0 });
    const frames = [], closes = [];
    session.on('frame', f => frames.push(f));
    session.on('close', e => closes.push(e));
    const peer = await session.open(timeoutMs !== undefined ? { timeoutMs } : {});
    return { stream, session, frames, closes, peer };
}

// ── 1. 交握 + 往返 ──────────────────────────────────────────
test('stdio 傳輸全往返:交握、REGP、DLVR → ACKN、APND 寫回;stderr 逐行只走 logger', async () => {
    const { logger, calls } = captureLogger();
    await withTransport('echo', async transport => {
        assert.equal(transport.label, 'stdio:echo');
        const { stream, session, frames, peer } = await connectKernel(transport);
        assert.equal(peer.role, 'service');
        assert.equal(peer.serviceId, 'echo');
        assert.equal(peer.heartbeatMs, 0);

        await waitFor(() => frames.some(f => f.type === FRAME.REGP), 5000);   // worker 註冊端點
        assert.deepEqual(frames.find(f => f.type === FRAME.REGP).json, { endpointId: 'main' });

        const p = session.request(
            FRAME.DLVR,
            { correlationId: 'c-1', endpointId: 'main', channelId: 'ch1', topicId: 't1' },
            { entries: [human] }
        );
        await waitFor(() => frames.some(f => f.type === FRAME.APND), 5000);
        assert.equal((await p).type, FRAME.ACKN);                             // DLVR 的回執
        const apnd = frames.find(f => f.type === FRAME.APND);
        assert.deepEqual(apnd.json, { endpointId: 'main', channelId: 'ch1', topicId: 't1' });
        assert.equal(apnd.entries.length, 1);
        assert.equal(apnd.entries[0].content, '回聲:你好');                   // 以 APND 寫回的 entry
        assert.equal(apnd.entries[0].authorEndpoint, 'echo-bot');
        assert.equal(session.closed, false);

        await session.close('DONE');
        // child.stderr 的行以 [worker <name>] 前綴交給 logger.info
        await waitFor(() => calls.info.some(s => s.includes('[worker echo] [stderr] echo worker 已啟動')), 5000);
        assert.ok(calls.debug.some(s => s.includes('子進程已啟動') && s.includes('pid=')));   // 生命週期走 debug
        assert.equal(calls.error.length, 0);
        await waitFor(() => stream.closed === true, 3000);                    // 優雅收線後串流關閉(worker 退場、kill 收尾)
    }, { logger });
});

// ── 2. 不說話的 worker ──────────────────────────────────────
test('不說話的 worker:交握逾時 TIMEOUT → session 結案、串流結束、子進程被收拾', async () => {
    await withTransport('silent', async transport => {
        const stream = await transport.start();
        const session = new AncpSession({ stream, heartbeatMs: 0 });
        const closes = [];
        session.on('close', e => closes.push(e));
        await assert.rejects(session.open({ timeoutMs: 400 }), e => e.code === AERR.TIMEOUT);
        assert.deepEqual(closes.map(c => c.reason), [AERR.TIMEOUT]);
        await waitFor(() => stream.writableEnded === true, 3000);             // session 結案時已結束串流
        await waitFor(() => stream.closed === true, 5000);                    // 子進程被殺,串流關閉
        await transport.stop();                                               // 子進程已退場:立即完成
        await transport.stop();                                               // 重複 stop 無害
    });
});

// ── 3. 子進程崩潰 ───────────────────────────────────────────
test('子進程崩潰:session 以 ERROR 結案且訊息含結束碼;再次 start() 與新進程(pid 不同)交握成功', async () => {
    await withTransport('crash', async transport => {
        const stream1 = await transport.start();
        const s1 = new AncpSession({ stream: stream1, heartbeatMs: 0 });
        const c1 = [];
        s1.on('close', e => c1.push(e));
        const peer1 = await s1.open();
        const p = s1.request(
            FRAME.DLVR,
            { correlationId: 'c-1', endpointId: 'main', channelId: 'ch1', topicId: 't1' },
            { entries: [human] }
        );
        p.catch(() => {});                                                    // 先標記已處理:崩潰的拒絕晚一步斷言也不觸發未處理拒絕
        await waitFor(() => c1.length === 1, 5000);
        assert.equal(c1[0].reason, 'ERROR');
        assert.ok(c1[0].error.message.includes('exit code 1'), c1[0].error.message);
        await assert.rejects(p, e => e.message.includes('exit code 1'));      // 在途請求以同一原因結案
        assert.equal(stream1.closed, true);

        const stream2 = await transport.start();                              // 監督者的重連:再次 start()
        const s2 = new AncpSession({ stream: stream2, heartbeatMs: 0 });
        const peer2 = await s2.open();
        assert.equal(peer2.serviceId, 'crash');
        assert.notEqual(peer1.instanceId, peer2.instanceId);                  // instanceId 內嵌 pid:進程換了
        await s2.close('DONE');
    });
});

// ── 4. 協議汙染 ─────────────────────────────────────────────
test('協議汙染:worker 把一般文字寫進 stdout → session 以 BAD_FRAME 結案', async () => {
    await withTransport('pollute', async transport => {
        const { session, closes } = await connectKernel(transport);
        assert.equal(session.closed, false);
        await waitFor(() => closes.length === 1, 5000);
        assert.equal(closes[0].reason, AERR.BAD_FRAME);
        assert.equal(closes[0].error.code, AERR.BAD_FRAME);
        assert.equal(session.closed, true);
    });
});

// ── 5. stderr 分流與本行程的主控台潔淨 ──────────────────────
test('stderr 分流:worker 的輸出只出現在 logger,本行程的 stdout / stderr 不出現該行', async () => {
    const { logger, calls } = captureLogger();
    await withTransport('echo', async transport => {
        const stream = await transport.start();
        const session = new AncpSession({ stream, heartbeatMs: 0 });
        const rawOut = [], rawErr = [];
        const origOut = process.stdout.write, origErr = process.stderr.write;
        process.stdout.write = function (chunk, ...rest) { rawOut.push(String(chunk)); return origOut.call(process.stdout, chunk, ...rest); };
        process.stderr.write = function (chunk, ...rest) { rawErr.push(String(chunk)); return origErr.call(process.stderr, chunk, ...rest); };
        try {
            await session.open();
            await waitFor(() => calls.info.some(s => s.includes('[worker echo] [stderr] echo worker 已啟動')), 5000);
        } finally {
            process.stdout.write = origOut;
            process.stderr.write = origErr;
        }
        assert.ok(calls.info.some(s => s.startsWith('[worker echo] ')));      // logger 收到逐行的行
        assert.ok(!rawOut.some(s => s.includes('echo worker 已啟動')), '本行程 stdout 不得出現 worker 的 stderr 行');
        assert.ok(!rawErr.some(s => s.includes('echo worker 已啟動')), '本行程 stderr 不得出現 worker 的 stderr 行');
        await session.close('DONE');
    }, { logger });
});

// ── 6. stop() ────────────────────────────────────────────────
test('stop():存活中的子進程被結束、session 結案、重複 stop 無害、之後仍可再次 start', async () => {
    await withTransport('echo', async transport => {
        const stream = await transport.start();
        const session = new AncpSession({ stream, heartbeatMs: 0 });
        const closes = [];
        session.on('close', e => closes.push(e));
        await session.open();
        await transport.stop();                                               // 結束子進程(全部集合)
        assert.equal(stream.closed, true);
        await waitFor(() => closes.length === 1, 5000);
        assert.equal(session.closed, true);
        await transport.stop();                                               // 重複 stop:無害
        await transport.stop();

        const stream2 = await transport.start();                              // 之後仍可再次 start()
        const session2 = new AncpSession({ stream: stream2, heartbeatMs: 0 });
        const peer = await session2.open();
        assert.equal(peer.serviceId, 'echo');
        await session2.close('DONE');
    });
});

// ── 7. spawn 失敗 ────────────────────────────────────────────
test('spawn 失敗:command 不存在 → start() 以含 command 的 Error 拒絕;stop() 仍無害完成', async () => {
    const transport = createStdioTransport({ name: 'ghost', command: 'up70-此指令不存在-xyz' });
    assert.equal(transport.label, 'stdio:ghost');
    await assert.rejects(transport.start(), e => e instanceof Error && e.message.includes('up70-此指令不存在-xyz'));
    await transport.stop();
});

// ── 7b. 契約:stop() 作廢未完成的 start() ─────────────────────
test('stop() 在 spawn 完成前就被呼叫:該次 start() 以錯誤作廢(監督者的關機靠它收尾),子進程不遺留', async () => {
    const transport = createStdioTransport(spec('echo'));
    // 結果以值擷取(先掛處理器):作廢的拒絕發生在 stop() 進行期間,不留下未處理的拒絕
    const outcome = transport.start().then(() => 'resolved', error => error);   // spawn 的結果還沒回報
    await transport.stop();                                                   // 立刻收線
    const result = await outcome;
    assert.ok(result instanceof Error && /已停止/.test(result.message), String(result));
    const stream = await transport.start();                                   // 之後的新 start() 不受影響
    const session = new AncpSession({ stream, heartbeatMs: 0 });
    assert.equal((await session.open()).serviceId, 'echo');
    await session.close('DONE');
    await transport.stop();
});

// ── 8. 背壓 ──────────────────────────────────────────────────
test('背壓如實傳遞:worker 暫不讀取 → write() 回傳 false、writableNeedDrain 為 true;worker 開讀後才發 drain', async () => {
    await withTransport('slow-reader', async transport => {
        const stream = await transport.start();
        // 200 KB 的合法 DLVR 大幀(JSON leaf 很小,內容住在 TMSG)
        const big = encodeFrame(
            FRAME.DLVR,
            { correlationId: 'bp', endpointId: 'main', channelId: 'ch1', topicId: 't1' },
            { entries: [{ ...human, id: 'big-1', content: 'x'.repeat(200 * 1024) }] }
        );
        let returnedFalse = false;
        for (let i = 0; i < 100; i++) {
            if (stream.write(big) === false) { returnedFalse = true; break; }
        }
        assert.equal(returnedFalse, true, '寫入數百 KB 後 write() 應回傳 false');
        assert.equal(stream.writableNeedDrain, true, '積壓未解前 writableNeedDrain 應為 true');
        const loopEnd = Date.now();
        await new Promise(r => setTimeout(r, 250));
        assert.equal(stream.writableNeedDrain, true, 'worker 還沒開讀:drain 不該出現');
        assert.ok(stream.writableLength > 0, '寫入緩衝仍在積壓');

        await once(stream, 'drain');                                          // worker(1500ms 後)開讀 → drain
        const elapsed = Date.now() - loopEnd;
        assert.ok(elapsed >= 300, `drain 應等到 worker 開讀(經過 ${elapsed}ms)—— 若背壓是假的,drain 會立刻發出`);
    });
});

// ── 9. 守衛 ──────────────────────────────────────────────────
test('守衛:worker 嘗試 net.connect → 結束碼 3、stderr 有 [guard-child] 行;守衛下的 stdio 正常運作', async () => {
    const { logger, calls } = captureLogger();
    await withTransport('net-attempt', async transport => {
        const stream = await transport.start();
        const errors = [];
        stream.on('error', e => errors.push(e));                              // 本測試沒有 session:自己接
        await waitFor(() => errors.length === 1, 5000);
        assert.ok(errors[0].message.includes('exit code 3'), errors[0].message);
        await waitFor(() => calls.info.some(s => s.includes('[worker net-attempt]') && s.includes('[guard-child] 網路意圖')), 5000);
        // 「守衛下的 stdio 照常運作」由其他全部測試證明:每個 worker 都帶同一份守衛預載,
        // 全往返(測試 1)能在守衛下完成交握與幀交換,代表守衛沒有攔到既有的 stdio handle
    }, { logger });
});

// ── 10. 契約 ─────────────────────────────────────────────────
test('契約:assertTransport / assertStream 通過;spec 不合格(name / command 缺失或空)同步 throw', async () => {
    await withTransport('echo', async transport => {
        assertTransport(transport);                                           // factory 產物符合 transport 契約
        const stream = await transport.start();
        assertStream(stream, transport.label);                                // start() 的回傳是 Duplex
        const session = new AncpSession({ stream, heartbeatMs: 0 });
        await session.open();
        await session.close('DONE');
    });
    assert.throws(() => createStdioTransport({ command: 'node' }), TypeError);            // 缺 name
    assert.throws(() => createStdioTransport({ name: 'x', command: '' }), TypeError);     // 空 command
    assert.throws(() => createStdioTransport({ name: 'x' }), TypeError);                  // 缺 command
    assert.throws(() => createStdioTransport({ name: '', command: 'node' }), TypeError);  // 空 name
    assert.throws(() => createStdioTransport({ name: 'x', command: 'node', args: 'not-array' }), TypeError);
    assert.throws(() => createStdioTransport(null), TypeError);
});

// ── 11b. 優雅收線的離開碼 ───────────────────────────────────
test('優雅收線:worker 讀到 SHUT 與 stdin EOF 之後自行退場(exit 0),不是被終止 —— 收尾慢的也等它', async () => {
    const { logger, calls } = captureLogger();
    await withTransport('slow-exit', async transport => {            // 連線結束後 300ms 才退場的 worker
        const { stream, session } = await connectKernel(transport);
        await session.close('DONE');                              // 連線監督者的關機順序:先關連線,
        const stopping = transport.stop();                        // 緊接著停掉傳輸 —— worker 這時還在收尾
        await waitFor(() => calls.debug.some(s => s.includes('子進程已結束')), 5000);
        assert.ok(calls.debug.some(s => s.includes('子進程已結束 code=0 signal=null')),
            `worker 應自行以 0 退場(實際:${calls.debug.filter(s => s.includes('子進程已結束')).join(' | ')})`);
        await stopping;
        assert.equal(stream.closed, true);
    }, { logger });
});

// ── 12. 正常結束 ─────────────────────────────────────────────
test('worker 正常結束(exit 0):串流隨 stdout 的 end 自然結束,session 以 CLOSED 結案(而非 ERROR)', async () => {
    await withTransport('self-exit', async transport => {
        const { session, closes } = await connectKernel(transport);
        await waitFor(() => closes.length === 1, 5000);
        assert.deepEqual(closes[0], { reason: 'CLOSED', error: null, remote: false });
        assert.equal(session.closed, true);
    });
});
