// log-privacy.test.js — 核心日誌不留訊息內容的副本,也不出現作者名與頻道名
// 逐則歸檔與話題拆分是核心會逐則記錄的兩處:只記長度與詞數,不帶文字 ——
// 詞彙是訊息文字的片段,列出詞彙等於留下內容副本(roadmap 2.1)。
// 2026-12-13 起核心的診斷一律經日誌器、逐則的追蹤行是 debug(路徑由 test/logger.test.js 釘住);
// 這裡釘住內容:不帶內容、不帶作者名與頻道名 —— 追蹤行只有頻道 id 與長度
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createKernel } from '../src/core/Kernel.js';
import StandardMessage from '../src/core/StandardMessage.js';
import { ACTIVITY_KIND } from '../src/core/box/entryFields.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { fakeStdMsg, logSink } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

const SENTINEL = '日誌隱私哨兵QZ7';

// 一顆不載插件的內核,核心日誌全收(debug):回傳期間寫出的每一行
async function kernelLogs(run) {
    const dataDir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'log-privacy-'));
    const sink = logSink();
    const kernel = createKernel({ dataDir, pluginsDirs: [], logger: sink.logger });
    try { await kernel.start(); await run(kernel); }
    finally { await kernel.stop(); }
    return sink.lines;
}

test('Gateway:逐則訊息的日誌只有長度,沒有內容', async () => {
    const lines = await kernelLogs(async kernel => {
        await kernel.gateway.forward(fakeStdMsg({ content: `今天的${SENTINEL}測試`, channel: 'lp' }));
        await kernel.gateway.whenIdle();
    });
    const perMessage = lines.filter(l => l.includes('處理原始內容'));
    assert.equal(perMessage.length, 1, '逐則訊息的日誌行仍在');
    assert.match(perMessage[0], /長度: \d+/, '只記長度');
    assert.equal(lines.some(l => l.includes(SENTINEL)), false, '日誌含有訊息內容');
});

test('Gateway:逐則的追蹤行只有頻道 id —— 作者(名稱與 id)、頻道名、內容都不出現;歸檔、認領、活動都一樣', async () => {
    const AUTHOR_NAME = '顯示名稱哨兵AX9';
    const CHANNEL_NAME = '頻道名稱哨兵BX8';
    const lines = await kernelLogs(async kernel => {
        const shape = { channel: 'lp', channelName: CHANNEL_NAME, who: 'u-77', tag: AUTHOR_NAME };
        await kernel.gateway.forward(fakeStdMsg({ ...shape, content: `一般的對話${SENTINEL}` }));
        await kernel.gateway.forward(new StandardMessage({
            id: 'act-1', platform: 'test', author: { id: 'u-77', tag: AUTHOR_NAME }, channel: { id: 'lp', name: CHANNEL_NAME },
            content: null, timestamp: Date.now(), raw: null, kind: ACTIVITY_KIND, activity: 'pin', target: 'm-9'
        }));
        // 閘門認領一般訊息(活動照常歸檔)
        kernel.gates.register({ id: 'ask', peek: message => message.kind !== ACTIVITY_KIND, handle: () => {} });
        await kernel.gateway.forward(fakeStdMsg({ ...shape, content: `?${SENTINEL}` }));
        await kernel.gateway.whenIdle();
    });

    const all = lines.join('\n');
    for (const [what, pattern] of [
        ['歸檔', /處理原始內容 \| 長度: \d+$/],
        ['活動', /活動事件 \| 動作: pin \| 頻道: lp$/],
        ['認領', /閘門認領 \| 閘門: ask \| 頻道: lp$/]
    ]) {
        assert.equal(lines.filter(l => pattern.test(l)).length, 1, `${what}的追蹤行各一行;實際:${all}`);
    }
    for (const word of [SENTINEL, AUTHOR_NAME, CHANNEL_NAME, 'u-77', '作者']) {
        assert.equal(all.includes(word), false, `日誌出現「${word}」;實際:${all}`);
    }
});

test('TopicDemuxer:拆分日誌只記新詞的詞數,不列詞彙', async () => {
    const sink = logSink();
    const d = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), logger: sink.logger });
    let t = 1_700_000_000_000;
    const send = (id, authorId, content, replyToId = null) =>
        d.route('lp', { id, authorId, content, timestamp: (t += 1000), replyToId });
    await send('a1', 'alice', '薄荷陽台陽光');
    await send('a2', 'alice', '薄荷澆水土壤');
    await send('a3', 'alice', '陽台陽光肥料');
    const NOVEL = '衛星空間望遠鏡';
    await send('n1', 'bob', NOVEL, 'a1');
    await send('n2', 'bob', NOVEL, 'a1');
    await send('n3', 'bob', NOVEL, 'a1');
    await d.flushAll();
    const lines = sink.lines;
    const splits = lines.filter(l => l.includes('話題拆分'));
    assert.ok(splits.length >= 1, '拆分日誌行仍在');
    assert.match(splits[0], /新詞:\d+ 個\)$/, '只記詞數');
    for (const word of ['衛星', '星空', '空間', '望遠鏡']) {
        assert.equal(lines.some(l => l.includes(word)), false, `日誌含有詞彙「${word}」`);
    }
    // 頻道以 id 表示、不帶作者:其餘的日誌行(冷啟動重建之類)也一樣
    assert.equal(lines.some(l => l.includes('alice') || l.includes('bob')), false, '日誌不帶作者');
});
