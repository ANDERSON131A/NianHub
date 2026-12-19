// topic.test.js — 話題分群情境釘死:3 群 9 人 5 話題同頻道穿插 + 階層拆分 + 平行證據
//                + 問答無中斷(早餐情境四變化)+ tag 信號
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';

import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { extractTerms, coverage } from '../src/core/context/terms.js';
import { MemoryTopicStore, FileTopicStore } from '../src/core/context/TopicStore.js';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import { waitFor, FakeHistoryProvider, prose } from './_helpers.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 場景腳本:交錯的對話流(時間戳遞增,同一頻道 'plaza')
// 群 A(u1,u2,u3)=伺服器架設(含 散熱/預算 兩股細分);群 B(u4,u5,u6)=無人機(含 圖傳/電池 兩股細分)
// 群 C(u7,u8,u9)=Minecraft;另 u2/u7 穿插「晚餐」
const T0 = 1_700_000_000_000;
const M = (offsetSec, who, content) => ({
    id: `m${offsetSec}`, authorId: who, content,
    timestamp: T0 + offsetSec * 1000, replyToId: null
});
const script = [
    M(1,  'u1', '想架一台新的伺服器來跑服務'),
    M(2,  'u4', '我的無人機電池續航變差了'),
    M(3,  'u2', '伺服器主機規格要怎麼選'),
    M(4,  'u5', '無人機圖傳訊號常常斷線'),
    M(5,  'u3', '伺服器架設的教學我看完了'),
    M(6,  'u6', '圖傳天線要不要直接升級'),
    M(7,  'u7', '來開minecraft村莊生存吧'),
    M(8,  'u1', '主機預算大概控制在兩萬內'),
    M(9,  'u4', '無人機電池該換新的了'),
    M(10, 'u8', 'minecraft紅石機關自動收割'),
    M(11, 'u2', '伺服器系統用哪個發行版'),
    M(12, 'u9', '村莊旁邊有掠奪者哨塔'),
    M(13, 'u4', '電池續航只能飛十分鐘而已'),
    M(14, 'u2', '今晚的晚餐吃便當好了'),
    M(15, 'u7', '便當還是牛排我都可以'),
    M(16, 'u6', '圖傳斷線是不是頻道問題'),
    M(17, 'u1', '伺服器機櫃也要整理'),
    M(18, 'u2', '伺服器散熱風扇要換了'),
    M(19, 'u1', '換了散熱風扇之後溫度降很多'),
    M(20, 'u9', 'minecraft掠奪者會掉好東西')
];

// 2026-12-16 採用「拆分一次至少要遷走 3 則」之後,這份語料的三股新詞群(圖傳、電池、散熱)都只有兩則 → 不拆;
// splitMinSize 設回 2 就回到採用前的森林(4 頂層 + 4 子話題)。主機預算的子話題兩種設定下都有 ——
// 它是弱重疊誕生的(spawn-child),不是拆出來的
test('3×9×5 情境:交錯訊息流被解析成話題容器森林(預設:4 頂層 + 1 子話題,20 則零重複)', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot' });
    const splits = [];
    demuxer.onSplit = s => splits.push(s);
    for (const msg of script) await demuxer.classify('plaza', { ...msg });

    const topics = demuxer.listTopics('plaza');
    const top = topics.filter(t => t.depth === 0);
    const children = topics.filter(t => t.depth === 1);
    assert.equal(top.length, 4, `頂層話題數:${JSON.stringify(topics.map(t => [t.topicId, t.depth, t.msgCount]))}`);
    assert.equal(children.length, 1, `子話題數:${JSON.stringify(topics.map(t => [t.topicId, t.parentId, t.msgCount]))}`);
    assert.equal(splits.length, 0, '新詞群都只有兩則:一次拆分至少要遷走 3 則,不拆');

    // 全部 20 則訊息恰好各歸屬一個話題(零重複、零遺漏)
    const total = topics.reduce((n, t) => n + t.msgCount, 0);
    assert.equal(total, 20);

    const idsOf = t => demuxer.getTopicContext('plaza', t.topicId, 100).map(m => m.id);
    const byWord = word => top.find(t => demuxer.getTopicContext('plaza', t.topicId, 100).some(m => m.content.includes(word)));

    // 伺服器群:7 則同一個頂層話題(想架 / 規格 / 教學 / 發行版 / 機櫃 + 兩則散熱)
    const serverTopic = byWord('想架一台新的伺服器');
    assert.ok(serverTopic, '伺服器話題存在');
    assert.deepEqual(idsOf(serverTopic), ['m1', 'm3', 'm5', 'm11', 'm17', 'm18', 'm19'], '散熱兩則留在頂層:只有兩則,不拆');
    assert.deepEqual(children.filter(c => c.parentId === serverTopic.topicId).map(idsOf), [['m8']], '唯一的子話題是主機預算');

    // 無人機群:6 則同一個頂層話題(電池續航 + 圖傳 ×2 + 電池 ×2),沒有子話題
    const droneTopic = byWord('無人機電池續航');
    assert.ok(droneTopic, '無人機話題存在');
    assert.deepEqual(idsOf(droneTopic), ['m2', 'm4', 'm6', 'm9', 'm13', 'm16']);
    assert.equal(children.filter(c => c.parentId === droneTopic.topicId).length, 0, '圖傳、電池各只有兩則,不拆');

    // Minecraft 群:4 則齊聚(無拆分)
    const mcTopic = byWord('minecraft村莊');
    assert.ok(mcTopic, 'Minecraft 話題存在');
    assert.deepEqual(idsOf(mcTopic), ['m7', 'm10', 'm12', 'm20'], 'Minecraft 四則齊聚');

    // 晚餐:2 則獨立成群
    const dinnerTopic = byWord('晚餐');
    assert.ok(dinnerTopic, '晚餐話題存在');
    assert.deepEqual(idsOf(dinnerTopic), ['m14', 'm15'], '晚餐獨立成群');
});

test('3×9×5 情境(兩則就拆):4 頂層 + 4 子話題 —— 只把 splitMinSize 設回 2,就回到採用前的森林', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', splitMinSize: 2 });
    const splits = [];
    demuxer.onSplit = s => splits.push(s);
    for (const msg of script) await demuxer.classify('plaza', { ...msg });

    const topics = demuxer.listTopics('plaza');
    const top = topics.filter(t => t.depth === 0);
    const children = topics.filter(t => t.depth === 1);
    assert.equal(top.length, 4, `頂層話題數:${JSON.stringify(topics.map(t => [t.topicId, t.depth, t.msgCount]))}`);
    assert.equal(children.length, 4, `子話題數:${JSON.stringify(topics.map(t => [t.topicId, t.parentId, t.msgCount]))}`);
    assert.deepEqual(splits.map(s => s.movedMsgIds), [['m6', 'm16'], ['m9', 'm13'], ['m18', 'm19']], '三次拆分,各遷走兩則:圖傳、電池、散熱');

    // 全部 20 則訊息恰好各歸屬一個話題(零重複、零遺漏)
    const total = topics.reduce((n, t) => n + t.msgCount, 0);
    assert.equal(total, 20);

    const msgsOf = t => demuxer.getTopicContext('plaza', t.topicId, 100).map(m => m.content);

    // 伺服器群:頂層軸(想架/規格/發行版/機櫃)+ 子話題(主機預算、散熱)
    const serverTopic = top.find(t => msgsOf(t).some(c => c.includes('想架一台新的伺服器')));
    assert.ok(serverTopic, '伺服器話題存在');
    const serverMsgs = msgsOf(serverTopic).join('|');
    assert.ok(serverMsgs.includes('發行版') && serverMsgs.includes('機櫃'), '軸訊息在頂層');
    assert.ok(!serverMsgs.includes('無人機') && !serverMsgs.includes('minecraft'), '軸不混群');
    const serverChildren = children.filter(c => c.parentId === serverTopic.topicId);
    assert.equal(serverChildren.length, 2, '伺服器有 2 個子話題(主機預算/散熱)');
    const serverChildMsgs = serverChildren.map(c => msgsOf(c).join('|'));
    assert.ok(serverChildMsgs.some(s => s.includes('主機預算')), '主機預算子話題');
    assert.ok(serverChildMsgs.some(s => s.includes('散熱風扇') && s.includes('溫度')), '散熱子話題');

    // 無人機群:軸(電池續航變差)+ 子話題(圖傳、電池該換)
    const droneTopic = top.find(t => msgsOf(t).some(c => c.includes('無人機電池續航')));
    assert.ok(droneTopic, '無人機話題存在');
    const droneChildren = children.filter(c => c.parentId === droneTopic.topicId);
    assert.equal(droneChildren.length, 2, '無人機拆出 2 個子話題(圖傳/電池)');
    const droneChildMsgs = droneChildren.map(c => msgsOf(c).join('|'));
    assert.ok(droneChildMsgs.some(s => s.includes('圖傳天線')), '圖傳子話題');
    assert.ok(droneChildMsgs.some(s => s.includes('電池該換')), '電池子話題');

    // Minecraft 群:4 則齊聚(無拆分)
    const mcTopic = top.find(t => msgsOf(t).some(c => c.includes('minecraft村莊')));
    assert.ok(mcTopic && mcTopic.msgCount === 4, 'Minecraft 四則齊聚');

    // 晚餐:2 則獨立成群
    const dinnerTopic = top.find(t => msgsOf(t).some(c => c.includes('晚餐')));
    assert.ok(dinnerTopic && dinnerTopic.msgCount === 2, '晚餐獨立成群');
});

test('reply 鏈:回覆直接歸屬被回覆訊息所在的話題', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot' });
    await demuxer.classify('c', { id: 'a1', authorId: 'u1', content: '無人機圖傳訊號斷線', timestamp: T0 });
    await demuxer.classify('c', { id: 'a2', authorId: 'u2', content: 'minecraft新地圖探索', timestamp: T0 + 1000 });
    // 回覆 a1(無人機話題)——即使內容詞彙不明確也應歸屬
    const tid = await demuxer.classify('c', { id: 'a3', authorId: 'u3', content: '我也是這樣', timestamp: T0 + 2000, replyToId: 'a1' });
    const owner = demuxer.listTopics('c').find(t => t.msgCount === 2);
    assert.equal(tid, owner.topicId);
    const ctx = demuxer.getTopicContext('c', tid, 10);
    assert.ok(ctx.some(m => m.content.includes('圖傳')), '回覆進了圖傳話題');
});

test('話題歸檔:閒置超過 TTL 的話題不再計分(新訊息誕生新話題)', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', archiveTtlMs: 10 * 60000 });
    const old = T0 - 20 * 60000;                                // 20 分鐘前
    await demuxer.classify('c2', { id: 'o1', authorId: 'u1', content: '無人機電池問題', timestamp: old });
    // 現在的訊息(詞彙完全無關,且舊話題已閒置超過 TTL)
    await demuxer.classify('c2', { id: 'o2', authorId: 'u2', content: 'minecraft紅石教學', timestamp: T0 });
    const topics = demuxer.listTopics('c2');
    assert.equal(topics.length, 2);
    assert.equal(topics.filter(t => t.archived).length, 1);     // 舊話題被歸檔
});

test('持久化:話題容器森林 roundtrip(v2 格式,含子話題)', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot' });
    for (const msg of script) await demuxer.classify('persist', { ...msg });
    await demuxer.flush('persist');                             // 防抖 → 立即落盤

    const before = demuxer.listTopics('persist').map(t => ({
        id: t.topicId, depth: t.depth, msgs: t.msgCount
    }));
    assert.equal(before.reduce((n, t) => n + t.msgs, 0), 20);

    // 全新 demuxer 實例(模擬重啟)從磁碟還原
    const demuxer2 = new TopicDemuxer({ botId: 'ancraftbot' });
    await demuxer2.ensureChannel('persist');
    const restored = demuxer2.listTopics('persist');
    assert.equal(restored.length, before.length);
    for (const b of before) {
        const r = restored.find(t => t.topicId === b.id);
        assert.ok(r, `話題 ${b.id} 應還原`);
        assert.equal(r.depth, b.depth);
        assert.equal(r.msgCount, b.msgs);
    }
});

test('v1 舊檔遷移:平面 TMSG 載入為單一 general 話題', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot' });
    await demuxer.classify('migrate', { id: 'v1a', authorId: 'u1', content: '無人機電池問題', timestamp: T0 });
    // 以 v1 save API 重寫(無版本位元組 = 舊格式)
    await ContextBoxFile.save('migrate', [
        { role: 'user', speaker: 'u1', content: '無人機電池問題', timestamp: T0 }
    ], T0 + 1000);

    const demuxer2 = new TopicDemuxer({ botId: 'ancraftbot' });
    await demuxer2.ensureChannel('migrate');
    const topics = demuxer2.listTopics('migrate');
    assert.equal(topics.length, 1);
    assert.equal(topics[0].topicId, 'general');                 // 遷移為單一 general 話題
    assert.equal(topics[0].depth, 0);
});

test('onDecision hook:判定過程可觀測(terms/scores/decision 結構)', async () => {
    const decisions = [];
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', onDecision: d => decisions.push(d) });
    await demuxer.classify('hooks', { id: 'h1', authorId: 'u1', content: '我喜歡無人機', timestamp: T0 });
    await demuxer.classify('hooks', { id: 'h2', authorId: 'u2', content: '我喜歡minecraft村莊', timestamp: T0 + 1000 });

    assert.equal(decisions.length, 2);
    const first = decisions[0];
    assert.equal(first.decision, 'new');                        // 首則 → 新話題
    assert.ok(Array.isArray(first.terms) && first.terms.length > 0, 'terms 應存在');
    assert.deepEqual(first.scores, [], '首則判定前尚無既有話題,scores 應為空陣列');
    const second = decisions[1];
    assert.equal(second.decision, 'new');                       // 不同詞彙 → 新話題(零污染)
    assert.notEqual(second.topicId, first.topicId);             // 各自的話題
    assert.ok(
        second.scores.every(s => s.topicId !== second.topicId),
        'new 判定的 scores 僅含既有候選話題,排除剛誕生的話題'
    );
    assert.ok(second.scores.some(s => s.topicId === first.topicId), 'scores 應呈現既有候選話題');
    // 弱重疊 spawn-child:scores 同樣排除剛誕生的子話題
    await demuxer.classify('hooks', {
        id: 'h3', authorId: 'u3',
        content: '無人機以外我同時也在測試攝影機雲台穩定器馬達配重與碳纖維機架剛性結構',
        timestamp: T0 + 2000
    });
    const third = decisions[2];
    assert.equal(third.decision, 'spawn-child');
    assert.ok(
        third.scores.every(s => s.topicId !== third.topicId),
        'spawn-child 判定的 scores 排除剛誕生的子話題'
    );
    for (const d of decisions) {
        for (const s of d.scores) {
            assert.ok(s.topicId && typeof s.coverage === 'number' && s.coverage >= 0 && s.coverage <= 1);
        }
    }
});

test('onSplit hook:階層拆分可觀測(parent/child/novel/遷移訊息)', async () => {
    const decisions = [], splits = [];
    const demuxer = new TopicDemuxer({
        botId: 'ancraftbot',
        onDecision: d => decisions.push(d),
        onSplit: s => splits.push(s),
        // 預設一次拆分至少要遷走 3 則:這份語料的新詞群都只有兩則,設回 2 才拆得出子話題
        splitMinSize: 2
    });
    // 無人機情境:圖傳/電池 兩股新詞群穿插 → 觸發拆分
    for (const msg of script) await demuxer.classify('hooks-split', { ...msg });

    assert.ok(splits.length >= 1, `應至少誕生 1 個子話題(實際 ${splits.length})`);
    for (const s of splits) {
        assert.ok(s.parent && s.child && s.child !== s.parent);
        assert.ok(Array.isArray(s.novel) && s.novel.length >= 2);
        assert.ok(Array.isArray(s.movedMsgIds) && s.movedMsgIds.length >= 1);
    }
    // 判定數 = 訊息數(每則都有判定紀錄)
    assert.equal(decisions.length, script.length);
});

// ── 問答無中斷(早餐情境釘死):alice 問「明天早餐吃什麼?」,bob 的回答零詞彙
//    重疊也應歸屬同一話題 —— 不限時間;被插話即斷 ─────────────────────────────
const Q = '明天早餐吃什麼?';
const A = '我想吃蛋餅';

test('問答無中斷(馬上):零重疊的回答歸入問句話題', async () => {
    const decisions = [];
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', onDecision: d => decisions.push(d) });
    await demuxer.classify('bf', { id: 'b0', authorId: 'bob', content: '剛剛會議終於結束了', timestamp: T0 });
    const qTid = await demuxer.classify('bf', { id: 'b1', authorId: 'alice', content: Q, timestamp: T0 + 1000 });
    const tid = await demuxer.classify('bf', { id: 'b2', authorId: 'bob', content: A, timestamp: T0 + 2000 });
    assert.equal(tid, qTid, '零詞彙重疊的回答仍歸入問句話題');
    assert.equal(decisions[2].decision, 'answer');
    const ctx = demuxer.getTopicContext('bf', tid, 10);
    assert.ok(ctx.some(m => m.content === Q) && ctx.some(m => m.content === A), '問與答同話題');
});

test('問答無中斷(隔夜):超過歸檔 TTL 的回答仍歸屬,話題被喚醒', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', archiveTtlMs: 60_000 });
    await demuxer.classify('bf2', { id: 'c0', authorId: 'bob', content: '今晚先這樣', timestamp: T0 });
    const qTid = await demuxer.classify('bf2', { id: 'c1', authorId: 'alice', content: Q, timestamp: T0 + 1000 });
    const tid = await demuxer.classify('bf2', { id: 'c2', authorId: 'bob', content: A, timestamp: T0 + 12 * 3600_000 });
    assert.equal(tid, qTid, '12 小時後的回答仍歸入問句話題(不限時間)');
    const topic = demuxer.listTopics('bf2').find(t => t.topicId === tid);
    assert.equal(topic.msgCount, 2);
    assert.equal(topic.archived, false, '強信號歸屬喚醒已歸檔話題');
});

test('問答(隔天帶詞):回答含問句詞彙 → 詞彙重疊直接歸屬', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot' });
    await demuxer.classify('bf3', { id: 'd0', authorId: 'bob', content: '今晚先這樣', timestamp: T0 });
    const qTid = await demuxer.classify('bf3', { id: 'd1', authorId: 'alice', content: Q, timestamp: T0 + 1000 });
    const tid = await demuxer.classify('bf3', { id: 'd2', authorId: 'bob', content: '我明天想吃蛋餅當早餐', timestamp: T0 + 12 * 3600_000 });
    assert.equal(tid, qTid, '帶詞回答經詞彙重疊歸屬問句話題');
});

test('問答(被插話):插話落到別的話題 → 鏈斷,遲來的回答另起新話題', async () => {
    const decisions = [];
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', onDecision: d => decisions.push(d) });
    const yTid = await demuxer.classify('bf4', { id: 'e0', authorId: 'carol', content: '我最近在玩一款遊戲', timestamp: T0 });
    const qTid = await demuxer.classify('bf4', { id: 'e1', authorId: 'alice', content: Q, timestamp: T0 + 1000 });
    await demuxer.classify('bf4', { id: 'e2', authorId: 'carol', content: '這款遊戲劇情真棒', timestamp: T0 + 2000 });   // 插話 → 歸 Y → 鏈斷
    const tid = await demuxer.classify('bf4', { id: 'e3', authorId: 'bob', content: A, timestamp: T0 + 3000 });
    assert.notEqual(tid, qTid, '回答不再歸入被插話的問句話題');
    assert.notEqual(tid, yTid);
    assert.equal(decisions[3].decision, 'new');
});

test('問答(接續追問):「那…呢?」屬同一場問答,歸入問句話題', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot' });
    await demuxer.classify('bf5', { id: 'f0', authorId: 'bob', content: '剛剛會議終於結束了', timestamp: T0 });
    const qTid = await demuxer.classify('bf5', { id: 'f1', authorId: 'alice', content: Q, timestamp: T0 + 1000 });
    await demuxer.classify('bf5', { id: 'f2', authorId: 'bob', content: A, timestamp: T0 + 2000 });
    const tid = await demuxer.classify('bf5', { id: 'f3', authorId: 'alice', content: '那飲料呢?', timestamp: T0 + 3000 });
    assert.equal(tid, qTid, '接續型追問歸入同一話題');
});

test('問答綁定重啟重建:磁碟還原後,隔夜回答仍歸屬問句話題', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot' });
    await demuxer.classify('bf6', { id: 'j0', authorId: 'bob', content: '今晚先這樣', timestamp: T0 });
    await demuxer.classify('bf6', { id: 'j1', authorId: 'alice', content: Q, timestamp: T0 + 1000 });
    await demuxer.flush('bf6');

    const demuxer2 = new TopicDemuxer({ botId: 'ancraftbot' });           // 模擬重啟
    await demuxer2.ensureChannel('bf6');
    const tid = await demuxer2.classify('bf6', { id: 'j2', authorId: 'bob', content: A, timestamp: T0 + 12 * 3600_000 });
    const topic = demuxer2.listTopics('bf6').find(t => t.topicId === tid);
    assert.equal(topic.msgCount, 2, '重建後回答仍歸入問句話題');
});

// ── tag 信號:@某人 → 歸入其最近一則訊息所在的話題 ──────────────────────────
test('tag 信號:@某人歸入其最近訊息的話題;reply 仍蓋過 tag', async () => {
    const decisions = [];
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', onDecision: d => decisions.push(d) });
    const pTid = await demuxer.classify('tg', { id: 'g0', authorId: 'alice', content: '討論一下部署方式', timestamp: T0 });
    await demuxer.classify('tg', { id: 'g1', authorId: 'carol', content: 'minecraft村莊生存實況', timestamp: T0 + 1000 });
    // @alice(零詞彙重疊)→ 歸入 alice 最近訊息所在的話題
    const tid = await demuxer.classify('tg', { id: 'g2', authorId: 'bob', content: '@alice 你的部署腳本寫好了嗎', timestamp: T0 + 2000 });
    assert.equal(tid, pTid, '@提及歸入被提及者的話題');
    assert.equal(decisions[2].decision, 'tag');

    // reply 鏈蓋過 tag:回覆 carol 的訊息,即使內容 @ 別人也歸 reply 對象的話題
    const qTid = await demuxer.classify('tg', { id: 'g3', authorId: 'alice', content: '無人機圖傳訊號斷線', timestamp: T0 + 3000 });
    const tid2 = await demuxer.classify('tg', { id: 'g4', authorId: 'bob', content: '@carol 這問題我也遇到', timestamp: T0 + 4000, replyToId: 'g3' });
    assert.equal(tid2, qTid, 'reply 優先於 tag');
});

test('tag 信號:被提及者未曾發言 → 信號不成立,落入後續規則(新話題)', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot' });
    const pTid = await demuxer.classify('tg2', { id: 'h0', authorId: 'alice', content: '討論一下部署方式', timestamp: T0 });
    const tid = await demuxer.classify('tg2', { id: 'h1', authorId: 'bob', content: '@charlie 嗨嗨', timestamp: T0 + 1000 });
    assert.notEqual(tid, pTid, '未知提及者 → 不搶歸屬');
});

test('tag 信號:匯入回填的舊 entry 蓋不過作者較新的落點', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot' });
    const pTid = await demuxer.classify('backfill', { id: 'k0', authorId: 'alice', content: '部署腳本寫好了', timestamp: T0 + 2000 });

    // 另一個實例產出含 alice「更早」訊息的話題快照 → 匯入回填
    const remote = new TopicDemuxer({ botId: 'ancraftbot' });
    const rTid = await remote.classify('src', { id: 'old1', authorId: 'alice', content: '很久以前的討論', timestamp: T0 });
    const imp = await demuxer.importTopic('backfill', remote.serializeTopic('src', rTid), { source: 'old' });
    assert.ok(imp && imp.added === 1, '回填一則舊 entry');

    const tid = await demuxer.classify('backfill', { id: 'k1', authorId: 'bob', content: '@alice 那個腳本呢?', timestamp: T0 + 3000 });
    assert.equal(tid, pTid, '@alice 指向 alice 最新訊息所在的話題(時間戳守衛)');
});

test('問答鏈跟著拆分走:問句隨新詞群遷入子話題後,回答歸子話題', async () => {
    const splits = [];
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', onSplit: s => splits.push(s) });
    await demuxer.classify('sp', { id: 's1', authorId: 'carol', content: '機櫃散熱整理進度', timestamp: T0 });
    // 問句含「散熱」→ 詞彙重疊歸入軸話題,並開啟問答鏈
    await demuxer.classify('sp', { id: 's2', authorId: 'alice', content: '散熱風扇幾點換好?', timestamp: T0 + 1000 });
    // 散熱新詞群填滿尾窗 → _maybeSplit 誕生子話題並遷移(風扇/熱風 為窗前舊訊未曾出現的新詞群)
    await demuxer.classify('sp', { id: 's3', authorId: 'carol', content: '散熱風扇噪音很大', timestamp: T0 + 2000 });
    await demuxer.classify('sp', { id: 's4', authorId: 'carol', content: '散熱風扇轉速太低', timestamp: T0 + 3000 });
    await demuxer.classify('sp', { id: 's5', authorId: 'carol', content: '散熱風扇規格挑選', timestamp: T0 + 4000 });

    assert.equal(splits.length, 1, `拆分恰誕生一個子話題(實際 ${splits.length})`);
    const split = splits[0];
    assert.ok(split.movedMsgIds.includes('s2'), '問句應隨新詞群遷入子話題');

    // 問答鏈跟著問句走:零重疊回答歸子話題(qa 與 lastRoutedTopicId 都已重映射)
    const tid = await demuxer.classify('sp', { id: 's6', authorId: 'alice', content: '那我晚點再回來看', timestamp: T0 + 5000 });
    assert.equal(tid, split.child, '回答歸入問句所在的子話題');
});

test('重啟後開新話題:序號延續既有最大 t<N>,舊話題與新話題完整共存', async () => {
    const ch = 'restart-seq';
    const d1 = new TopicDemuxer({ botId: 'ancraftbot' });
    const tA = await d1.classify(ch, { id: 'r1', authorId: 'alice', content: '無人機電池續航測試', timestamp: T0 });
    const tB = await d1.classify(ch, { id: 'r2', authorId: 'bob', content: '伺服器機櫃散熱整理', timestamp: T0 + 1000 });
    await d1.flush(ch);

    // 新實例模擬冷重啟(實例序號從 0 起算)
    const d2 = new TopicDemuxer({ botId: 'ancraftbot' });
    const tC = await d2.classify(ch, { id: 'r3', authorId: 'carol', content: '晚餐要去哪裡吃拉麵', timestamp: T0 + 2000 });
    assert.notEqual(tC, tA, '新話題 ID 必須避開既有話題 A');
    assert.notEqual(tC, tB, '新話題 ID 必須避開既有話題 B');
    const topicsAfter = d2.listTopics(ch);
    assert.equal(topicsAfter.length, 3, '三個話題全數保留');
    assert.equal(topicsAfter.find(t => t.topicId === tA)?.msgCount, 1);
    assert.equal(topicsAfter.find(t => t.topicId === tB)?.msgCount, 1);
    assert.equal(topicsAfter.find(t => t.topicId === tC)?.msgCount, 1);

    // 再次落盤與還原,驗證新舊全部寫回磁碟
    await d2.flush(ch);
    const d3 = new TopicDemuxer({ botId: 'ancraftbot' });
    await d3.ensureChannel(ch);
    const reloaded = d3.listTopics(ch);
    assert.equal(reloaded.length, 3);
    assert.equal(d3.getTopicContext(ch, tA, 5)[0]?.content, '無人機電池續航測試');
    assert.equal(d3.getTopicContext(ch, tB, 5)[0]?.content, '伺服器機櫃散熱整理');
    assert.equal(d3.getTopicContext(ch, tC, 5)[0]?.content, '晚餐要去哪裡吃拉麵');
});

test('_newTopic 防覆寫斷言:傳入已存在的 topicId 直接拋錯', async () => {
    const d = new TopicDemuxer({ botId: 'ancraftbot' });
    const tid = await d.classify('no-overwrite', { id: 'nw1', authorId: 'alice', content: '既有話題內容', timestamp: T0 });
    const state = d.channels.get('no-overwrite');
    assert.throws(
        () => d._newTopic(state, { topicId: tid }),
        /話題 ID 衝突/,
        '同名新建應觸發防覆寫斷言'
    );
    assert.equal(d.getTopicContext('no-overwrite', tid, 5)[0]?.content, '既有話題內容');
});

test('防抖落盤失敗重試:首輪拋錯觸發 onPersistError,退避重試成功且零 unhandledRejection', async () => {
    let calls = 0;
    let savedTopics = null;
    const errors = [];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
        const demuxer = new TopicDemuxer({
            botId: 'ancraftbot',
            persistDelayMs: 20,
            persistRetryBaseMs: 20,
            persistRetryMax: 2,
            onPersistError: info => errors.push(info),
            persistFn: async (ch, topics, ts) => {
                calls++;
                if (calls === 1) throw Object.assign(new Error('模擬暫時性鎖定'), { code: 'EBUSY' });
                await ContextBoxFile.saveTopics(ch, topics, ts);
                savedTopics = topics;
            }
        });

        await demuxer.classify('retry-ch', { id: 'rt1', authorId: 'alice', content: '退避重試驗證', timestamp: T0 });
        await waitFor(() => savedTopics !== null, 2000);

        assert.equal(calls, 2, '初次失敗後應退避重試一次並成功');
        assert.equal(errors.length, 1);
        assert.equal(errors[0].channelId, 'retry-ch');
        assert.equal(errors[0].attempt, 1);
        assert.equal(errors[0].willRetry, true);
        assert.equal(unhandled.length, 0, '背景落盤失敗由內部吸收,零 unhandledRejection');

        // 確認磁碟已實際寫入
        const loaded = await ContextBoxFile.loadTopics('retry-ch');
        assert.equal(loaded.topics.length, 1);
        assert.equal(loaded.topics[0].msgs[0].content, '退避重試驗證');
    } finally {
        process.off('unhandledRejection', onUnhandled);
    }
});

test('冷啟動歷史重建:保留 id/replyToId 供 reply 鏈定位,且僅排除當則而非所有同文舊訊', async () => {
    const ch = 'cold-history-ids';
    const historyProvider = new FakeHistoryProvider({
        [ch]: [
            { id: 'h1', authorId: 'alice', content: '早安大家好', timestamp: T0, replyToId: null },
            { id: 'h2', authorId: 'bob',   content: '無人機圖傳訊號研究', timestamp: T0 + 1000, replyToId: null },
            // 零詞彙重疊但以 replyToId 指向 h2 → 重建後應與 h2 同話題
            { id: 'h3', authorId: 'carol', content: '讚喔我支持', timestamp: T0 + 2000, replyToId: 'h2' },
            // 模擬 adapter 先記錄歷史再分類:當則訊息與 h1 同作者同內容但 id 不同
            { id: 'h4', authorId: 'alice', content: '早安大家好', timestamp: T0 + 3000, replyToId: null }
        ]
    });

    const demuxer = new TopicDemuxer({ botId: 'ancraftbot' });
    await demuxer.classify(ch, {
        id: 'h4', authorId: 'alice', content: '早安大家好', timestamp: T0 + 3000, replyToId: null
    }, { historyProvider });

    const topics = demuxer.listTopics(ch);
    const allMsgs = topics.flatMap(t => demuxer.getTopicContext(ch, t.topicId, 20).map(m => ({ ...m, topicId: t.topicId })));
    const greetings = allMsgs.filter(m => m.content === '早安大家好');
    assert.equal(greetings.length, 2, '早先的同文舊訊 h1 應保留,僅排除當則 h4 一次(總計 2 則)');

    const h2 = allMsgs.find(m => m.id === 'h2');
    const h3 = allMsgs.find(m => m.id === 'h3');
    assert.ok(h2 && h3, '重播後的訊息保留原始 id');
    assert.equal(h3.topicId, h2.topicId, '重播時 replyToId 應讓 h3 歸入 h2 所在話題');

    // 重建後新進的訊息以 replyToId 指向歷史中的 h2 → 應直接命中該話題
    const followTid = await demuxer.classify(ch, {
        id: 'h5', authorId: 'dave', content: '完全不同詞彙但回覆 h2', timestamp: T0 + 4000, replyToId: 'h2'
    });
    assert.equal(followTid, h2.topicId, '後續訊息可透過 replyToId 定位到歷史重建的訊息');
});

test('冷啟動重播只還原結構:歷史不派發,只有即時訊息進入 onAppend', async () => {
    const ch = 'cold-silent';
    const historyProvider = new FakeHistoryProvider({ [ch]: [
        { id: 'h1', authorId: 'alice', content: '早安大家好', timestamp: T0, replyToId: null },
        { id: 'h2', authorId: 'bob',   content: '無人機圖傳研究', timestamp: T0 + 1000, replyToId: null }
    ] });
    const appended = [];
    const demuxer = new TopicDemuxer({
        botId: 'ancraftbot',
        onAppend: (channelId, topicId, entries) => appended.push(...entries.map(e => e.id))
    });
    await demuxer.classify(ch, { id: 'h3', authorId: 'carol', content: '全新登場的訊息', timestamp: T0 + 2000 }, { historyProvider });

    assert.deepEqual(appended, ['h3'], '歷史重建不派發,端點只會收到即時訊息');
    assert.equal(demuxer.listTopics(ch).length, 3, '歷史 2 則 + 即時 1 則都已還原成話題');
});

test('整批抵達:已排隊的訊息由序列鏈依到達順序路由,重播只處理更早的內容', async () => {
    const ch = 'cold-batch';
    const T = T0 + 5000;                                  // 同一毫秒抵達
    const m1 = { id: 'b1', authorId: 'alice', content: '想在陽台種薄荷',   timestamp: T, replyToId: null };
    const m2 = { id: 'b2', authorId: 'bob',   content: '無人機圖傳訊號斷線', timestamp: T, replyToId: null };
    const m3 = { id: 'b3', authorId: 'bob',   content: '我也遇到斷線',     timestamp: T, replyToId: 'b2' };
    // 模擬 adapter「先記錄歷史再分類」:三則都已在歷史裡,但都還沒輪到分類
    const historyProvider = new FakeHistoryProvider({ [ch]: [m1, m2, m3] });
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot' });
    await Promise.all([m1, m2, m3].map(m => demuxer.route(ch, m, { historyProvider })));

    const grouped = demuxer.listTopics(ch).map(t => demuxer.getTopicContext(ch, t.topicId, 20).map(e => e.id));
    assert.deepEqual(grouped, [['b1'], ['b2', 'b3']], 'm3 的 reply 鏈指向 m2 → 同話題;各則恰好路由一次');
    const again = await demuxer.route(ch, m3, { historyProvider });
    assert.equal(again.deduplicated, true, '重送同一 id 仍為冪等');
});

test('同時間戳的歷史依發言順序重播(新→舊的歷史反轉後穩定排序)', async () => {
    const ch = 'cold-ties';
    const T = T0 + 9000;
    // 歷史契約為新→舊:mC(回覆 mB)、mB、mA 同一毫秒
    const historyProvider = new FakeHistoryProvider({ [ch]: [
        { id: 'mA', authorId: 'alice', content: '第一則完全不同的詞', timestamp: T, replyToId: null },
        { id: 'mB', authorId: 'bob',   content: '第二則另一組詞彙',     timestamp: T, replyToId: null },
        { id: 'mC', authorId: 'carol', content: '第三則回覆第二則',     timestamp: T, replyToId: 'mB' }
    ] });
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot' });
    await demuxer.classify(ch, { id: 'live', authorId: 'dave', content: '即時訊息', timestamp: T + 1 }, { historyProvider });

    const grouped = demuxer.listTopics(ch).map(t => demuxer.getTopicContext(ch, t.topicId, 20).map(e => e.id));
    assert.deepEqual(grouped, [['mA'], ['mB', 'mC'], ['live']], '最早的訊息先落檔;回覆鏈落在被回覆訊息的話題');
});

test('重播收錄規則:本機器人舊回覆留作上下文並標記非人類;其他機器人略過;historyFilter 排除的內容及其回覆不進話題', async () => {
    const ch = 'cold-bots';
    const P = { platform: 'test', channelId: ch };
    const historyProvider = new FakeHistoryProvider({ [ch]: [
        { id: 'c1', authorId: 'alice',     content: '!ping',          timestamp: T0,       replyToId: null, origin: P },
        { id: 'c2', authorId: 'ancraftbot', content: '🏓 Pong!',      timestamp: T0 + 10,   replyToId: 'c1', origin: P, isBot: true },
        { id: 'h1', authorId: 'alice',     content: '想在陽台種薄荷',   timestamp: T0 + 1000, replyToId: null, origin: P },
        { id: 'h2', authorId: 'ancraftbot', content: '薄荷需要充足陽光', timestamp: T0 + 2000, replyToId: 'h1', origin: P, isBot: true },
        { id: 'x1', authorId: 'otherbot',  content: '廣告訊息',        timestamp: T0 + 3000, replyToId: null, origin: P, isBot: true },
        { id: 'h3', authorId: 'ancraftbot', content: '沒有來源的舊回覆', timestamp: T0 + 4000, replyToId: null }
    ] });
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', historyFilter: h => !String(h.content).startsWith('!') });
    await demuxer.classify(ch, { id: 'live', authorId: 'bob', content: '無人機圖傳訊號斷線', timestamp: T0 + 5000 }, { historyProvider });

    const entryOf = {}, topicOf = {};
    for (const t of demuxer.listTopics(ch)) {
        for (const e of demuxer.getTopicContext(ch, t.topicId, 20)) { entryOf[e.id] = e; topicOf[e.id] = t.topicId; }
    }
    assert.equal(entryOf.c1, undefined, '被 historyFilter 排除的指令內容');
    assert.equal(entryOf.c2, undefined, '回覆對象被排除的機器人回覆一併略過');
    assert.equal(entryOf.x1, undefined, '其他機器人的訊息略過');
    assert.equal(entryOf.h3, undefined, '沒有 origin 的機器人舊回覆無從歸屬,略過');
    assert.deepEqual([entryOf.h1.origin, entryOf.h2.origin], [P, P], '重播帶入 origin');
    assert.equal(entryOf.h1.authorEndpoint, undefined, '人類訊息無作者端點');
    assert.equal(entryOf.h2.authorEndpoint, 'platform:test', '本機器人舊回覆標記為非人類');
    assert.equal(topicOf.h2, topicOf.h1, '舊回覆經 reply 鏈落在原訊息的話題');
});

test('TopicStore(MemoryTopicStore):無磁碟對稱讀寫與跨實例還原', async () => {
    const store = new MemoryTopicStore();
    const d1 = new TopicDemuxer({ botId: 'ancraftbot', store });
    const t1 = await d1.classify('mem-ch', { id: 'm1', authorId: 'alice', content: '純記憶體儲存驗證', timestamp: T0 });
    await d1.flush('mem-ch');
    assert.deepEqual(store.channels(), ['mem-ch']);

    const d2 = new TopicDemuxer({ botId: 'ancraftbot', store });
    const t2 = await d2.classify('mem-ch', { id: 'm2', authorId: 'bob', content: '另起全新話題不覆蓋', timestamp: T0 + 1000 });
    assert.notEqual(t2, t1);
    assert.equal(d2.listTopics('mem-ch').length, 2);
    assert.equal(d2.getTopicContext('mem-ch', t1, 5)[0].content, '純記憶體儲存驗證');
});

test('TopicStore(FileTopicStore):雙實例異目錄各自獨立讀寫', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-storeA-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-storeB-'));
    try {
        const dA = new TopicDemuxer({ store: new FileTopicStore({ dataDir: dirA }) });
        const dB = new TopicDemuxer({ store: new FileTopicStore({ dataDir: dirB }) });
        await dA.classify('room', { id: 'a1', authorId: 'alice', content: '來自實體甲的訊息', timestamp: T0 });
        await dB.classify('room', { id: 'b1', authorId: 'bob', content: '來自實體乙的訊息', timestamp: T0 });
        await Promise.all([dA.flushAll(), dB.flushAll()]);

        const rA = new TopicDemuxer({ store: new FileTopicStore({ dataDir: dirA }) });
        const rB = new TopicDemuxer({ store: new FileTopicStore({ dataDir: dirB }) });
        await Promise.all([rA.ensureChannel('room'), rB.ensureChannel('room')]);
        assert.equal(rA.getTopicContext('room', rA.listTopics('room')[0].topicId, 5)[0].content, '來自實體甲的訊息');
        assert.equal(rB.getTopicContext('room', rB.listTopics('room')[0].topicId, 5)[0].content, '來自實體乙的訊息');
    } finally {
        fs.rmSync(dirA, { recursive: true, force: true });
        fs.rmSync(dirB, { recursive: true, force: true });
    }
});

// ── 長內容:覆蓋率窗口 ─────────────────────────────────────────
// 合成長文 = 關鍵句 + 固定詞庫的亂數組合(與主題零重疊,以下以斷言確認),不含真實文字。
// 長度對齊真實語料的分佈(只計數):人類訊息 p50≈9、p90≈47、p99≈112、max≈167 字,
// 以及文件上記錄過的 1,205 字書信情境
const LONG_SEEDS = ['散熱風扇的安裝位置在哪裡比較好', '我覺得安裝位置要避開灰塵堆積的地方', '風扇安裝的位置會影響散熱效率'];
const LONG_KEY = '安裝位置決定之後風扇就好裝了';

// 種一個話題(三則種子訊息),再送入待測訊息;回傳落點、判定與當下最佳覆蓋率
async function longScenario(content, demuxerOptions = {}) {
    const seen = [];
    const demuxer = new TopicDemuxer({
        botId: 'ancraftbot', store: new MemoryTopicStore(), ...demuxerOptions,
        onDecision: ({ msg, decision, scores }) => {
            if (msg.id === 'probe') seen.push({ decision, best: scores.length ? Math.max(...scores.map(s => s.coverage)) : 0 });
        }
    });
    let t = T0;
    for (const [i, c] of LONG_SEEDS.entries()) {
        await demuxer.classify('long', { id: `ls${i}`, authorId: `u${i + 1}`, content: c, timestamp: (t += 1000) });
    }
    const topicId = await demuxer.classify('long', { id: 'probe', authorId: 'u4', content, timestamp: (t += 1000) });
    const topics = demuxer.listTopics('long');
    return { topicId, seeded: topics[0].topicId, seen: seen[0], topics };
}

test('coverage:詞數不超過窗口時整則計;超過時取滑動窗口內的最大覆蓋率', () => {
    const keywords = new Set(['甲', '乙', '丙']);
    assert.equal(coverage(['甲', '丁', '戊', '己'], keywords, 4), 0.25);
    // 8 個詞、窗口 4:命中分散在頭尾 —— 任何窗口最多含 1 個命中
    assert.equal(coverage(['甲', '丁', '戊', '己', '庚', '辛', '壬', '丙'], keywords, 4), 0.25);
    // 命中集中在中段:某個窗口含 3 個命中 → 3/4(整則計只有 3/8)
    assert.equal(coverage(['丁', '戊', '乙', '丙', '甲', '丁', '己', '庚'], keywords, 4), 0.75);
    assert.equal(coverage(['丁', '戊', '乙', '丙', '甲', '丁', '己', '庚'], keywords, 0), 0.375, '窗口關閉 = 整則計');
    assert.equal(coverage(['甲'], new Set(), 4), 0, '話題還沒有詞彙');
    assert.equal(coverage([], keywords, 4), 0, '訊息沒有詞彙');
});

test('長內容:同一句關鍵句 —— 短句歸屬原話題,包進 1,200 字長文(開頭 / 中段 / 結尾)同樣歸屬', async () => {
    const topicTerms = new Set(extractTerms(LONG_SEEDS.join() + LONG_KEY));
    const body = prose(7, 1200);
    assert.equal(extractTerms(body).some(t => topicTerms.has(t)), false, '填充語料與主題零重疊');

    const short = await longScenario(LONG_KEY);
    assert.equal(short.seen.decision, 'join');
    assert.equal(short.topicId, short.seeded);

    for (const [label, content] of [['開頭', LONG_KEY + body], ['中段', prose(8, 600) + LONG_KEY + prose(9, 600)], ['結尾', body + LONG_KEY]]) {
        assert.ok(content.length >= 1200, `長文長度(${label})`);
        const r = await longScenario(content);
        assert.equal(r.seen.decision, 'join', `關鍵句在${label}:判定`);
        assert.equal(r.topicId, r.seeded, `關鍵句在${label}:落點`);
        assert.equal(r.topics.filter(t => t.depth > 0).length, 0, `關鍵句在${label}:沒有另起子話題`);
    }
});

test('長內容:覆蓋率窗口關閉時重現稀釋 —— 同一句關鍵句包進長文,覆蓋率被攤薄而落到子話題', async () => {
    const short = await longScenario(LONG_KEY, { coverageWindow: 0 });
    assert.equal(short.seen.decision, 'join');
    assert.ok(short.seen.best >= 0.1, `短句的覆蓋率 ${short.seen.best}`);

    const long = await longScenario(LONG_KEY + prose(7, 1200), { coverageWindow: 0 });
    assert.ok(long.seen.best < 0.02, `長文的覆蓋率 ${long.seen.best} —— 同一句關鍵句被鋪陳攤薄`);
    assert.equal(long.seen.decision, 'spawn-child');
    assert.notEqual(long.topicId, long.seeded);
    // 次數加權(預設)讓種子裡反覆出現的詞證據力略高:攤薄後的覆蓋率仍在門檻(0.1)之下,只是從 0.0084 升到 0.0157;
    // 關掉之後回到 0.01 之下
    const even = await longScenario(LONG_KEY + prose(7, 1200), { coverageWindow: 0, termCountWeighting: 0 });
    assert.ok(even.seen.best < 0.01, `每個詞等重時的覆蓋率 ${even.seen.best}`);
    assert.equal(even.seen.decision, 'spawn-child');
});

test('長內容:沒有重疊的長文照樣開新話題;p99 長度(約 160 字)的訊息同受窗口保護', async () => {
    const none = await longScenario(prose(7, 1200) + '週末想去海邊散步吃烤魚');
    assert.equal(none.seen.decision, 'new');
    assert.equal(none.topics.filter(t => t.depth === 0).length, 2);
    assert.equal(none.topics.filter(t => t.depth > 0).length, 0);

    const p99 = LONG_KEY + prose(11, 146);
    assert.ok(p99.length >= 150 && p99.length < 200, `長度 ${p99.length}`);
    const r = await longScenario(p99);
    assert.equal(r.seen.decision, 'join');
    assert.equal(r.topicId, r.seeded);
});

test('覆蓋率窗口對既有短訊息情境無影響:關閉與預設(24 詞)下,20 則的歸屬與結構完全相同', async () => {
    const run = async (coverageWindow) => {
        const where = [];
        const demuxer = new TopicDemuxer({
            botId: 'ancraftbot', store: new MemoryTopicStore(), coverageWindow,
            onDecision: ({ msg, topicId }) => where.push(`${msg.id}:${topicId}`)
        });
        for (const msg of script) await demuxer.classify('plaza', { ...msg });
        return { where, shape: demuxer.listTopics('plaza').map(t => `${t.topicId}/${t.depth}/${t.msgCount}`) };
    };
    const off = await run(0);
    assert.deepEqual(await run(24), off);
    assert.equal(off.where.length, 20);
});



// ── 活動事件對拆分靜默 ──────────────────────────────────────────
test('活動事件對拆分靜默:每則訊息後各插入一則活動,20 則的歸屬與結構和沒有活動時完全相同', async () => {
    const run = async (withActivities) => {
        // 預設(至少遷走 3 則)下這份語料不拆;設回 2 讓情境含拆分,才驗證得到拆分不被活動干擾
        const demuxer = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), splitMinSize: 2 });
        const where = [];
        const splitMoves = [];
        demuxer.onSplit = ({ movedMsgIds }) => splitMoves.push([...movedMsgIds].sort());
        for (const msg of script) {
            const { topicId } = await demuxer.route('plaza', { ...msg });
            where.push(`${msg.id}:${topicId}`);
            if (!withActivities) continue;
            // 活動落在該則訊息所在的話題,內容帶著彼此相連的詞(pin)—— 若活動參與拆分,
            // 它會佔掉尾窗的位置並自成一群
            await demuxer.appendActivity('plaza', {
                id: `act-${msg.id}`, activity: 'pin', target: msg.id, authorId: 'u9', timestamp: msg.timestamp + 500
            });
        }
        const shape = demuxer.listTopics('plaza').map(t => {
            const entries = demuxer.getTopicContext('plaza', t.topicId, 100);
            return `${t.topicId}/${t.depth}/${entries.filter(e => e.kind !== 'activity').length}`;
        });
        const activities = demuxer.listTopics('plaza')
            .reduce((n, t) => n + demuxer.getTopicContext('plaza', t.topicId, 100).filter(e => e.kind === 'activity').length, 0);
        await demuxer.flushAll();
        return { where, shape, splitMoves, activities };
    };
    const plain = await run(false);
    const withActs = await run(true);
    assert.equal(plain.activities, 0);
    // 歸屬、拆分搬動的訊息、結構(只計話語)完全相同
    assert.deepEqual(withActs.where, plain.where);
    assert.deepEqual(withActs.splitMoves, plain.splitMoves);
    assert.deepEqual(withActs.shape, plain.shape);
    assert.equal(plain.splitMoves.length >= 1, true, '情境本身含拆分,等同於有在驗證拆分不被活動干擾');
    // 20 則活動全部留在話題裡
    assert.equal(withActs.activities, 20);
});
