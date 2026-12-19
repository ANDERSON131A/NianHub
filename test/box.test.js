// box.test.js — box 基礎設施單測(HeaderParser/BoxWriter/BoxReader/RandomReader/dataDir/atomicWrite/Logger/StreamBoxFramer)
import './_no-net.js';                       // 離線守衛(本檔不導入 _env,以測 dataDir 預設值)
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import HeaderParser from '../src/core/box/HeaderParser.js';
import BoxReader from '../src/core/box/BoxReader.js';
import BoxWriter from '../src/core/box/BoxWriter.js';
import { BufferRandomReader, FdRandomReader } from '../src/core/box/RandomReader.js';
import atomicWrite from '../src/core/box/atomicWrite.js';
import { createLogger } from '../src/core/Logger.js';
import StreamBoxFramer, { encodeFrame, decodeFrameHeader } from '../src/core/box/StreamBoxFramer.js';

// ── HeaderParser ────────────────────────────────────────────
test('HeaderParser:32-bit 正常模式', async () => {
    // [size=0x18][META][con 16B]
    const buf = Buffer.alloc(24);
    buf.writeUInt32BE(24, 0); buf.write('META', 4, 8, 'ascii'); buf.write('A'.repeat(16), 8);
    const box = await HeaderParser.fromReader(BufferRandomReader.from(buf), 0);
    assert.equal(box.boxSize, 24); assert.equal(box.boxType, 'META');
    assert.equal(box.headerSize, 8); assert.equal(box.contentOffset, 8);
    assert.equal(box.nextHeader, 24);
});

test('HeaderParser:64-bit extended size(size32==1)', async () => {
    const buf = Buffer.alloc(24);
    buf.writeUInt32BE(1, 0); buf.write('BIGX', 4, 8, 'ascii');
    buf.writeBigUInt64BE(24n, 8);                              // extended size
    const box = await HeaderParser.fromReader(BufferRandomReader.from(buf), 0);
    assert.equal(box.boxSize, 24); assert.equal(box.headerSize, 16);
    assert.equal(box.contentOffset, 16); assert.equal(box.nextHeader, 24);
});

test('HeaderParser:EOF 模式(size32==0)延伸到檔尾', async () => {
    const buf = Buffer.alloc(30);
    buf.writeUInt32BE(0, 0); buf.write('TAIL', 4, 8, 'ascii');
    const box = await HeaderParser.fromReader(BufferRandomReader.from(buf), 0);
    assert.equal(box.boxSize, 30); assert.equal(box.headerSize, 8);
});

test('HeaderParser:防禦檢查 — size<header / 超出檔尾 / 超過 safe-integer / 讀取不足', async () => {
    const small = Buffer.alloc(8); small.writeUInt32BE(4, 0); small.write('TINY', 4);
    await assert.rejects(() => HeaderParser.fromReader(BufferRandomReader.from(small), 0), /小於 header/);

    const big = Buffer.alloc(8); big.writeUInt32BE(9999, 0); big.write('OVER', 4);
    await assert.rejects(() => HeaderParser.fromReader(BufferRandomReader.from(big), 0), /超出文件範圍/);

    const huge = Buffer.alloc(16); huge.writeUInt32BE(1, 0); huge.write('HUGE', 4);
    huge.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 8);
    await assert.rejects(() => HeaderParser.fromReader(BufferRandomReader.from(huge), 0), /安全範圍/);

    const short = Buffer.alloc(4);                             // 連 header 都讀不滿
    await assert.rejects(() => HeaderParser.fromReader(BufferRandomReader.from(short), 0), /讀取失敗/);
});

test('HeaderParser:toLog 十六進位格式', async () => {
    const buf = Buffer.alloc(8); buf.writeUInt32BE(8, 0); buf.write('TEST', 4);
    const box = await HeaderParser.fromReader(BufferRandomReader.from(buf), 0);
    assert.match(box.toLog(), /\[TEST\] Offset: 0x00000000 \| Size:/);
    assert.match(box.toLog(), /Next: 0x00000008/);
});

// ── BoxWriter ───────────────────────────────────────────────
test('BoxWriter:4CC 必須 4 字元(防禦檢查)', () => {
    assert.throws(() => BoxWriter.encode({ type: 'ABC', con: Buffer.alloc(0) }), /非法 4CC/);
    assert.throws(() => BoxWriter.encode({ type: 'ABCDE', con: Buffer.alloc(0) }), /非法 4CC/);
});

test('BoxWriter:encode → HeaderParser 回讀 roundtrip(含巢狀容器)', async () => {
    const tmsg = BoxWriter.leaf('TMSG', Buffer.from('你好', 'utf8'));
    const root = BoxWriter.container('CBOX', [
        BoxWriter.leaf('META', Buffer.from('abcd')),
        tmsg,
        BoxWriter.container('SUBX', [BoxWriter.leaf('TMSG', Buffer.from('x'))])
    ]);
    const bytes = BoxWriter.encode(root);

    const reader = BoxReader.fromReader(BufferRandomReader.from(bytes));
    const top = await reader.scanLevel();
    assert.equal(top.length, 1); assert.equal(top[0].boxType, 'CBOX');

    const children = await reader.enter(top[0]);
    assert.deepEqual(children.map(b => b.boxType), ['META', 'TMSG', 'SUBX']);

    // BFS 導航到巢狀深處
    const found = await reader.findPath(top[0], ['SUBX', 'TMSG'], false);
    const con = await reader.read(found.contentOffset, found.boxSize - found.headerSize);
    assert.equal(con.toString('utf8'), 'x');

    const all = await reader.findPath(top[0], ['TMSG'], true);
    assert.equal(all.length, 1);                               // BFS 不深入 SUBX 內層(同層 TMSG 才算)
});

// ── BoxReader:損壞防禦 ──────────────────────────────────────
test('BoxReader:損壞 box 即停,回傳已解析部分不 crash', async () => {
    const good = Buffer.alloc(8); good.writeUInt32BE(8, 0); good.write('GOOD', 4);
    const bytes = Buffer.concat([good, Buffer.from([0xff, 0x00, 0x00, 0x00]), Buffer.from('垃圾')]);
    const reader = BoxReader.fromReader(BufferRandomReader.from(bytes));
    const top = await reader.scanLevel();
    assert.equal(top.length, 1); assert.equal(top[0].boxType, 'GOOD');
});

// ── RandomReader ────────────────────────────────────────────
test('FdRandomReader:隨機讀/尾端截斷/關閉', async () => {
    const file = path.join(os.tmpdir(), `up70-frd-${Date.now()}.bin`);
    fs.writeFileSync(file, Buffer.from('0123456789ABCDEF'));
    const reader = await FdRandomReader.open(file);
    assert.equal(reader.size, 16);
    assert.equal((await reader.read(4, 4)).toString(), '4567');
    const tail = await reader.read(12, 8);                     // 要求超出 → 實際可讀長度
    assert.equal(tail.length, 4); assert.equal(tail.toString(), 'CDEF');
    await reader.close();
    fs.unlinkSync(file);
});

test('BufferRandomReader:語義與 fd 版一致', async () => {
    const r = BufferRandomReader.from(Buffer.from('0123456789'));
    assert.equal(r.size, 10);
    assert.equal((await r.read(2, 3)).toString(), '234');
    assert.equal((await r.read(8, 5)).length, 2);
    assert.equal((await r.read(99, 1)).length, 0);
});

// ── dataDir(動態 import 控制載入時的 env)───────────────────
test('dataDir:預設值指向 tempjson(明文不出現在原始碼)', async () => {
    delete process.env.UP70_DATA_DIR;
    const { default: dir } = await import('../src/core/dataDir.js');
    assert.ok(dir.endsWith('tempjson'), `實際:${dir}`);
    // 防摺疊驗證:非註解的程式碼行不含明文(註解無妨)
    const src = fs.readFileSync(new URL('../src/core/dataDir.js', import.meta.url), 'utf8');
    const code = src.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
    assert.ok(!code.includes('tempjson'), 'dataDir 程式碼不應含 tempjson 明文字面值');
});

test('dataDir:UP70_DATA_DIR 環境變數覆寫生效', async () => {
    process.env.UP70_DATA_DIR = path.join(os.tmpdir(), 'up70-override');
    const { default: dir } = await import('../src/core/dataDir.js?case=override');
    assert.equal(dir, process.env.UP70_DATA_DIR);
    delete process.env.UP70_DATA_DIR;
});

// ── atomicWrite ──────────────────────────────────────────────
test('atomicWrite:正常寫入與覆寫,完成後無暫存殘留', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-atomic-'));
    try {
        const target = path.join(dir, 'sample.cbox');
        const v1 = Buffer.from([0x01, 0x02, 0x03, 0x04]);
        const v2 = Buffer.from('新版內容 UTF-8', 'utf8');

        await atomicWrite(target, v1);
        assert.deepEqual(fs.readFileSync(target), v1);

        await atomicWrite(target, v2);
        assert.deepEqual(fs.readFileSync(target), v2);
        assert.deepEqual(fs.readdirSync(dir), ['sample.cbox'], '目錄應僅留目標檔,零暫存殘留');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('atomicWrite:rename 失敗時原檔位元組完全相同且零暫存殘留', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-atomic-fail-'));
    try {
        const target = path.join(dir, 'sample.cbox');
        const original = Buffer.from('原始完整資料位元組\x00\x01\xff', 'binary');
        await atomicWrite(target, original);

        const failingFs = {
            mkdir: fs.promises.mkdir.bind(fs.promises),
            open: fs.promises.open.bind(fs.promises),
            unlink: fs.promises.unlink.bind(fs.promises),
            rename: async () => { throw Object.assign(new Error('模擬 rename 中斷'), { code: 'EIO' }); }
        };

        await assert.rejects(
            () => atomicWrite(target, Buffer.from('寫到一半的新版'), { fs: failingFs }),
            /模擬 rename 中斷/
        );
        assert.equal(Buffer.compare(fs.readFileSync(target), original), 0, '原檔位元組必須完全相同');
        assert.deepEqual(fs.readdirSync(dir), ['sample.cbox'], '失敗後暫存檔必須清除');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('atomicWrite:rename 遇瞬時 EPERM 重試後成功且無暫存殘留', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-atomic-retry-'));
    try {
        const target = path.join(dir, 'sample.cbox');
        await atomicWrite(target, Buffer.from('v1', 'utf8'));

        let calls = 0;
        const flakyFs = {
            mkdir: fs.promises.mkdir.bind(fs.promises),
            open: fs.promises.open.bind(fs.promises),
            unlink: fs.promises.unlink.bind(fs.promises),
            rename: async (src, dst) => {
                calls++;
                if (calls <= 2) throw Object.assign(new Error('transient lock'), { code: 'EPERM' });
                return fs.promises.rename(src, dst);
            }
        };

        await atomicWrite(target, Buffer.from('v2', 'utf8'), { fs: flakyFs, renameRetryDelayMs: 5 });
        assert.equal(calls, 3, '前兩次 EPERM 後第三次成功');
        assert.equal(fs.readFileSync(target, 'utf8'), 'v2');
        assert.deepEqual(fs.readdirSync(dir), ['sample.cbox']);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ── Logger & 實例級 dataDir 隔離 ─────────────────────────────
test('Logger:等級過濾、child 共用等級、單行輸出與自訂串流', () => {
    const lines = [];
    const stream = { write: s => lines.push(s) };
    const root = createLogger({ level: 'warn', stream, prefix: 'kernel' });
    const sub = root.child('bus');

    assert.equal(root.info('略過'), false);
    assert.equal(sub.warn('第一行\n換行轉空白', { n: 1 }), true);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[WARN\] \[kernel:bus\] 第一行 換行轉空白 \{"n":1\}\n$/);

    // 根日誌器調降等級後,子日誌器即時生效
    root.setLevel('debug');
    assert.equal(sub.debug('除錯細項'), true);
    assert.equal(lines.length, 2);

    root.setLevel('silent');
    assert.equal(root.error('靜音狀態'), false);
    assert.equal(lines.length, 2);
});

test('ContextBoxFile:實例級 dataDir 隔離雙目錄互不干擾', async () => {
    const { default: ContextBoxFile } = await import('../src/core/box/ContextBoxFile.js');
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-dirA-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-dirB-'));
    try {
        await ContextBoxFile.saveTopics('shared', [{
            topicId: 't1', depth: 0, parentId: '', createdAt: 1000, lastActiveAt: 1000,
            participants: ['alice'], msgs: [{ id: 'a1', authorId: 'alice', content: '目錄 A 專屬內容', timestamp: 1000 }]
        }], 1000, { dataDir: dirA });

        await ContextBoxFile.saveTopics('shared', [{
            topicId: 't1', depth: 0, parentId: '', createdAt: 2000, lastActiveAt: 2000,
            participants: ['bob'], msgs: [{ id: 'b1', authorId: 'bob', content: '目錄 B 專屬內容', timestamp: 2000 }]
        }], 2000, { dataDir: dirB });

        const loadA = await ContextBoxFile.loadTopics('shared', { dataDir: dirA });
        const loadB = await ContextBoxFile.loadTopics('shared', { dataDir: dirB });
        assert.equal(loadA.topics[0].msgs[0].content, '目錄 A 專屬內容');
        assert.equal(loadB.topics[0].msgs[0].content, '目錄 B 專屬內容');
    } finally {
        fs.rmSync(dirA, { recursive: true, force: true });
        fs.rmSync(dirB, { recursive: true, force: true });
    }
});

// ── Box 防禦補全與串流解幀器 (1A.4) ──────────────────────────
test('HeaderParser & BoxWriter:非法 4CC(控制字元/NUL/非 ASCII)皆拒絕;64-bit extended roundtrip', async () => {
    for (const bad of [Buffer.from([0x41, 0x00, 0x42, 0x43]), Buffer.from([0x1f, 0x41, 0x42, 0x43]), Buffer.from([0x80, 0x41, 0x42, 0x43])]) {
        const buf = Buffer.alloc(12);
        buf.writeUInt32BE(12, 0);
        bad.copy(buf, 4);
        await assert.rejects(() => HeaderParser.fromReader(BufferRandomReader.from(buf), 0), /非法 4CC/);
    }
    assert.throws(() => BoxWriter.encode(BoxWriter.leaf('A\x00BC', Buffer.alloc(0))), /非法 4CC/);

    const ext = BoxWriter.encode(BoxWriter.leaf('PING', Buffer.from('extended-body'), { extended: true }));
    assert.equal(ext.readUInt32BE(0), 1, 'extended 模式應寫入 size32=1');
    const parsed = await HeaderParser.fromReader(BufferRandomReader.from(ext), 0);
    assert.equal(parsed.boxType, 'PING');
    assert.equal(parsed.headerSize, 16);
    assert.equal(parsed.boxSize, 16 + 13);
});

test('BoxReader:拒絕越過父容器邊界的子 box(即使未超出檔尾)', async () => {
    // 父容器宣告 size=20(content 僅 12B),後面緊接同檔 100B 尾隨資料;
    // 子 box 宣稱 size=24(超出父邊界但未超檔尾)→ enter() 必須拒絕它
    const parentHead = Buffer.alloc(8);
    parentHead.writeUInt32BE(20, 0);
    parentHead.write('CBOX', 4, 8, 'ascii');

    const badChild = Buffer.alloc(12);
    badChild.writeUInt32BE(24, 0);       // 宣稱 24B,越過 parent.nextHeader=20
    badChild.write('META', 4, 8, 'ascii');

    const trailing = Buffer.alloc(64);
    const full = Buffer.concat([parentHead, badChild, trailing]);
    const reader = BoxReader.fromReader(BufferRandomReader.from(full));
    const top = await reader.scanLevel();
    assert.equal(top[0].boxType, 'CBOX');
    const kids = await reader.enter(top[0]);
    assert.deepEqual(kids, [], '越過父容器邊界的子 box 不得被收納');
});

test('StreamBoxFramer:單 byte 切分、多幀黏包、64-bit extended 與防禦拒絕', () => {
    const f1 = encodeFrame('HELO', JSON.stringify({ id: 'worker-1' }));
    const f2 = encodeFrame('PING', Buffer.from('hb'), { extended: true });
    const f3 = encodeFrame('DLVR', Buffer.from('payload-中文'));
    const combined = Buffer.concat([f1, f2, f3]);

    // 1) 逐單 byte 餵入:完整還原 3 幀(含 64-bit header)
    const framer1 = new StreamBoxFramer();
    const out1 = [];
    for (let i = 0; i < combined.length; i++) {
        out1.push(...framer1.push(combined.subarray(i, i + 1)));
    }
    assert.equal(framer1.bufferedBytes, 0);
    assert.equal(out1.length, 3);
    assert.equal(decodeFrameHeader(out1[0]).type, 'HELO');
    assert.equal(decodeFrameHeader(out1[1]).headerSize, 16);
    assert.equal(decodeFrameHeader(out1[2]).payload.toString('utf8'), 'payload-中文');

    // 2) 單次黏包餵入:一次吐出全部 3 幀
    const framer2 = new StreamBoxFramer();
    const out2 = framer2.push(combined);
    assert.equal(out2.length, 3);
    assert.deepEqual(out2, out1);

    // 3) 惡意超限幀:僅收到 8B 表頭即刻拒絕,不等待收齊大檔
    const limited = new StreamBoxFramer({ maxFrameBytes: 64 });
    const hugeHeader = Buffer.alloc(8);
    hugeHeader.writeUInt32BE(1024, 0);
    hugeHeader.write('DLVR', 4, 8, 'ascii');
    assert.throws(() => limited.push(hugeHeader), err => err.code === 'FRAME_TOO_LARGE');
    assert.equal(limited.bufferedBytes, 0, '拒絕後內部緩衝已重置');

    // 4) 非法 4CC / EOF 模式 / 過小長度皆拋對應錯誤碼
    const bad4cc = Buffer.from([0, 0, 0, 8, 0x00, 0x41, 0x42, 0x43]);
    assert.throws(() => limited.push(bad4cc), err => err.code === 'INVALID_4CC');

    const eofFrame = Buffer.from([0, 0, 0, 0, 0x50, 0x49, 0x4e, 0x47]);
    assert.throws(() => limited.push(eofFrame), err => err.code === 'EOF_MODE_UNSUPPORTED');

    const tiny = Buffer.from([0, 0, 0, 4, 0x50, 0x49, 0x4e, 0x47]);
    assert.throws(() => limited.push(tiny), err => err.code === 'INVALID_SIZE');
});

