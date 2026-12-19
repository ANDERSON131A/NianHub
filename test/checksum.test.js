// checksum.test.js — 落盤檔的檔尾總和檢查(4.7a)
// 原則:寫出的檔案都帶總和檢查;還沒有總和檢查的舊檔「未驗證」、照常載入、不算損壞;
// 有卻對不上就是損壞(原檔先保留再寫新的);任何一個位元組被改過都會被發現。
// 隨機生成與大量的變異見 box-fuzz.test.js
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離(必須在載入 src 前設定 env)
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import ContextBoxFile, { BOX_TYPE } from '../src/core/box/ContextBoxFile.js';
import BoxReader from '../src/core/box/BoxReader.js';
import { BufferRandomReader } from '../src/core/box/RandomReader.js';
import { crc32 } from '../src/core/box/checksum.js';
import { FileTopicStore } from '../src/core/context/TopicStore.js';
import { TopicDemuxer } from '../src/core/context/TopicDemuxer.js';
import { verifyDir, renderReport } from '../tools/verify-cbox.mjs';
import { FakeHistoryProvider, logSink } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TS = 1700000000000;
const CH = 'plaza';
const TAIL = 13;                                              // 檔尾總和檢查 box 的大小:表頭 8 + 內容 5
// 隱私哨兵:總和檢查對不上時日誌會多說一句,那一樣只能是型別、位址與計數
const SENTINEL = '隱私哨兵-這串字只能存在檔案裡';

const msg = (authorId, content, i) => ({ id: `m${i}`, authorId, content, timestamp: TS + i * 1000 });
const TOPICS = [
    { topicId: 't1', depth: 0, parentId: '', createdAt: TS, lastActiveAt: TS + 3000, participants: ['amy'],
        msgs: [msg('amy', '火鍋湯底怎麼熬', 1), msg('ben', '先熬雞高湯', 2)] },
    { topicId: 't2', depth: 0, parentId: '', createdAt: TS, lastActiveAt: TS + 5000, participants: ['cal'],
        msgs: [msg('cal', '無人機圖傳斷線', 3), msg('cal', SENTINEL, 4)] },
    { topicId: 't3', depth: 0, parentId: '', createdAt: TS, lastActiveAt: TS + 7000, participants: ['dee'],
        msgs: [msg('dee', '週末想去海邊散步', 5), msg('eli', '記得防曬', 6)] }
];

const tmpDir = () => fs.mkdtempSync(path.join(TEST_DATA_DIR, 'sum-'));
const fileOf = dir => ContextBoxFile.filePath(CH, dir);
const write = (dir, bytes) => fs.writeFileSync(fileOf(dir), bytes);
const keptOf = dir => fs.readdirSync(dir).filter(f => f.startsWith(`${CH}.cbox.damaged-`));
const readBytes = async bytes => ContextBoxFile.readTopics(BoxReader.fromReader(BufferRandomReader.from(bytes)));
const topicIds = rec => rec.topics.map(t => t.topicId);
const wrap = (type, body) => {
    const box = Buffer.alloc(8 + body.length);
    box.writeUInt32BE(box.length, 0);
    box.write(type, 4, 'ascii');
    body.copy(box, 8);
    return box;
};

// 一份完好的檔案,與根容器、總和檢查 box 的位置
async function sample(channelId = CH) {
    const bytes = ContextBoxFile.encodeTopics(channelId, TOPICS, TS);
    const [root, check] = await BoxReader.fromReader(BufferRandomReader.from(bytes)).scanLevel();
    return { bytes, root, check };
}

test('crc32:與公認的檢查值相同;分段算與一次算相同;與 zlib 的 crc32 一致', () => {
    assert.equal(crc32(Buffer.alloc(0)), 0);
    assert.equal(crc32(Buffer.from('123456789')), 0xCBF43926);
    const buf = Buffer.from('容器檔的總和檢查:the quick brown fox 0123456789', 'utf8');
    assert.equal(crc32(buf.subarray(7), crc32(buf.subarray(0, 7))), crc32(buf));
    if (typeof zlib.crc32 === 'function') assert.equal(crc32(buf), zlib.crc32(buf));
});

test('saveTopics:檔尾接著總和檢查 box,涵蓋它之前的全部位元組;載入時 integrity = ok', async () => {
    const dir = tmpDir();
    await ContextBoxFile.saveTopics(CH, TOPICS, TS, { dataDir: dir });
    const bytes = fs.readFileSync(fileOf(dir));
    const top = await BoxReader.fromReader(BufferRandomReader.from(bytes)).scanLevel();
    assert.deepEqual(top.map(b => b.boxType), [BOX_TYPE.ROOT, BOX_TYPE.CHECKSUM]);
    const [root, check] = top;
    assert.equal(check.offset, root.nextHeader, '總和檢查 box 緊接在根容器之後');
    assert.equal(check.nextHeader, bytes.length, '它是檔案的最後一個 box');
    assert.equal(check.boxSize, TAIL);
    assert.equal(bytes[check.contentOffset], 1, '演算法代號 1 = CRC-32');
    assert.equal(bytes.readUInt32BE(check.contentOffset + 1), crc32(bytes.subarray(0, check.offset)));

    const rec = await ContextBoxFile.loadTopics(CH, { dataDir: dir });
    assert.equal(rec.integrity, 'ok');
    assert.equal(rec.damage, null);
    assert.deepEqual(topicIds(rec), ['t1', 't2', 't3']);
    assert.equal(rec.topics.reduce((n, t) => n + t.msgs.length, 0), 6);
});

test('還沒有總和檢查的舊檔:integrity = unverified,照常載入、不算損壞;下一次落盤就補上', async () => {
    const dir = tmpDir();
    const { bytes, check } = await sample();
    write(dir, bytes.subarray(0, check.offset));

    const store = new FileTopicStore({ dataDir: dir });
    const rec = await store.load(CH);
    assert.equal(rec.integrity, 'unverified');
    assert.equal(rec.damage, null, '舊檔不是損壞');
    assert.deepEqual(topicIds(rec), ['t1', 't2', 't3']);
    assert.equal(rec.topics.reduce((n, t) => n + t.msgs.length, 0), 6);

    await store.save(CH, rec.topics, TS);
    assert.deepEqual(fs.readdirSync(dir), [`${CH}.cbox`], '沒有保留檔:舊檔被正常的改寫取代');
    assert.equal((await ContextBoxFile.loadTopics(CH, { dataDir: dir })).integrity, 'ok');
});

test('任何一個位元組被改過都會被發現:逐一位元組翻動,不拋錯、一律記為損壞', { timeout: 60000 }, async () => {
    const { bytes, root, check } = await sample();
    let cases = 0, byChecksum = 0;
    const xor = (at, mask) => { const out = Buffer.from(bytes); out[at] ^= mask; return out; };
    // 每個位置、每個位元各翻一次
    for (let at = 0; at < bytes.length; at++) {
        for (const mask of [1, 2, 4, 8, 16, 32, 64, 128]) {
            const rec = await readBytes(xor(at, mask));
            assert.ok(rec.damage, `第 ${at} 個位元組 XOR ${mask} 沒有被發現`);
            if (rec.damage.issues.some(text => text.startsWith('總和檢查不符'))) byChecksum++;
            cases++;
        }
    }
    assert.equal(cases, bytes.length * 8);
    // 根容器的表頭(長度、型別)與檔尾 box 本身改到了,結構檢查就會說話;其餘全靠總和檢查
    assert.ok(byChecksum >= (check.offset - 8) * 8, `總和檢查抓到的要涵蓋根容器內容的每一個位元;實際 ${byChecksum}`);
});

test('超過分段大小(1 MiB)的大檔:總和檢查分段接著算;一次 read 讀不滿也算得對;被改一個位元組照樣抓到', { timeout: 60000 }, async () => {
    const SIZE = 2.5 * 1024 * 1024;
    const big = ContextBoxFile.encodeTopics(CH, [{ ...TOPICS[0], msgs: [{ id: 'big', authorId: 'amy', content: 'x'.repeat(SIZE), timestamp: TS }] }], TS);
    assert.ok(big.length > 2 * (1 << 20), `至少橫跨三段;實際 ${big.length} 個位元組`);
    const whole = await readBytes(big);
    assert.equal(whole.integrity, 'ok');
    assert.equal(whole.damage, null);
    assert.equal(whole.topics[0].msgs[0].content.length, SIZE);

    // 讀取器遇到大範圍的讀取就少給一些(大檔的 read 不保證讀滿):CRC 仍然要接得起來
    const short = {
        size: big.length,
        read: async (offset, length) => big.subarray(offset, Math.min(big.length, offset + (length >= 1 << 20 ? length - 12345 : length))),
        close() {}
    };
    const partial = await ContextBoxFile.readTopics(BoxReader.fromReader(short, '<short-read>'));
    assert.equal(partial.integrity, 'ok');
    assert.equal(partial.damage, null);

    const at = 2 * (1 << 20) + 5;                               // 第三段的中間
    const bad = Buffer.from(big);
    bad[at] ^= 0x01;
    const rec = await readBytes(bad);
    assert.equal(rec.integrity, 'mismatch');
    assert.ok(rec.damage.issues.some(text => text.startsWith('總和檢查不符')));
});

test('總和檢查對不上:記為損壞(讀得到的照常載入),原檔先保留再寫新的,新檔驗得起來', async () => {
    const dir = tmpDir();
    const { bytes } = await sample();
    const bad = Buffer.from(bytes);
    bad[bad.length - 2] ^= 0x01;                               // 改到總和檢查的值本身
    write(dir, bad);

    const store = new FileTopicStore({ dataDir: dir });
    const rec = await store.load(CH);
    assert.equal(rec.integrity, 'mismatch');
    assert.match(rec.damage.issues.join(' | '), /總和檢查不符\(檔尾記 [0-9A-F]{8},實際算出 [0-9A-F]{8}\)/);
    assert.deepEqual(topicIds(rec), ['t1', 't2', 't3'], '結構讀得到的內容照常載入');

    await store.save(CH, rec.topics, TS);
    assert.equal(keptOf(dir).length, 1, `要有一份保留檔;目錄裡是 ${fs.readdirSync(dir).join(', ')}`);
    assert.deepEqual(fs.readFileSync(path.join(dir, keptOf(dir)[0])), bad, '被改過的那份原樣保留');
    const after = await ContextBoxFile.loadTopics(CH, { dataDir: dir });
    assert.equal(after.integrity, 'ok');
    assert.equal(after.damage, null);
});

test('總和檢查對不上時的通報:說明對不上、提醒載入到的內容可能有錯、原檔的去處;日誌不含訊息內容', async () => {
    const dir = tmpDir();
    const { bytes } = await sample();
    const bad = Buffer.from(bytes);
    bad[80] ^= 0x01;                                           // 改在第一個話題的內容裡:結構仍然讀得到
    write(dir, bad);
    // 日誌經日誌器:注入一個逐字收下的日誌器(儲存層與分群器共用同一個)
    const sink = logSink();
    const lines = sink.lines;
    const demuxer = new TopicDemuxer({ store: new FileTopicStore({ dataDir: dir, logger: sink.logger }), logger: sink.logger });
    await demuxer.route(CH, { id: 'live-1', authorId: 'zoe', content: '今晚想吃水餃', timestamp: TS + 9000 });
    await demuxer.flushAll();
    const said = lines.filter(l => l.includes('容器檔有損壞'));
    assert.equal(said.length, 1, `一行通報;實際:${lines.join(' / ')}`);
    assert.match(said[0], /總和檢查不符/);
    assert.ok(said[0].includes('載入到的內容可能有錯'), `要提醒內容可能有錯;實際:${said[0]}`);
    assert.ok(said[0].includes('原檔會在下一次落盤前改名保留'));
    assert.ok(!lines.join('\n').includes(SENTINEL) && !lines.join('\n').includes('火鍋'), '日誌不含訊息內容');
    assert.equal(keptOf(dir).length, 1);
});

test('總和檢查 box 自己壞了:前後多出位元組、有兩個、演算法不認得、內容過短、不在根容器之後 —— 都算損壞', async () => {
    const { bytes, root, check } = await sample();
    const body = bytes.subarray(0, check.offset);
    const tail = bytes.subarray(check.offset);
    const cases = {
        '後面多出位元組': { file: Buffer.concat([bytes, Buffer.from('xx')]), issues: ['總和檢查之後還有 2 個位元組'], integrity: 'ok' },
        '前面多出位元組': { file: Buffer.concat([body, wrap('JUNK', Buffer.alloc(3)), tail]), issues: ['根容器與總和檢查之間多了 11 個位元組', '總和檢查不符'], integrity: 'mismatch' },
        '有兩個': { file: Buffer.concat([bytes, tail]), issues: ['有 2 個總和檢查 box', '總和檢查之後還有 13 個位元組'], integrity: 'ok' },
        '演算法不認得': { file: Buffer.concat([body, wrap(BOX_TYPE.CHECKSUM, Buffer.concat([Buffer.from([9]), tail.subarray(9, 13)]))]), issues: ['總和檢查的演算法代號不認得(9)'], integrity: 'mismatch' },
        '內容過短': { file: Buffer.concat([body, wrap(BOX_TYPE.CHECKSUM, Buffer.from([1]))]), issues: ['總和檢查的內容是 1 個位元組(應為 5)'], integrity: 'mismatch' },
        '內容過長': { file: Buffer.concat([body, wrap(BOX_TYPE.CHECKSUM, Buffer.concat([tail.subarray(9), Buffer.from('xxx')]))]), issues: ['總和檢查的內容是 7 個位元組(應為 5)'], integrity: 'mismatch' },
        '不在根容器之後': { file: Buffer.concat([tail, bytes]), issues: ['總和檢查 box 不在根容器之後'], integrity: 'unverified' }
    };
    assert.equal(root.boxSize, body.length);
    for (const [name, { file, issues, integrity }] of Object.entries(cases)) {
        const rec = await readBytes(file);
        assert.ok(rec.damage, `${name}:要有 damage`);
        for (const text of issues) assert.ok(rec.damage.issues.some(x => x === text || x.startsWith(text)), `${name}:說明要有一句「${text}」;實際:${rec.damage.issues.join(' | ')}`);
        assert.equal(rec.integrity, integrity, `${name}:integrity`);
        // 讀得到的照常載入
        assert.deepEqual(topicIds(rec), ['t1', 't2', 't3'], `${name}:內容照常載入`);
    }
    // 剛好把總和檢查切掉:就是一份舊式檔案,分不出來、也不該為難它
    const old = await readBytes(body);
    assert.equal(old.integrity, 'unverified');
    assert.equal(old.damage, null);
});

test('tools/verify-cbox.mjs:逐檔回報 完好 / 未驗證 / 有損壞,結束碼 0 或 1;輸出不含訊息內容', async () => {
    const dir = tmpDir();
    await ContextBoxFile.saveTopics('a-ok', TOPICS, TS, { dataDir: dir });
    const { bytes, check } = await sample('b-old');
    fs.writeFileSync(path.join(dir, 'b-old.cbox'), bytes.subarray(0, check.offset));
    const bad = Buffer.from(ContextBoxFile.encodeTopics('c-bad', TOPICS, TS));
    bad[60] ^= 0x10;
    fs.writeFileSync(path.join(dir, 'c-bad.cbox'), bad);
    fs.writeFileSync(path.join(dir, 'c-bad.cbox.damaged-20261213-100000'), bad);   // 保留檔不驗
    fs.writeFileSync(path.join(dir, 'notes.txt'), '不是容器檔');

    const result = await verifyDir(dir);
    assert.deepEqual(result.files.map(f => [f.name, f.state]), [['a-ok.cbox', 'ok'], ['b-old.cbox', 'unverified'], ['c-bad.cbox', 'damaged']]);
    assert.equal(result.failed, 1);
    const text = renderReport(result).join('\n');
    assert.match(text, /✓ a-ok\.cbox: 完好\(3 個話題\)/);
    assert.match(text, /· b-old\.cbox: 未驗證\(沒有總和檢查的舊檔,下一次落盤會補上\)/);
    assert.match(text, /✗ c-bad\.cbox: 有損壞 —— 總和檢查不符\(/);
    assert.match(text, /小結:3 個檔案 —— 完好 1、未驗證 1、有損壞 1、讀不到 0/);
    assert.ok(!text.includes('火鍋'), '輸出不含訊息內容');
    assert.match(renderReport({ missing: true, dir: 'x' }).join('\n'), /資料目錄不存在/);

    // CLI:結束碼 0(全部完好或未驗證)、1(有檔案驗不過)、2(用法錯誤)
    const run = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'verify-cbox.mjs'), ...args], { encoding: 'utf8' });
    const failed = run([dir]);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stdout, /✗ c-bad\.cbox: 有損壞/);
    assert.equal(run([path.join(dir, 'nope')]).status, 0);
    assert.equal(run([dir, '--bogus']).status, 2);
    const clean = tmpDir();
    fs.copyFileSync(path.join(dir, 'a-ok.cbox'), path.join(clean, 'a-ok.cbox'));
    fs.copyFileSync(path.join(dir, 'b-old.cbox'), path.join(clean, 'b-old.cbox'));
    const passed = run([clean]);
    assert.equal(passed.status, 0, passed.stderr);
    assert.match(passed.stdout, /完好 1、未驗證 1、有損壞 0、讀不到 0/);
});
