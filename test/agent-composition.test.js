import './_no-net.js';
import { TEST_DATA_DIR } from './_env.js';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { TRANSPORT_API } from 'up70';
import { openAgent } from '../extensions/agent/runtime.mjs';
import { CapabilityRegistry } from '../extensions/agent/registry.mjs';
import { MemoryTaskStore, FileTaskStore } from '../extensions/agent/store.mjs';
import { allowList, sequence, continuePlan, RetryableError } from '../extensions/agent/components.mjs';
import { createEventCodec } from '../extensions/agent/ancp.mjs';

const request = { source: 'desk', principal: 'person-1', requestId: 'request-1', goal: { query: '私有內容' } };
const call = () => ({ kind: 'call', name: 'work', args: { param: 7 } });
const rule = { principal: 'person-1', source: 'desk', name: 'work', version: '1' };
const approval = allowList([{ ...rule, mode: 'approve' }]);
const allowed = allowList([{ ...rule, mode: 'allow' }]);
const latest = (agent, id) => agent.get(id).events.at(-1).id;
const error = suffix => ({ code: `ERR_AGENT_${suffix}` });

function options(run = () => 7, patch = {}) {
    const registry = patch.registry ?? new CapabilityRegistry();
    if (!patch.registry) registry.register('work', { version: '1', run });
    return { agentId: 'demo', registry, plan: call, authorize: allowed, ...patch };
}

async function open(t, config) {
    const agent = await openAgent(config);
    t.after(() => agent.close());
    return agent;
}

async function submit(agent, patch = {}) {
    const id = await agent.submit({ ...request, ...patch });
    await agent.idle();
    return id;
}

function manualClock() {
    let now = 100;
    let alarm;
    return {
        now: () => now,
        schedule(at, fire) {
            assert.equal(alarm, undefined, '一個實例最多一個鬧鐘');
            alarm = { at, fire };
            return () => { alarm = undefined; };
        },
        advance(ms) {
            now += ms;
            if (alarm && alarm.at <= now) alarm.fire();
        },
        alarm: () => alarm?.at
    };
}

test('多步：換記憶、規劃、評估與觀察器；因果鏈與 ANCP 只有必要欄位', async t => {
    const events = [];
    const codec = createEventCodec(TRANSPORT_API);
    const cfg = options(args => args.param * 2, {
        recall: () => ({ threshold: 10 }),
        plan: sequence(call, ({ observations, memory }) => ({
            kind: 'call', name: 'check', args: observations[0].value > memory.threshold
        })),
        evaluate: continuePlan,
        authorize: allowList([{ ...rule, mode: 'allow' }, { ...rule, mode: 'allow', name: 'check' }]),
        onEvent(event) { events.push(codec.decode(codec.encode(event))); }
    });
    cfg.registry.register('check', { version: '1', run: value => value });
    const agent = await open(t, cfg);
    const off = agent.subscribe(async () => { throw new Error('不該打斷狀態機'); });
    const id = await submit(agent);
    const task = agent.get(id);
    assert.equal(task.result, true);
    assert.equal(task.state, 'completed');
    assert.equal(task.step, 2);
    assert.deepEqual(task.events, events);
    assert.equal(off(), true);
    assert.equal(agent.status().observerErrors, events.length);
    assert.doesNotMatch(JSON.stringify([agent.list(), agent.status(), events]), /私有內容|person-1|request-1|threshold|param/);
    events.forEach((e, i) => {
        assert.equal(e.taskId, id);
        assert.equal(e.correlationId, task.correlationId);
        assert.equal(e.causationId, i === 0 ? null : events[i - 1].id);
        assert.equal(e.ttl, 8 - e.step);
    });
    task.observations.length = 0;
    assert.equal(agent.get(id).observations.length, 2);
});

test('未授權、政策異常、來源或身分不符、企圖以內容授權，都不能執行', async t => {
    let calls = 0;
    for (const [authorize, patch, expected] of [
        [undefined, {}, 'denied'], [() => true, {}, 'denied'],
        [() => { throw new Error('拒絕'); }, {}, 'failed'],
        [allowed, { source: 'other' }, 'denied'],
        [allowed, { principal: 'other', goal: { principal: 'person-1', mode: 'allow' } }, 'denied']
    ]) {
        const agent = await open(t, options(() => ++calls, { authorize }));
        const id = await submit(agent, patch);
        assert.equal(agent.get(id).state, expected);
    }
    assert.equal(calls, 0);
});

test('同鍵併發提交與重啟去重；不同目標不能重用舊鍵，容量滿需明確回收', async t => {
    let calls = 0;
    const cfg = options(() => ++calls, { store: new MemoryTaskStore(), limits: { capacity: 1 } });
    const first = await open(t, cfg);
    const ids = await Promise.all(Array.from({ length: 6 }, () => first.submit(request)));
    await first.idle();
    assert.equal(new Set(ids).size, 1);
    await first.close();
    await assert.rejects(first.submit(request), error('CLOSED'));
    const next = await open(t, cfg);
    assert.equal(await submit(next), ids[0]);
    assert.equal(calls, 1);
    await assert.rejects(submit(next, { goal: 'other' }), error('IDEMPOTENCY'));
    await assert.rejects(submit(next, { requestId: 'new' }), error('CAPACITY'));
    await next.forget(ids[0]);
    assert.equal(next.get(ids[0]), null);
    await submit(next, { requestId: 'new' });
    assert.equal(calls, 2);
});

test('等待批准時不占工作槽；審批綁定提案，拒絕與重複核准不會再動作', async t => {
    let calls = 0;
    const agent = await open(t, options(() => ++calls, { authorize: approval, limits: { concurrency: 1 } }));
    const a = await submit(agent);
    const b = await submit(agent, { requestId: 'other' });
    const ea = latest(agent, a), eb = latest(agent, b);
    assert.equal(agent.status().counts.approval, 2);
    await assert.rejects(agent.review(a, eb, true), error('STALE'));
    await agent.review(b, eb, false);
    await agent.review(a, ea, true);
    await assert.rejects(agent.review(a, ea, true), error('STALE'));
    await agent.idle();
    assert.equal(agent.get(b).state, 'denied');
    assert.equal(agent.get(a).state, 'completed');
    assert.equal(calls, 1);
});

test('審批後政策已撤銷，舊核准不得繞過再驗證', async t => {
    let calls = 0, granted = true;
    const agent = await open(t, options(() => ++calls, { authorize: () => granted ? 'approve' : 'deny' }));
    const id = await submit(agent);
    granted = false;
    await agent.review(id, latest(agent, id), true);
    await agent.idle();
    assert.equal(agent.get(id).state, 'denied');
    assert.equal(calls, 0);
});

test('待批准時拔除、重掛同版本或更換版本，不沿用舊提案', async t => {
    let calls = 0;
    for (const mode of ['remove', 'same', 'new']) {
        const registry = new CapabilityRegistry();
        const run = () => ++calls;
        const off = registry.register('work', { version: '1', run });
        const agent = await open(t, options(run, { authorize: approval, registry }));
        const id = await submit(agent);
        off();
        if (mode !== 'remove') registry.register('work', { version: mode === 'same' ? '1' : '2', run });
        await agent.review(id, latest(agent, id), true);
        await agent.idle();
        assert.equal(agent.get(id).events.at(-1).type, 'unavailable');
    }
    assert.equal(calls, 0);
});

test('執行意圖剛寫入時撤換提供者，不會把工作轉交給新版；新請求可以使用新版', async t => {
    let calls = 0, switched = false;
    const cfg = options(() => ++calls, { authorize: () => 'allow', onEvent: e => {
        if (switched || e.type !== 'running') return;
        switched = true;
        cfg.registry.replace('work', { version: '2', run: () => 'new' });
    } });
    const agent = await open(t, cfg);
    assert.equal(agent.get(await submit(agent)).state, 'failed');
    assert.equal(agent.get(await submit(agent, { requestId: 'new' })).result, 'new');
    assert.equal(calls, 0);
});

test('明確未生效才能退避重試；重試沿用動作鍵但必須逐次批准', async t => {
    const clock = manualClock();
    const registry = new CapabilityRegistry();
    const keys = [];
    registry.register('work', { version: '1', retrySafe: true, run(args, control) {
        keys.push(control.idempotencyKey);
        if (keys.length === 1) throw new RetryableError();
        return args;
    } });
    const agent = await open(t, options(null, { registry, clock, authorize: approval, limits: { maxAttempts: 2 } }));
    const id = await submit(agent), eventId = latest(agent, id);
    await agent.review(id, eventId, true);
    await agent.idle();
    assert.equal(clock.alarm(), 350);
    clock.advance(250);
    await agent.idle();
    assert.equal(keys.length, 1);
    assert.equal(agent.get(id).state, 'approval');
    await assert.rejects(agent.review(id, eventId, true), error('STALE'));
    await agent.review(id, latest(agent, id), true);
    await agent.idle();
    assert.deepEqual(keys, [keys[0], keys[0]]);
    assert.equal(agent.get(id).state, 'completed');
});

test('未宣告安全重試不重送；宣告了也受嘗試次數限制', async t => {
    for (const retrySafe of [false, true]) {
        let count = 0;
        const clock = manualClock();
        const registry = new CapabilityRegistry();
        registry.register('work', { version: '1', retrySafe, run() { count++; throw new RetryableError(); } });
        const agent = await open(t, options(null, { registry, clock, limits: { maxAttempts: 2 } }));
        const id = await submit(agent);
        clock.advance(250);
        await agent.idle();
        assert.equal(agent.get(id).state, 'failed');
        assert.equal(count, retrySafe ? 2 : 1);
    }
});

test('延遲、人工核准期限、取消與關機清除鬧鐘', async t => {
    const clock = manualClock();
    const agent = await open(t, options(undefined, { clock, authorize: approval, limits: { ttlMs: 1000 } }));
    const id = await submit(agent, { delayMs: 300 });
    assert.equal(clock.alarm(), 400);
    clock.advance(300);
    await agent.idle();
    assert.equal(agent.get(id).state, 'approval');
    const eid = latest(agent, id);
    assert.equal(clock.alarm(), 1100);
    clock.advance(700);
    await agent.idle();
    assert.equal(agent.get(id).state, 'expired');
    await assert.rejects(agent.review(id, eid, true), error('STALE'));
    const b = await submit(agent, { requestId: '2', delayMs: 10 });
    await agent.cancel(b);
    assert.equal(agent.get(b).state, 'cancelled');
    await submit(agent, { requestId: '3', delayMs: 10 });
    await agent.close();
    assert.equal(clock.alarm(), undefined);
});

test('等待與無窮重新規劃都消耗步數；不合法的等待不會空轉', async t => {
    const clock = manualClock();
    const agent = await open(t, options(() => 1, { clock, limits: { maxSteps: 2 }, evaluate: continuePlan,
        plan: ({ step }) => step === 0 ? { kind: 'wait', ms: 100 } : call() }));
    const id = await submit(agent);
    clock.advance(100);
    await agent.idle();
    assert.equal(agent.get(id).state, 'exhausted');
    assert.equal(agent.get(id).observations.length, 1);
    const invalid = await open(t, options(undefined, { plan: () => ({ kind: 'wait', ms: 0 }) }));
    assert.equal(invalid.get(await submit(invalid)).state, 'failed');
});

test('工具逾時後的遲到結果不採用，宿主可依動作鍵對帳', async t => {
    let release, aborted = false;
    const agent = await open(t, options((args, { signal }) => new Promise(resolve => {
        release = resolve;
        signal.addEventListener('abort', () => { aborted = true; });
    }), { limits: { callMs: 40 } }));
    const id = await submit(agent);
    assert.ok(aborted);
    release(1);
    await setImmediate();
    const task = agent.get(id);
    assert.equal(task.state, 'uncertain');
    await assert.rejects(agent.reconcile(id, 'wrong', { applied: false }), error('STALE'));
    await agent.reconcile(id, task.action.id, { applied: true, value: 2 });
    await agent.idle();
    assert.equal(agent.get(id).result, 2);
    await assert.rejects(agent.reconcile(id, task.action.id, { applied: true, value: 4 }), error('STALE'));
});

test('中途取消：請求中止但不捏造「沒執行」；確認未生效後終止', async t => {
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const agent = await open(t, options(() => { started(); return new Promise(() => {}); }));
    const id = await agent.submit(request);
    await ready;
    await agent.cancel(id);
    await agent.idle();
    const task = agent.get(id);
    assert.equal(task.state, 'uncertain');
    await agent.reconcile(id, task.action.id, { applied: false });
    assert.equal(agent.get(id).state, 'failed');
});

test('檔案重啟：執行前先記意圖，執行中關機後不重送；對帳成功可復原', async t => {
    let started, count = 0;
    const ready = new Promise(resolve => { started = resolve; });
    const dir = join(TEST_DATA_DIR, 'composition-crash');
    const cfg = options(() => { count++; started(); return new Promise(() => {}); }, { store: new FileTaskStore(dir) });
    const first = await open(t, cfg);
    const id = await first.submit(request);
    await ready;
    assert.equal((await cfg.store.load('demo')).tasks[0].state, 'running');
    await first.close();
    const second = await open(t, { ...cfg, store: new FileTaskStore(dir) });
    assert.equal(await submit(second), id);
    const task = second.get(id);
    assert.equal(task.state, 'uncertain');
    await second.reconcile(id, task.action.id, { applied: true, value: 'confirmed' });
    await second.idle();
    assert.equal(second.get(id).result, 'confirmed');
    assert.equal(count, 1);
});

test('提交意圖或回執時寫入失敗，停止後續派發；已發出的請求需對帳', async t => {
    for (const stopAt of ['running', 'evaluating']) {
        let calls = 0;
        const store = new MemoryTaskStore();
        const cfg = options(() => ++calls, { store: {
            load: id => store.load(id),
            save(id, rev, tasks) {
                if (tasks[0].state === stopAt) throw new Error('模擬寫入錯誤');
                return store.save(id, rev, tasks);
            }
        } });
        const agent = await open(t, cfg);
        const id = await submit(agent);
        assert.equal(agent.status().phase, 'faulted');
        assert.equal(calls, stopAt === 'running' ? 0 : 1);
        await assert.rejects(agent.submit(request), error('CLOSED'));
        await agent.close();
        const next = await open(t, { ...cfg, store });
        await next.idle();
        assert.equal(next.get(id).state, stopAt === 'running' ? 'completed' : 'uncertain');
        assert.equal(calls, 1);
    }
});

test('多個體共用後端不串任務；讀取損壞的狀態機快照拒絕開機', async t => {
    const store = new MemoryTaskStore();
    const first = await open(t, options(undefined, { store }));
    const id = await submit(first);
    const other = await open(t, options(undefined, { agentId: 'other', store }));
    assert.equal(other.get(id), null);
    await first.close();
    const { revision, tasks } = await store.load('demo');
    tasks[0].events[0].causationId = tasks[0].id;
    await store.save('demo', revision, tasks);
    await assert.rejects(openAgent(options(undefined, { store })), error('SNAPSHOT'));
});

test('設定或資料錯誤在交件之前拒絕，不產生工作', async t => {
    await assert.rejects(openAgent(options(undefined, { limits: { maxStep: 4 } })), error('LIMIT'));
    await assert.rejects(openAgent(options(undefined, { limits: { concurrency: 0 } })), error('LIMIT'));
    const agent = await open(t, options());
    await assert.rejects(agent.submit({ ...request, goal: '字'.repeat(3000) }), error('SIZE'));
    await assert.rejects(agent.submit({ ...request, source: ' ' }), error('INVALID'));
    const deep = Array.from({ length: 55 }).reduce(v => [v], null);
    await assert.rejects(agent.submit({ ...request, goal: deep }), { code: 'ERR_INVALID_TASKS' });
    assert.deepEqual(agent.list(), []);
    assert.equal(agent.status().phase, 'running');
});

test('核准之後、派發之前：同版本重掛也不能拿舊批示執行', async t => {
    let calls = 0;
    const registry = new CapabilityRegistry();
    const spec = { version: '1', run: () => ++calls };
    const off = registry.register('work', spec);
    const agent = await open(t, options(null, { registry, authorize: approval, onEvent(e) {
        if (e.type === 'approved') { off(); registry.register('work', spec); }
    } }));
    const id = await submit(agent);
    await agent.review(id, latest(agent, id), true);
    await agent.idle();
    assert.equal(agent.get(id).events.at(-1).type, 'unavailable');
    assert.equal(calls, 0);
});

test('已批准但尚未送出就重啟：重新詢問，不從歷史事件復活權限', async t => {
    let calls = 0;
    const cfg = options(() => ++calls, { store: new MemoryTaskStore(), authorize: approval });
    const first = await open(t, cfg);
    const id = await submit(first), previous = latest(first, id);
    first.subscribe(e => { if (e.type === 'approved') return first.close(); });
    await first.review(id, previous, true);
    await first.close();
    assert.equal(first.get(id).state, 'proposed');
    const next = await open(t, cfg);
    await next.idle();
    assert.equal(next.get(id).state, 'approval');
    assert.equal(calls, 0);
    await assert.rejects(next.review(id, previous, true), error('STALE'));
    await next.review(id, latest(next, id), true);
    await next.idle();
    assert.equal(calls, 1);
});

test('自訂退避重啟後照原時刻喚醒，不能突破截止時間或替失聯的任務重試', async t => {
    for (const mode of ['retry', 'late', 'lost', 'refuse']) {
        const clock = manualClock(), registry = new CapabilityRegistry();
        let calls = 0, decisions = 0;
        registry.register('work', { version: '1', retrySafe: true, run() {
            if (++calls > 1) return 'done';
            if (mode === 'lost') throw new Error('斷線');
            throw new RetryableError();
        } });
        const cfg = options(null, { clock, registry, store: new MemoryTaskStore(), limits: { maxAttempts: 2, ttlMs: 1000 },
            retry: ({ attempt }) => {
                decisions++;
                return mode === 'late' ? 1000 : mode === 'refuse' ? null : attempt * 50;
            } });
        const first = await open(t, cfg);
        const id = await submit(first);
        await first.close();
        assert.equal(decisions, mode === 'lost' ? 0 : 1);
        clock.advance(30);
        const next = await open(t, cfg);
        assert.equal(clock.alarm(), mode === 'retry' ? 150 : undefined);
        assert.equal(calls, 1);
        clock.advance(20);
        await next.idle();
        assert.equal(calls, mode === 'retry' ? 2 : 1);
        assert.equal(next.get(id).state, mode === 'retry' ? 'completed' : mode === 'lost' ? 'uncertain' : 'failed');
    }
});

test('評估途中重啟只評估已記錄的結果；剛好用完步數仍能結案', async t => {
    let calls = 0, started;
    const evaluating = new Promise(resolve => { started = resolve; });
    const cfg = options(() => ++calls, { plan: sequence(call), evaluate: continuePlan,
        limits: { maxSteps: 1 }, store: new MemoryTaskStore() });
    const first = await open(t, { ...cfg, evaluate() { started(); return new Promise(() => {}); } });
    const id = await first.submit(request);
    await evaluating;
    await first.close();
    assert.equal(first.get(id).state, 'evaluating');
    const next = await open(t, cfg);
    await next.idle();
    assert.equal(next.get(id).state, 'completed');
    assert.equal(next.get(id).result, 1);
    assert.equal(calls, 1);
});

test('規劃中取消，忽略遲到的動作；已派發後取消，對帳完成也不啟動下一步', async t => {
    let calls = 0, release, started;
    const planning = new Promise(resolve => { started = resolve; });
    const planner = await open(t, options(() => ++calls, { plan: () => new Promise(resolve => { release = resolve; started(); }) }));
    const key = await planner.submit(request);
    await planning;
    await planner.cancel(key);
    release(call());
    await planner.idle();
    assert.equal(planner.get(key).state, 'cancelled');
    assert.equal(calls, 0);

    const working = new Promise(resolve => { started = resolve; });
    const cfg = options(() => { calls++; started(); return new Promise(() => {}); }, {
        store: new MemoryTaskStore(), plan: sequence(call, call), evaluate: continuePlan
    });
    const agent = await open(t, cfg);
    const id = await agent.submit(request);
    await working;
    await agent.cancel(id);
    await agent.reconcile(id, agent.get(id).action.id, { applied: true, value: '已送出' });
    await agent.close();
    const restored = await open(t, cfg);
    await restored.idle();
    assert.equal(restored.get(id).state, 'cancelled');
    assert.equal(restored.get(id).observations[0].value, '已送出');
    assert.equal(calls, 1);
});

test('拒絕把已完成的快照改標 ready 後重新派發', async t => {
    const store = new MemoryTaskStore();
    let calls = 0;
    const cfg = options(() => ++calls, { store });
    const agent = await open(t, cfg);
    await submit(agent);
    await agent.close();
    const snap = await store.load('demo');
    snap.tasks[0].state = 'ready';
    await store.save('demo', snap.revision, snap.tasks);
    await assert.rejects(openAgent(cfg), error('SNAPSHOT'));
    assert.equal(calls, 1);
});

test('自訂排程器失效時停派，修復後同一委託不遺失', async t => {
    let calls = 0;
    const clock = manualClock();
    const cfg = options(() => ++calls, { clock, store: new MemoryTaskStore() });
    await assert.rejects(openAgent({ ...cfg, clock: { ...clock, now: () => NaN } }), error('CLOCK'));
    const first = await open(t, { ...cfg, clock: { ...clock, schedule() { throw new Error('鬧鐘故障'); } } });
    const id = await submit(first, { delayMs: 10 });
    assert.equal(first.status().phase, 'faulted');
    await first.close();
    clock.advance(10);
    const next = await open(t, cfg);
    await next.idle();
    assert.equal(next.get(id).state, 'completed');
    assert.equal(calls, 1);
});

test('單向交件：下游以動作鍵去重、只收到挑出的欄位，不繼承上游權限', async t => {
    const store = new MemoryTaskStore();
    let sent = 0;
    const receiver = await open(t, options(() => ++sent, { agentId: 'publisher', store,
        authorize: allowList([{ ...rule, principal: 'delegate', source: 'monitor', mode: 'approve' }]) }));
    const registry = new CapabilityRegistry();
    registry.register('handoff', { version: '1', run: ({ over }, { idempotencyKey }) => receiver.submit({
        requestId: idempotencyKey, principal: 'delegate', source: 'monitor', goal: { over }
    }) });
    const sender = await open(t, options(null, { agentId: 'monitor', store, registry,
        plan: () => ({ kind: 'call', name: 'handoff', args: { over: true } }),
        authorize: allowList([{ ...rule, name: 'handoff', mode: 'allow' }]) }));
    const id = await submit(sender);
    const parent = sender.get(id);
    await receiver.idle();
    const child = receiver.get(parent.result);
    assert.equal(parent.state, 'completed'); // 只表示對方收件，不是已發送
    assert.equal(child.state, 'approval');
    assert.equal(child.requestId, parent.observations[0].id);
    assert.notEqual(child.correlationId, parent.correlationId);
    assert.deepEqual(child.goal, { over: true });
    assert.doesNotMatch(JSON.stringify(child), /私有內容|person-1/);
    assert.equal(await receiver.submit(child), child.id);
    assert.equal(sent, 0);
    await receiver.review(child.id, child.events.at(-1).id, true);
    await receiver.idle();
    assert.equal(sent, 1);
    assert.equal(receiver.list().length, 1);
});

test('後端或策略改寫輸入副本，不會變更已核准動作或任務', async t => {
    const backend = new MemoryTaskStore();
    const store = {
        load: id => backend.load(id),
        async save(id, revision, tasks) {
            const saved = await backend.save(id, revision, tasks);
            tasks[0].principal = 'wrong';
            if (tasks[0].action) tasks[0].action.args.param = 88;
            return saved;
        }
    };
    const agent = await open(t, options(args => args.param, { store,
        authorize(input) { input.action.args.param = 99; return allowed(input); }
    }));
    const task = agent.get(await submit(agent));
    assert.equal(task.principal, request.principal);
    assert.equal(task.result, 7);
    assert.deepEqual((await backend.load('demo')).tasks, [task]);
});
