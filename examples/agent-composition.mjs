// 只用套件入口和選配擴充。沒有模型、外部 I/O 或常駐服務，兩個動作都是離線假體。
import assert from 'node:assert/strict';
import { createKernel, MemoryTopicStore, StandardMessage, TRANSPORT_API } from 'up70';
import { createAgentHost, pluginDir } from '../extensions/agent/inbox.mjs';
import { CapabilityRegistry } from '../extensions/agent/registry.mjs';
import { allowList, sequence, continuePlan } from '../extensions/agent/components.mjs';
import { createEventCodec } from '../extensions/agent/ancp.mjs';

const registry = new CapabilityRegistry();
const audit = createEventCodec(TRANSPORT_API);
const sent = [];
const events = [];
const removeRead = registry.register('metrics.read', { version: '1', run: () => ({ load: 73 }) });
const removeSend = registry.register('report.send', { version: '1', run: report => {
    sent.push(report);
    return { delivered: true };
} });

const host = createAgentHost({
    agentId: 'monitor', registry,
    identify: origin => origin.platform === 'local' && origin.channelId === 'lab' && origin.authorId === 'u1' ? 'owner' : null,
    attention: ({ content }) => content === '檢查負載' ? { subject: 'load' } : null,
    recall: () => ({ threshold: 70 }),
    plan: sequence(
        () => ({ kind: 'call', name: 'metrics.read' }),
        ({ observations, memory }) => ({ kind: 'call', name: 'report.send',
            args: { over: observations[0].value.load > memory.threshold } })
    ),
    evaluate: continuePlan,
    authorize: allowList([
        { principal: 'owner', source: 'inbox', name: 'metrics.read', version: '1', mode: 'allow' },
        { principal: 'owner', source: 'inbox', name: 'report.send', version: '1', mode: 'approve' }
    ]),
    onEvent(event) { events.push(audit.decode(audit.encode(event))); }
});

const kernel = createKernel({
    pluginsDirs: [pluginDir], services: { agentInboxes: [host.inbox] }, publicServices: ['agentInboxes'],
    store: new MemoryTopicStore(), config: {}, logLevel: 'silent',
    userService: { async updateUserRecord() {}, async whenIdle() {} }
});

await kernel.start();
try {
    const agent = host.current;
    assert.ok(agent, '協作插件未就緒');
    await kernel.gateway.forward(new StandardMessage({ id: 'm1', platform: 'local',
        channel: { id: 'lab' }, author: { id: 'u1' }, content: '檢查負載' }));
    await kernel.hub.drain();
    await agent.idle();
    const [{ id }] = agent.list();
    const pending = agent.get(id);
    assert.equal(pending.state, 'approval');
    assert.equal(sent.length, 0);
    console.log('已讀取負載；送出報告前停在人工核准。');

    // 此處只模擬已驗證的人類操作。真實產品不可由會話或模型自動核准。
    await agent.review(id, pending.events.at(-1).id, true);
    await agent.idle();
    assert.deepEqual(sent, [{ over: true }]);
    assert.equal(agent.get(id).state, 'completed');
    assert.deepEqual(events, agent.get(id).events);
    console.log(events.map(e => e.type).join(' → '));
    console.log(`送出 ${sent.length} 次（模擬），${events.length} 筆事件完成 ANCP 往返。`);
} finally {
    await kernel.stop('demo');
    removeRead();
    removeSend();
}
assert.equal(host.current, null);
