// kernel-drain.test.js — kernel.drain():等待所有已受理工作靜止(連續兩輪 admission counter 不變)
import './_no-net.js';
import './_env.js';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKernel, StandardMessage } from '../src/public.js';

function fixture(t, options = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'up70-drain-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    return createKernel({ dataDir, pluginsDirs: [], logLevel: 'silent', ...options });
}

const message = id => new StandardMessage({ id, platform: 'mock', channel: { id: 'room' },
    author: { id: 'a' }, content: `!${id}` });

test('drain:排空期間持續產生新工作仍會收斂(不必限 50 輪);連續兩輪計數不變才停', async t => {
    const k = fixture(t, { beforeMessage: () => null });
    let rounds = 0;
    const realDrain = k.hub.drain.bind(k.hub);
    k.hub.drain = async () => {
        await realDrain();
        if (++rounds <= 55) await k.gateway.forward(message(rounds));
    };
    await k.drain();
    assert.equal(rounds, 57, '每輪多一則:直到連續兩輪沒有新工作');
    delete k.hub.drain;
    await k.stop();
});

test('drain:把各步驟的錯誤彙整成 AggregateError', async t => {
    const k = fixture(t);
    k.hub.drain = async () => { throw new Error('hub'); };
    k.gateway.whenIdle = async () => { throw new Error('gateway'); };
    await assert.rejects(k.drain(), error => {
        assert.ok(error instanceof AggregateError);
        const messages = new Set(error.errors.map(item => item.message));
        assert.ok(messages.has('hub'));
        assert.ok(messages.has('gateway'));
        return true;
    });
    delete k.hub.drain;
    delete k.gateway.whenIdle;
    await k.stop();
});
