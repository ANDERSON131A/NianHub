// 能力註冊表（CapabilityRegistry）單元測試：涵蓋註冊、查詢、熱替換、拔除防呆與事件通知。
import './_no-net.js';
import './_env.js';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { CapabilityRegistry } from '../extensions/agent/registry.mjs';

const NAME = 'cap.a-1';
const run = async () => 'ok';

// 建立一個帶預設提供者的註冊表，方便各測試重複使用。
function fresh() {
  const r = new CapabilityRegistry();
  const off = r.register(NAME, { version: '1.0.0', run });
  return { r, off };
}

test('實例彼此獨立：兩個註冊表註冊同名提供者互不影響', () => {
  const a = new CapabilityRegistry();
  const b = new CapabilityRegistry();
  a.register(NAME, { version: '1.0.0', run });
  assert.equal(b.get(NAME), undefined);
  b.register(NAME, { version: '2.0.0', run: async () => 'b' });
  assert.equal(a.get(NAME).version, '1.0.0');
  assert.equal(b.get(NAME).version, '2.0.0');
});

test('register 回傳解除函式；拔除後 get 回傳 undefined，重複拔除回傳 false', () => {
  const { r, off } = fresh();
  assert.equal(off(), true);
  assert.equal(r.get(NAME), undefined);
  assert.equal(off(), false);
});

test('get 回傳不可變且保有穩定引用的描述物件，含 retrySafe 預設值', () => {
  const { r } = fresh();
  const d1 = r.get(NAME);
  const d2 = r.get(NAME);
  assert.equal(d1, d2); // 穩定物件引用
  assert.throws(() => { d1.version = '9.9.9'; }, TypeError); // 凍結、不可變
  assert.deepEqual(
    Object.keys(d1).sort(),
    ['name', 'retrySafe', 'run', 'version'],
  );
  assert.equal(d1.retrySafe, false);
  assert.equal(d1.run, run); // run 原樣透傳，未包裝
});

test('list() 回傳無函式、無額外欄位的描述陣列，且為副本', () => {
  const { r } = fresh();
  r.register('b', { version: '2.0.0', run: async () => 'b', retrySafe: true });
  const list = r.list();
  assert.equal(list.length, 2);
  for (const d of list) {
    assert.deepEqual(Object.keys(d).sort(), ['name', 'retrySafe', 'version']);
    assert.ok(!('run' in d));
    assert.equal(Object.isFrozen(d), false); // 副本，可自由使用
  }
  list.length = 0;
  assert.equal(r.list().length, 2); // 內部狀態不受外部陣列操作影響
});

test('禁止重複註冊同名提供者', () => {
  const { r } = fresh();
  assert.throws(() => r.register(NAME, { version: '2.0.0', run }), Error);
});

test('拒絕無版本、非字串版本、非布林 retrySafe、非函式 run、不合法名稱', () => {
  const r = new CapabilityRegistry();
  const bad = [
    () => r.register(NAME, { run }), // 無版本
    () => r.register(NAME, { version: 1, run }), // 非字串版本
    () => r.register(NAME, { version: '1.0.0' }), // 無 run
    () => r.register(NAME, { version: '1.0.0', run, retrySafe: 1 }), // 非布林 retrySafe
    () => r.register('', { version: '1.0.0', run }), // 空名稱
    () => r.register('-x', { version: '1.0.0', run }), // 首字元不合法
    () => r.register('a'.repeat(65), { version: '1.0.0', run }), // 超長
  ];
  for (const fn of bad) assert.throws(fn, Error);
});

test('拒絕不合法設定時，錯誤訊息不含傳入值', () => {
  const r = new CapabilityRegistry();
  try {
    r.register(NAME, { version: 'bad version!', run });
    assert.fail('應該拋出錯誤');
  } catch (err) {
    assert.equal(err.message.includes('bad version!'), false);
    assert.equal(err.message.includes(NAME), false);
  }
});

test('replace 支援熱替換：版本必須不同、目標必須存在', () => {
  const { r } = fresh();
  const off2 = r.replace(NAME, { version: '2.0.0', run: async () => 'v2', retrySafe: true });
  assert.equal(r.get(NAME).version, '2.0.0');
  assert.equal(r.get(NAME).retrySafe, true);
  assert.notEqual(r.get(NAME), undefined);
  // 同版本替換被拒絕
  assert.throws(() => r.replace(NAME, { version: '2.0.0', run }), Error);
  // 替換不存在的目標被拒絕
  assert.throws(() => r.replace('missing', { version: '1.0.0', run }), Error);
  // 新憑證可正常拔除
  assert.equal(off2(), true);
});

test('舊解除函式不可卸下熱替換後的新提供者', () => {
  const { r, off } = fresh();
  r.replace(NAME, { version: '2.0.0', run });
  assert.equal(off(), false); // 舊憑證失效
  assert.equal(r.get(NAME).version, '2.0.0'); // 新提供者仍在
  assert.equal(r.get(NAME) !== undefined, true);
});

test('subscribe：register / replace / remove 皆同步通知，含 name 與 type', () => {
  const { r, off } = fresh();
  const events = [];
  const unsub = r.subscribe((e) => events.push(e));
  r.register('n1', { version: '1.0.0', run });
  const offNew = r.replace(NAME, { version: '2.0.0', run });
  offNew();
  assert.deepEqual(events, [
    { name: 'n1', type: 'register' },
    { name: NAME, type: 'replace' },
    { name: NAME, type: 'remove' },
  ]);
  // 取消訂閱後不再收到事件
  assert.equal(unsub(), true);
  r.register('n2', { version: '1.0.0', run });
  assert.equal(events.length, 3);
  assert.equal(unsub(), false);
});

test('監聽器同步異常被隔離：不影響註冊流程與其他監聽器', () => {
  const r = new CapabilityRegistry();
  const good = [];
  r.subscribe(() => { throw new Error('boom'); });
  r.subscribe((e) => good.push(e));
  const off = r.register('x', { version: '1.0.0', run });
  off();
  assert.deepEqual(good, [
    { name: 'x', type: 'register' },
    { name: 'x', type: 'remove' },
  ]);
});

test('監聽器非同步 rejection 被隔離：不觸發未處理錯誤', async () => {
  const r = new CapabilityRegistry();
  const good = [];
  r.subscribe(async () => { throw new Error('async boom'); });
  r.subscribe((e) => good.push(e.type));
  r.register('x', { version: '1.0.0', run });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(good, ['register']);
});

test('通知使用監聽器快照：發射期間取消訂閱與新增皆不影響本輪迭代', () => {
  const r = new CapabilityRegistry();
  const seen = [];
  let offSelf;
  offSelf = r.subscribe((e) => {
    seen.push(e.type);
    offSelf(); // 發射期間自我拔除
  });
  r.subscribe(() => {
    // 發射期間新增的監聽器，本輪不被通知
    r.subscribe((e) => seen.push(`late:${e.type}`));
  });
  r.register('x', { version: '1.0.0', run });
  assert.deepEqual(seen, ['register']);
  r.register('y', { version: '1.0.0', run });
  // 自我拔除者不再收到；期間新增者從下一輪開始收到
  assert.deepEqual(seen, ['register', 'late:register']);
});
