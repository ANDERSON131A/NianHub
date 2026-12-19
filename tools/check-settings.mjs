//check-settings.mjs — 設定檢查:只讀地檢查 .env 與環境變數;不套用、不寫入、不印值
// 核心的設定以設定表驗證(src/core/settings.js),與啟動時同一套規則 —— 這裡查得出來的錯,
// 啟動時一定擋下。第一方插件的設定由各插件在啟動時驗證,這裡只確認「有程式在讀這個鍵」;
// 沒有任何程式讀的 UP70_* / AGENT_* 一律指出(多半是拼字打錯)。
// 輸出只有鍵名與規則敘述,永遠不含設定的值。使用者插件的鍵(其他前綴)不在管轄範圍,不列出。
//
// 用法:
//   node tools/check-settings.mjs [路徑]      路徑預設為當前工作目錄的 .env
//
// 結束碼:0 沒有錯誤;1 有不合規的值、設定檔損壞,或有沒有人讀的鍵;2 用法錯誤

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnvFile, FIRST_PARTY_SETTINGS, SETTING_NAME_RE } from '../src/core/envFile.js';
import { settingByKey, fromEnv, checkSetting } from '../src/core/settings.js';
import { TOOL_SETTINGS } from './env-names.mjs';

const USAGE = `設定檢查:只讀地檢查 .env 與環境變數(不套用、不寫入、不印值)

用法:
  node tools/check-settings.mjs [路徑]      路徑預設為當前工作目錄的 .env

核心的設定以設定表驗證,與啟動時同一套規則;外部環境變數優先於 .env(與啟動時相同)。`;

// 檢查一份 .env 的內容。env 是「外部注入」的環境(通常是 process.env):既有的鍵優先於檔案。
// 回傳 { status, message?, items }:
//   status = 'ok' | 'broken'(解析失敗,message 帶行號)
//   items  = [{ key, verdict, message?, reader?, shadowed?}],只在實際有值的鍵上各一項(空字串 = 未設,不列):
//     verdict = 'ok'      核心設定,合規
//             | 'problem' 核心設定,不合規(message = 規則敘述)
//             | 'plugin'  第一方插件讀取(reader = 讀它的插件)
//             | 'tool'    腳本、工具或 worker 讀取(reader = 讀者)
//             | 'unknown' 沒有任何程式讀
//     shadowed = .env 裡有、外部環境也有(以外部的值為準)
export function checkEnv(raw, env = process.env) {
    let entries;
    try { entries = parseEnvFile(raw); }
    catch (error) { return { status: 'broken', message: error.message, items: [] }; }

    const fromFile = new Map(entries.map(({ key, value }) => [key, value]));
    const effective = new Map(fromFile);
    const injected = new Set();
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined || !SETTING_NAME_RE.test(key)) continue;
        if (!effective.has(key) || effective.get(key) !== value) injected.add(key);
        effective.set(key, value);
    }

    const readers = new Map([
        ...FIRST_PARTY_SETTINGS.map(s => [s.key, { verdict: 'plugin', reader: s.reader }]),
        ...TOOL_SETTINGS.map(s => [s.key, { verdict: 'tool', reader: s.reader }])
    ]);
    const items = [];
    for (const [key, value] of effective) {
        const shadowed = injected.has(key) && fromFile.has(key) ? true : undefined;
        const spec = settingByKey(key);
        if (spec) {
            const parsed = fromEnv(spec, value);
            if (parsed.unset) continue;                         // 空字串 = 未設,不算一項
            const problem = parsed.problem ?? checkSetting(spec, parsed.value);
            items.push({ key, verdict: problem ? 'problem' : 'ok', message: problem ?? undefined, shadowed });
        } else if (readers.has(key)) {
            items.push({ key, ...readers.get(key), shadowed });
        } else if (SETTING_NAME_RE.test(key)) {
            items.push({ key, verdict: 'unknown', message: '沒有任何程式讀取這個鍵(內核、第一方插件、腳本與工具都不讀;拼字可能打錯了)', shadowed });
        }
    }
    return { status: 'ok', items };
}

// 報表的文字(只有鍵名、規則與數量)。file 是顯示用的名稱
export function renderReport(file, result) {
    const of = verdict => result.items.filter(item => item.verdict === verdict);
    if (result.status === 'broken') {
        return [
            `  ✗ ${file} 內容損壞:${result.message}`,
            '    啟動時會備份為 .env.old 並重建範本 —— 原本的內容在備份裡'
        ];
    }
    const lines = [];
    const problems = of('problem');
    lines.push(problems.length === 0
        ? `  ✓ 核心設定 ${of('ok').length} 項合規`
        : `  ✗ 核心設定 ${of('ok').length} 項合規、${problems.length} 項不合規`);
    for (const { key, message } of problems) lines.push(`    ${key} ${message}`);

    const plugins = of('plugin');
    if (plugins.length > 0) {
        const byPlugin = new Map();
        for (const { reader } of plugins) byPlugin.set(reader, (byPlugin.get(reader) ?? 0) + 1);
        lines.push(`  · 第一方插件的設定 ${plugins.length} 項(由插件在啟動時驗證):${[...byPlugin].map(([reader, n]) => `${reader} ${n}`).join('、')}`);
    }
    const tools = of('tool');
    if (tools.length > 0) lines.push(`  · 腳本與工具的設定 ${tools.length} 項:${tools.map(({ key }) => key).join('、')}`);

    const unknown = of('unknown');
    for (const { key, message } of unknown) lines.push(`  ? ${key} ${message}`);

    const shadowed = result.items.filter(item => item.shadowed);
    if (shadowed.length > 0) lines.push(`  ℹ 外部環境變數優先於 ${file}:${shadowed.map(({ key }) => key).join('、')}`);
    return lines;
}

class UsageError extends Error {}

function parseArgs(argv) {
    let envPath = null;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '-h' || arg === '--help') return { help: true };
        if (arg.startsWith('-')) throw new UsageError(`無法辨識的選項:${arg}`);
        if (envPath !== null) throw new UsageError('只能指定一個檔案');
        envPath = arg;
    }
    return { help: false, shown: envPath ?? '.env', envPath: envPath ?? path.resolve(process.cwd(), '.env') };
}

function main(argv) {
    let opts;
    try { opts = parseArgs(argv); }
    catch (error) { console.error(USAGE, `\n${error.message}`); return 2; }
    if (opts.help) { console.log(USAGE); return 0; }

    let raw;
    try { raw = fs.readFileSync(opts.envPath, 'utf8'); }
    catch (error) {
        if (error.code === 'ENOENT') { console.log(`  · 沒有 ${opts.shown}:全部使用預設值(首次啟動時會自動建立範本)`); return 0; }
        console.error(`  ✗ 讀取 ${opts.shown} 失敗(${error.code ?? error.name})`);
        return 1;
    }

    // 報表全部走 stdout:成敗以結束碼表示,行序在重導向之後不變
    const result = checkEnv(raw, process.env);
    for (const line of renderReport(opts.shown, result)) console.log(line);
    const bad = result.status === 'broken' || result.items.some(item => item.verdict === 'problem' || item.verdict === 'unknown');
    return bad ? 1 : 0;
}

// 直接執行時才跑 CLI(被測試匯入時不動作);Windows 的磁碟機代號不分大小寫
const norm = url => (process.platform === 'win32' ? url.toLowerCase() : url);
if (process.argv[1] && norm(import.meta.url) === norm(pathToFileURL(path.resolve(process.argv[1])).href)) {
    process.exitCode = main(process.argv.slice(2));
}
