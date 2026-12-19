// core.test.js — 內核基礎單測(Gateway 分流、UserService、Endpoint 基底、StandardMessage 契約)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離(必須在載入 src 前設定 env)
import { before } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import Gateway from '../src/core/Gateway.js';
import UserService from '../src/core/UserService.js';
import Endpoint from '../src/core/endpoints/Endpoint.js';
import { fakeStdMsg, waitFor } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

let gateway;
before(() => {
    gateway = new Gateway({ historyProvider: null, botId: 'testbot' });
});

// ── Gateway 分流 ────────────────────────────────────────────
test('Gateway:TALK 預設分流 → 歸檔進話題;無端點時靜默(內核不依賴插件)', async () => {
    const before = gateway.hub.deliveredCount;
    const forwarded = gateway.forward(fakeStdMsg({ content: '你好呀', channel: 'chT' }));
    await waitFor(() => gateway.talkHandler.demuxer.listTopics('chT').length === 1);
    await forwarded;                                            // forward 收尾 = 閘門、歸檔與統計都寫完
    assert.equal(gateway.hub.deliveredCount, before);           // 無端點 → 無派發(純結構化模式)
    assert.equal(gateway.talkHandler.demuxer.listTopics('chT')[0].msgCount, 1);   // 但已歸檔
});

test('Gateway:bot 訊息忽略(不進任何處理器)', async () => {
    const before = gateway.hub.deliveredCount;
    await gateway.forward(fakeStdMsg({ content: '!ping', isBot: true, channel: 'chBot' }));
    assert.equal(gateway.hub.deliveredCount, before);           // 零派發
    assert.equal(gateway.talkHandler.demuxer.listTopics('chBot').length, 0);      // 也不歸檔
});

test('Gateway:空內容 = 非法 box,略過:不歸檔、不派發、不問閘門、不計統計', async () => {
    // 專用實例:統計寫到自己的檔案,並登記一個窺探閘門以證明空內容連閘門都沒被問到
    const blank = new Gateway({
        historyProvider: null, botId: 'testbot',
        userService: new UserService(path.join(TEST_DATA_DIR, 'userlist-blank.json'))
    });
    let asked = 0;
    blank.gates.register({ id: 'spy', peek: () => { asked++; return false; } });
    const before = blank.hub.deliveredCount;

    await blank.forward(fakeStdMsg({ content: '   \n\t', who: 'blank-user', channel: 'chBlank' }));
    await blank.whenIdle();

    assert.equal(blank.talkHandler.demuxer.listTopics('chBlank').length, 0, '不歸檔');
    assert.equal(blank.hub.deliveredCount, before, '不派發');
    assert.equal(asked, 0, '空內容不是一句話:閘門之前就略過');
    assert.equal(blank.userService.getUserData().users['blank-user'], undefined, '不計統計');
});

// ── UserService ─────────────────────────────────────────────
test('UserService:統計累加與檔案 roundtrip(指定 dataPath,不碰真實資料)', async () => {
    const dataPath = path.join(TEST_DATA_DIR, 'userlist-test.json');
    const us = new UserService(dataPath);
    await us.ready;
    await us.updateUserRecord(fakeStdMsg({ content: 'abc', who: 'u1', roles: ['Tester'] }));
    await us.updateUserRecord(fakeStdMsg({ content: 'de', who: 'u1' }));
    const data = us.getUserData();
    assert.equal(data.users.u1.count, 2);
    assert.equal(data.users.u1.totalLength, 5);
    assert.deepEqual(data.users.u1.roles, []);                  // 第二則無身分組 → 覆寫為空(原版行為)
    const onDisk = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
    assert.equal(onDisk.users.u1.count, 2);
});

test('UserService.ready:建構後立即寫入不與初始載入競態,舊記錄與新記錄並存', async () => {
    const dataPath = path.join(TEST_DATA_DIR, 'userlist-ready-race.json');
    fs.writeFileSync(dataPath, JSON.stringify({
        users: { veteran: { tag: 'veteran', roles: [], count: 7, totalLength: 42, lastSeen: '2026-01-01T00:00:00.000Z' } }
    }), 'utf8');

    // 不等待 settle 直接寫入第一筆:updateUserRecord 應先等 this.ready 載完舊檔再合併
    const us = new UserService(dataPath);
    await us.updateUserRecord(fakeStdMsg({ content: 'first!', who: 'rookie' }));
    await us.ready;

    const mem = us.getUserData();
    assert.equal(mem.users.veteran?.count, 7, '原有使用者紀錄應保留');
    assert.equal(mem.users.rookie?.count, 1, '建構後立即記下的第一筆仍在記憶體');
    const onDisk = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
    assert.equal(onDisk.users.veteran?.count, 7);
    assert.equal(onDisk.users.rookie?.count, 1);
});

test('Gateway.forward 回傳 promise 並捕獲非同步處理器異常;統計併發寫入排隊不漏算', async () => {
    const gw = new Gateway();
    // 替換 talkHandler 模擬非同步失敗:forward 應收斂於統一錯誤邊界,不外溢 rejection
    gw.talkHandler.handleTalk = async () => { throw new Error('模擬分群異常'); };
    const p = gw.forward(fakeStdMsg({ content: '觸發異常訊息', channel: 'err-ch' }));
    assert.ok(p && typeof p.then === 'function', 'Gateway.forward 應回傳 promise');
    await assert.doesNotReject(() => p, 'forward 內部應收斂處理器異常');

    // 併發呼叫 UserService.updateUserRecord:寫入排隊依序落盤,最終總數與長度精確
    const dataPath = path.join(TEST_DATA_DIR, 'userlist-concurrent.json');
    const us = new UserService(dataPath);
    await Promise.all(
        Array.from({ length: 8 }, (_, i) => us.updateUserRecord(fakeStdMsg({ content: `m${i}`, who: 'burst' })))
    );
    const onDisk = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
    assert.equal(onDisk.users.burst.count, 8, '8 筆併發更新全數落盤');
    assert.equal(onDisk.users.burst.totalLength, 16);
});

// ── Endpoint 基底(對等端點契約)────────────────────────────
test('Endpoint 基底:未覆寫 deliver 即 throw;缺少 id 即拒絕', async () => {
    const ep = new Endpoint('base', 'test');
    await assert.rejects(() => ep.deliver('ch', 't', []), /必須覆寫 deliver/);
    assert.throws(() => new Endpoint('', 'x'), /字串 id/);
    assert.throws(() => new Endpoint(null), /字串 id/);
});

// ── StandardMessage 契約 ────────────────────────────────────
test('StandardMessage:權限/角色預設值與 hasPermission;訊息是純資料', () => {
    const m = fakeStdMsg({ content: 'x', permissions: ['ADMINISTRATOR'] });
    assert.equal(m.hasPermission('ADMINISTRATOR'), true);
    assert.equal(m.hasPermission('MANAGE_GUILD'), false);
    assert.deepEqual(m.author.roles, []);
    assert.deepEqual(Object.keys(m.channel).sort(), ['id', 'name'], '頻道只有 id 與 name 兩個鍵');
    assert.equal(m.reply, undefined, '訊息上沒有 reply 閉包(回覆由平台端點送達)');
});
