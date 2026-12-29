// public-entry.test.js — 套件的公開入口:src/public.js 的匯出釘住,並以套件名稱從外部解析一次
// (package.json 的 exports:import 'up70' 解析到入口;名單以外的深路徑被拒 —— 內部模組封裝在套件裡;
// 終端機殼 index.js 不再是模組入口)。全程在暫存目錄:不讀 repo 的 .env、不載使用者插件、不連網
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as entry from '../src/public.js';
import { KERNEL_OPTIONS, DEMUXER_OPTIONS_FREE } from '../src/core/Kernel.js';
import { SETTINGS } from '../src/core/settings.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));

// 公開介面的每一個成員。移除或更名是破壞變更(見 docs/versioning.md):改了程式就改這份名單、
// types/index.d.ts 與文件
const PUBLIC_EXPORTS = [
    'createKernel', 'default', 'ServiceRegistry', 'KERNEL_OPTIONS', 'DEMUXER_OPTIONS_FREE',
    'FileTopicStore', 'MemoryTopicStore',
    'createAgentRuntime', 'scriptAdapter', 'parseTrigger', 'repliesToAgent', 'controlVerb', 'validateArgs', 'splitText', 'mentionPattern',
    'DefaultRoutingStrategy', 'ROUTING_DEFAULTS', 'DECISION_KINDS', 'ROUTING_KIT', 'checkStrategy',
    // 傳輸層(ctx.transport 的同一份內容)
    'FRAME', 'AERR', 'ANCP_MAJOR', 'REPLY_OF', 'REQUEST_OF', 'QUERY_OPS', 'JSON_BOX',
    'DEFAULT_MAX_JSON_BYTES', 'MAX_ID_CHARS', 'MAX_TEXT_CHARS', 'DEFAULT_MAX_FRAME_BYTES',
    'ProtocolError', 'ancpMajor', 'isDefinedFrame', 'encodeFrame', 'decodeFrame',
    'AncpSession', 'DEFAULT_HEARTBEAT_MS', 'DEFAULT_ACK_TIMEOUT_MS', 'HANDSHAKE_TIMEOUT_MS',
    'MAX_PENDING', 'LEASE_FACTOR', 'CLOSE_GRACE_MS', 'StandardMessage', 'TRANSPORT_API',
    'createLogger', 'LOG_LEVELS', 'SettingsError', 'Up70Error',
    'PLUGIN_API_VERSION', 'PLUGIN_CAPABILITIES', 'DEFAULT_PUBLIC_SERVICES', 'ANCP_VERSION', 'VERSIONS',
    // 宿主與接入層共用的核心資料形狀
    'MessageCatch', 'PlatformEndpoint', 'ACTIVITY_KIND', 'atomicWrite', 'ContextBoxFile', 'EndpointsHub', 'MockCliCatch'
];

test('公開入口:釘住每一個匯出,而且每一個都有值(轉匯出寫錯名字會是 undefined)', () => {
    assert.deepEqual(Object.keys(entry).sort(), [...PUBLIC_EXPORTS].sort());
    for (const name of Object.keys(entry)) assert.notEqual(entry[name], undefined, `匯出 ${name} 沒有值`);
    assert.equal(entry.default, entry.createKernel);
    assert.equal(typeof entry.createKernel, 'function');
    assert.equal(typeof entry.ServiceRegistry, 'function');
    assert.equal(entry.PLUGIN_CAPABILITIES instanceof Object, true);
});

test('createKernel 認得的選項:核心選項 + 設定表上屬於核心的選項;demuxer 的自由選項不在設定表裡', () => {
    const kernelRows = SETTINGS.filter(s => s.via !== 'demuxer').map(s => s.option);
    for (const option of kernelRows) assert.ok(KERNEL_OPTIONS.includes(option), `設定表的 ${option} 應是 createKernel 的頂層選項`);
    for (const option of KERNEL_OPTIONS) {
        assert.ok(kernelRows.includes(option)
            || ['config', 'logger', 'logStream', 'logPrefix', 'store', 'hub', 'userService', 'gates', 'gateway', 'plugins',
                'services', 'publicServices', 'onEndpointError', 'onGateError', 'historyProvider', 'botId', 'pluginsDirs', 'demuxerOptions',
                'beforeMessage', 'stopHooks'].includes(option),
            `KERNEL_OPTIONS 列了設定表以外的 ${option}:請在這裡補上它的身分`);
    }
    assert.equal(new Set(KERNEL_OPTIONS).size, KERNEL_OPTIONS.length, '選項不重複');
    for (const option of DEMUXER_OPTIONS_FREE) {
        assert.equal(SETTINGS.some(s => s.option === option), false, `${option} 應是設定表以外的 demuxer 選項`);
    }
});

test('package.json:入口是 src/public.js(不再是終端機殼),exports 只公開根與 package.json', () => {
    assert.equal(pkg.main, './src/public.js');
    assert.equal(pkg.types, './types/index.d.ts');
    assert.deepEqual(pkg.exports, {
        '.': { types: './types/index.d.ts', default: './src/public.js' },
        './package.json': './package.json'
    });
    for (const file of [pkg.main, pkg.types, pkg.exports['.'].default]) {
        assert.ok(fs.existsSync(path.join(REPO, file)), `${file} 應存在`);
    }
    assert.equal(fs.existsSync(path.join(REPO, 'index.js')), true, '終端機入口仍是可執行檔');
});

test('package.json 與 LICENSE:保留所有權利(擁有者 2026-12-18 的決定)', () => {
    assert.equal(pkg.license, 'UNLICENSED');
    assert.equal(pkg.private, true);
    const license = fs.readFileSync(path.join(REPO, 'LICENSE'), 'utf8');
    assert.match(license, /All rights reserved/);
    assert.match(license, /保留/);
});

// 子程序的環境:不帶測試行程自己的 UP70_* / AGENT_*,只給這一次的資料目錄
const childEnv = dataDir => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^UP70_|^AGENT_/.test(key)) delete env[key];
    return { ...env, UP70_DATA_DIR: dataDir };
};

test('匯入入口沒有副作用:不建 .env、不建資料目錄、不碰工作目錄', () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-public-'));
    try {
        const script = path.join(work, 'import-only.mjs');
        fs.writeFileSync(script, `await import(${JSON.stringify(new URL('../src/public.js', import.meta.url).href)});\nconsole.log('IMPORTED');\n`);
        // 只留腳本本身:匯入之後工作目錄不該多出任何東西
        const run = spawnSync(process.execPath, [script], {
            cwd: work,
            env: childEnv(path.join(work, 'data')),
            encoding: 'utf8',
            timeout: 30_000
        });
        assert.equal(run.status, 0, `匯入應成功(stdout:${run.stdout} stderr:${run.stderr})`);
        assert.match(run.stdout, /IMPORTED/);
        assert.equal(run.stderr.trim(), '', '匯入入口不輸出任何日誌');
        assert.deepEqual(fs.readdirSync(work), ['import-only.mjs'], '工作目錄沒有多出檔案(.env、資料目錄都不該出現)');
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }
});

test('以套件名稱從外部使用:import \'up70\' 解析到入口、建核心、送一則、關機;深路徑被擋', (t) => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-public-'));
    const link = path.join(work, 'node_modules', 'up70');
    try {
        fs.mkdirSync(path.dirname(link));
        // 以目錄連結把 repo 放進 node_modules/up70(Windows 上的 junction 不需要系統管理員)。
        // 清理前先拆連結:fs.rmSync(recursive) 遇到連結只拆連結、不進入目標,這裡還是明確拆掉
        try {
            fs.symlinkSync(REPO.replace(/[\\/]$/, ''), link, 'junction');
        } catch (error) {
            if (error.code === 'EPERM' || error.code === 'EACCES') return t.skip(`這個環境不能建立目錄連結(${error.code})`);
            throw error;
        }
        fs.writeFileSync(path.join(work, 'consumer.mjs'), [
            "import { createKernel, MemoryTopicStore, StandardMessage } from 'up70';",
            "import pkg from 'up70/package.json' with { type: 'json' };",
            "const kernel = createKernel({ store: new MemoryTopicStore(), logLevel: 'silent', pluginsDirs: [] });",
            "await kernel.start();",
            "await kernel.gateway.forward(new StandardMessage({ id: 'm1', platform: 'demo', author: { id: 'u1' }, channel: { id: 'general' }, content: '想架一台伺服器' }));",
            "const topics = kernel.demuxer.listTopics('general');",
            "await kernel.stop('done');",
            "let blocked = '';",
            "try { await import('up70/src/core/Kernel.js'); } catch (error) { blocked = error.code; }",
            "console.log(JSON.stringify({ name: pkg.name, topics: topics.length, msgs: topics[0]?.msgCount ?? 0, phase: kernel.status().phase, blocked }));"
        ].join('\n'));
        const run = spawnSync(process.execPath, [path.join(work, 'consumer.mjs')], {
            cwd: work,
            env: childEnv(path.join(work, 'data')),
            encoding: 'utf8',
            timeout: 30_000
        });
        assert.equal(run.status, 0, `消費者應跑完(stdout:${run.stdout} stderr:${run.stderr})`);
        const result = JSON.parse(run.stdout.trim().split('\n').at(-1));
        assert.deepEqual(result, { name: 'up70', topics: 1, msgs: 1, phase: 'stopped', blocked: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
        assert.equal(fs.existsSync(path.join(work, '.env')), false, '套件形式的用法不讀也不建 .env');
    } finally {
        if (fs.existsSync(link)) fs.unlinkSync(link);
        fs.rmSync(work, { recursive: true, force: true });
    }
});
