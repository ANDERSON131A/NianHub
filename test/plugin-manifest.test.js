//plugin-manifest.test.js — 插件 manifest 中繼資料(version / description / capabilities)的驗證
// 原則釘點:不合格的 manifest 永遠不執行 setup;未知的能力名只記錄、永不拒絕載入;
// 載入器與文件產生器共用 readManifestMeta 這一份實作;第一方插件本身就是合格的範例
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import EndpointsHub from '../src/core/endpoints/EndpointsHub.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import PluginLoader, { readManifestMeta } from '../src/core/plugins/PluginLoader.js';
import agent from '../plugins.d/agent.mjs';
import commands from '../plugins.d/commands.mjs';
import { createTransportPlugin } from '../plugins.d/transport.mjs';

// ── 測試夾具:臨時插件目錄 + 最小組態的載入器(同 endpoint.test.js 的樣式)────────
function makePluginsDir(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-manifest-'));
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    return dir;
}

function mkLoader(pluginsDir, log = () => {}) {
    const hub = new EndpointsHub();
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    return new PluginLoader({ pluginsDir, hub, demuxer, log, config: process.env });
}

function cleanup(loader, dir) {
    return loader.unloadAll().finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('manifest 宣告三個欄位 → loader.list() 原樣攜帶(capabilities 去重、保序)', async () => {
    const dir = makePluginsDir({
        'full.mjs': `export default { id: 'full', ancp: '1.0', version: '2.4.1', description: '測試插件',
            capabilities: ['reply', 'gates', 'reply'], async setup(ctx) { ctx.registerEndpoint({ id: 'm', deliver() {} }); } };`
    });
    const loader = mkLoader(dir);
    try {
        const list = await loader.loadAll();
        assert.equal(list.length, 1);
        assert.deepEqual(list[0], {
            id: 'full', ancp: '1.0', version: '2.4.1', description: '測試插件',
            capabilities: ['reply', 'gates'], endpoints: ['full:m'], gates: [],
            audit: { declared: ['reply', 'gates'], declaredButUnused: ['reply', 'gates'], used: ['endpoints'], usedButUndeclared: ['endpoints'] }
        });
    } finally { await cleanup(loader, dir); }
});

test('manifest 三個欄位皆未宣告 → 回到預設值(version 0.0.0 / 空說明 / 空能力)', async () => {
    const dir = makePluginsDir({
        'bare.mjs': `export default { id: 'bare', ancp: '1.0', async setup() {} };`
    });
    const loader = mkLoader(dir);
    try {
        const list = await loader.loadAll();
        assert.deepEqual(list[0], {
            id: 'bare', ancp: '1.0', version: '0.0.0', description: '',
            capabilities: [], endpoints: [], gates: [],
            audit: { declared: [], declaredButUnused: [], used: [], usedButUndeclared: [] }
        });
    } finally { await cleanup(loader, dir); }
});

test('不合格的中繼資料 → 拒絕載入、不執行 setup,同目錄的其他插件照常載入', async () => {
    const dir = makePluginsDir({
        'bad-version.mjs':     `export default { id: 'bv', ancp: '1.0', version: 1, async setup(ctx) { globalThis.__up70ManifestProbeRan = true; ctx.registerEndpoint({ id: 'x', deliver() {} }); } };`,
        'bad-description.mjs': `export default { id: 'bd', ancp: '1.0', description: {}, async setup(ctx) { ctx.registerEndpoint({ id: 'x', deliver() {} }); } };`,
        'bad-caps-string.mjs': `export default { id: 'bc', ancp: '1.0', capabilities: 'gates', async setup(ctx) { ctx.registerEndpoint({ id: 'x', deliver() {} }); } };`,
        'bad-caps-item.mjs':   `export default { id: 'bi', ancp: '1.0', capabilities: ['gates', 42], async setup(ctx) { ctx.registerEndpoint({ id: 'x', deliver() {} }); } };`,
        'good.mjs':            `export default { id: 'good', ancp: '1.0', async setup(ctx) { ctx.registerEndpoint({ id: 'm', deliver() {} }); } };`
    });
    const loader = mkLoader(dir);
    try {
        const list = await loader.loadAll();
        assert.deepEqual(list.map(p => p.id), ['good']);         // 只有合格的插件載入
        const errs = Object.fromEntries(loader.errors.map(e => [e.file, e.message]));
        assert.match(errs['bad-version.mjs'], /version 須為字串/);
        assert.match(errs['bad-description.mjs'], /description 須為字串/);
        assert.match(errs['bad-caps-string.mjs'], /capabilities 須為字串陣列/);
        assert.match(errs['bad-caps-item.mjs'], /capabilities 須為字串陣列/);
        assert.equal(loader.errors.length, 4);
        // setup 一律沒跑:被拒絕的插件不曾註冊端點、不曾執行任何副作用
        for (const id of ['bv', 'bd', 'bc', 'bi']) assert.equal(loader.loaded.has(id), false, `${id} 未載入`);
        assert.equal(globalThis.__up70ManifestProbeRan, undefined, '被拒絕的插件不曾執行 setup');
    } finally {
        delete globalThis.__up70ManifestProbeRan;
        await cleanup(loader, dir);
    }
});

test('未知的能力名 → 照樣載入,略過並逐名記錄一行(含可用詞彙)', async () => {
    const dir = makePluginsDir({
        'teleport.mjs': `export default { id: 'tp', ancp: '1.0', capabilities: ['gates', 'teleport', 'gates'], async setup() {} };`
    });
    const lines = [];
    const loader = mkLoader(dir, line => lines.push(line));
    try {
        const list = await loader.loadAll();
        assert.equal(loader.errors.length, 0, '未知的能力名不是拒絕載入的理由');
        assert.deepEqual(list[0].capabilities, ['gates']);       // 只保留詞彙內的能力;重複去除
        const notices = lines.filter(l => l.includes('teleport'));
        assert.equal(notices.length, 1, '重複的未知能力名只記錄一行');
        assert.match(notices[0], /tp 宣告了未知的能力 "teleport"/);
        assert.match(notices[0], /已略過/);
    } finally { await cleanup(loader, dir); }
});

test('第一方插件(agent、commands、transport)宣告全部三個欄位,且只宣告已知的能力', () => {
    for (const plugin of [agent, commands, createTransportPlugin()]) {
        assert.equal(typeof plugin.version, 'string');
        assert.ok(plugin.version.length > 0, `${plugin.id} 有 version`);
        assert.equal(typeof plugin.description, 'string');
        assert.ok(plugin.description.length > 0, `${plugin.id} 有 description`);
        assert.ok(Array.isArray(plugin.capabilities) && plugin.capabilities.length > 0, `${plugin.id} 有 capabilities`);
        const meta = readManifestMeta(plugin);
        assert.deepEqual(meta.unknown, [], `${plugin.id} 只宣告 PLUGIN_CAPABILITIES 詞彙內的能力`);
        assert.deepEqual(meta.capabilities, plugin.capabilities);
    }
});

test('readManifestMeta 是純函數:不改輸入、重複呼叫結果一致;未知能力進 unknown 而非 capabilities', () => {
    const plugin = { id: 'x', ancp: '1.0', version: '1.2.3', description: '說明', capabilities: ['reply', 'nope', 'reply', 'nope'] };
    const before = JSON.stringify(plugin);
    const first = readManifestMeta(plugin);
    const second = readManifestMeta(plugin);
    assert.equal(JSON.stringify(plugin), before, '輸入物件不被修改');
    assert.deepEqual(first, second, '重複呼叫結果一致');
    assert.deepEqual(first, { version: '1.2.3', description: '說明', capabilities: ['reply'], unknown: ['nope'] });
    assert.deepEqual(readManifestMeta({ id: 'y', ancp: '1.0' }), { version: '0.0.0', description: '', capabilities: [], unknown: [] });
    assert.throws(() => readManifestMeta({ id: 'z', ancp: '1.0', capabilities: [''] }), /capabilities 須為字串陣列/, '空字串不是合格的能力名');
});
