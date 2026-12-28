// TaskStore 隔離測試（node:test，零外部依賴）
// 執行：node --test --test-isolation=none test/agent-composition-store.test.js

import './_no-net.js';
import './_env.js';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { MemoryTaskStore, FileTaskStore, jsonCopy } from '../extensions/agent/store.mjs';

// 在系統暫存區建立隔離的臨時目錄，測試結束後清理。
function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `up70-agent-store-${label}-`));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

const sampleTasks = [
  { id: 't1', title: 'first', done: false },
  { id: 't2', title: 'second', meta: { nested: true } },
];

test('jsonCopy: 純 JSON 值深拷貝、修改結果不影響來源', () => {
  const src = { a: [1, { b: 'x' }], n: null, t: true, f: 1.5 };
  const out = jsonCopy(src);
  assert.deepEqual(out, src);
  out.a[1].b = 'y';
  assert.equal(src.a[1].b, 'x');
});

test('jsonCopy: 拒絕 undefined / 函式 / symbol / non-finite / BigInt', () => {
  const cycle = {};
  cycle.next = cycle;
  for (const bad of [
    cycle,
    undefined,
    () => {},
    Symbol('s'),
    NaN,
    Infinity,
    10n,
    { x: undefined },
    [NaN],
    Array(2),
    { get x() { throw new Error('不該讀取'); } },
    { [Symbol('key')]: true },
    new Map(),
  ]) {
    assert.throws(() => jsonCopy(bad), (e) => e.code === 'ERR_INVALID_TASKS');
  }
});

test('MemoryTaskStore: 初始載入回 revision 0 與空陣列', async () => {
  assert.deepEqual(await new MemoryTaskStore().load('agent-a'), { revision: 0, tasks: [] });
});

test('MemoryTaskStore: save 回遞增 revision，load 回快照且隔離', async () => {
  const store = new MemoryTaskStore();
  assert.equal(await store.save('agent-a', 0, sampleTasks), 1);
  const snap = await store.load('agent-a');
  assert.deepEqual(snap, { revision: 1, tasks: sampleTasks });
  snap.tasks.push({ id: 'rogue' });
  snap.tasks[0].done = true;
  const again = await store.load('agent-a');
  assert.equal(again.tasks.length, 2);
  assert.equal(again.tasks[0].done, false);
});

test('MemoryTaskStore: agentId 隔離', async () => {
  const store = new MemoryTaskStore();
  await store.save('agent-a', 0, sampleTasks);
  assert.deepEqual(await store.load('agent-b'), { revision: 0, tasks: [] });
});

test('MemoryTaskStore: CAS 衝突丟 ERR_AGENT_CONFLICT', async () => {
  const store = new MemoryTaskStore();
  await store.save('agent-a', 0, sampleTasks);
  await assert.rejects(
    () => store.save('agent-a', 0, [{ id: 'x' }]),
    (e) => e.code === 'ERR_AGENT_CONFLICT',
  );
});

test('兩種 store: 重複 id、非字串 id、格式錯誤、非 JSON 內容被拒', async () => {
  const dir = makeTempDir('reject');
  try {
    const cases = [
      [{ id: 'x' }, { id: 'x' }], // 重複 id
      [{ get id() { throw new Error('不該讀取'); } }],
      [{ id: 7 }], // id 非字串
      [{ nope: 1 }], // 缺 id
      [{ id: 'x', when: new Date() }], // 非 JSON 值
      [{ id: 'x', fn: () => 1 }], // 函式
      [{ id: 'x', v: NaN }], // non-finite
      'not-an-array',
    ];
    for (const store of [new MemoryTaskStore(), new FileTaskStore(dir)]) {
      await assert.rejects(store.load(''), { code: 'ERR_INVALID_TASKS' });
      await assert.rejects(store.save('', 0, []), { code: 'ERR_INVALID_TASKS' });
      for (const tasks of cases) {
        await assert.rejects(() => store.save('a', 0, tasks), (e) => e.code === 'ERR_INVALID_TASKS');
      }
    }
  } finally {
    cleanup(dir);
  }
});

test('FileTaskStore: 初始載入、持久化、跨實例可見', async () => {
  const dir = makeTempDir('basic');
  try {
    const store = new FileTaskStore(dir);
    assert.deepEqual(await store.load('agent-a'), { revision: 0, tasks: [] });
    assert.equal(await store.save('agent-a', 0, sampleTasks), 1);
    assert.equal(await store.save('agent-a', 1, sampleTasks.concat([{ id: 't3' }])), 2);
    const snap = await new FileTaskStore(dir).load('agent-a');
    assert.deepEqual(snap, { revision: 2, tasks: sampleTasks.concat([{ id: 't3' }]) });
  } finally {
    cleanup(dir);
  }
});

test('FileTaskStore: 快照隔離（load 深拷貝）與 agentId 隔離', async () => {
  const dir = makeTempDir('isolation');
  try {
    const store = new FileTaskStore(dir);
    await store.save('agent-a', 0, sampleTasks);
    const snap = await store.load('agent-a');
    snap.tasks[0].done = true;
    snap.tasks.pop();
    const again = await store.load('agent-a');
    assert.equal(again.tasks.length, 2);
    assert.equal(again.tasks[0].done, false);
    assert.deepEqual(await store.load('agent-b'), { revision: 0, tasks: [] });
  } finally {
    cleanup(dir);
  }
});

test('FileTaskStore: CAS 衝突丟 ERR_AGENT_CONFLICT，不覆蓋資料', async () => {
  const dir = makeTempDir('cas');
  try {
    const store = new FileTaskStore(dir);
    await store.save('agent-a', 0, sampleTasks);
    await assert.rejects(
      () => store.save('agent-a', 0, [{ id: 'hijack' }]),
      (e) => e.code === 'ERR_AGENT_CONFLICT',
    );
    assert.deepEqual(await store.load('agent-a'), { revision: 1, tasks: sampleTasks });
  } finally {
    cleanup(dir);
  }
});

test('FileTaskStore: 檔名安全 — 特殊 agentId 不產生路徑穿越', async () => {
  const dir = makeTempDir('safety');
  try {
    const store = new FileTaskStore(dir);
    await store.save('..\\..\\evil', 0, [{ id: 'e1' }]);
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^agent-[0-9a-f]+\.json$/);
    assert.equal((await store.load('..\\..\\evil')).tasks[0].id, 'e1');
  } finally {
    cleanup(dir);
  }
});

// 依 store 的 checksum 公式重算，用於偽造「欄位正確但內容被改」的損毀檔。
function recomputeChecksum(agentId, revision, tasks) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ agentId, revision, tasks }), 'utf8')
    .digest('hex');
}

test('FileTaskStore: 損毀偵測 — 非 JSON、結構錯誤、checksum 不符、agentId 不符', async () => {
  const dir = makeTempDir('corrupt');
  try {
    const store = new FileTaskStore(dir);
    await store.save('agent-a', 0, sampleTasks);
    const file = path.join(dir, fs.readdirSync(dir)[0]);
    const reject = () => assert.rejects(() => store.load('agent-a'), (e) => e.code === 'ERR_INVALID_TASKS');

    fs.writeFileSync(file, 'not json at all', 'utf8');
    await reject();

    fs.writeFileSync(file, JSON.stringify({ revision: 3, tasks: [] }), 'utf8');
    await reject();

    // 重建有效快照；正文被改 → checksum 不符
    fs.rmSync(file);
    await store.save('agent-a', 0, sampleTasks);
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    payload.tasks.push({ id: 'tampered' });
    fs.writeFileSync(file, JSON.stringify(payload), 'utf8');
    await reject();

    // agentId 被單獨竄改（checksum 同步重算）：載入時以請求的 agentId 比對拒絕
    const swapped = JSON.parse(fs.readFileSync(file, 'utf8'));
    swapped.agentId = 'agent-b';
    swapped.checksum = recomputeChecksum('agent-b', swapped.revision, swapped.tasks);
    fs.writeFileSync(file, JSON.stringify(swapped), 'utf8');
    await reject();
    assert.equal((await store.load('agent-b')).revision, 0); // 不會誤讀成 agent-b 的快照
  } finally {
    cleanup(dir);
  }
});

test('FileTaskStore: 損毀後 save 必須失敗（不覆蓋既有狀態），且不留暫存檔', async () => {
  const dir = makeTempDir('corrupt-save');
  try {
    const store = new FileTaskStore(dir);
    await store.save('agent-a', 0, sampleTasks);
    const file = path.join(dir, fs.readdirSync(dir)[0]);
    fs.writeFileSync(file, '{"format":"agent-tasks-snapshot"}', 'utf8'); // 缺 revision
    await assert.rejects(
      () => store.save('agent-a', 1, [{ id: 'n1' }]),
      (e) => e.code === 'ERR_INVALID_TASKS',
    );
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  } finally {
    cleanup(dir);
  }
});

test('FileTaskStore: 錯誤訊息不含資料正文與檔名', async () => {
  const dir = makeTempDir('messages');
  try {
    const store = new FileTaskStore(dir);
    await store.save('secret-agent', 0, sampleTasks);
    const file = path.join(dir, fs.readdirSync(dir)[0]);
    fs.writeFileSync(file, 'not json', 'utf8');
    await assert.rejects(() => store.load('secret-agent'), (e) => {
      const msg = String(e.message);
      return !msg.includes('SECRET') && !msg.includes('first') && !msg.includes(file) && !msg.includes('.json');
    });
    const secret = 'SECRET-CONTENT-XYZ';
    await assert.rejects(
      () => store.save('a', 0, [{ id: 'dup', note: secret }, { id: 'dup' }]),
      (e) => !String(e.message).includes(secret),
    );
  } finally {
    cleanup(dir);
  }
});

test('FileTaskStore: 同行程多實例寫入被序列化（revision 互不相同且連續耗盡）', async () => {
  const dir = makeTempDir('serialize');
  try {
    const stores = [new FileTaskStore(dir), new FileTaskStore(dir)];
    // 每個實例以 load→save 重試搶鎖寫入，共 40 次成功
    const jobs = [];
    for (const store of stores) {
      for (let i = 0; i < 20; i++) {
        jobs.push(
          (async () => {
            for (let attempt = 0; attempt < 500; attempt++) {
              const { revision } = await store.load('shared');
              try {
                return await store.save('shared', revision, sampleTasks);
              } catch (e) {
                if (e.code !== 'ERR_AGENT_CONFLICT') throw e;
              }
            }
            throw new Error('no progress');
          })(),
        );
      }
    }
    const revisions = await Promise.all(jobs);
    assert.equal(new Set(revisions).size, revisions.length);
    const snap = await stores[1].load('shared');
    assert.equal(snap.revision, 40);
    assert.equal(new Set(revisions).has(snap.revision), true);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  } finally {
    cleanup(dir);
  }
});
