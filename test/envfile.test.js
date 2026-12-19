// envfile.test.js — 環境設定檔生命週期釘死:解析形狀 + 建立/修復/備份遞增/覆蓋保護
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { after } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseEnvFile, loadEnvFile, applyEnv } from '../src/core/envFile.js';

// 每個測試一個一次性工作目錄(loadEnvFile 預設以 cwd 定位 .env);測試檔結束時全部收掉,不留在系統暫存
const workDirs = [];
function freshDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-env-'));
    workDirs.push(dir);
    return dir;
}
after(() => { for (const dir of workDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

// ── parseEnvFile:解析形狀 ─────────────────────────────────
test('parseEnvFile:註解、引號、行尾註解、BOM、CRLF 全數通過', () => {
    const raw = [
        '\uFEFF# 整行註解',
        'UP70_DATA_DIR=./data',                    // 一般值
        'UP70_PLUGINS_DIR = "./my plugins"  # 行尾註解',   // 雙引號 + 空白值
        "PLUGIN_KEY='abc=def#ghi'",                // 單引號保護 = 與 #
        '',
        '   # 縮排註解',
        'ANOTHER_KEY= spaced value '
    ].join('\r\n');                                // Windows CRLF
    const entries = parseEnvFile(raw);
    assert.deepEqual(entries, [
        { key: 'UP70_DATA_DIR', value: './data' },
        { key: 'UP70_PLUGINS_DIR', value: './my plugins' },
        { key: 'PLUGIN_KEY', value: 'abc=def#ghi' },
        { key: 'ANOTHER_KEY', value: 'spaced value' }
    ]);
});

test('parseEnvFile:缺等號 / 引號不匹配 / 重複鍵 —— 皆擲錯帶行號', () => {
    assert.throws(() => parseEnvFile('A=1\n這行沒有等號\n'), /第 2 行/);
    assert.throws(() => parseEnvFile('K="未閉合\n'), /第 1 行.*引號/);
    assert.throws(() => parseEnvFile('K=1\nK=2\n'), /第 2 行.*重複設定:K/);
    assert.throws(() => parseEnvFile('K=1\n"只有引號"\n'), /第 2 行/);   // 鍵名格式錯誤
});

test('parseEnvFile:未知鍵一律通過(插件鍵任意,驗證只管形狀)', () => {
    const entries = parseEnvFile('SOME_PLUGIN_SECRET=whatever\nUP70_DATA_DIR=./x');
    assert.equal(entries.length, 2);
    assert.equal(entries[0].key, 'SOME_PLUGIN_SECRET');
});

// ── loadEnvFile:建立 / 修復 / 備份遞增 ────────────────────
test('loadEnvFile:首次啟動建立範本並繼續(created)', () => {
    const dir = freshDir();
    const envPath = path.join(dir, '.env');
    const status = loadEnvFile({ envPath });
    assert.equal(status.status, 'created');
    assert.ok(fs.existsSync(envPath), '範本已落盤');
    const content = fs.readFileSync(envPath, 'utf8');
    assert.ok(content.includes('UP70_DATA_DIR'), '範本含內核設定說明');
    assert.ok(content.includes('AGENT_ENABLED'), '範本含第一方插件的設定');
    // 範本建立後再載入 = 正常解析(範本本身必須是合法格式),而且不套用任何設定(全部是註解)
    const again = loadEnvFile({ envPath });
    assert.equal(again.status, 'loaded');
    assert.equal(again.applied, 0);
});

test('loadEnvFile:配置損壞 → 備份 .env.old + 重建(repaired)', () => {
    const dir = freshDir();
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(envPath, 'UP70_DATA_DIR=./good\n這行壞了\n', 'utf8');

    const status = loadEnvFile({ envPath });
    assert.equal(status.status, 'repaired');
    assert.equal(status.backup, '.env.old');
    // 原始內容完整保存在備份裡(資料零丟失)
    assert.ok(fs.readFileSync(`${envPath}.old`, 'utf8').includes('./good'));
    // 新範本就位
    assert.equal(loadEnvFile({ envPath }).status, 'loaded');
});

test('loadEnvFile:連續修復 → 備份遞增命名,舊備份覆蓋情形不發生', () => {
    const dir = freshDir();
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(envPath, '壞1\n', 'utf8');
    assert.equal(loadEnvFile({ envPath }).backup, '.env.old');
    fs.writeFileSync(envPath, '壞2\n', 'utf8');
    assert.equal(loadEnvFile({ envPath }).backup, '.env.old.1');   // 遞增,舊備份留存
    fs.writeFileSync(envPath, '壞3\n', 'utf8');
    assert.equal(loadEnvFile({ envPath }).backup, '.env.old.2');
    assert.ok(fs.existsSync(`${envPath}.old`) && fs.existsSync(`${envPath}.old.1`), '舊備份全數留存');
});

test('loadEnvFile:環境問題(讀取層面失敗)→ 直接擲錯,配置檔保持原狀', () => {
    const dir = freshDir();
    const envPath = path.join(dir, '.env');
    fs.mkdirSync(envPath);                         // .env 是一個目錄 = 讀取必敗的環境形狀
    // 環境問題的分類邊界:擲錯交給呼叫端(exit 1),內容一個位元組都沒被動過
    assert.throws(() => loadEnvFile({ envPath }), /EISDIR/);
    assert.ok(fs.statSync(envPath).isDirectory(), '.env 原狀保留(目錄仍在那裡)');
    assert.equal(fs.existsSync(`${envPath}.old`), false, '環境問題觸發備份的情形不存在');
});

// ── applyEnv:覆蓋保護 ─────────────────────────────────────
test('applyEnv:process.env 既有鍵維持原值(外部注入優先)', () => {
    const KEY = 'UP70_ENVFILE_TEST_KEY';
    process.env[KEY] = 'from-caller';
    const applied = applyEnv([{ key: KEY, value: 'from-file' }]);
    assert.equal(process.env[KEY], 'from-caller', '既有鍵覆蓋情形不發生');
    delete process.env[KEY];
    // 未存在的鍵正常寫入
    const n = applyEnv([{ key: KEY, value: 'from-file' }]);
    assert.equal(n, 1);
    assert.equal(process.env[KEY], 'from-file');
    delete process.env[KEY];
});
