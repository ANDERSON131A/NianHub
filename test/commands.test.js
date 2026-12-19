// commands.test.js — 第一方指令插件(plugins.d/commands.mjs):閘門認領、指令查找、權限、管理指令與 purge 活動
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createKernel } from '../src/core/Kernel.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import PlatformEndpoint from '../src/core/endpoints/PlatformEndpoint.js';
import { fakeStdMsg, FakeHistoryProvider } from './_helpers.js';
import { checkPinyinInitials } from '../plugins.d/commands.mjs';

const T0 = 1_700_000_000_000;
// firstPartyDir 必須是絕對路徑:測試可能從不同的工作目錄執行
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIRST_PARTY_DIR = path.join(ROOT, 'plugins.d');

// 每顆內核:記憶體 store、第一方目錄指向 repo 的 plugins.d、使用者插件目錄指向
// 全新的空暫存目錄(避免載到使用者本機 plugins/ 裡的插件)、測試掛鉤開啟。
// 插件的日誌經內核的日誌器(ctx.log):全收進陣列、不寫到主控台,要斷言日誌就從陣列裡找
// 前綴相關的環境變數顯式歸零,確保前綴測試不受外部環境污染
function makeKernel({ overrides = {}, historyProvider = null } = {}) {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-cmdplug-'));
    const logs = [];
    const kernel = createKernel({
        store: new MemoryTopicStore(),
        firstPartyDir: FIRST_PARTY_DIR,
        pluginsDir: userDir,
        logLevel: 'debug',
        logStream: { write: line => logs.push(String(line)) },
        config: {
            ...process.env,
            UP70_COMMANDS_TEST_HOOKS: '1',
            UP70_COMMAND_PREFIX: undefined,
            UP70_ADMIN_PREFIX: undefined,
            ...overrides
        },
        ...(historyProvider ? { historyProvider } : {})
    });
    return { kernel, userDir, logs };
}

async function withKernel(run, options = {}) {
    const { kernel, userDir, logs } = makeKernel(options);
    try {
        await kernel.start();
        await run(kernel, logs);
    } finally {
        await kernel.stop();
        fs.rmSync(userDir, { recursive: true, force: true });
    }
}

// 平台端點:記錄所有送達的 entry(直接回覆與認領的活動都經過這裡)
function mountPlatform(kernel) {
    const sent = [];
    kernel.hub.register(new PlatformEndpoint('test', async entry => { sent.push(entry); }));
    return sent;
}

// 送一則訊息走完整管線(閘門 → 歸檔/認領),並排空端點序列鏈讓回覆送達
async function say(kernel, opts) {
    const message = fakeStdMsg(opts);
    await kernel.gateway.forward(message);
    await kernel.hub.drain();
    return message;
}

// 話題裡的全部內容(依頻道)
function archivedContents(kernel, channelId) {
    return kernel.demuxer.listTopics(channelId)
        .flatMap(t => kernel.demuxer.getTopicContext(channelId, t.topicId, 50).map(e => e.content));
}

// ── 1. 載入與閘門認領 ─────────────────────────────────────────
test('載入:commands: 閘門已登記;!ping 直接回覆帶引用,且不歸檔', async () => {
    await withKernel(async kernel => {
        const gate = kernel.gates.list().find(g => g.id.startsWith('commands:'));
        assert.ok(gate, 'commands: 閘門已登記');
        assert.equal(gate.hasHandle, true, '閘門帶有 handle');

        const sent = mountPlatform(kernel);
        const message = await say(kernel, { content: '!ping', channel: 'c1', who: 'alice' });

        assert.deepEqual(sent.map(e => e.content), ['🏓 Pong!'], '平台端點收到 Pong');
        assert.equal(sent[0].replyToId, message.id, '回覆引用觸發訊息的 id');
        assert.deepEqual(kernel.demuxer.listTopics('c1'), [], '被閘門認領的訊息不歸檔');
    });
});

// ── 2. 精確、別名與模糊 ───────────────────────────────────────
test('精確與別名:hello/hi/你好、kiss/kissme/親親;模糊 !hel 命中 hello 並記錄使用者輸入', async () => {
    await withKernel(async (kernel, logs) => {
        const sent = mountPlatform(kernel);

        for (const input of ['!hello', '!hi', '!你好']) {
            await say(kernel, { content: input, channel: 'c2', who: 'alice' });
        }
        for (const input of ['!kiss', '!kissme', '!親親']) {
            await say(kernel, { content: input, channel: 'c2', who: 'alice' });
        }

        assert.deepEqual(
            sent.map(e => e.content),
            ['👋 你好!', '👋 你好!', '👋 你好!', '💋', '💋', '💋'],
            '精確名稱與別名都命中同一個指令'
        );

        // 模糊比對:剝前綴後的第一個 token 是輸入本身,成功日誌記輸入而非指令名。
        // 記的是使用者打的字,所以走插件的日誌出口、只在 debug 等級寫出(預設不印)
        const message = await say(kernel, { content: '!hel', channel: 'c2', who: 'alice' });
        assert.equal(sent.at(-1).content, '👋 你好!', '模糊比對命中 hello');
        const said = logs.filter(line => /\[commands\] \[執行成功\] hel\n?$/.test(line));
        assert.equal(said.length, 1, `成功日誌記錄使用者輸入 hel;實際:${logs.join(' / ')}`);
        assert.match(said[0], /\[DEBUG\] \[kernel\]/, '是 debug 等級');
        assert.ok(!said[0].includes(message.author.tag), '日誌不帶作者');
    });
});

// ── 3. 拼音聲母比對 ──────────────────────────────────────────
test('拼音聲母:帶調字母折成聲母後做前綴比對;不符的聲母不誤命中', () => {
    // 'wēn' 折聲母成 'wen',以 'w' 開頭
    assert.equal(checkPinyinInitials('wēn', 'w'), true, '帶調字母折成聲母');
    assert.equal(checkPinyinInitials('ping', 'x'), false, '不同聲母不命中');
    // 原版邊界:只有帶調的拉丁母音參與折疊,其餘字元(含中文)原樣保留,
    // 等效於普通的前綴比對
    assert.equal(checkPinyinInitials('你好', '你'), true, '非帶調字元原樣保留,前綴比對照樣成立');
    assert.equal(checkPinyinInitials('你好', 'nh'), false, '中文不折成拼音聲母(原版行為)');
    // 模糊比對是「子字串或拼音聲母」:對純 ASCII 的指令名,聲母摺疊結果與原名相同,
    // 拼音路徑不會產生 includes 路徑以外的命中 —— 現行指令表(ping / hello / kiss /
    // tracert)全為 ASCII,因此不存在「只靠拼音才命中」的端到端輸入;
    // 端到端的查找行為已由測試 2(子字串)與測試 4(全未中)覆蓋
});

// ── 4. 未命中 ────────────────────────────────────────────────
test('未命中:!helo 精確與模糊都沒中 → 系統錯誤', async () => {
    await withKernel(async kernel => {
        const sent = mountPlatform(kernel);
        await say(kernel, { content: '!helo', channel: 'c4', who: 'alice' });
        assert.deepEqual(sent.map(e => e.content), ['❌ 系統錯誤'], '原版行為:查無指令回系統錯誤');
        assert.deepEqual(kernel.demuxer.listTopics('c4'), [], '指令訊息由閘門認領,不歸檔');
    });
});

// ── 5. 權限 ──────────────────────────────────────────────────
test('權限:tracert 需要 ADMINISTRATOR,不足拒絕、足夠放行', async () => {
    await withKernel(async kernel => {
        const sent = mountPlatform(kernel);

        await say(kernel, { content: '!tracert 1.1.1.1', channel: 'c5', who: 'alice' });
        assert.deepEqual(sent.map(e => e.content), ['❌ 權限不足'], '無權限者被拒');

        await say(kernel, { content: '!tracert 1.1.1.1', channel: 'c5', who: 'bob', permissions: ['ADMINISTRATOR'] });
        assert.deepEqual(sent.map(e => e.content), ['❌ 權限不足', '🔍 路由追蹤功能未實作'], '有權限者放行');
    });
});

// ── 6. 管理指令:purge ────────────────────────────────────────
test(';sudo purge:平台端點收到 purge 活動與回覆;數量收斂;無權限不發活動不計冷卻', async () => {
    await withKernel(async kernel => {
        const sent = mountPlatform(kernel);
        const hooks = globalThis.__up70CommandsPlugin;
        assert.ok(hooks, '測試掛鉤已掛載');

        // (a) 活動事件 + (b) 回覆
        const message = await say(kernel, { content: ';sudo purge 5', channel: 'c6', who: 'admin-1', permissions: ['ADMINISTRATOR'] });
        assert.equal(sent.length, 2, '一則活動、一則回覆');
        const [activity, reply] = sent;
        assert.deepEqual(
            [activity.kind, activity.activity, activity.meta.count, activity.target],
            ['activity', 'purge', 5, message.id],
            '活動事件帶 purge、meta.count 與觸發訊息 id 作為 target'
        );
        assert.deepEqual(activity.origin, { platform: 'test', channelId: 'c6' }, 'origin 指向該平台與頻道');
        assert.equal(reply.content, '🗑️ 已清除 5 條訊息', '回覆清除結果');
        // 指令訊息本身被認領不歸檔;話題裡只有活動事件(內容為「動詞 對象」)
        assert.deepEqual(archivedContents(kernel, 'c6'), [`purge ${message.id}`], '話題只留下活動事件');

        // 數量收斂:999 → 100;abc → 10(各自不同作者,避開冷卻)
        await say(kernel, { content: ';sudo purge 999', channel: 'c6', who: 'admin-2', permissions: ['ADMINISTRATOR'] });
        await say(kernel, { content: ';sudo purge abc', channel: 'c6', who: 'admin-3', permissions: ['ADMINISTRATOR'] });
        const counts = sent.filter(e => e.kind === 'activity').map(e => e.meta.count);
        assert.deepEqual(counts, [5, 100, 10], '數量依原版規則收斂');

        // 無權限:拒絕、沒有活動事件、冷卻表不留紀錄
        const before = hooks.cooldowns.size;
        await say(kernel, { content: ';sudo purge 5', channel: 'c6', who: 'mallory' });
        assert.deepEqual(sent.map(e => e.content).at(-1), '❌ 需要管理員權限', '無權限被拒');
        assert.equal(sent.filter(e => e.kind === 'activity').length, 3, '只有三次合法 purge 各發一則活動,無權限的嘗試沒有活動事件');
        assert.equal(sent.length, 7, '總數:三組(活動 + 回覆)再加一則拒絕回覆');
        assert.equal(hooks.cooldowns.size, before, '無權限的嘗試不計冷卻');
    });
});

// ── 7. 管理指令:exec 與無效子命令 ────────────────────────────
test(';sudo exec 帶上完整參數;無效的子命令、無效的管理指令名皆回無效回覆(後者不佔冷卻、不列稽核)', async () => {
    await withKernel(async kernel => {
        const sent = mountPlatform(kernel);
        const hooks = globalThis.__up70CommandsPlugin;

        await say(kernel, { content: ';sudo exec echo hi', channel: 'c7', who: 'admin-1', permissions: ['ADMINISTRATOR'] });
        assert.deepEqual(sent.map(e => e.content), ['✅ 已執行系統指令: echo hi'], 'exec 的參數以空格接回');

        await say(kernel, { content: ';sudo blah', channel: 'c7', who: 'admin-2', permissions: ['ADMINISTRATOR'] });
        assert.deepEqual(sent.map(e => e.content).at(-1), '🛑 無效的子指令', '未知子命令回無效回覆');

        // 管理指令名本身不是 sudo(目前唯一的管理指令):同樣回無效,但不進入冷卻與稽核 ——
        // 回覆文字與「無效的子命令」相同,差別只在副作用,所以以副作用驗證
        const audited = hooks.auditLog.length;
        await say(kernel, { content: ';reboot', channel: 'c7', who: 'admin-3', permissions: ['ADMINISTRATOR'] });
        assert.deepEqual(sent.map(e => e.content).at(-1), '🛑 無效的子指令', '未知的管理指令名回無效回覆');
        assert.equal(hooks.auditLog.length, audited, '不列入稽核');
        assert.equal(hooks.cooldowns.has('admin-3'), false, '不佔冷卻');
        await say(kernel, { content: ';sudo exec ok', channel: 'c7', who: 'admin-3', permissions: ['ADMINISTRATOR'] });
        assert.deepEqual(sent.map(e => e.content).at(-1), '✅ 已執行系統指令: ok', '前一下不佔冷卻:同一作者隨即執行合法指令照常放行');
    });
});

// ── 8. 冷卻 ──────────────────────────────────────────────────
test('冷卻:同作者連發被擋(剩餘 5 秒)、不同作者互不影響、無權限的嘗試不佔冷卻', async () => {
    await withKernel(async kernel => {
        const sent = mountPlatform(kernel);
        const admin = { permissions: ['ADMINISTRATOR'] };

        await say(kernel, { content: ';sudo exec a', channel: 'c8', who: 'alice', ...admin });
        await say(kernel, { content: ';sudo exec a', channel: 'c8', who: 'alice', ...admin });
        await say(kernel, { content: ';sudo exec a', channel: 'c8', who: 'bob', ...admin });
        await say(kernel, { content: ';sudo exec a', channel: 'c8', who: 'mallory' });
        await say(kernel, { content: ';sudo exec a', channel: 'c8', who: 'mallory', ...admin });

        assert.deepEqual(
            sent.map(e => e.content),
            [
                '✅ 已執行系統指令: a',
                '⏳ 指令冷卻中 (剩餘 5 秒)',
                '✅ 已執行系統指令: a',
                '❌ 需要管理員權限',
                '✅ 已執行系統指令: a'
            ],
            '同作者第二發被冷卻擋下;bob 不受影響;mallory 補權限後立即放行(先前的無權限嘗試不佔冷卻)'
        );
    });
});

// ── 9. 稽核日誌上限 ──────────────────────────────────────────
test('稽核日誌上限 50 筆:最舊的先移除,留下第 11 位起的作者', async () => {
    await withKernel(async kernel => {
        const sent = mountPlatform(kernel);
        const hooks = globalThis.__up70CommandsPlugin;
        assert.ok(hooks, '測試掛鉤已掛載');

        for (let i = 1; i <= 60; i++) {
            await kernel.gateway.forward(fakeStdMsg({
                content: ';sudo exec a', channel: 'c9', who: `audit-${String(i).padStart(2, '0')}`,
                permissions: ['ADMINISTRATOR']
            }));
        }
        await kernel.hub.drain();

        assert.equal(sent.length, 60, '60 次都確實執行(60 位不同作者,冷卻互不影響)');
        assert.equal(hooks.auditLog.length, 50, '稽核日誌收斂在上限 50 筆');
        assert.equal(hooks.auditLog[0].userId, 'audit-11', '最舊的 10 筆已移除,第一筆是第 11 位作者');
        assert.equal(hooks.auditLog.at(-1).userId, 'audit-60', '最新一筆是最後一位作者');
    });
});

// ── 10. 前綴可設定 ───────────────────────────────────────────
test('前綴可設定:? 為指令前綴時 ?ping 回 Pong,!ping 不被認領而歸檔', async () => {
    await withKernel(async kernel => {
        assert.equal(kernel.gates.list().some(g => g.id.startsWith('commands:')), true, '自訂前綴下閘門照樣登記');
        const sent = mountPlatform(kernel);

        const claimed = await say(kernel, { content: '?ping', channel: 'c10', who: 'alice' });
        assert.deepEqual(sent.map(e => e.content), ['🏓 Pong!'], '?ping 被認領並回覆');
        assert.equal(sent[0].replyToId, claimed.id, '回覆引用觸發訊息');

        await say(kernel, { content: '!ping', channel: 'c10', who: 'alice' });
        assert.equal(sent.length, 1, '!ping 不再是指令,沒有直接回覆');
        assert.deepEqual(archivedContents(kernel, 'c10'), ['!ping'], '!ping 不被認領而照常歸檔(核心確實沒有內建前綴)');
    }, { overrides: { UP70_COMMAND_PREFIX: '?' } });
});

// ── 11. 一般對話不受影響 ─────────────────────────────────────
test('一般對話不受影響:無前綴照常歸檔,平台端點沒有收到直接回覆', async () => {
    await withKernel(async kernel => {
        const sent = mountPlatform(kernel);

        await say(kernel, { content: '你好', channel: 'c11', who: 'alice' });

        assert.deepEqual(archivedContents(kernel, 'c11'), ['你好'], '無前綴的訊息照常歸檔');
        assert.deepEqual(sent, [], '平台端點沒有收到任何直接回覆');
    });
});

// ── 12. peek 是純函數:重播不執行 handle ─────────────────────
test('冷啟動重播:歷史的指令與其回覆不進話題,重播過程不觸發任何直接回覆', async () => {
    const origin = { platform: 'test', channelId: 'lobby' };
    const history = new FakeHistoryProvider({
        lobby: [
            // 歷史含一則指令與機器人對它的回覆:重播時指令被 peek 排除,
            // 指向被排除內容的機器人回覆一併略過(與線上「被認領即不歸檔」同一把尺)
            { id: 'h1', authorId: 'alice', content: '!ping', timestamp: T0, origin },
            { id: 'h2', authorId: 'ancraftbot', content: '🏓 Pong!', replyToId: 'h1', timestamp: T0 + 500, origin }
        ]
    });
    await withKernel(async kernel => {
        const sent = mountPlatform(kernel);

        // 重啟後的第一則即時訊息:觸發該頻道的冷啟動重播
        await say(kernel, { content: '重啟後的新對話', channel: 'lobby', who: 'carol' });

        assert.deepEqual(archivedContents(kernel, 'lobby'), ['重啟後的新對話'], '歷史的 !ping 與其回覆都不進話題');
        assert.deepEqual(sent, [], '重播只問 peek、不執行 handle:平台端點沒有收到任何直接回覆');
        assert.equal(kernel.gates.claimedCount, 0, '線上與重播都沒有認領(peek 是純函數,重播只詢問');
    }, { historyProvider: history });
});

// ── 13. 活動先觸及頻道:冷啟動重建不因進入點而錯過 ─────────────
test('冷啟動:重開後頻道的第一個事件是 purge 活動時,歷史照樣重建,活動落在還原後的頻道最後落點', async () => {
    // 歷史的時間戳貼近現在:久未活躍的話題會被歸檔而不參與詞彙比對(既有的歸檔策略),
    // 這裡要驗的是重建,時間戳必須落在活躍範圍內
    const now = Date.now();
    const origin = { platform: 'test', channelId: 'quiet' };
    const base = new FakeHistoryProvider({ quiet: [
        { id: 'h1', authorId: 'alice', content: '想在陽台種薄荷', timestamp: now - 2000, origin },
        { id: 'h2', authorId: 'bob', content: '薄荷需要多少陽光', timestamp: now - 1000, origin }
    ] });
    const fetched = [];
    await withKernel(async kernel => {
        mountPlatform(kernel);

        // 重開後的第一個事件是管理員的 purge 指令:頻道狀態由插件發出的活動建立 ——
        // 歷史必須在這一次就重建,否則這個頻道重開前的對話就救不回來
        const command = await say(kernel, { content: ';sudo purge 5', channel: 'quiet', who: 'root', permissions: ['ADMINISTRATOR'] });

        assert.deepEqual(fetched, ['quiet'], '歷史已向平台拉取');
        const topics = kernel.demuxer.listTopics('quiet');
        assert.equal(topics.length, 1, '歷史還原為一個話題;purge 活動落在頻道最後落點,沒有另開新話題');
        assert.deepEqual(
            kernel.demuxer.getTopicContext('quiet', topics[0].topicId, 10).map(e => [e.kind ?? 'message', e.content]),
            [['message', '想在陽台種薄荷'], ['message', '薄荷需要多少陽光'], ['activity', `purge ${command.id}`]]
        );

        // 之後的話語接在還原後的話題:上下文連貫
        await say(kernel, { content: '薄荷需要多少水', channel: 'quiet', who: 'carol' });
        assert.equal(kernel.demuxer.listTopics('quiet').length, 1, '新話語以關鍵詞歸入還原後的話題');
    }, {
        historyProvider: {
            fetchRecentMessages: (channelId, limit) => { fetched.push(channelId); return base.fetchRecentMessages(channelId, limit); }
        }
    });
});

// ── peek 與 handle 的一致性 ─────────────────────────────────
test('空白不影響指令:開頭空白、前綴後多個空格、尾端空白都解析出同一個指令', async () => {
    await withKernel(async kernel => {
        const sent = mountPlatform(kernel);
        for (const content of ['!ping', ' !ping', '!  ping', '!ping   ']) {
            sent.length = 0;
            await say(kernel, { content, channel: 'ws' });
            assert.deepEqual(sent.map(e => e.content), ['🏓 Pong!'], `輸入 ${JSON.stringify(content)}`);
        }
        // 管理指令同樣
        sent.length = 0;
        await say(kernel, { content: ' ;sudo exec hi', channel: 'ws', who: 'root', permissions: ['ADMINISTRATOR'] });
        assert.deepEqual(sent.map(e => e.content), ['✅ 已執行系統指令: hi']);
        // 被認領的都不歸檔
        assert.deepEqual(archivedContents(kernel, 'ws'), []);
    });
});

test('tracert 別名繁簡並存:路由追蹤、路由追踪、traceroute 都命中;未登記的寫法不命中', async () => {
    await withKernel(async kernel => {
        const sent = mountPlatform(kernel);
        for (const content of ['!tracert', '!路由追蹤', '!路由追踪', '!traceroute']) {
            sent.length = 0;
            await say(kernel, { content, channel: 'tc', who: 'root', permissions: ['ADMINISTRATOR'] });
            assert.deepEqual(sent.map(e => e.content), ['🔍 路由追蹤功能未實作'], `輸入 ${JSON.stringify(content)}`);
        }
        sent.length = 0;
        await say(kernel, { content: '!路徑追蹤', channel: 'tc', who: 'root', permissions: ['ADMINISTRATOR'] });
        assert.deepEqual(sent.map(e => e.content), ['❌ 系統錯誤'], '不在別名表上的詞不會被拼音或子字串誤命中');
    });
});
