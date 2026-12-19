import './_no-net.js';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { PluginContext } from '../src/core/plugins/PluginContext.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import EndpointsHub from '../src/core/endpoints/EndpointsHub.js';
import { createLogger } from '../src/core/Logger.js';

const QUIET = createLogger({ level: 'silent' });

test('能力對照:實際使用進 _used;capabilityAudit 回傳差集', async () => {
    const ctx = new PluginContext({ pluginId: 'demo', hub: new EndpointsHub(), demuxer: new (await import('../src/core/context/TopicDemuxer.js')).default({ logger: QUIET, store: new MemoryTopicStore() }), log: () => {} });
    assert.deepEqual(ctx.capabilityAudit(['endpoints', 'gates', 'reply']).declaredButUnused, ['endpoints', 'gates', 'reply'], '什麼都沒用時,宣告全部在未使用');
    await ctx.ingest('c', { authorId: 'u', content: '內容', timestamp: 1700000000000 });
    ctx.appendTopicEntry('c', ctx.listTopics('c')[0].topicId, { authorId: 'demo', content: '回覆', timestamp: 1700000001000 });
    const audit = ctx.capabilityAudit(['ingest', 'topics']);
    assert.deepEqual(audit.usedButUndeclared, [], '用了的有宣告');
    assert.deepEqual(audit.used.sort(), ['ingest', 'topics']);
    assert.deepEqual(ctx.capabilityAudit(['gates']).usedButUndeclared.sort(), ['ingest', 'topics'], '沒宣告的被點名');
});
