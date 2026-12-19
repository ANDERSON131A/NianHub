// container-damage.test.js — 容器檔的損壞處理(7.3)
// 原則:讀得到的照常載入、讀不到的逐項記下(不靜默截斷)、原檔先改名保留再寫新的;完好的檔案行為不變。
// 損壞的形狀:截斷、壞表頭、短 META、中途壞 box、空的、讀不到
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離(必須在載入 src 前設定 env)
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import ContextBoxFile, { BOX_TYPE } from '../src/core/box/ContextBoxFile.js';
import BoxReader from '../src/core/box/BoxReader.js';
import BoxWriter from '../src/core/box/BoxWriter.js';
import { BufferRandomReader } from '../src/core/box/RandomReader.js';
import { FileTopicStore } from '../src/core/context/TopicStore.js';
import { TopicDemuxer } from '../src/core/context/TopicDemuxer.js';
import { FakeHistoryProvider, logSink } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

const TS = 1700000000000;
const CH = 'plaza';
// 隱私哨兵:放在第二個話題的一則訊息裡 —— 日誌說明損壞時只能有型別、位址與計數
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

const tmpDir = () => fs.mkdtempSync(path.join(TEST_DATA_DIR, 'dmg-'));
const fileOf = dir => ContextBoxFile.filePath(CH, dir);
const write = (dir, bytes) => fs.writeFileSync(fileOf(dir), bytes);
const keptOf = (dir, kind = 'damaged') => fs.readdirSync(dir).filter(f => f.startsWith(`${CH}.cbox.${kind}-`));

// 以 BoxReader 取出根容器底下各 box 的位置(截短與改壞都以此定位)
async function layout(bytes) {
    const reader = BoxReader.fromReader(BufferRandomReader.from(bytes));
    const [root] = await reader.scanLevel();
    return { root, children: await reader.enter(root) };
}
const wrap = (type, body) => {
    const box = Buffer.alloc(8 + body.length);
    box.writeUInt32BE(box.length, 0);
    box.write(type, 4, 'ascii');
    body.copy(box, 8);
    return box;
};
// 把某個 box 換掉(長度可以不同),根容器的長度跟著修正
function replaceBox(bytes, box, replacement) {
    const out = Buffer.concat([bytes.subarray(0, box.offset), replacement, bytes.subarray(box.nextHeader)]);
    out.writeUInt32BE(out.length, 0);
    return out;
}
// 換掉某個話題容器裡的一個子 box(換上去的比較短):在話題容器的最後補一個填充 box,
// 話題容器自己的長度不變,其後的 box 位置也就不動
function replaceKid(bytes, topic, kids, index, replacement) {
    const body = Buffer.concat([
        bytes.subarray(topic.offset + 8, kids[index].offset), replacement,
        bytes.subarray(kids[index].nextHeader, topic.nextHeader)
    ]);
    const pad = topic.boxSize - 8 - body.length;
    assert.ok(pad >= 8, `填充的空間不夠(${pad} 個位元組)`);
    return replaceBox(bytes, topic, wrap(BOX_TYPE.TOPC, Buffer.concat([body, wrap('PADD', Buffer.alloc(pad - 8))])));
}

// 一份完好的 v2 檔,與它的十三種損壞形狀
async function fixtures() {
    const dir = tmpDir();
    await ContextBoxFile.saveTopics(CH, TOPICS, TS, { dataDir: dir });
    // 這些形狀要測的是「結構本身」讀不讀得到:以還沒有檔尾總和檢查的舊式檔案為底,總和檢查才不會代勞
    // (帶總和檢查的檔案壞掉時見 checksum.test.js)。fx.dir 裡的檔案仍是新式,給「完好的檔案」的測試用
    const full = fs.readFileSync(fileOf(dir));
    const check = (await BoxReader.fromReader(BufferRandomReader.from(full)).scanLevel()).find(b => b.boxType === BOX_TYPE.CHECKSUM);
    const bytes = full.subarray(0, check.offset);
    const { children } = await layout(bytes);
    assert.deepEqual(children.map(b => b.boxType), ['META', 'TOPC', 'TOPC', 'TOPC']);
    const [meta, , t2, t3] = children;
    const t2kids = await BoxReader.fromReader(BufferRandomReader.from(bytes)).enter(t2);

    // 截斷(1):檔案在最後一個話題的表頭中段被切掉 —— 根容器宣告的長度超出檔案
    const truncated = Buffer.from(bytes.subarray(0, t3.offset + 12));
    // 截斷(2):檔尾多出位元組、根容器的長度偏短 —— 子 box 的結尾落在父容器之外
    const overshoot = Buffer.concat([bytes, Buffer.alloc(64)]);
    overshoot.writeUInt32BE(t3.offset + 20, 0);
    // 壞表頭(1):第二個話題的 4CC 不是可列印 ASCII
    const badType = Buffer.from(bytes);
    Buffer.from([0xff, 0xff, 0xff, 0xff]).copy(badType, t2.offset + 4);
    // 壞表頭(2):第二個話題的長度小於表頭
    const badSize = Buffer.from(bytes);
    badSize.writeUInt32BE(3, t2.offset);
    // 短 META:v2 的標記在,內容只有 2 個位元組(v2 至少 11)
    const shortMeta = replaceBox(bytes, meta, wrap(BOX_TYPE.META, Buffer.from([2, 0])));
    // META 是 v1 的佈局,檔案裡卻有話題容器
    const v1Meta = replaceBox(bytes, meta, wrap(BOX_TYPE.META, Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 0, 1, 0, 3]), Buffer.from('abc')])));
    // 中途壞 box(1):第二個話題有一則訊息讀不出來 —— 換成同長度、裡面沒有 TMDH 的內容(其餘 box 的位置不變)
    const badEntry = replaceBox(bytes, t2kids[1], wrap(BOX_TYPE.MSG, wrap('JUNK', Buffer.alloc(t2kids[1].boxSize - 16))));
    // 中途壞 box(2):第二個話題沒有 TINF
    const noTinf = replaceBox(bytes, t2, wrap(BOX_TYPE.TOPC, bytes.subarray(t2kids[0].nextHeader, t2.nextHeader)));
    // TINF 讀不出來(1):內容過短(TINF 至少 23 個位元組)
    const shortTinf = replaceKid(bytes, t2, t2kids, 0, wrap(BOX_TYPE.TINF, Buffer.from([1, 2, 3, 4, 5])));
    // TINF 讀不出來(2):宣告的字串長度超出內容(長度不變,直接換掉)
    const longTinfBody = Buffer.alloc(t2kids[0].boxSize - 8);
    longTinfBody.writeUInt16BE(0xffff, 17);
    const longTinf = replaceBox(bytes, t2kids[0], wrap(BOX_TYPE.TINF, longTinfBody));
    // 中途壞 box(3):第二個話題的第二則訊息,表頭壞了 —— 這個話題只讀得到前面的訊息,其餘的話題不受影響
    const badMsgHeader = Buffer.from(bytes);
    Buffer.from([0xff, 0xff, 0xff, 0xff]).copy(badMsgHeader, t2kids[2].offset + 4);
    // 中途壞 box(4):第二個話題的第二則訊息內容過短(沒有可解讀的 TMDH)—— 這一則放下,其餘照常
    const shortTmsg = replaceKid(bytes, t2, t2kids, 2, wrap(BOX_TYPE.MSG, Buffer.from([1, 2, 3])));
    // 空檔
    const empty = Buffer.alloc(0);
    return {
        dir, bytes,
        list: { truncated, overshoot, badType, badSize, shortMeta, v1Meta, badEntry, noTinf, shortTinf, longTinf, badMsgHeader, shortTmsg, empty }
    };
}

// [名稱, 說明要符合的樣式, 載入的話題數, 略過的話題數, 放下的訊息數]
const CASES = [
    ['truncated', /頂層掃描在第 0 個位元組提前停止/, 0, 0, 0],
    ['overshoot', /根容器的內容在第 \d+ 個位元組提前停止/, 2, 0, 0],
    ['badType', /根容器的內容在第 \d+ 個位元組提前停止/, 1, 0, 0],
    ['badSize', /根容器的內容在第 \d+ 個位元組提前停止/, 1, 0, 0],
    ['shortMeta', /META 過短\(2 個位元組/, 3, 0, 0],
    ['v1Meta', /不是 v2/, 1, 0, 0],
    ['badEntry', /第 2 個話題容器有 1 則訊息解不開/, 3, 0, 1],
    ['noTinf', /沒有 TINF/, 2, 1, 0],
    ['shortTinf', /第 2 個話題容器的 TINF 讀不出來/, 2, 1, 0],
    ['longTinf', /第 2 個話題容器的 TINF 讀不出來/, 2, 1, 0],
    ['badMsgHeader', /第 2 個話題容器的內容在第 \d+ 個位元組提前停止/, 3, 0, 0],
    ['shortTmsg', /第 2 個話題容器有 1 則訊息解不開/, 3, 0, 1],
    ['empty', /空的/, 0, 0, 0]
];

test('BoxReader.scanLevel:提前停止時回報位置與原因;掃到結尾是正常結束,不回報', async () => {
    const leaf = name => { const b = Buffer.alloc(8); b.writeUInt32BE(8, 0); b.write(name, 4, 'ascii'); return b; };
    const scan = async bytes => {
        const report = {};
        const boxes = await BoxReader.fromReader(BufferRandomReader.from(bytes)).scanLevel(0, undefined, report);
        return { report, boxes };
    };

    // 壞表頭(4CC 不合法):停在該處,原因 header
    const { report: r1, boxes: b1 } = await scan(Buffer.concat([leaf('GOOD'), Buffer.from([0xff, 0, 0, 0]), Buffer.from('垃圾')]));
    assert.deepEqual(b1.map(b => b.boxType), ['GOOD']);
    assert.equal(r1.stop.reason, 'header');
    assert.equal(r1.stop.offset, 8);
    assert.ok(/4CC/.test(r1.stop.detail), `說明要帶表頭解析器的原因:${r1.stop.detail}`);

    // 完好:兩個 box 之後剛好到結尾
    const { report: r2, boxes: b2 } = await scan(Buffer.concat([leaf('AAAA'), leaf('BBBB')]));
    assert.deepEqual(b2.map(b => b.boxType), ['AAAA', 'BBBB']);
    assert.equal(r2.stop, undefined);

    // 檔尾多出補零的位元組:讀不出表頭,同樣回報
    const { report: r3 } = await scan(Buffer.concat([leaf('AAAA'), Buffer.alloc(16)]));
    assert.equal(r3.stop.reason, 'header');
    assert.equal(r3.stop.offset, 8);

    // 超出父容器:父容器宣告的長度比實際內容短,子 box 的結尾落在界線之外
    const dad = BoxWriter.encode(BoxWriter.container('PARE', [BoxWriter.leaf('KID1', Buffer.from('x')), BoxWriter.leaf('KID2', Buffer.from('y'))]));
    dad.writeUInt32BE(22, 0);                                     // 實際 26
    const reader = BoxReader.fromReader(BufferRandomReader.from(dad));
    const [root] = await reader.scanLevel();
    const r4 = {};
    const kids = await reader.enter(root, r4);
    assert.deepEqual(kids.map(b => b.boxType), ['KID1']);
    assert.equal(r4.stop.reason, 'boundary');
    assert.equal(r4.stop.offset, 17);

    // 不帶回報物件的舊呼叫方式:結果相同
    const plain = await BoxReader.fromReader(BufferRandomReader.from(dad)).enter(root);
    assert.deepEqual(plain.map(b => b.boxType), ['KID1']);
});

test('loadTopics:每一種損壞形狀都不拋錯 —— 讀得到的照常載入,讀不到的逐項記下', async () => {
    const fx = await fixtures();
    for (const [name, expect, topics, skipped, dropped] of CASES) {
        const dir = tmpDir();
        write(dir, fx.list[name]);
        const rec = await ContextBoxFile.loadTopics(CH, { dataDir: dir });
        const issues = rec.damage?.issues ?? [];
        assert.equal(rec.topics.length, topics, `${name}:載入的話題數`);
        assert.ok(rec.damage, `${name}:要有 damage`);
        assert.ok(issues.some(x => expect.test(x)), `${name}:說明要提到原因;實際:${issues.join(' | ')}`);
        assert.equal(rec.damage.topicsSkipped, skipped, `${name}:略過的話題數`);
        assert.equal(rec.damage.entriesDropped, dropped, `${name}:放下的訊息數`);
        assert.ok(!issues.join(' ').includes(SENTINEL), `${name}:說明只能有型別、位址與計數`);
    }
    // 讀得到的內容是對的:壞表頭(1) 之後的話題救不回來,之前的完好
    const dir = tmpDir();
    write(dir, fx.list.badType);
    const rec = await ContextBoxFile.loadTopics(CH, { dataDir: dir });
    assert.deepEqual(rec.topics.map(t => t.topicId), ['t1']);
    assert.equal(rec.topics[0].msgs.length, 2);
});

test('loadTopics:完好的檔案沒有 damage', async () => {
    const fx = await fixtures();
    const rec = await ContextBoxFile.loadTopics(CH, { dataDir: fx.dir });
    assert.equal(rec.damage, null);
    assert.deepEqual(rec.topics.map(t => t.topicId), ['t1', 't2', 't3']);
    assert.equal(rec.topics.reduce((n, t) => n + t.msgs.length, 0), 6);
});

// 走一遍實際的路徑:載入(發現損壞)→ 一則即時訊息 → 落盤。回傳日誌與目錄內容。
// 日誌經日誌器:注入一個逐字收下的日誌器(儲存層與分群器共用同一個),等級是預設的 info
async function runFlow(dir) {
    const sink = logSink({ level: 'info' });
    const store = new FileTopicStore({ dataDir: dir, logger: sink.logger });
    const demuxer = new TopicDemuxer({ store, logger: sink.logger, historyProvider: new FakeHistoryProvider({ [CH]: [
        { id: 'h1', authorId: 'gia', content: '歷史裡的一則', timestamp: TS + 8000 }
    ] }) });
    await demuxer.route(CH, { id: 'live-1', authorId: 'zoe', content: '今晚想吃水餃', timestamp: TS + 9000 });
    await demuxer.flushAll();
    return { lines: sink.lines, files: fs.readdirSync(dir) };
}

test('有損壞時:下一次落盤前原檔改名保留、位元組完全相同,新的容器檔是完好的,日誌說明原因', async () => {
    const fx = await fixtures();
    for (const [name] of CASES) {
        const dir = tmpDir();
        write(dir, fx.list[name]);
        const { lines, files } = await runFlow(dir);

        const kept = keptOf(dir);
        assert.equal(kept.length, 1, `${name}:要有一份保留下來的原檔;目錄裡是 ${files.join(', ')}`);
        assert.match(kept[0], new RegExp(`^${CH}\\.cbox\\.damaged-\\d{8}-\\d{6}$`), `${name}:保留檔的名稱要帶時間戳`);
        assert.deepEqual(fs.readFileSync(path.join(dir, kept[0])), fx.list[name], `${name}:原檔要完整保留`);

        assert.ok(files.includes(`${CH}.cbox`), `${name}:新的容器檔寫出了`);
        const rec = await ContextBoxFile.loadTopics(CH, { dataDir: dir });
        assert.equal(rec.damage, null, `${name}:新檔是完好的`);
        assert.ok(rec.topics.length >= 1, `${name}:新檔有內容`);
        assert.ok(rec.topics.flatMap(t => t.msgs).some(m => m.content === '今晚想吃水餃'), `${name}:即時訊息有進檔`);

        const said = lines.filter(l => l.includes('容器檔有損壞'));
        assert.equal(said.length, 1, `${name}:一行通報;實際:${lines.join(' / ')}`);
        // 預設等級下,一個損壞的檔案只有這一行通報:哪個 box 過短之類的細節是 debug(壞掉的檔案可能有很多個 box)
        assert.ok(lines.every(l => l === said[0] || l.includes('冷啟動')), `${name}:預設等級只有一行通報;實際:${lines.join(' / ')}`);
        assert.ok(said[0].includes('原檔會在下一次落盤前改名保留'), `${name}:要說明原檔的去處;實際:${said[0]}`);
        assert.ok(!lines.join('\n').includes(SENTINEL), `${name}:日誌不含訊息內容`);
    }
});

test('box 的細節是 debug:哪個 box 讀不出來(過短、宣告的長度超出內容)只在 debug 等級寫出', async () => {
    const fx = await fixtures();
    const detail = {
        shortTinf: /TINF 內容過短,略過/,
        longTinf: /TINF 宣告的長度超出內容,略過/,
        shortTmsg: /TMSG 內容過短,略過/
    };
    for (const [name, expect] of Object.entries(detail)) {
        const dir = tmpDir();
        write(dir, fx.list[name]);
        const sink = logSink();                 // debug 全收
        const demuxer = new TopicDemuxer({ store: new FileTopicStore({ dataDir: dir, logger: sink.logger }), logger: sink.logger });
        await demuxer.ensureChannel(CH);
        const said = sink.lines.filter(l => expect.test(l));
        assert.equal(said.length, 1, `${name}:debug 等級記下細節;實際:${sink.lines.join(' / ')}`);
        assert.ok(said[0].includes('[DEBUG]'), `${name}:細節是 debug,不是通報;實際:${said[0]}`);
    }
});

test('完好的檔案:沒有通報、沒有保留檔', async () => {
    const fx = await fixtures();
    const { lines, files } = await runFlow(fx.dir);
    assert.deepEqual(files, [`${CH}.cbox`]);
    assert.ok(!lines.some(l => l.includes('容器檔有損壞')), `不該有通報;實際:${lines.join(' / ')}`);
    const rec = await ContextBoxFile.loadTopics(CH, { dataDir: fx.dir });
    assert.equal(rec.damage, null);
    assert.deepEqual(rec.topics.map(t => t.topicId), ['t1', 't2', 't3', 't4'], '原來的三個話題,加上即時訊息開的一個');
});

test('讀不到的檔案(載入時拋錯):原檔同樣先保留,再寫新的', async () => {
    const fx = await fixtures();
    const dir = tmpDir();
    write(dir, fx.list.badType);
    const realLoad = ContextBoxFile.loadTopics;
    ContextBoxFile.loadTopics = async () => { throw Object.assign(new Error('模擬的讀取失敗'), { code: 'EIO' }); };
    let lines;
    try {
        ({ lines } = await runFlow(dir));
    } finally {
        ContextBoxFile.loadTopics = realLoad;
    }
    assert.equal(keptOf(dir, 'unreadable').length, 1, `要有一份保留檔;目錄裡是 ${fs.readdirSync(dir).join(', ')}`);
    assert.deepEqual(fs.readFileSync(path.join(dir, keptOf(dir, 'unreadable')[0])), fx.list.badType);
    assert.ok(lines.some(l => l.includes('容器檔有損壞') && l.includes('EIO')), `要通報讀取失敗;實際:${lines.join(' / ')}`);
    assert.equal((await ContextBoxFile.loadTopics(CH, { dataDir: dir })).damage, null);
});

test('保留用的改名失敗 = 這一次落盤失敗,原檔不被覆寫;之後寫成功時一樣先保留', async () => {
    const fx = await fixtures();
    const dir = tmpDir();
    write(dir, fx.list.badSize);
    const store = new FileTopicStore({ dataDir: dir });
    const rec = await store.load(CH);
    assert.ok(rec.damage);

    const realRename = fs.promises.rename;
    fs.promises.rename = async () => { throw Object.assign(new Error('模擬:檔案被別的行程鎖住'), { code: 'EBUSY' }); };
    try {
        await assert.rejects(() => store.save(CH, rec.topics, TS), /EBUSY|鎖住/);
    } finally {
        fs.promises.rename = realRename;
    }
    assert.deepEqual(fs.readFileSync(fileOf(dir)), fx.list.badSize, '原檔一個位元組都沒動');
    assert.deepEqual(fs.readdirSync(dir), [`${CH}.cbox`]);

    await store.save(CH, rec.topics, TS);                       // 鎖解開了:這一次先保留、再寫新的
    assert.equal(keptOf(dir).length, 1);
    assert.deepEqual(fs.readFileSync(path.join(dir, keptOf(dir)[0])), fx.list.badSize);
    assert.equal((await ContextBoxFile.loadTopics(CH, { dataDir: dir })).damage, null);
});

test('讀不到不等於不存在:連「檔案在不在」都查不了的時候,一樣走「先保留、再寫新的」', async () => {
    const fx = await fixtures();
    const dir = tmpDir();
    write(dir, fx.list.badType);
    const store = new FileTopicStore({ dataDir: dir });
    const realAccess = fs.promises.access;
    fs.promises.access = (target, ...rest) => String(target).endsWith('.cbox')
        ? Promise.reject(Object.assign(new Error('模擬:權限不足'), { code: 'EACCES' }))
        : realAccess(target, ...rest);
    let rec;
    try {
        rec = await store.load(CH);
    } finally {
        fs.promises.access = realAccess;
    }
    assert.equal(rec.damage?.kind, 'unreadable', `不能當成空頻道;實際:${JSON.stringify(rec.damage)}`);
    assert.deepEqual(rec.topics, []);

    await store.save(CH, rec.topics, TS);                       // 權限恢復後寫入:先保留
    assert.equal(keptOf(dir, 'unreadable').length, 1);
    assert.deepEqual(fs.readFileSync(path.join(dir, keptOf(dir, 'unreadable')[0])), fx.list.badType);
});

test('同一秒內又要保留一次:名稱遞增,先前的保留檔不被覆蓋', async () => {
    const fx = await fixtures();
    const dir = tmpDir();
    const store = new FileTopicStore({ dataDir: dir });
    const realNow = Date.now;
    Date.now = () => Date.parse('2026-12-13T10:00:00.000Z');
    try {
        write(dir, fx.list.badType);
        await store.save(CH, (await store.load(CH)).topics, TS);
        write(dir, fx.list.badSize);
        await store.save(CH, (await store.load(CH)).topics, TS);
    } finally {
        Date.now = realNow;
    }
    const kept = keptOf(dir).sort();
    assert.equal(kept.length, 2);
    assert.match(kept[1], /\.damaged-\d{8}-\d{6}\.\d+$/, `第二份的名稱要遞增;實際:${kept.join(', ')}`);
    assert.deepEqual(fs.readFileSync(path.join(dir, kept[0])), fx.list.badType, '先前的保留檔原樣在');
    assert.deepEqual(fs.readFileSync(path.join(dir, kept[1])), fx.list.badSize);
});
