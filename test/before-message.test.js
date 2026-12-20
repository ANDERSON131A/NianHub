// before-message.test.js — createKernel({ beforeMessage }) 的線上輸入前處理:
// 先於 isBot／閘門／歸檔、可替換訊息、回 null 丟棄、歷史重播不呼叫、每則一次、callback 計入 whenIdle
import './_no-net.js';
import './_env.js';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createKernel, StandardMessage } from '../src/public.js';

function fixture(t, options = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'up70-before-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    return createKernel({ dataDir, pluginsDirs: [], logLevel: 'silent', ...options });
}

function message(id, content = `!${id}`) {
    return new StandardMessage({ id, platform: 'mock', channel: { id: 'room' },
        author: { id: 'a' }, content });
}

test('beforeMessage:替換的訊息先於閘門、null 丢棄、每則一次、callback 計入 whenIdle', async t => {
    const events = [];
    const wait = Promise.withResolvers();
    const k = fixture(t, {
        async beforeMessage(m) {
            events.push(`before:${m.id}`);
            await wait.promise;
            return m.id === 'drop' ? null : message('changed', `!${m.id}`);
        }
    });
    k.gates.register({ id: 'prefix', peek(message) { events.push(`peek:${message.id}`); return true; } });
    const input = k.gateway.forward(message('new'));
    let idle = false;
    const barrier = k.gateway.whenIdle().then(() => { idle = true; });
    await setImmediate();
    assert.equal(idle, false, 'whenIdle 等 beforeMessage 的 callback');
    assert.deepEqual(events, ['before:new']);
    wait.resolve();
    await Promise.all([input, barrier]);
    await k.gateway.forward(message('drop'));
    assert.deepEqual(events, ['before:new', 'peek:changed', 'before:drop'], '替換後才進閘門;回 null 不進閘門');
    await k.stop();
});

test('beforeMessage:歷史重播不呼叫;冷啟動的舊訊息照常由閘門 peek 判斷', async t => {
    const events = [];
    const historyProvider = { fetchRecentMessages: () => [
        { id: 'history', content: 'old', authorId: 'a', timestamp: Date.now() }
    ] };
    const k = fixture(t, {
        historyProvider,
        beforeMessage(message) { events.push(`before:${message.id}`); return message; }
    });
    k.gates.register({ id: 'prefix', peek(message) { events.push(`peek:${message.id}`); return true; } });
    await k.demuxer.ensureChannel('room', { historyProvider });
    assert.deepEqual(events, ['peek:history'], '重播只問 peek,不呼叫 beforeMessage');
    await k.stop();
});
