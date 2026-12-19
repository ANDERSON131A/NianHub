// context.test.js — 上下文持久化(ContextBoxFile)單測
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離(必須在載入 src 前設定 env)
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import ContextBoxFile, { BOX_TYPE, ROLE } from '../src/core/box/ContextBoxFile.js';
import BoxWriter from '../src/core/box/BoxWriter.js';

const MSGS = [
    { role: 'user', speaker: 'alice', content: '你好呀', timestamp: 1700000000000 },
    { role: 'assistant', speaker: '', content: '嗨嗨 (◕‿◕)', timestamp: 1700000001000 },
    { role: 'system', speaker: 'sys', content: '系統提示', timestamp: 1700000002000 }
];

test('ContextBoxFile:save → load roundtrip(CJK/三種 role/speaker 拆合)', async () => {
    await ContextBoxFile.save('rt1', MSGS, 1700000009999);
    const { meta, msgs, fromLegacy } = await ContextBoxFile.load('rt1');

    assert.equal(fromLegacy, false);
    assert.equal(meta.channelId, 'rt1');
    assert.equal(meta.lastUpdated, 1700000009999);
    assert.equal(msgs.length, 3);
    assert.deepEqual(msgs[0], { role: 'user', speaker: 'alice', content: '你好呀', timestamp: 1700000000000 });
    assert.deepEqual(msgs[1], { role: 'assistant', speaker: '', content: '嗨嗨 (◕‿◕)', timestamp: 1700000001000 });
    assert.deepEqual(msgs[2], { role: 'system', speaker: 'sys', content: '系統提示', timestamp: 1700000002000 });
});

test('ContextBoxFile:位元組層驗證(4CC/size 佈局)', async () => {
    const bytes = fs.readFileSync(ContextBoxFile.filePath('rt1'));
    assert.equal(bytes.readUInt32BE(0), bytes.length);          // 根容器 size = 全檔
    assert.equal(bytes.toString('ascii', 4, 8), BOX_TYPE.ROOT); // CBOX
    assert.equal(bytes.toString('ascii', 12, 16), BOX_TYPE.META);
});

test('ContextBoxFile:decodeTmsg 內容過短回 null(防禦)', () => {
    assert.equal(ContextBoxFile.decodeTmsg(Buffer.alloc(5)), null);
});

test('ContextBoxFile:損壞檔案(截斷)不 crash,優雅降級', async () => {
    await ContextBoxFile.save('broken', MSGS.slice(0, 1));
    const file = ContextBoxFile.filePath('broken');
    fs.truncateSync(file, 10);                                  // 切在根容器 header 中段

    const { meta, msgs } = await ContextBoxFile.load('broken');
    assert.equal(msgs.length, 0);                               // 解析不到 TMSG
    assert.ok(meta === null || typeof meta === 'object');       // 不 throw 即為過
});

test('ContextBoxFile:舊版 JSON 回退(fromLegacy),舊檔不刪不覆寫', async () => {
    const legacyPath = ContextBoxFile.legacyPath('legacy1');
    fs.writeFileSync(legacyPath, JSON.stringify({
        messages: [
            { role: 'user', content: 'dXNlcg==:舊問題', timestamp: 1700000010000 },
            { role: 'assistant', content: '舊回覆', timestamp: 1700000011000 }
        ],
        lastUpdated: 1700000012000
    }));
    const before = fs.readFileSync(legacyPath, 'utf8');

    const { meta, msgs, fromLegacy } = await ContextBoxFile.load('legacy1');
    assert.equal(fromLegacy, true);
    assert.equal(meta.lastUpdated, 1700000012000);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].speaker, 'dXNlcg==');                  // 舊格式:user 內容含說話者前綴,載入時拆出
    assert.equal(msgs[0].content, '舊問題');
    assert.equal(msgs[1].role, 'assistant');
    assert.equal(msgs[1].speaker, '');                          // 舊格式 assistant 無前綴

    assert.equal(fs.readFileSync(legacyPath, 'utf8'), before);  // 舊檔原樣保留
    assert.ok(!fs.existsSync(ContextBoxFile.filePath('legacy1'))); // 未主動寫 .cbox
});

test('ContextBoxFile:兩者皆無 → meta null 空陣列(非 throw)', async () => {
    const { meta, msgs, fromLegacy } = await ContextBoxFile.load('nothing-here');
    assert.equal(meta, null); assert.deepEqual(msgs, []); assert.equal(fromLegacy, false);
});

test('ContextBoxFile:dumpBoxes 印 box 表不 throw', async () => {
    const captured = [];
    const orig = console.log; console.log = (...a) => captured.push(a.join(' '));
    try { await ContextBoxFile.dumpBoxes('rt1'); } finally { console.log = orig; }
    const out = captured.join('\n');
    assert.match(out, /\[CBOX\]/);
    assert.match(out, /\[META\]/);
    assert.match(out, /\[TMSG\]/);
});

test('常數:4CC 一律 4 字元(ISO-BMFF 規範)', () => {
    for (const v of Object.values(BOX_TYPE)) assert.equal(v.length, 4);
    for (const v of Object.values(ROLE)) assert.equal(typeof v, 'number');
});
