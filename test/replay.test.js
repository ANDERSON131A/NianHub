// replay.test.js — 重放工具:語料涵蓋、釘值、比較、讀檔、隱私與 CLI
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ContextBoxFile from '../src/core/box/ContextBoxFile.js';
import BoxReader from '../src/core/box/BoxReader.js';
import { BufferRandomReader } from '../src/core/box/RandomReader.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { loadChannel, replay, digestOf, diffStructures, renderReport, hushed } from '../tools/replay.mjs';
import { syntheticEntries } from './_synthetic.js';
import { TEST_DATA_DIR } from './_env.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools', 'replay.mjs');

// 釘值以 2026-12-06 的分群實作(3.2 策略分層之前)算出:分群實作的任何重構,
// 都必須讓同一份合成語料的話題結構摘要一字不差。
// 2026-12-16 採用四項分群調整之後預設行為變了(子話題重建詞彙、拆分至少遷走 3 則、詞彙只取人類訊息、次數加權):
//   · 現況另釘一份(PINNED)。與採用前相比:種子 1 的拆分 7 → 4、話題 20(12 頂層 + 8 子)→ 16(11 + 5)、
//     歸檔 18 → 14;種子 2 的拆分 19 → 9。逐則判定只有 new / join / answer 互有消長(12 / 169 / 46 → 11 / 171 / 45),
//     reply、tag、spawn-child、activity、dedup 不變 —— 主要差異是拆分變少,來源是「兩則就拆」改為三則
//   · 舊釘值沒有作廢:四項設回採用前的值,必須一字不差地重現(PINNED_LEGACY)—— 證明關掉之後走的是原本的路徑
const LEGACY = { childVocabularyRebuild: 0, splitMinSize: 2, humanOnlyKeywords: 0, termCountWeighting: 0 };
const PINNED = {
    '1/all': {
        digest: 'a86043d5dee275eba47dd1815b361aa7e3bc0c6c6474f1188e76fa9c8c8fcd3f',
        decisions: { new: 11, join: 171, answer: 45, reply: 66, tag: 25, 'spawn-child': 1, activity: 29, dedup: 12 },
        topics: { total: 16, topLevel: 11, child: 5, archived: 14 },
        splits: 4
    },
    '1/human': { digest: '140841c32574a2281a25b21bf14f41f118301ca8edf9ee693294de325427300a', skipped: 9 },
    '2/all': { digest: '00122bca9d9fb3668abaf0911e375cc586c9dd947bca4f1b00cd97ca18791209', splits: 9 }
};
const PINNED_LEGACY = {
    '1/all': {
        digest: '502fa05b5c430c5e716b617c7f27012a1d4480312d826789802d55b7511e7802',
        decisions: { new: 12, join: 169, answer: 46, reply: 66, tag: 25, 'spawn-child': 1, activity: 29, dedup: 12 },
        topics: { total: 20, topLevel: 12, child: 8, archived: 18 },
        splits: 7
    },
    '1/human': { digest: '4140f3ea06531efe4d67fce5d5d46e184b6260dcd6366e02a70420c65780bc02', skipped: 9 },
    '2/all': { digest: '8bf46e8dc3a4effef32be3930ddefc6ce2f089248a22d7b15eec9e1720dad31f', splits: 19 }
};

function assertPinned(r, want, label) {
    assert.equal(r.digest, want.digest, `${label}的結構摘要變了 —— 分群行為與釘值時不同`);
    if (want.decisions) assert.deepEqual(r.stats.decisions, want.decisions);
    if (want.topics) assert.deepEqual(r.stats.topics, want.topics);
    if (want.splits !== undefined) assert.equal(r.stats.splits.count, want.splits);
    if (want.skipped !== undefined) assert.equal(r.stats.skipped, want.skipped);
}

test('合成語料涵蓋:可達的六種判定、拆分、歸檔、活動、重複與端點回覆都出現', async () => {
    const r = await replay(syntheticEntries(1), { channelId: 'syn' });
    const d = r.stats.decisions;
    for (const kind of ['new', 'join', 'spawn-child', 'reply', 'tag', 'answer', 'activity', 'dedup']) {
        assert.ok(d[kind] > 0, `判定 ${kind} 未出現`);
    }
    assert.ok(r.stats.splits.count >= 2, '拆分次數');
    assert.ok(r.stats.topics.child >= 2 && r.stats.topics.topLevel >= 3, '頂層與子話題');
    assert.ok(r.stats.topics.archived >= 1, '歸檔未出現');
    assert.ok(r.stats.lexical.total > 0 && r.stats.lexical.single > 0, '詞彙歸併統計');
    // join-child 分支現行走不到:argmax 本身就涵蓋子話題,覆蓋最高的子話題直接以 join 落檔(落點相同)
    assert.equal(d['join-child'], undefined);
    const human = await replay(syntheticEntries(1), { mode: 'human', channelId: 'syn' });
    assert.ok(human.stats.skipped > 0, '語料沒有端點回覆');
});

test('釘值:同一份合成語料的話題結構摘要(現況 = 2026-12-16 採用四項之後)', async () => {
    for (const [key, want] of Object.entries(PINNED)) {
        const [seed, mode] = key.split('/');
        const r = await replay(syntheticEntries(Number(seed)), { mode, channelId: 'syn' });
        assertPinned(r, want, `種子 ${seed}(${mode})`);
    }
});

test('採用前的釘值:四項設回採用前的值,摘要回到 2026-12-06 算出的那一份', async () => {
    for (const [key, want] of Object.entries(PINNED_LEGACY)) {
        const [seed, mode] = key.split('/');
        const r = await replay(syntheticEntries(Number(seed)), { mode, channelId: 'syn', params: LEGACY });
        assertPinned(r, want, `種子 ${seed}(${mode}),採用前`);
    }
    // 採用的影響就在分群:同一份語料換了預設值,摘要必定不同(否則上面兩段什麼都沒證明)
    const entries = syntheticEntries(1);
    assert.notEqual((await replay(entries, { channelId: 'syn' })).digest, (await replay(entries, { channelId: 'syn', params: LEGACY })).digest);
});

test('同一份輸入重跑兩次摘要相同;參數改變結構', async () => {
    const entries = syntheticEntries(3);
    const a = await replay(entries, { channelId: 'syn' });
    const b = await replay(entries, { channelId: 'syn' });
    assert.equal(a.digest, b.digest);
    assert.equal(diffStructures(a.structure, b.structure).identical, true);

    const flat = await replay(entries, { params: { maxDepth: 1 }, channelId: 'syn' });
    assert.equal(flat.stats.topics.child, 0, '層級上限 1 → 沒有子話題');
    assert.equal(flat.stats.splits.count, 0, '層級上限 1 → 沒有拆分');
    assert.notEqual(flat.digest, a.digest);
    assert.equal(diffStructures(a.structure, flat.structure).samePartition, false);
});

test('--entries human 略過端點的回覆', async () => {
    const entries = syntheticEntries(2);
    const endpoints = entries.filter(e => e.authorEndpoint).length;
    const all = await replay(entries, { channelId: 'syn' });
    const human = await replay(entries, { mode: 'human', channelId: 'syn' });
    assert.ok(endpoints > 0, '語料沒有端點回覆');
    assert.equal(all.stats.skipped, 0);
    assert.equal(human.stats.skipped, endpoints);
    assert.equal(human.stats.routed, entries.length - endpoints);
    assert.notEqual(human.digest, all.digest);
});

test('比較:相同、移動一則、只改編號、訊息消失', () => {
    const A = { topics: [
        { topicId: 't1', depth: 0, parentId: '', archived: false, createdAt: 1, lastActiveAt: 3, msgIds: ['a', 'b', 'c'] },
        { topicId: 't2', depth: 0, parentId: '', archived: false, createdAt: 2, lastActiveAt: 2, msgIds: ['d'] }
    ] };
    assert.equal(diffStructures(A, structuredClone(A)).identical, true);

    const moved = structuredClone(A);
    moved.topics[0].msgIds = ['a', 'b'];
    moved.topics[1].msgIds.push('c');
    const d1 = diffStructures(A, moved);
    assert.equal(d1.identical, false);
    assert.equal(d1.moved, 1);
    assert.equal(d1.samePartition, false, '有訊息換組 → 分割不同');

    const renumbered = { topics: [{ ...A.topics[0], topicId: 't9' }, A.topics[1]] };
    const d2 = diffStructures(A, renumbered);
    assert.equal(d2.identical, false);
    assert.equal(d2.samePartition, true, '只改話題編號 → 分割相同');

    const gone = structuredClone(A);
    gone.topics[1].msgIds = [];
    assert.equal(diffStructures(A, gone).onlyA, 1);

    // 摘要對訊息順序、層級與歸檔狀態都敏感
    const reordered = structuredClone(A);
    reordered.topics[0].msgIds = ['b', 'a', 'c'];
    assert.notEqual(digestOf(reordered), digestOf(A));
    const archived = structuredClone(A);
    archived.topics[0].archived = true;
    assert.notEqual(digestOf(archived), digestOf(A));
});

test('讀 .cbox:依時間舊 → 新、帶擴充欄位、來源檔不被改寫', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'replay-'));
    await ContextBoxFile.saveTopics('general', [
        { topicId: 't1', depth: 0, parentId: '', createdAt: 1, lastActiveAt: 30, participants: ['alice'], msgs: [
            { id: 'c', authorId: 'alice', content: '丙', timestamp: 30, replyToId: null },
            { id: 'a', authorId: 'alice', content: '甲', timestamp: 10, replyToId: null }
        ] },
        { topicId: 't2', depth: 0, parentId: '', createdAt: 5, lastActiveAt: 20, participants: [], msgs: [
            { id: 'b', authorId: 'bob', content: '加入:乙', timestamp: 20, kind: 'activity', activity: 'join', target: 'a' }
        ] }
    ], 30, { dataDir: dir });
    const file = path.join(dir, 'general.cbox');
    const before = fs.readFileSync(file);

    const { channelId, entries } = await loadChannel({ file });
    assert.equal(channelId, 'general');
    assert.deepEqual(entries.map(e => e.id), ['a', 'b', 'c'], '依時間舊 → 新');
    assert.equal(entries[0].replyToId, null);
    assert.equal(entries[1].kind, 'activity');
    assert.equal(entries[1].activity, 'join');
    assert.deepEqual(fs.readFileSync(file), before, '來源檔唯讀');

    const byId = await loadChannel({ channelId: 'general', dataDir: dir });
    assert.equal(byId.entries.length, 3);
    await assert.rejects(loadChannel({}), /缺少頻道/);
});

test('隱私:輸出與攔截下的 console 都不含語料內容', async () => {
    const entries = syntheticEntries(1);
    const SENTINEL = '哨兵專用字串KX9';                       // 只出現在語料裡的獨特字串
    entries[5].content += SENTINEL;
    const seen = [];
    const slots = ['log', 'info', 'warn', 'error'];
    const saved = slots.map(s => console[s]);
    slots.forEach(s => { console[s] = (...args) => seen.push(args.map(String).join(' ')); });
    let r;
    try { r = await replay(entries, { channelId: 'syn' }); }
    finally { slots.forEach((s, i) => { console[s] = saved[i]; }); }
    assert.deepEqual(seen, [], '重放期間不得有任何 console 輸出');

    const outputs = [
        renderReport({ channelId: 'syn', total: entries.length, mode: 'all', params: {}, result: r }),
        JSON.stringify(r.structure), r.digest
    ].join('\n');
    assert.equal(outputs.includes(SENTINEL), false);
    assert.match(outputs, /只含統計/);
    // 語料裡每則內容的開頭都不得出現(詞彙是內容的片段)
    for (const e of entries) {
        const head = String(e.content ?? '').slice(0, 6);
        if (head) assert.equal(outputs.includes(head), false, '輸出含有訊息內容的片段');
    }
});

test('CLI:--set 未知鍵 → 2;--compare 相同 → 0、不同 → 1;--out 與 --json 的摘要一致', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'replay-cli-'));
    // 以真實的落盤流程產生 .cbox:route 進檔案儲存再 flush(拆分日誌帶語料的文字片段,攔下)
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', dataDir: dir });
    const corpus = syntheticEntries(7, { count: 60 });
    await hushed(async () => {
        for (const e of corpus) await demuxer.route('syn', e);
        await demuxer.flushAll();
    });
    const file = path.join(dir, 'syn.cbox');
    assert.ok(fs.existsSync(file));

    const run = args => spawnSync(process.execPath, [TOOL, ...args], {
        cwd: ROOT, encoding: 'utf8', env: { ...process.env, UP70_DATA_DIR: dir }
    });
    assert.equal(run(['--help']).status, 0);
    assert.equal(run([]).status, 2);
    const bad = run(['--set', 'nonsense=1', file]);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /未知的路由參數:nonsense/);
    assert.equal(run([file, '--set', 'joinThreshold=abc']).status, 2);
    assert.equal(run([file, '--entries', 'bots']).status, 2);

    const a = path.join(dir, 'a.json'), b = path.join(dir, 'b.json'), c = path.join(dir, 'c.json');
    const first = run([file, '--out', a, '--entries', 'human']);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /結構摘要/);
    assert.equal(first.stdout.includes('[TopicDemuxer]'), false, '核心日誌不得混入輸出');
    assert.equal(run([file, '--out', b, '--entries', 'human']).status, 0);
    const same = run(['--compare', a, b]);
    assert.equal(same.status, 0, same.stdout);
    const other = run([file, '--out', c, '--set', 'maxDepth=1']);
    assert.equal(other.status, 0);
    const differs = run(['--compare', a, c]);
    assert.equal(differs.status, 1);
    assert.match(differs.stdout, /兩份結構不同/);

    const asJson = JSON.parse(run([file, '--json', '--set', 'maxDepth=1']).stdout);
    assert.equal(asJson.digest, JSON.parse(fs.readFileSync(c, 'utf8')).digest);
    assert.equal(asJson.digest.includes(corpus[0].content.slice(0, 6)), false);
});

test('容器檔有損壞:loadChannel 帶回 damage,CLI 在報表前說明「只涵蓋讀得到的內容」', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'replay-dmg-'));
    await ContextBoxFile.saveTopics('general', [
        { topicId: 't1', depth: 0, parentId: '', createdAt: 1, lastActiveAt: 20, participants: [], msgs: [
            { id: 'a', authorId: 'alice', content: '甲', timestamp: 10 }, { id: 'b', authorId: 'bob', content: '乙', timestamp: 20 }] },
        { topicId: 't2', depth: 0, parentId: '', createdAt: 5, lastActiveAt: 30, participants: [], msgs: [
            { id: 'c', authorId: 'carol', content: '丙', timestamp: 30 }] }
    ], 30, { dataDir: dir });
    const file = path.join(dir, 'general.cbox');
    const run = args => spawnSync(process.execPath, [TOOL, ...args], {
        cwd: ROOT, encoding: 'utf8', env: { ...process.env, UP70_DATA_DIR: dir }
    });

    // 完好:damage 是 null、總和檢查對得上,輸出裡沒有提醒
    const whole = await loadChannel({ file });
    assert.equal(whole.damage, null);
    assert.equal(whole.integrity, 'ok');
    const quiet = run([file]);
    assert.equal(quiet.stderr.includes('容器檔有損壞'), false);
    assert.equal(quiet.stderr.includes('總和檢查'), false);
    const full = fs.readFileSync(file);

    // 截斷:檔尾被切掉,一個話題都讀不到 —— 工具說明原因,結束碼仍是 0(統計照常輸出),來源檔不被改寫
    fs.writeFileSync(file, full.subarray(0, 40));
    const before = fs.readFileSync(file);
    const loaded = await loadChannel({ file });
    assert.match(loaded.damage.issues.join(' '), /頂層掃描在第 0 個位元組提前停止/);
    assert.equal(loaded.entries.length, 0);
    assert.equal(loaded.integrity, 'unverified');
    const out = run([file, '--json']);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stderr, /只涵蓋讀得到的內容/);
    assert.equal(JSON.parse(out.stdout).integrity, 'unverified');
    assert.match(JSON.parse(out.stdout).damage.issues.join(' '), /提前停止/);
    assert.deepEqual(fs.readFileSync(file), before, '來源檔唯讀');
});

test('總和檢查:位元組被改過 → 報表說對不上;還沒有總和檢查的舊檔 → 說未驗證、照常重放', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_DATA_DIR, 'replay-sum-'));
    await ContextBoxFile.saveTopics('general', [
        { topicId: 't1', depth: 0, parentId: '', createdAt: 1, lastActiveAt: 20, participants: [], msgs: [
            { id: 'a', authorId: 'alice', content: '甲', timestamp: 10 }, { id: 'b', authorId: 'bob', content: '乙', timestamp: 20 }] }
    ], 20, { dataDir: dir });
    const file = path.join(dir, 'general.cbox');
    const run = args => spawnSync(process.execPath, [TOOL, ...args], {
        cwd: ROOT, encoding: 'utf8', env: { ...process.env, UP70_DATA_DIR: dir }
    });
    const full = fs.readFileSync(file);

    // 改一個位元組:結構讀得到、總和檢查對不上 —— 說明在報表之前,結構摘要與完好時相同
    const flipped = Buffer.from(full);
    flipped[flipped.length - 2] ^= 0x01;
    fs.writeFileSync(file, flipped);
    const broken = await loadChannel({ file });
    assert.equal(broken.integrity, 'mismatch');
    assert.equal(broken.entries.length, 2);
    const bad = run([file, '--json']);
    assert.equal(bad.status, 0, bad.stderr);
    assert.match(bad.stderr, /只涵蓋讀得到的內容:總和檢查不符/);
    assert.equal(JSON.parse(bad.stdout).integrity, 'mismatch');
    assert.equal(JSON.parse(bad.stdout).digest, (await replay(broken.entries)).digest);

    // 舊檔(沒有總和檢查):不是損壞,照常重放;提醒一句沒有驗證過
    const [, check] = await BoxReader.fromReader(BufferRandomReader.from(full)).scanLevel();
    fs.writeFileSync(file, full.subarray(0, check.offset));
    const old = await loadChannel({ file });
    assert.equal(old.integrity, 'unverified');
    assert.equal(old.damage, null);
    const aged = run([file, '--json']);
    assert.equal(aged.status, 0, aged.stderr);
    assert.match(aged.stderr, /還沒有總和檢查/);
    assert.equal(aged.stderr.includes('容器檔有損壞'), false);
    const report = JSON.parse(aged.stdout);
    assert.equal(report.integrity, 'unverified');
    assert.equal(report.digest, JSON.parse(bad.stdout).digest, '內容相同,結構摘要就相同');
});
