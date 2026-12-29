import './_no-net.js';
import './_env.js';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { createAgentRuntime, scriptAdapter } from '../src/public.js';

test('embedded: writes require explicit grants, validated arguments and a per-task allowance', async () => {
    let writes = 0;
    const tool = { name: 'save', risk: 'write', schema: { text: { type: 'string', maxLength: 10 } },
        run: () => { writes++; return 'ok'; } };
    for (const canWrite of [undefined, () => true]) {
        const runtime = createAgentRuntime({}, { adapter: scriptAdapter('bot'), tools: [tool],
            authorize: () => true, canWrite, limits: { maxWritesPerTask: 1 } });
        await runtime.run({ id: '1', prompt: '#tool save {"text":1}' });
        await runtime.run({ id: '2', prompt: '#tool save {"text":"hello"}' });
        assert.equal(writes, canWrite ? 1 : 0);
    }
});

test('embedded: timeout, shutdown, authorization and usage never leak prompt text', async () => {
    const outcomes = [];
    const runtime = createAgentRuntime({}, {
        authorize: trigger => trigger === 'allowed',
        adapter: { complete: ({ messages }) => messages.at(-1).content === 'hang' ? new Promise(() => {})
            : { text: 'answer', usage: { total_tokens: 12 } } },
        onOutcome: (_, outcome) => outcomes.push(outcome),
        limits: { deadlineMs: 50, maxTokensPerHour: 10 }
    });
    const ask = (id, prompt, trigger = 'allowed') => runtime.run({ id, prompt, trigger });
    assert.equal((await ask('1', 'private', 'other')).reason, 'denied');
    assert.equal((await ask('2', 'hang')).reason, 'timeout');
    assert.equal((await ask('3', 'private')).text, 'answer');
    assert.equal((await ask('4', 'private')).reason, 'budget');
    runtime.stop();
    assert.equal((await ask('5', 'private')).reason, 'shutdown');
    assert.equal(outcomes.length, 5);
    assert.doesNotMatch(JSON.stringify([outcomes, runtime.status()]), /private|answer|allowed/);
});
