// stop-hooks.test.js — createKernel({ stopHooks }) 與關機順序:
// pauseIncoming → quiesce → 排空 → drainExternal → 再排空 → 解除監聽 → 卸載 → 釋放 → 最後 close adapter
import './_no-net.js';
import './_env.js';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createKernel, StandardMessage } from '../src/public.js';

function fixture(t, options = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'up70-stophooks-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    return createKernel({ dataDir, pluginsDirs: [], logLevel: 'silent', ...options });
}

const message = id => new StandardMessage({ id, platform: 'mock', channel: { id: 'room' },
    author: { id: 'a' }, content: `!${id}` });

test('stopHooks:順序、context、同步重入回同一個 Promise,adapter 保留到 drain 後才關閉', async t => {
    const events = [];
    const adapter = new EventEmitter();
    const context = { reason: 'test', deadline: Date.now() + 45000 };
    let reentry;
    const k = fixture(t, {
        beforeMessage: async m => { await setImmediate(); events.push(m.id); return m; },
        stopHooks: {
            quiesce(ctx) { assert.deepEqual(ctx, context); events.push('quiesce'); },
            drainExternal(ctx) {
                assert.deepEqual(ctx, context);
                events.push('external');
                adapter.emit('newMessage', message('second'));
            }
        },
        services: { extra: { instance: {}, dispose() { events.push('dispose'); } } }
    });
    adapter.pauseIncoming = () => { events.push('pause'); reentry = k.stop(); };
    adapter.close = () => { events.push('close'); };
    k.attachAdapter(adapter);
    k.gates.register({ id: 'prefix', peek: () => true });
    k.hub.register({ id: 'fake', kind: 'plugin', deliver() {
        adapter.emit('newMessage', message('first'));
    } });
    k.plugins.unloadAll = () => {
        assert.equal(adapter.listenerCount('newMessage'), 0, '解除監聽先於卸載');
        assert.equal(k.userService.userData.users.a.count, 2);
        events.push('unload');
    };
    k.hub.dispatch('room', 'topic', [{ content: 'outgoing' }]);
    const stopping = k.stop(context);
    assert.equal(stopping, k.stop());
    await stopping;
    assert.equal(stopping, reentry);
    assert.deepEqual(events, ['pause', 'quiesce', 'first', 'external', 'second', 'unload', 'dispose', 'close']);
    await assert.rejects(k.start(), { code: 'ERR_UP70_STATE' });
});

test('stopHooks:清理錯誤收集成 AggregateError,不跳過其餘收尾', async t => {
    const fail = label => () => { throw new Error(label); };
    const k = fixture(t, {
        stopHooks: { quiesce: fail('quiesce'), drainExternal: fail('external') },
        services: {
            a: { instance: {}, dispose: fail('a') },
            b: { instance: {}, dispose: fail('b') }
        }
    });
    k.attachAdapter({ pauseIncoming: fail('pause'), close: fail('close') });
    const stopped = k.stop('failure');
    await assert.rejects(stopped, error => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual([...new Set(error.errors.map(e => e.message))], ['pause', 'quiesce', 'external', 'b', 'a', 'close']);
        return true;
    });
    assert.equal(stopped, k.stop());
});
