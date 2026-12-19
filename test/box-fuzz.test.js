// box-fuzz.test.js — box 解析器的確定性模糊測試(4.7a)
// 固定種子、零依賴:同一份程式永遠產生同一串輸入,失敗可以原樣重現(訊息帶種子、病例編號與輸入的十六進位)。
// 釘住的性質:
//   1. 完好的檔案(隨機生成的形狀)讀回來一字不差,不誤報損壞
//   2. 帶檔尾總和檢查的檔案:任何一個位元被翻過都會被發現(逐位元窮舉 + 隨機多點變異);
//      沒被發現的變異只有一種 —— 剛好變成一份完好的舊式檔案(總和檢查被整整切掉)
//   3. 任何位元組(亂數、截斷、拼接、改寫)餵進去都不拋錯,結果的形狀一定合法
//   4. 同一個種子跑兩次,結果逐項相同
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離(必須在載入 src 前設定 env)
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import BoxReader from '../src/core/box/BoxReader.js';
import { BufferRandomReader } from '../src/core/box/RandomReader.js';
import { TEST_DATA_DIR } from './_env.js';

const SEEDS = [20261213, 70, 0xC0FFEE, 0xDEADBEEF];
const TIMEOUT = { timeout: 120000 };      // 卡住而不失敗的測試沒有意義:超過兩分鐘即失敗

// mulberry32:32 位元的確定性亂數 —— 同一個種子,永遠是同一串數字
function prng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const int = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));
const pick = (rng, list) => list[int(rng, 0, list.length - 1)];

// ── 隨機生成 ───────────────────────────────────────────────────────────────

// 字串素材:中英文、表情、全形、空白與控制字元,以及看起來像 box 表頭與 JSON 的片段
const PIECES = ['火鍋', 'satellite', '🛰️', ' ', '\n', '\t', '\u0000', '\u0001', 'TMSG', 'TMDT', 'TMDH', '{"id":', 'null', '\\', '"', '😀', 'é', 'ａ', '\uFFFD', 'xxxxxxxxxx', ''];
const randomText = rng => Array.from({ length: int(rng, 0, 5) }, () => pick(rng, PIECES)).join('');

function randomEntry(rng) {
    const entry = {
        authorId: randomText(rng),
        content: randomText(rng),
        timestamp: pick(rng, [0, 1, 1700000000000, 285147600000000, Number.MAX_SAFE_INTEGER, int(rng, 0, 1e12)])
    };
    if (rng() < 0.7) entry.id = `m${randomText(rng)}`;
    if (rng() < 0.3) entry.replyToId = randomText(rng);
    if (rng() < 0.2) entry.origin = { platform: pick(rng, ['mock', 'test']), id: int(rng, 0, 99) };
    if (rng() < 0.3) entry.authorEndpoint = randomText(rng);
    if (rng() < 0.2) entry.meta = { note: randomText(rng), n: int(rng, -5, 5), ok: rng() < 0.5, list: [1, 'x', null] };
    if (rng() < 0.15) {
        entry.kind = 'activity';
        entry.activity = pick(rng, ['join', 'pin', '離開']);
        if (rng() < 0.7) entry.target = rng() < 0.5 ? `t-${int(rng, 0, 9)}` : int(rng, 0, 99);
    }
    return entry;
}

function randomTopic(rng, i) {
    return {
        topicId: `t${i}${randomText(rng)}`,
        depth: int(rng, 0, 3),
        parentId: rng() < 0.3 ? `t${int(rng, 0, 3)}` : '',
        createdAt: int(rng, 0, 2e12),
        lastActiveAt: int(rng, 0, 2e12),
        participants: Array.from({ length: int(rng, 0, 4) }, () => `p${int(rng, 0, 9)}`),     // 成員名不能有逗號(以逗號串接)
        msgs: Array.from({ length: int(rng, 0, 5) }, () => randomEntry(rng))
    };
}

function randomChannel(rng) {
    return {
        channelId: pick(rng, ['general', 'ch-1', '頻道', 'x'.repeat(int(rng, 1, 30)), '']),
        lastUpdated: pick(rng, [0, 1, 1700000000000, Number.MAX_SAFE_INTEGER]),
        topics: Array.from({ length: int(rng, 0, 5) }, (_, i) => randomTopic(rng, i))
    };
}

// 讀回來應該長這樣:沒帶的選填欄位是 null / undefined,數字的對象變成字串
function expectedEntry(entry) {
    const out = {
        id: entry.id ?? null, authorId: entry.authorId, content: entry.content, timestamp: entry.timestamp,
        replyToId: entry.replyToId ?? null, origin: entry.origin ?? null, authorEndpoint: entry.authorEndpoint
    };
    if (entry.meta !== undefined) out.meta = entry.meta;
    if (entry.kind === 'activity') {
        out.kind = 'activity';
        out.activity = entry.activity;
        if (entry.target !== undefined) out.target = String(entry.target);
    }
    return out;
}

// 亂數位元組,偏向「看起來像 box」:多 0、多小數字、多可列印 ASCII(4CC 因此常是合法的)
function randomBytes(rng, n) {
    const out = Buffer.alloc(n);
    for (let i = 0; i < n; i++) {
        const r = rng();
        out[i] = r < 0.35 ? 0 : r < 0.5 ? int(rng, 1, 16) : r < 0.8 ? int(rng, 0x20, 0x7e) : int(rng, 0, 255);
    }
    return out;
}

// 變異:翻位元組、截斷、檔尾多出位元組、一段清成 0、切一刀前後對調、一段改寫(一次 1–3 個操作)
function mutate(rng, bytes) {
    let out = Buffer.from(bytes);
    for (let n = int(rng, 1, 3); n > 0 && out.length > 0; n--) {
        switch (int(rng, 0, 7)) {
            case 0: case 1: case 2:
                for (let k = int(rng, 1, 6); k > 0; k--) out[int(rng, 0, out.length - 1)] ^= int(rng, 1, 255);
                break;
            case 3:
                out = out.subarray(0, int(rng, 0, out.length - 1));
                break;
            case 4:
                out = Buffer.concat([out, randomBytes(rng, int(rng, 1, 48))]);
                break;
            case 5: {
                const at = int(rng, 0, out.length - 1);
                out.fill(0, at, Math.min(out.length, at + int(rng, 1, 40)));
                break;
            }
            case 6: {
                if (out.length < 2) break;
                const cut = int(rng, 1, out.length - 1);
                out = Buffer.concat([out.subarray(cut), out.subarray(0, cut)]);
                break;
            }
            default: {
                const at = int(rng, 0, out.length - 1);
                const piece = randomBytes(rng, int(rng, 1, 24));
                piece.copy(out, at, 0, Math.min(piece.length, out.length - at));
            }
        }
    }
    return out;
}

// ── 檢查 ─────────────────────────────────────────────────────────────────

const readBytes = async bytes => ContextBoxFile.readTopics(BoxReader.fromReader(BufferRandomReader.from(bytes)));
const head = bytes => `${bytes.length} 個位元組,前 48 個:${bytes.subarray(0, 48).toString('hex')}`;
const where = (seed, i, label, bytes) => `種子 ${seed}、第 ${i} 個病例(${label}):${head(bytes)}`;

// 結果的形狀一定合法 —— 不論餵進去的是什麼
function assertShape(rec, label) {
    assert.ok(rec && typeof rec === 'object', `${label}:要回傳物件`);
    assert.ok(Array.isArray(rec.topics), `${label}:topics 要是陣列`);
    assert.ok(['ok', 'unverified', 'mismatch'].includes(rec.integrity), `${label}:integrity 只有三種;實際 ${rec.integrity}`);
    if (rec.meta !== null) {
        assert.equal(typeof rec.meta.channelId, 'string');
        assert.ok(Number.isFinite(rec.meta.lastUpdated));
    }
    if (rec.damage !== null) {
        assert.ok(Array.isArray(rec.damage.issues) && rec.damage.issues.every(text => typeof text === 'string' && text.length > 0), `${label}:damage.issues 要是說明字串的陣列`);
        for (const key of ['topicsLoaded', 'topicsSkipped', 'entriesDropped']) assert.ok(Number.isInteger(rec.damage[key]) && rec.damage[key] >= 0, `${label}:${key}`);
    }
    for (const t of rec.topics) {
        assert.equal(typeof t.topicId, 'string', `${label}:topicId`);
        assert.equal(typeof t.parentId, 'string', `${label}:parentId`);
        assert.ok(Number.isInteger(t.depth) && t.depth >= 0 && t.depth <= 255, `${label}:depth`);
        assert.ok(Number.isFinite(t.createdAt) && Number.isFinite(t.lastActiveAt), `${label}:時間戳要是有限的數字`);
        assert.ok(Array.isArray(t.participants) && t.participants.every(p => typeof p === 'string'), `${label}:participants`);
        assert.ok(Array.isArray(t.msgs), `${label}:msgs 要是陣列`);
        for (const m of t.msgs) {
            assert.equal(typeof m.authorId, 'string', `${label}:authorId`);
            assert.equal(typeof m.content, 'string', `${label}:content`);
            assert.equal(typeof m.timestamp, 'number', `${label}:timestamp`);
        }
    }
}

// ── 性質 1:完好的檔案 ─────────────────────────────────────────────────────

test('完好的檔案:隨機生成 400 種形狀,讀回來一字不差、不誤報損壞', TIMEOUT, async () => {
    let cases = 0, empty = 0;
    for (const seed of SEEDS) {
        const rng = prng(seed);
        for (let i = 0; i < 100; i++) {
            const channel = randomChannel(rng);
            const bytes = ContextBoxFile.encodeTopics(channel.channelId, channel.topics, channel.lastUpdated);
            const label = where(seed, i, '完好', bytes);
            const rec = await readBytes(bytes);
            assertShape(rec, label);
            assert.equal(rec.damage, null, `${label}:完好的檔案不該有 damage;實際 ${JSON.stringify(rec.damage?.issues)}`);
            assert.equal(rec.integrity, 'ok', label);
            assert.equal(rec.fromV1, false, label);
            assert.deepEqual({ channelId: rec.meta.channelId, lastUpdated: rec.meta.lastUpdated }, { channelId: channel.channelId, lastUpdated: channel.lastUpdated }, label);
            assert.deepEqual(rec.topics, channel.topics.map(t => ({ ...t, msgs: t.msgs.map(expectedEntry) })), label);
            if (channel.topics.length === 0) empty++;
            cases++;
        }
    }
    assert.equal(cases, 400);
    assert.ok(empty >= 10, `要涵蓋沒有任何話題的檔案;實際 ${empty} 個`);
});

// ── 性質 2:位元被翻過一定被發現 ───────────────────────────────────────────

test('帶總和檢查的檔案:逐一位元組翻動(六種形狀每個位元組一次、一種形狀每個位元一次)都被發現', TIMEOUT, async () => {
    let cases = 0;
    for (const seed of SEEDS) {
        const rng = prng(seed ^ 0xF11D);
        let taken = 0;
        for (let i = 0; taken < (seed === SEEDS[0] ? 3 : 1); i++) {
            const channel = randomChannel(rng);
            const bytes = ContextBoxFile.encodeTopics(channel.channelId, channel.topics, channel.lastUpdated);
            const everyBit = seed === SEEDS[0] && taken === 0;         // 第一種形狀:每個位元都翻
            if (bytes.length < 120 || bytes.length > (everyBit ? 400 : 1200)) continue;
            taken++;
            const bits = everyBit ? [1, 2, 4, 8, 16, 32, 64, 128] : [1 + int(rng, 0, 255)];
            for (let at = 0; at < bytes.length; at++) {
                for (const mask of bits) {
                    const mutant = Buffer.from(bytes);
                    mutant[at] ^= mask;
                    const rec = await readBytes(mutant);
                    const label = `${where(seed, i, '完好', bytes)};第 ${at} 個位元組 XOR ${mask}`;
                    assertShape(rec, label);
                    assert.ok(rec.damage, `${label}:沒有被發現`);
                    cases++;
                }
            }
        }
    }
    assert.ok(cases > 5000, `窮舉的病例數;實際 ${cases}`);
});

test('隨機變異 2000 例:不是被記為損壞,就是剛好變成一份完好的舊式檔案;同一個種子跑兩次結果相同', TIMEOUT, async () => {
    // 一輪:每個種子 500 例。回傳結果的指紋與統計
    const sweep = async () => {
        const hash = crypto.createHash('sha256');
        const stat = { cases: 0, detected: 0, oldFormat: 0, ok: 0 };
        for (const seed of SEEDS) {
            const rng = prng(seed ^ 0xBEEF);
            for (let i = 0; i < 500; i++) {
                const channel = randomChannel(rng);
                const bytes = ContextBoxFile.encodeTopics(channel.channelId, channel.topics, channel.lastUpdated);
                const mutant = mutate(rng, bytes);
                const label = `${where(seed, i, '變異', mutant)};原本是 ${head(bytes)}`;
                let rec;
                try { rec = await readBytes(mutant); }
                catch (error) { assert.fail(`${label}:拋出 ${error?.stack ?? error}`); }
                assertShape(rec, label);
                hash.update(JSON.stringify([rec.integrity, rec.damage?.issues ?? null, rec.topics.map(t => [t.topicId, t.msgs.length])]) + '\n');
                stat.cases++;
                if (rec.damage) { stat.detected++; continue; }
                if (rec.integrity === 'ok') {
                    // 總和檢查對得上:內容就必須和原本一模同(例如把原本就是 0 的一段清成 0)
                    assert.ok(mutant.equals(bytes), `${label}:總和檢查對得上,內容卻和原本不同`);
                    stat.ok++;
                    continue;
                }
                // 沒被記為損壞、也沒有總和檢查可驗:只允許一種情形 —— 根容器之後(連同總和檢查)被整整切掉,成了一份舊式檔案
                const root = (await BoxReader.fromReader(BufferRandomReader.from(bytes)).scanLevel())[0];
                assert.ok(mutant.equals(bytes.subarray(0, root.nextHeader)), `${label}:被改過卻沒有被發現`);
                assert.equal(rec.integrity, 'unverified', label);
                stat.oldFormat++;
            }
        }
        return { digest: hash.digest('hex'), stat };
    };
    const first = await sweep();
    const second = await sweep();
    assert.equal(first.stat.cases, 2000);
    assert.ok(first.stat.detected > 1800, `絕大多數的變異要被記為損壞;實際 ${JSON.stringify(first.stat)}`);
    assert.ok(first.stat.oldFormat + first.stat.ok < 200, `沒被發現的只能是舊式檔案或結構仍完好;實際 ${JSON.stringify(first.stat)}`);
    assert.deepEqual(second, first, '同一串輸入,結果要逐項相同');
});

// ── 性質 3:任何位元組都不拋錯 ─────────────────────────────────────────────

test('亂數位元組 1100 例(記憶體與磁碟各半):不拋錯,結果的形狀合法', TIMEOUT, async () => {
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'fuzz-'));
    let cases = 0;
    for (const seed of SEEDS) {
        const rng = prng(seed ^ 0xBAD);
        for (let i = 0; i < 275; i++) {
            const kind = int(rng, 0, 3);
            let bytes;
            switch (kind) {
                case 0: bytes = randomBytes(rng, int(rng, 0, 256)); break;                 // 短亂數
                case 1: bytes = randomBytes(rng, int(rng, 256, 4096)); break;              // 長亂數
                case 2: bytes = mutate(rng, ContextBoxFile.encodeTopics('fuzz', randomChannel(rng).topics, 1700000000000)); break;   // 完好檔案的變異
                default: bytes = Buffer.concat([randomBytes(rng, int(rng, 0, 200)), randomBytes(rng, int(rng, 0, 200))]);           // 兩段拼接
            }
            const label = where(seed, i, `亂數 ${kind}`, bytes);
            let rec;
            if (i % 2 === 0) {
                rec = await readBytes(bytes);
            } else {
                // 磁碟路徑(FdRandomReader):檔尾讀不足、空檔、表頭被切半都走這裡
                fs.writeFileSync(path.join(dir, 'fuzz.cbox'), bytes);
                try { rec = await ContextBoxFile.loadTopics('fuzz', { dataDir: dir }); }
                catch (error) { assert.fail(`${label}:拋出 ${error?.stack ?? error}`); }
            }
            assertShape(rec, label);
            // 完好而未驗證(亂數剛好是舊式檔案)在機率上不可能:除了空的
            if (rec.damage === null) assert.ok(bytes.length === 0 || rec.integrity === 'ok', `${label}:亂數的位元組不該讀成沒有損壞的舊式檔案`);
            cases++;
        }
    }
    assert.equal(cases, 1100);
});

test('decodeEntry / decodeTinf:亂數內容不拋錯;回傳 null 或欄位的型別正確', TIMEOUT, () => {
    let entries = 0, infos = 0;
    for (const seed of SEEDS) {
        const rng = prng(seed ^ 0xDEC0);
        for (let i = 0; i < 500; i++) {
            const bytes = randomBytes(rng, int(rng, 0, 160));
            const entry = ContextBoxFile.decodeEntry(bytes);
            if (entry) {
                entries++;
                assert.equal(typeof entry.authorId, 'string');
                assert.equal(typeof entry.content, 'string');
                assert.equal(typeof entry.timestamp, 'number');
            }
            const info = ContextBoxFile.decodeTinf(bytes);
            if (info) {
                infos++;
                assert.equal(typeof info.topicId, 'string');
                assert.equal(typeof info.parentId, 'string');
                assert.ok(Array.isArray(info.participants));
            }
        }
    }
    // 亂數要剛好湊出長度相符的 TINF(至少 23 個位元組、三個字串放得進內容)不容易,讀得出來的數量不多
    assert.ok(entries > 100 && infos > 10, `兩種都要讀得出一些;實際 entry ${entries}、tinf ${infos}`);
});

test('TMDT 的內容不是 JSON 物件(null、數字、字串、陣列、壞掉的 JSON):當作沒有擴充欄位,不拋錯', () => {
    const TS = 1700000000000;
    const header = Buffer.alloc(11);
    header.writeBigUInt64BE(BigInt(TS), 0);
    header.writeUInt8(0, 8);
    header.writeUInt16BE(3, 9);
    const leaf = (type, body) => {
        const box = Buffer.alloc(8 + body.length);
        box.writeUInt32BE(box.length, 0);
        box.write(type, 4, 'ascii');
        body.copy(box, 8);
        return box;
    };
    const tmdh = leaf('TMDH', Buffer.concat([header, Buffer.from('amy'), Buffer.from('嗨')]));
    for (const text of ['null', '123', '"x"', '[]', '{', '']) {
        // decodeEntry 吃的是 TMSG 容器的內容(子 box 串接),不含 TMSG 自己的表頭
        const entry = ContextBoxFile.decodeEntry(Buffer.concat([tmdh, leaf('TMDT', Buffer.from(text))]));
        assert.deepEqual(entry, { id: null, authorId: 'amy', content: '嗨', timestamp: TS, replyToId: null, origin: null, authorEndpoint: undefined }, `TMDT = ${JSON.stringify(text)}`);
    }
});

test('BoxReader.scanLevel / enter:任何位元組都不拋錯;box 層層相接、不超出範圍;沒提前停止就一定掃到結尾', TIMEOUT, async () => {
    const chain = (bytes, boxes, parent) => {
        let at = parent ? parent.contentOffset : 0;
        for (const box of boxes) {
            assert.equal(box.offset, at, 'box 要一個接著一個');
            assert.ok(box.headerSize === 8 || box.headerSize === 16, '表頭長度只有 8 或 16');
            assert.ok(box.boxSize >= box.headerSize, 'box 不能比表頭短');
            assert.equal(box.nextHeader, box.offset + box.boxSize);
            assert.ok(box.nextHeader <= bytes.length, 'box 不能超出來源範圍');
            if (parent) assert.ok(box.nextHeader <= parent.nextHeader, '子 box 不能越過父容器');
            assert.match(box.boxType, /^[\x20-\x7e]{4}$/, '4CC 是四個可列印 ASCII');
            at = box.nextHeader;
        }
    };
    let cases = 0, stopped = 0;
    for (const seed of SEEDS) {
        const rng = prng(seed ^ 0x5EED);
        for (let i = 0; i < 500; i++) {
            const bytes = randomBytes(rng, int(rng, 0, 300));
            const reader = BoxReader.fromReader(BufferRandomReader.from(bytes));
            const report = {};
            const boxes = await reader.scanLevel(0, undefined, report);
            const label = where(seed, i, '掃描', bytes);
            chain(bytes, boxes);
            if (report.stop) { stopped++; assert.ok(Number.isInteger(report.stop.offset) && typeof report.stop.detail === 'string', label); }
            else assert.equal(boxes.at(-1)?.nextHeader ?? 0, bytes.length, `${label}:要掃到結尾`);
            for (const box of boxes) {
                const inner = {};
                const kids = await reader.enter(box, inner);
                chain(bytes, kids, box);
                if (!inner.stop) assert.equal(kids.at(-1)?.nextHeader ?? box.contentOffset, box.nextHeader, `${label}:子層要掃到父容器的結尾`);
            }
            cases++;
        }
    }
    assert.equal(cases, 2000);
    assert.ok(stopped > 500 && stopped < 2000, `提前停止與正常結束都要出現;實際提前停止 ${stopped}`);
});
