// persist-dirty.test.js — 落盤的髒追蹤(4.5 前半)
// 原則:只重寫有變動的頻道。關機時 kernel.stop() 前後呼叫兩次 flushAll,
// 沒有新訊息的頻道一次都不寫;有新訊息的頻道只寫一次(排空期間端點寫回的回覆才讓它再寫一次)。
// 「有變動」= 自上次寫成功以來排程過落盤,或載入時發現原檔有損壞
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離(必須在載入 src 前設定 env)
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createKernel } from '../src/core/Kernel.js';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import { TopicDemuxer } from '../src/core/context/TopicDemuxer.js';
import { FileTopicStore, MemoryTopicStore } from '../src/core/context/TopicStore.js';
import { fakeStdMsg, logSink, waitFor } from './_helpers.js';
import { TEST_DATA_DIR } from './_env.js';

const TS = 1700000000000;
const CH = 'plaza';
const topic = (id, msgIds) => ({
    topicId: 't1', depth: 0, parentId: '', createdAt: TS, lastActiveAt: TS, participants: ['amy'],
    msgs: msgIds.map((mid, i) => ({ id: mid, authorId: 'amy', content: `訊息 ${mid}`, timestamp: TS + i * 1000 }))
});
const msg = (id, i = 0) => ({ id, authorId: 'zoe', content: `新的訊息 ${id}`, timestamp: TS + 9000 + i });

// 記錄每一次寫入的儲存層(記憶體):可以卡住一次寫入、讓下一次寫入失敗
class CountingStore extends MemoryTopicStore {
    constructor() {
        super();
        this.writes = [];
        this.snapshots = [];
        this.gate = null;
        this.failNext = null;
    }

    async save(channelId, topics, lastUpdated) {
        this.writes.push(channelId);
        // 快照在進來的當下就取(topics 裡的 msgs 是同一個陣列的參照,真實的儲存層也是一進來就編碼)
        const snapshot = { channelId, ids: topics.flatMap(t => t.msgs.map(m => m.id)) };
        if (this.gate) await this.gate;
        if (this.failNext) {
            const error = this.failNext;
            this.failNext = null;
            throw error;
        }
        this.snapshots.push(snapshot);
        return super.save(channelId, topics, lastUpdated);
    }
}

const tick = () => new Promise(resolve => setImmediate(resolve));

async function threeChannels() {
    const store = new CountingStore();
    for (const ch of ['a', 'b', 'c']) await store.save(ch, [topic('t1', [`old-${ch}`])], TS);
    const demuxer = new TopicDemuxer({ store });
    await Promise.all(['a', 'b', 'c'].map(ch => demuxer.ensureChannel(ch)));
    store.writes.length = 0;                                  // 上面是準備資料,從這裡開始才算
    store.snapshots.length = 0;
    return { store, demuxer };
}

test('沒有變動的頻道不重寫:載入三個頻道 → flushAll 零次寫入;一則訊息只寫那一個;重複的 id 不算變動', async () => {
    const { store, demuxer } = await threeChannels();
    assert.deepEqual(demuxer.listTopics('a').map(t => t.msgCount), [1], '內容確實從儲存層載入了');

    await demuxer.flushAll();
    assert.deepEqual(store.writes, [], '剛載入、沒有任何變動:三個頻道都不寫');

    await demuxer.route('b', msg('m1'));
    await demuxer.flushAll();
    assert.deepEqual(store.writes, ['b'], '只寫有新訊息的頻道');
    assert.deepEqual(store.snapshots[0].ids, ['old-b', 'm1']);

    await demuxer.flushAll();
    assert.deepEqual(store.writes, ['b'], '再 flush 一次(關機的第二回):沒有新的變動,不寫');
    await demuxer.flush('b');
    await demuxer.flush('c');
    assert.deepEqual(store.writes, ['b'], '單頻道的 flush 同樣不寫');

    // 同一則訊息再送一次:id 已存在 → dedup,內容沒有變動
    const again = await demuxer.route('b', msg('m1'));
    assert.equal(again.deduplicated, true, '同一則訊息再送一次:id 已存在 → dedup');
    await demuxer.flushAll();
    assert.deepEqual(store.writes, ['b'], '重複的 id 不觸發寫入');

    // 活動、匯入與一般訊息一樣算變動
    await demuxer.appendActivity('c', { id: 'act-1', activity: 'join', target: 'someone' });
    await demuxer.flushAll();
    assert.deepEqual(store.writes, ['b', 'c']);
});

test('寫入期間又有新訊息:寫完之後仍然算有變動,下一次會再寫 —— 新訊息不會漏在記憶體裡', async () => {
    const { store, demuxer } = await threeChannels();
    await demuxer.route('b', msg('m1'));
    let release;
    store.gate = new Promise(resolve => { release = resolve; });

    const writing = demuxer.flush('b');
    await tick(); await tick();                               // 讓寫入真的開始(卡在 gate 上)
    assert.deepEqual(store.writes, ['b']);
    await demuxer.route('b', msg('m2'));                      // 寫入進行中,又進來一則
    release();
    store.gate = null;
    await writing;
    assert.deepEqual(store.snapshots[0].ids, ['old-b', 'm1'], '第一次寫的是當時的內容');

    await demuxer.flushAll();
    assert.deepEqual(store.writes, ['b', 'b'], '第二次只補寫這一個頻道');
    assert.deepEqual(store.snapshots[1].ids, ['old-b', 'm1', 'm2']);
    await demuxer.flushAll();
    assert.deepEqual(store.writes, ['b', 'b'], '補寫之後就是乾淨的');
});

test('寫入失敗:仍然算有變動,重試會再寫;寫成功之後才歸零', async () => {
    const { store, demuxer } = await threeChannels();
    await demuxer.route('a', msg('m1'));
    store.failNext = Object.assign(new Error('模擬:磁碟被鎖住'), { code: 'EBUSY' });

    await assert.rejects(demuxer.flush('a'), /EBUSY|鎖住/);
    await demuxer.flushAll();
    assert.deepEqual(store.writes, ['a', 'a'], '失敗之後仍然算有變動:flushAll 再寫一次');
    assert.deepEqual(store.snapshots, [{ channelId: 'a', ids: ['old-a', 'm1'] }], '成功的寫入只有一次');

    await demuxer.flushAll();
    assert.deepEqual(store.writes, ['a', 'a'], '寫成功之後就不再寫');
});

test('防抖到期自動落盤:寫過之後,關機時不再重寫同一個頻道', { timeout: 20000 }, async () => {
    const store = new CountingStore();
    const demuxer = new TopicDemuxer({ store, persistDelayMs: 30 });
    await demuxer.route('b', msg('m1'));
    await waitFor(() => store.writes.length === 1, 3000);       // 等防抖到期(儲存層真的被寫了一次)
    assert.deepEqual(store.writes, ['b'], '防抖到期寫了一次');

    await demuxer.flushAll();
    await demuxer.flushAll();
    assert.deepEqual(store.writes, ['b'], '關機的兩回都沒有東西要寫');
});

test('載入時發現原檔有損壞:算有變動 —— 即使沒有新訊息,關機時也寫出完好的新檔、原檔被保留下來', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'dirty-'));
    const full = ContextBoxFile.encodeTopics(CH, [topic('t1', ['m1', 'm2'])], TS);
    const damaged = Buffer.from(full.subarray(0, full.length - 60));    // 檔尾被切掉
    fs.writeFileSync(ContextBoxFile.filePath(CH, dir), damaged);

    // 這個測試看的不是日誌:損壞的通報收進靜音的日誌器,不寫到主控台
    const quiet = logSink({ level: 'silent' }).logger;
    const store = new FileTopicStore({ dataDir: dir, logger: quiet });
    const writes = [];
    const demuxer = new TopicDemuxer({
        store, logger: quiet, persistFn: async (ch, topics, ts) => { writes.push(ch); return store.save(ch, topics, ts); }
    });
    await demuxer.ensureChannel(CH);
    assert.deepEqual(writes, [], '載入本身不寫');
    await demuxer.flushAll();
    assert.deepEqual(writes, [CH], '沒有新訊息仍然寫了一次');
    const kept = fs.readdirSync(dir).filter(f => f.startsWith(`${CH}.cbox.damaged-`));
    assert.equal(kept.length, 1, `原檔被保留;目錄裡是 ${fs.readdirSync(dir).join(', ')}`);
    assert.deepEqual(fs.readFileSync(path.join(dir, kept[0])), damaged);
    const after = await ContextBoxFile.loadTopics(CH, { dataDir: dir });
    assert.equal(after.damage, null);
    assert.equal(after.integrity, 'ok');
});

// 記錄每一次寫入的檔案儲存層(給 createKernel 用)
class CountingFileStore extends FileTopicStore {
    constructor(options) {
        super(options);
        this.writes = [];
    }

    async save(channelId, topics, lastUpdated) {
        this.writes.push(channelId);
        return super.save(channelId, topics, lastUpdated);
    }
}

test('kernel.stop():沒有新訊息的頻道一次都不寫;有新訊息的頻道整個關機只寫一次', async () => {
    const dataDir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'stop-'));
    const plugDir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'stop-plug-'));
    await ContextBoxFile.saveTopics('quiet', [topic('t1', ['q1'])], TS, { dataDir });
    await ContextBoxFile.saveTopics('busy', [topic('t1', ['b1'])], TS, { dataDir });

    const store = new CountingFileStore({ dataDir });
    const kernel = createKernel({ dataDir, pluginsDir: plugDir, logLevel: 'silent', store });
    await kernel.start();
    await kernel.demuxer.ensureChannel('quiet');               // 只載入、沒有新訊息
    await kernel.gateway.forward(fakeStdMsg({ content: '關機前最後一句話', channel: 'busy', who: 'alice' }));
    await kernel.stop();

    assert.deepEqual(store.writes, ['busy'], 'quiet 沒有重寫;busy 只寫一次(兩次 flushAll 的第二次沒有東西要寫)');
    const busy = await ContextBoxFile.loadTopics('busy', { dataDir });
    assert.ok(busy.topics.flatMap(t => t.msgs).some(m => m.content === '關機前最後一句話'), '關機前最後一句話有進容器');
    assert.equal(busy.damage, null);
    const quiet = await ContextBoxFile.loadTopics('quiet', { dataDir });
    assert.deepEqual(quiet.topics.flatMap(t => t.msgs.map(m => m.id)), ['q1']);
    assert.equal(quiet.integrity, 'ok');
});
