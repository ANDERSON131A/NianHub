// check-settings.test.js — 設定檢查(tools/check-settings.mjs):與啟動時同一套規則、只讀、報表不含值。
// CLI 的測試一律指定夾具檔,從不以預設路徑讀取倉庫根目錄的 .env
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkEnv, renderReport } from '../tools/check-settings.mjs';
import { createKernel } from '../src/core/Kernel.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 子進程的環境:拿掉這個測試行程繼承而來的設定,結論才由夾具決定
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(UP70|AGENT)_/.test(key)));

test('合規的設定:核心逐項驗證;第一方插件、腳本與工具只確認有人讀;使用者插件的鍵不列出', () => {
    const result = checkEnv([
        'UP70_LOG_LEVEL=debug',
        'UP70_BREAKER_LIMIT=8',
        'UP70_COMMAND_PREFIX=/',
        'AGENT_ENABLED=1',
        'UP70_SITL_PORT=7789',
        'MY_PLUGIN_KEY=whatever'
    ].join('\n'), {});
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.items.map(({ key, verdict }) => [key, verdict]), [
        ['UP70_LOG_LEVEL', 'ok'],
        ['UP70_BREAKER_LIMIT', 'ok'],
        ['UP70_COMMAND_PREFIX', 'plugin'],
        ['AGENT_ENABLED', 'plugin'],
        ['UP70_SITL_PORT', 'tool']
    ]);
    const report = renderReport('.env', result).join('\n');
    assert.match(report, /✓ 核心設定 2 項合規/);
    assert.match(report, /第一方插件的設定 2 項\(由插件在啟動時驗證\)/);
});

test('不合規的核心設定:與啟動時同一套規則;空字串 = 未設,不列', () => {
    const RAW = 'not-a-number-x';
    const result = checkEnv(`UP70_JOIN_THRESHOLD=${RAW}\nUP70_BREAKER_LIMIT=0\nUP70_REPLAY_DEPTH=1.5\nUP70_LOG_LEVEL=\n`, {});
    assert.deepEqual(result.items.map(({ key, verdict }) => [key, verdict]), [
        ['UP70_JOIN_THRESHOLD', 'problem'],
        ['UP70_BREAKER_LIMIT', 'problem'],
        ['UP70_REPLAY_DEPTH', 'problem']
    ]);
    // 同一個值交給 createKernel:擋下的理由一字不差(設定檢查查得到的錯,啟動時一定擋下)
    for (const { key, message } of result.items) {
        const value = { UP70_JOIN_THRESHOLD: RAW, UP70_BREAKER_LIMIT: '0', UP70_REPLAY_DEPTH: '1.5' }[key];
        assert.throws(() => createKernel({ store: new MemoryTopicStore(), logLevel: 'silent', config: { [key]: value } }),
            error => error.code === 'ERR_UP70_SETTINGS' && error.problems[0].message === message, key);
    }
});

test('報表只有鍵名、規則與數量 —— 不含任何設定的值', () => {
    const RAW = 'not-a-number-x';
    const result = checkEnv(`UP70_JOIN_THRESHOLD=${RAW}\nMY_PLUGIN_KEY=plugin-side-value\n`, {});
    const report = renderReport('.env', result).join('\n');
    assert.match(report, /UP70_JOIN_THRESHOLD 必須是 0 到 1 之間的數字/);
    assert.equal(report.includes(RAW), false);
    assert.equal(report.includes('plugin-side-value'), false);
});

test('外部環境變數優先於 .env(與啟動時相同);被蓋過的鍵會標示', () => {
    const file = 'UP70_BREAKER_LIMIT=0\nUP70_JOIN_THRESHOLD=0.5\nUP70_LOG_LEVEL=info\n';
    const result = checkEnv(file, { UP70_BREAKER_LIMIT: '12', UP70_JOIN_THRESHOLD: '0.5', UP70_MAX_DEPTH: '3' });
    assert.deepEqual(result.items.map(({ key, verdict, shadowed }) => [key, verdict, shadowed ?? false]), [
        ['UP70_BREAKER_LIMIT', 'ok', true],       // 檔案裡的值不合規,但被外部的值蓋過 → 以外部的為準
        ['UP70_JOIN_THRESHOLD', 'ok', false],     // 兩邊相同:不算被蓋過
        ['UP70_LOG_LEVEL', 'ok', false],          // 只在檔案裡
        ['UP70_MAX_DEPTH', 'ok', false]           // 只在外部
    ]);
    assert.match(renderReport('.env', result).join('\n'), /外部環境變數優先於 \.env:UP70_BREAKER_LIMIT/);
});

test('沒有任何程式讀的 UP70_* / AGENT_* 一律指出(多半是拼字打錯)', () => {
    const result = checkEnv('UP70_TRANSPORT_TOKNE=abc\nAGENT_DEADLINE=1000\n', {});
    assert.deepEqual(result.items.map(({ key, verdict }) => [key, verdict]), [
        ['UP70_TRANSPORT_TOKNE', 'unknown'],
        ['AGENT_DEADLINE', 'unknown']
    ]);
    assert.match(renderReport('.env', result).join('\n'), /\? UP70_TRANSPORT_TOKNE 沒有任何程式讀取這個鍵/);
});

test('設定檔內容損壞:回報行號,不解析半套', () => {
    const result = checkEnv('UP70_LOG_LEVEL=debug\n這行壞了\n', {});
    assert.equal(result.status, 'broken');
    assert.match(result.message, /第 2 行/);
    assert.deepEqual(result.items, []);
    assert.match(renderReport('.env', result).join('\n'), /內容損壞:第 2 行/);
});

test('CLI:結束碼 0 合規、1 有問題、2 用法錯誤;沒有 .env 視為全用預設;外部環境變數同樣受檢', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-checksettings-'));
    const run = (args, env = {}) => spawnSync(process.execPath, [path.join('tools', 'check-settings.mjs'), ...args], {
        cwd: ROOT, env: { ...cleanEnv(), ...env }, encoding: 'utf8'
    });
    const output = result => result.stdout + result.stderr;
    try {
        const good = path.join(dir, 'good.env');
        const bad = path.join(dir, 'bad.env');
        const broken = path.join(dir, 'broken.env');
        fs.writeFileSync(good, 'UP70_LOG_LEVEL=debug\nMY_PLUGIN_KEY=plugin-side-value\n');
        fs.writeFileSync(bad, 'UP70_BREAKER_LIMIT=0\nMY_PLUGIN_KEY=plugin-side-value\n');
        fs.writeFileSync(broken, '沒有等號\n');

        const ok = run([good]);
        assert.equal(ok.status, 0, output(ok));
        assert.match(ok.stdout, /✓ 核心設定 1 項合規/);
        const ng = run([bad]);
        assert.equal(ng.status, 1, output(ng));
        assert.match(ng.stdout, /UP70_BREAKER_LIMIT 必須是 1 以上的整數/);
        assert.equal(output(ng).includes('plugin-side-value'), false, '使用者插件的值不會出現');
        assert.equal(run([broken]).status, 1);
        assert.equal(run(['--nope']).status, 2);
        const missing = run([path.join(dir, 'missing.env')]);
        assert.equal(missing.status, 0, output(missing));
        assert.match(missing.stdout, /沒有 .*missing\.env:全部使用預設值/);

        const injected = run([good], { UP70_JOIN_THRESHOLD: 'oops' });
        assert.equal(injected.status, 1, output(injected));
        assert.match(injected.stdout, /UP70_JOIN_THRESHOLD 必須是 0 到 1 之間的數字/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
