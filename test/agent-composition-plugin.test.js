import './_no-net.js';
import { TEST_DATA_DIR } from './_env.js';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createKernel, MemoryTopicStore } from 'up70';
import { fakeStdMsg, logSink } from './_helpers.js';
import { createAgentHost, pluginDir } from '../extensions/agent/inbox.mjs';
import { CapabilityRegistry } from '../extensions/agent/registry.mjs';

const hostFor = (extra = {}) => createAgentHost({
    agentId: 'answer',
    identify: ({ platform, channelId, authorId }) =>
        platform === 'test' && channelId === 'ch1' && authorId === 'alice' ? 'private-principal' : null,
    attention: ({ content }) => content.startsWith('請查') ? content : null,
    plan: ({ goal }) => ({ kind: 'finish', value: goal }),
    ...extra
});

async function setup(t, hosts, patch = {}) {
    const { logger, lines } = logSink();
    const dataDir = await mkdtemp(join(TEST_DATA_DIR, 'inbox-'));
    const kernel = createKernel({
        pluginsDirs: [pluginDir], services: { agentInboxes: hosts.map(h => h.inbox) },
        publicServices: ['agentInboxes'], store: new MemoryTopicStore(), config: {}, logger,
        dataDir, userService: { async updateUserRecord() {}, async whenIdle() {} }, ...patch
    });
    t.after(() => kernel.stop('test'));
    await kernel.start();
    const send = async (id, over = {}) => {
        await kernel.gateway.forward(fakeStdMsg({ id, content: '請查私有數值', ...over }));
        await kernel.hub.drain();
    };
    return { kernel, lines, send, dataDir };
}

test('不裝：沒有新服務、端點或狀態；原始流水線仍可歸檔', async t => {
    const { kernel, send } = await setup(t, [], { pluginsDirs: [], services: {}, publicServices: [] });
    await send('m1');
    assert.equal(kernel.services.has('agentInboxes'), false);
    assert.equal(kernel.status().endpoints.registered, 0);
    assert.deepEqual(kernel.status().components, {});
    await kernel.stop();
    assert.equal((await kernel.store.load('ch1')).topics[0].msgs[0].id, 'm1');
});

test('裝上：可信來源與注意力雙重篩選，服務沒有核准方法，狀態與日誌不漏資料', async t => {
    const host = hostFor();
    const { kernel, send, lines, dataDir } = await setup(t, [host]);
    assert.deepEqual(Object.keys(kernel.services.get('agentInboxes')[0]), ['connect']);
    assert.deepEqual(kernel.status().plugins.loaded, ['composition']);
    await send('m1', { content: '不點名' });
    await send('m2', { who: 'bob' });
    await send('m3', { platform: 'another' });
    await send('m4', { channel: 'elsewhere' });
    await send('m5', { isBot: true });
    assert.equal(host.current.list().length, 0);
    await send('m6');
    await host.current.idle();
    assert.equal(host.current.list().length, 1);
    const [{ id }] = host.current.list();
    assert.equal(host.current.get(id).result, '請查私有數值');
    const summary = kernel.status().components.composition;
    assert.equal(summary.agents[0].accepted, 1);
    assert.doesNotMatch(JSON.stringify([lines, summary]), /私有數值|private-principal|alice/);
    assert.deepEqual(await readdir(dataDir), []);
});

test('端點作者與活動不建立任務；舊收件端口在卸載後失效', async () => {
    const host = hostFor();
    const port = await host.inbox.connect();
    try {
        const input = { id: 'test', origin: { platform: 'test', channelId: 'ch1' }, authorId: 'alice', content: '請查' };
        for (const patch of [{ authorEndpoint: 'remote:x' }, { kind: 'activity' }, { id: null }, { origin: null }]) {
            await port.receive('ch1', 't1', { ...input, ...patch });
        }
        assert.deepEqual(host.current.list(), []);
        await port.close();
        await port.receive('ch1', 't1', input);
        assert.equal(port.status().accepted, 0);
    } finally { await port.close(); }
});

test('多個體各自訂閱，同一訊息可有不同目標；壞策略不會拖垮隔壁', async t => {
    const bad = hostFor({ agentId: 'bad', attention: async () => { throw new Error('不接受非同步注意力'); } });
    const normal = hostFor();
    const other = hostFor({ agentId: 'second', attention: () => '別的目標' });
    const { kernel, send } = await setup(t, [bad, normal, other]);
    await send('m1');
    await Promise.all([normal.current.idle(), other.current.idle()]);
    assert.equal(kernel.status().components.composition.agents[0].rejected, 1);
    assert.equal(normal.current.get(normal.current.list()[0].id).result, '請查私有數值');
    assert.equal(other.current.get(other.current.list()[0].id).result, '別的目標');
    assert.equal(bad.current.list().length, 0);
});

test('熱重載：等待核准保留；新實例接手、舊實例不能繼續，卸載後不再接件', async t => {
    let count = 0;
    const registry = new CapabilityRegistry();
    registry.register('example', { version: '1', run: () => ++count });
    const host = hostFor({ registry, plan: () => ({ kind: 'call', name: 'example' }), authorize: () => 'approve' });
    const { kernel, send } = await setup(t, [host]);
    const old = host.current;
    await send('m1');
    await old.idle();
    const [{ id }] = old.list();
    assert.equal(old.get(id).state, 'approval');
    const eventId = old.get(id).events.at(-1).id;
    await kernel.plugins.reload();
    assert.notEqual(old, host.current);
    assert.equal(old.status().phase, 'closed');
    await assert.rejects(old.review(id, eventId, true), { code: 'ERR_AGENT_CLOSED' });
    assert.equal(kernel.status().endpoints.registered, 1);
    await host.current.review(id, eventId, true);
    await host.current.idle();
    assert.equal(count, 1);
    await kernel.plugins.unloadAll();
    assert.equal(host.current, null);
    assert.equal(kernel.status().endpoints.registered, 0);
    assert.deepEqual(kernel.status().components, {});
    await send('m2');
    assert.equal(count, 1);
});

test('關機：中止等待中的能力，無需等到提供者自行返回', async t => {
    let started, aborted = false;
    const ready = new Promise(resolve => { started = resolve; });
    const registry = new CapabilityRegistry();
    registry.register('slow', { version: '1', run: (_, { signal }) => {
        signal.addEventListener('abort', () => { aborted = true; });
        started();
        return new Promise(() => {});
    } });
    const host = hostFor({ registry, plan: () => ({ kind: 'call', name: 'slow' }), authorize: () => 'allow' });
    const { kernel, send } = await setup(t, [host]);
    await send('m1');
    await ready;
    await kernel.stop('done');
    assert.equal(aborted, true);
    assert.equal(host.current, null);
    assert.equal(kernel.status().guards.lastStop.clean, true);
});

test('缺少白名單或 setup 半途失敗會回滾；唯讀彩排不接件', async t => {
    const host = hostFor();
    const { kernel: hidden } = await setup(t, [host], { publicServices: [] });
    assert.equal(hidden.status().plugins.failed, 1);
    const { kernel: broken } = await setup(t, [host, host]);
    assert.equal(broken.status().plugins.failed, 1);
    assert.equal(broken.status().endpoints.registered, 0);
    assert.equal(host.current, null);
    const { kernel: dry } = await setup(t, [host], { config: { UP70_DRY_RUN: '1' } });
    assert.equal(dry.status().plugins.failed, 0);
    assert.equal(dry.status().endpoints.registered, 0);
    assert.equal(host.current, null);
});

test('啟動分兩階段：其他收件匣讀取失敗，已到期的委託不得提前派發', async t => {
    let now = 100, calls = 0;
    const registry = new CapabilityRegistry();
    registry.register('send', { version: '1', run: () => ++calls });
    const host = hostFor({ registry, clock: { now: () => now, schedule: () => () => {} },
        plan: () => ({ kind: 'call', name: 'send' }), authorize: () => 'allow' });
    const initial = await host.inbox.connect();
    const id = await host.current.submit({ requestId: 'a', principal: 'owner', source: 'local', goal: 'send', delayMs: 10 });
    await initial.close();
    now += 20;
    const bad = hostFor({ agentId: 'other', store: {
        async load() { await setImmediate(); throw new Error('故障'); },
        async save() { assert.fail('不能以空資料覆蓋'); }
    } });
    const { kernel } = await setup(t, [host, bad]);
    assert.equal(kernel.status().plugins.failed, 1);
    assert.equal(host.current, null);
    assert.equal(calls, 0);
    await setup(t, [host]);
    await host.current.idle();
    assert.equal(host.current.get(id).state, 'completed');
    assert.equal(calls, 1);
});

test('加裝時與三支第一方插件共存，不啟用原本停用的助手', async t => {
    const host = hostFor();
    const firstParty = fileURLToPath(new URL('../plugins.d/', import.meta.url));
    const { kernel, send } = await setup(t, [host], { pluginsDirs: [firstParty, pluginDir] });
    assert.deepEqual(kernel.status().plugins.loaded, ['agent', 'commands', 'transport', 'composition']);
    assert.deepEqual(kernel.plugins.list().find(p => p.id === 'agent').endpoints, []);
    await send('command', { content: '!ping' });
    assert.deepEqual(host.current.list(), []);
    await send('job');
    await host.current.idle();
    assert.equal(host.current.status().counts.completed, 1);
});
