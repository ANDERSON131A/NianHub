// versioning.test.js — 版本與相容政策的釘子:VERSIONS 彙集的值 = 各定義處的值;
// status().versions 與入口的 VERSIONS 是同一份;docs/versioning.md 的「目前的值」跟著版本常數走
// (常數動了而那一頁沒跟著,這裡轉紅);失敗型態表與 PluginContext 的實際行為一致
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as entry from '../src/public.js';
import { VERSIONS } from '../src/core/versions.js';
import { ANCP_VERSION } from '../src/core/endpoints/Endpoint.js';
import { ANCP_MAJOR, FRAME, LAYOUT_VERSION } from '../src/core/transport/protocol.js';
import { PLUGIN_API_VERSION, PluginContext } from '../src/core/plugins/PluginContext.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import EndpointsHub from '../src/core/endpoints/EndpointsHub.js';
import { createLogger } from '../src/core/Logger.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

test('VERSIONS:彙集的值等於各定義處的值;唯讀;入口的 VERSIONS 是同一份', () => {
    assert.equal(Object.isFrozen(VERSIONS), true, 'VERSIONS 唯讀');
    assert.deepEqual({ ...VERSIONS }, {
        ancp: ANCP_VERSION,
        ancpMajor: ANCP_MAJOR,
        pluginApi: PLUGIN_API_VERSION,
        layout: LAYOUT_VERSION,
        frames: Object.keys(FRAME).length
    });
    assert.equal(VERSIONS.ancp, '1.0');
    assert.equal(VERSIONS.ancpMajor, 1);
    assert.equal(VERSIONS.layout, 2);
    assert.equal(VERSIONS.frames, 16);
    assert.equal(entry.VERSIONS, VERSIONS, '套件入口的 VERSIONS 與核心的是同一個物件');
});

test('kernel.status().versions:created、running、stopped 都看得到同一份 VERSIONS', async () => {
    const kernel = entry.createKernel({ store: new MemoryTopicStore(), logLevel: 'silent', pluginsDirs: [] });
    assert.equal(kernel.status().versions, VERSIONS, 'created');
    await kernel.start();
    assert.equal(kernel.status().versions, VERSIONS, 'running');
    await kernel.stop('test');
    assert.equal(kernel.status().versions, VERSIONS, 'stopped');
});

test('docs/versioning.md:「目前的值」與版本常數一致(常數動了,這一頁要跟著動)', () => {
    const page = read('docs', 'versioning.md');
    assert.ok(page.includes(`| **ANCP** | \`${VERSIONS.ancp}\`(主版本 \`${VERSIONS.ancpMajor}\`) |`), 'ANCP 一列');
    assert.ok(page.includes(`| **版次(layout)** | \`${VERSIONS.layout}\` |`), '版次一列');
    assert.ok(page.includes(`| **插件 API** | \`${VERSIONS.pluginApi}\` |`), '插件 API 一列');
    assert.ok(page.includes('`kernel.status().versions`'), '指出從哪裡一次看全');
    assert.ok(page.includes('`VERSIONS`'), '指出入口的匯出');
});

test('docs/versioning.md 的相對連結都指到存在的檔案', () => {
    const page = read('docs', 'versioning.md');
    const links = [...page.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map(m => m[1]);
    assert.ok(links.length > 0);
    for (const link of links) {
        if (/^[a-z]+:/i.test(link)) continue;
        assert.ok(fs.existsSync(path.resolve(ROOT, 'docs', link)), `連結 ${link} 應存在`);
    }
});

test('deployment.md §7.5 與 §9.2:插件 API 的現行版本、status 樣本的 versions 跟著 VERSIONS', () => {
    const manual = read('docs', 'deployment.md').replace(/\r\n/g, '\n'); // Windows 簽出的 CRLF 不影響樣本內容
    assert.ok(manual.includes(`現行版本是 \`${VERSIONS.pluginApi}\``), '§7.5 相容表的插件 API 現行版本');
    const sample = manual.match(/^\{\n  "phase": "running",\n  "uptimeMs": <毫秒>,\n  "versions": (\{[^\n]*\}),/m);
    assert.ok(sample, '§9.2 的狀態樣本要有 versions 一列');
    assert.deepEqual(JSON.parse(sample[1]), { ...VERSIONS });
});

test('失敗的型態(versioning.md §3):同步拋錯的成員同步拋錯;拒絕的 Promise 成員絕不同步拋錯', async () => {
    const demuxer = new TopicDemuxer({ logger: createLogger({ level: 'silent' }), store: new MemoryTopicStore() });
    const make = (extra = {}) => new PluginContext({ pluginId: 'ver', hub: new EndpointsHub(), demuxer, log: () => {}, ...extra });
    const ctx = make();

    // 同步拋錯的一列
    const syncThrows = {
        registerEndpoint: () => ctx.registerEndpoint({}),
        registerGate: () => ctx.registerGate({ peek: null }),
        reply: () => ctx.reply(null, 'x'),
        emitActivity: () => ctx.emitActivity(''),
        activitiesSince: () => ctx.activitiesSince(''),
        exportTopic: () => ctx.exportTopic('ch', 't', { format: 'bogus' }),
        searchTopics: () => ctx.searchTopics({ limit: 0 }),
        provideStatus: () => ctx.provideStatus('not a function'),
        provideStrategy: () => ctx.provideStrategy({}),
        onTeardown: () => ctx.onTeardown('not a function'),
        onStopping: () => ctx.onStopping('not a function'),
        appendTopicEntry: () => ctx.appendTopicEntry('ch', 't', { content: 'x', audience: { kind: 'bogus' } })
    };
    for (const [name, call] of Object.entries(syncThrows)) {
        assert.equal(typeof ctx[name], 'function', name);
        assert.throws(call, `ctx.${name} 應該同步拋錯`);
    }
    // forward:參數不合格同步拋錯;回傳的是管線的 Promise
    const relay = make({ gateway: { forward: () => Promise.resolve({ decision: { kind: 'new' } }) } });
    assert.throws(() => relay.forward(null), /author/);
    assert.equal(relay.forward({ author: {}, channel: {} }) instanceof Promise, true, 'forward 回傳管線的 Promise');

    // appendTopicEntry:欄位不合格回 false(不拋錯)
    assert.equal(ctx.appendTopicEntry('ch', 't', { content: 123 }), false);
    assert.equal(ctx.appendTopicEntry('ch', 't', null), false);

    // 拒絕的 Promise 的一列:絕不同步拋錯,而是回傳拒絕的 Promise
    const rejects = {
        ingest: () => ctx.ingest('', {}),
        moveTopicEntry: () => ctx.moveTopicEntry(null, null, null),
        importTopic: () => ctx.importTopic('ch', 'not bytes', { as: 'nope' })
    };
    for (const [name, call] of Object.entries(rejects)) {
        let promise;
        assert.doesNotThrow(() => { promise = call(); }, `ctx.${name} 不該同步拋錯`);
        assert.equal(promise instanceof Promise, true, `ctx.${name} 回傳 Promise`);
        await assert.rejects(promise, `ctx.${name} 的 Promise 應該被拒絕`);
    }

    // 解析為 null / false 的一列:讀不出子樹的位元組、不在清單上的端點
    const resolved = {
        'deserializeTopic(不是位元組)': () => ctx.deserializeTopic('not bytes'),
        'importTopic(不是位元組)': () => ctx.importTopic('ch', 'not bytes'),
        'unregisterEndpoint(不在清單)': () => ctx.unregisterEndpoint('nope')
    };
    const expected = { 'deserializeTopic(不是位元組)': null, 'importTopic(不是位元組)': null, 'unregisterEndpoint(不在清單)': false };
    for (const [label, call] of Object.entries(resolved)) {
        let promise;
        assert.doesNotThrow(() => { promise = call(); }, `${label} 不該同步拋錯`);
        assert.equal(promise instanceof Promise, true, `${label} 回傳 Promise`);
        assert.equal(await promise, expected[label], `${label} 的結果`);
    }
});
