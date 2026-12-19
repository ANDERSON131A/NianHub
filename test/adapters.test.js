// adapters.test.js — adapter 層測試(mock-cli 接入契約與頻道歷史)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';

import MockCliCatch from '../src/adapters/mock-cli/MockCliCatch.js';
import EndpointsHub from '../src/core/endpoints/EndpointsHub.js';

// ── mock-cli ────────────────────────────────────────────────
test('mock-cli:使用者目錄與未知名字降級', () => {
    const mc = new MockCliCatch();
    assert.ok(mc.getUser('admin').permissions.includes('ADMINISTRATOR'));
    const unknown = mc.getUser('stranger');
    assert.equal(unknown.id, 'stranger');
    assert.deepEqual(unknown.permissions, []);
});

test('mock-cli:receiveMessage → StandardMessage + 頻道歷史記錄(含 id/replyToId)', async () => {
    const mc = new MockCliCatch({ botId: 'ancraftbot' });
    const received = [];
    mc.on('newMessage', (m) => received.push(m));

    mc.receiveMessage({ id: 'general', name: 'general' }, mc.getUser('user'), '嗨嗨');

    assert.equal(received.length, 1);
    assert.equal(received[0].platform, 'mock-cli');
    assert.equal(received[0].content, '嗨嗨');
    assert.equal(received[0].author.id, 'user');
    assert.equal(received[0].channel.name, 'general');
    // 訊息是純資料:沒有 reply 閉包,也沒有平台刪除能力的掛件(回覆與刪除由平台端點執行)
    assert.equal(received[0].reply, undefined);
    assert.equal(received[0].channel.deleteMessages, undefined);

    // 模擬核心回覆:經平台端點送達 → 印出並寫入頻道歷史
    const hub = new EndpointsHub();
    mc.registerTo(hub);
    hub.deliverDirect('general', [{
        id: 'reply-1', authorId: 'plugin', content: '收到', timestamp: Date.now(),
        replyToId: received[0].id, origin: { platform: 'mock-cli', channelId: 'general' }, authorEndpoint: 'plugin:main'
    }]);
    await hub.drain();

    // HistoryProvider 契約:記錄後可拉回(含 bot 回覆與 id / replyToId / origin / isBot)
    const history = await mc.getHistoryProvider().fetchRecentMessages('general', 10);
    assert.equal(history.length, 2);                            // user + bot 回覆
    assert.equal(history[0].authorId, 'ancraftbot');            // 新→舊,最新是回覆;經平台送出的都是機器人的話
    assert.equal(history[0].isBot, true);
    assert.equal(history[0].replyToId, received[0].id);
    assert.equal(history[0].id, 'reply-1');
    assert.equal(history[1].id, received[0].id);
    assert.equal(history[1].content, '嗨嗨');
    const origin = { platform: 'mock-cli', channelId: 'general' };
    assert.deepEqual([history[0].origin, history[1].origin], [origin, origin]);
    assert.deepEqual([history[0].isBot, history[1].isBot], [true, false], 'bot 回覆標記 isBot');
    // 送達後 lastMsgId 更新為該 entry 的 id(`>>` 回覆語法的對象)
    assert.equal(mc.lastMsgId.get('general'), 'reply-1');
});

test('mock-cli:話題裡的端點回覆以該端點的作者名呈現;直接回覆(不經話題)以 botId 為作者', async () => {
    const mc = new MockCliCatch({ botId: 'ancraftbot' });
    const hub = new EndpointsHub();
    mc.registerTo(hub);
    const printed = [];
    const originalLog = console.log;
    console.log = (...parts) => { printed.push(parts.join(' ')); };
    try {
        hub.dispatch('general', 't1', [{
            id: 'e-1', authorId: 'echo', content: '回應', timestamp: Date.now(),
            origin: { platform: 'mock-cli', channelId: 'general' }, authorEndpoint: 'echo:main'
        }]);
        await hub.drain();
        hub.deliverDirect('general', [{
            id: 'r-1', authorId: 'commands', content: 'Pong', timestamp: Date.now(), replyToId: 'm-1',
            origin: { platform: 'mock-cli', channelId: 'general' }, authorEndpoint: 'commands:reply'
        }]);
        await hub.drain();
    } finally {
        console.log = originalLog;
    }

    // 端點的回覆看得出是誰在回話;指令的直接回覆是機器人自己的話(插件名不成為發言者)
    assert.deepEqual(printed, ['[general] echo: 回應', '[general] ancraftbot: Pong']);
    const history = await mc.getHistoryProvider().fetchRecentMessages('general', 10);
    assert.deepEqual(history.map(h => [h.authorId, h.content, h.isBot]), [['ancraftbot', 'Pong', true], ['echo', '回應', true]], '新→舊;兩者都標記 isBot');
});

test('mock-cli:purge 活動 → 平台端點刪除頻道最近 count 則訊息;removeRecent 邊界安全', async () => {
    const mc = new MockCliCatch({ botId: 'ancraftbot' });
    const hub = new EndpointsHub();
    mc.registerTo(hub);

    for (const text of ['一', '二', '三', '四']) {
        mc.receiveMessage({ id: 'general', name: 'general' }, mc.getUser('user'), text);
    }
    let history = await mc.getHistoryProvider().fetchRecentMessages('general', 10);
    assert.equal(history.length, 4);

    // 插件以活動事件表達「刪除這幾則」:平台端點認領後交給 send 執行真正的刪除
    await mc.endpoint.send({ kind: 'activity', activity: 'purge', meta: { count: 2 }, content: 'purge' }, 'general');
    history = await mc.getHistoryProvider().fetchRecentMessages('general', 10);
    assert.equal(history.length, 2, '最近 2 則已被刪除');
    assert.deepEqual(history.map(h => h.content), ['二', '一'], '新→舊:留下較早的兩則');

    // removeRecent 的邊界:count 大於長度 → 全刪;count 為 0、頻道不存在 → 不動作
    assert.equal(mc.history.removeRecent('general', 99), 2);
    assert.equal(mc.history.removeRecent('general', 0), 0);
    assert.equal(mc.history.removeRecent('no-such-channel', 3), 0);
    history = await mc.getHistoryProvider().fetchRecentMessages('general', 10);
    assert.equal(history.length, 0);
});

test('mock-cli:botId 於訊息中標記 isBot', () => {
    const mc = new MockCliCatch({ botId: 'ancraftbot' });
    const received = [];
    mc.on('newMessage', (m) => received.push(m));
    mc.receiveMessage({ id: 'c', name: 'c' }, mc.getUser('ancraftbot'), '自我訊息');
    assert.equal(received[0].author.isBot, true);               // Gateway 將忽略之
});
