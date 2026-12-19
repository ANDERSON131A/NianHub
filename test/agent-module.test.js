// agent-module.test.js — T14 外掛的介面卡模組 · T15 乾跑旗標
// 第一方執行期只認 complete 契約;模型服務的知識(端點、金鑰、協議)全在模組那一邊。
// 這裡用暫存目錄裡的假模組驗證:載入方式、載不進來時的處置、期限與中止如何傳到模組
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { startAgent, waitFor, tmpDir } from './_agent-harness.mjs';

const NOTICE_TIMEOUT = '⏱ 這一題沒能在期限內答完。';
const NOTICE_MODEL = '模型沒有回應。';

// 在暫存目錄裡寫一支介面卡模組(body 是模組的程式碼),回傳絕對路徑
function writeModule(body, label = 'module') {
    const file = path.join(tmpDir(label), 'adapter.mjs');
    fs.writeFileSync(file, `${body}\n`);
    return file;
}

test('T14 預設匯出是介面卡本身:載入後點名就有回覆,送進去的是中性請求', async () => {
    const file = writeModule(`
        export default {
            id: 'fake',
            async complete() { return { text: '來自外掛模組', calls: [], usage: null }; }
        };`);
    const h = await startAgent({ AGENT_ADAPTER: 'module', AGENT_ADAPTER_MODULE: file });
    try {
        h.say('@agent 你好', { id: 'm1' });
        const replies = await h.untilReplies();
        assert.equal(replies[0].content, '來自外掛模組');
        assert.equal(replies[0].authorEndpoint, 'agent:main', '回覆照樣帶作者標記');
        const [request] = h.hook.requests;
        assert.match(request.system, /助手/);
        assert.deepEqual(request.messages, [{ role: 'user', content: '[owner] @agent 你好' }]);
        assert.deepEqual(request.tools, ['recall', 'list_topics'], '工具規格出自執行期,模組不必自己定義');
    } finally { await h.close(); }
});

test('T14 預設匯出是工廠:收到 { config, dryRun, log },介面卡自己讀自己需要的設定', async () => {
    const file = writeModule(`
        export default function ({ config, dryRun, log }) {
            log('介面卡工廠已呼叫');
            return {
                async complete() {
                    return { text: '標籤:' + config.FAKE_LABEL + ':乾跑:' + dryRun, calls: [], usage: null };
                }
            };
        };`);
    const h = await startAgent({ AGENT_ADAPTER: 'module', AGENT_ADAPTER_MODULE: file, FAKE_LABEL: '甲' });
    try {
        assert.ok(h.logs.some(line => line.includes('介面卡工廠已呼叫')), '工廠拿到的是插件的日誌');
        h.say('@agent 你好', { id: 'm1' });
        assert.equal((await h.untilReplies())[0].content, '標籤:甲:乾跑:false');
    } finally { await h.close(); }
});

test('T14 模組要求工具呼叫:執行期驗證參數、執行讀取類工具,觀察再送回模組', async () => {
    const file = writeModule(`
        export default {
            async complete(request) {
                if (request.messages.some(m => m.role === 'tool')) return { text: '完成。', calls: [], usage: { total: 2 } };
                return { text: '', calls: [{ id: 'call-1', name: 'list_topics', args: {} }], usage: { total: 1 } };
            }
        };`);
    const h = await startAgent({ AGENT_ADAPTER: 'module', AGENT_ADAPTER_MODULE: file });
    try {
        h.say('@agent 列一下', { id: 'm1' });
        const replies = await h.untilReplies();
        assert.equal(replies[0].content, '完成。');
        assert.equal(replies[0].meta.agent.steps, 2);
        assert.deepEqual(replies[0].meta.agent.tools, ['list_topics']);
        const observation = h.hook.requests[1].messages.at(-1);
        assert.equal(observation.role, 'tool');
        assert.equal(observation.callId, 'call-1');
    } finally { await h.close(); }
});

test('T14 設定缺漏:module 沒給模組路徑 → 啟動時說一次、不註冊任何東西,第一方指令照常', async () => {
    const h = await startAgent({ AGENT_ADAPTER: 'module' }, { firstParty: true });
    try {
        const entry = h.loaded.plugins.find(p => p.id === 'agent');
        assert.deepEqual(entry.endpoints, []);
        assert.deepEqual(entry.gates, []);
        assert.equal(h.logs.filter(line => /AGENT_ADAPTER=module 需要 AGENT_ADAPTER_MODULE/.test(line)).length, 1);
        h.say('!ping');
        await h.settle();
        assert.ok(h.direct().some(e => e.content === '🏓 Pong!'), '第一方指令插件不受影響');
    } finally { await h.close(); }
});

test('T14 模組載不進來:說一次、不註冊端點與閘門、點名沒有反應;日誌裡只有錯誤代碼', async () => {
    const cases = [
        ['檔案不存在', path.join(tmpDir('missing'), 'adapter.mjs'), /介面卡模組無法載入\(ERR_MODULE_NOT_FOUND\)/],
        ['沒有預設匯出', writeModule('export const something = 1;', 'nodefault'),
            /介面卡模組無法載入\(AGENT_ADAPTER_SHAPE\)/],
        ['預設匯出沒有 complete', writeModule('export default { id: "x" };', 'nocomplete'),
            /介面卡模組無法載入\(AGENT_ADAPTER_SHAPE\)/],
        ['工廠拋錯', writeModule(
            'export default () => { throw Object.assign(new Error("祕密訊息ABC"), { code: "E_FAKE" }); };', 'throws'),
            /介面卡模組無法載入\(E_FAKE\)/]
    ];
    for (const [what, file, expected] of cases) {
        const h = await startAgent({ AGENT_ADAPTER: 'module', AGENT_ADAPTER_MODULE: file });
        try {
            assert.equal(h.hook, null, `${what}:沒有測試掛鉤,表示沒有走到註冊`);
            assert.equal(h.kernel.hub.endpoints.has('agent:main'), false, `${what}:端點沒有註冊`);
            assert.equal(h.kernel.gates.gates.has('agent:control'), false, `${what}:閘門沒有註冊`);
            assert.equal(h.logs.filter(line => expected.test(line)).length, 1, `${what}:只說一次`);
            assert.equal(h.logs.some(line => line.includes('祕密訊息ABC')), false, `${what}:模組自己的錯誤訊息不進日誌`);
            h.say('@agent 你好', { id: 'm1' });
            await h.settle();
            assert.deepEqual(h.replies(), []);
            assert.deepEqual(h.direct(), []);
        } finally { await h.close(); }
    }
});

test('T14 相對路徑以行程的工作目錄為準', async () => {
    const dir = tmpDir('relative');
    fs.writeFileSync(path.join(dir, 'adapter.mjs'),
        'export default { async complete() { return { text: "相對路徑", calls: [], usage: null }; } };\n');
    const cwd = process.cwd();
    process.chdir(dir);
    let h = null;
    try {
        h = await startAgent({ AGENT_ADAPTER: 'module', AGENT_ADAPTER_MODULE: './adapter.mjs' });
        h.say('@agent 你好', { id: 'm1' });
        assert.equal((await h.untilReplies())[0].content, '相對路徑');
    } finally {
        if (h) await h.close();
        process.chdir(cwd);
    }
});

test('T14 介面卡不理會期限:任務準時結束、通知一次,介面卡收到中止訊號', async () => {
    const file = writeModule(`
        export default {
            async complete(request, { signal }) {
                globalThis.__up70FakeAdapterAborted = false;
                await new Promise((resolve, reject) => {
                    const timer = setTimeout(resolve, 5000);
                    signal.addEventListener('abort', () => {
                        clearTimeout(timer);
                        globalThis.__up70FakeAdapterAborted = true;
                        reject(new Error('aborted'));
                    }, { once: true });
                });
                return { text: '太遲', calls: [], usage: null };
            }
        };`, 'slow');
    const h = await startAgent({ AGENT_ADAPTER: 'module', AGENT_ADAPTER_MODULE: file, AGENT_DEADLINE_MS: '300' });
    try {
        h.say('@agent 慢慢想', { id: 'm1' });
        await waitFor(() => h.direct().length > 0, 5000);
        assert.equal(h.direct()[0].content, NOTICE_TIMEOUT);
        assert.equal(h.hook.stats.timeouts, 1);
        assert.equal(globalThis.__up70FakeAdapterAborted, true, '介面卡的中止訊號被觸發');
        assert.equal(h.hook.state.current, null);
        assert.deepEqual(h.replies(), []);
    } finally {
        delete globalThis.__up70FakeAdapterAborted;
        await h.close();
    }
});

test('T14 介面卡以類別回報失敗:任務以該類別結束,類別進日誌、錯誤訊息不進', async () => {
    const file = writeModule(`
        export default {
            async complete() { throw Object.assign(new Error('含祕密ABC 的細節'), { kind: 'permanent' }); }
        };`, 'permanent');
    const h = await startAgent({ AGENT_ADAPTER: 'module', AGENT_ADAPTER_MODULE: file });
    try {
        h.say('@agent 你好', { id: 'm1' });
        await waitFor(() => h.hook.stats.failures === 1);
        await h.settle();
        assert.equal(h.direct()[0].content, NOTICE_MODEL);
        assert.ok(h.logs.some(line => line.includes('任務結束:permanent')), '日誌記了類別');
        assert.equal(h.logs.some(line => line.includes('含祕密ABC')), false, '錯誤訊息不進日誌');
        assert.deepEqual(h.replies(), []);
    } finally { await h.close(); }
});

test('T15 乾跑旗標傳給模組:模組據此拒絕,任務以模組回報的類別結束', async () => {
    const file = writeModule(`
        export default function ({ dryRun }) {
            return {
                async complete() {
                    if (dryRun) throw Object.assign(new Error('乾跑:不呼叫模型'), { kind: 'dry-run' });
                    return { text: '不該走到這裡', calls: [], usage: null };
                }
            };
        };`, 'dryrun');
    const h = await startAgent({ AGENT_ADAPTER: 'module', AGENT_ADAPTER_MODULE: file, UP70_DRY_RUN: '1' });
    try {
        h.say('@agent 你好', { id: 'm1' });
        await waitFor(() => h.hook.stats.failures === 1);
        await h.settle();
        assert.ok(h.logs.some(line => line.includes('任務結束:dry-run')));
        assert.deepEqual(h.replies(), []);
    } finally { await h.close(); }
});
