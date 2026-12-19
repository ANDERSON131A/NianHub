// _net-readonly.mjs — dry run 唯讀守衛(node --import 預載)
// 政策:對外部只讀 —— GET/HEAD/OPTIONS 放行;凡把資料送出去的方法(POST/PUT/PATCH/DELETE)
// 一律記錄並攔下(拋錯)。本機 bind/listen 不受限;net/tls/dns 不動 —— 放行 GET 就必須讓
// 底層 socket 連線,守衛的保證範圍因此是「經 fetch / http / https 的方法層」,
// 原生 socket 直連的出口不在保證內(誠實邊界,見 roadmap 風險)。
// 用法:node --import ./test/_net-readonly.mjs index.js
//
// 報告:環境變數 UP70_NET_GUARD_REPORT 有設時,行程結束同步寫 JSON { blocked, reads };
// 記錄只含 host 不含 path —— path 可能攜帶對話內容。未設時只印 stderr(手動彩排用)。
// 刻意不進 node:test 套件:本模組改寫全域,會與 _no-net.js 的全擋守衛互踩;
// 驗證靠 dryrun.sh(第三道關卡)與手動 --import 抽驗。

import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const http = require('node:http');
const https = require('node:https');

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const report = { blocked: [], reads: 0 };

// 唯讀 → 計數並返回(呼叫端接著呼叫原函式);寫入 → 記錄並拋錯,不再返回。
// host 只取 authority,path/query 一律不記
function guard(method, host) {
    const m = String(method ?? 'GET').toUpperCase();
    if (READ_METHODS.has(m)) {
        report.reads++;
        return;
    }
    report.blocked.push({ method: m, host, at: Date.now() });
    console.error(`[net-readonly] 攔下外部寫入意圖:${m} ${host}`);
    throw new Error(`dry run:外部寫入已攔(${m} ${host})`);
}

function hostOf(urlish, base = '') {
    const raw = String(urlish);
    try { return new URL(raw).host; } catch { /* 絕對網址直接解析;相對路徑才落到 base */ }
    try { return new URL(raw, base).host; }
    catch { return '(無法解析)'; }
}

// 1) 全域 fetch:method 可能來自 init,也可能來自 Request 物件
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
    const isRequest = input && typeof input === 'object' && typeof input.url === 'string';
    const method = init?.method ?? (isRequest ? input.method : null) ?? 'GET';
    const url = isRequest ? input.url : input;
    guard(method, hostOf(url));
    return realFetch(input, init);
};

// 2) http/https.request:兩種簽章 —— (options[, cb]) 與 (url[, options][, cb])
function wrapRequest(mod, scheme) {
    const original = mod.request;
    mod.request = function (...args) {
        let urlArg = null;
        let options = null;
        if (typeof args[0] === 'string' || args[0] instanceof URL) {
            urlArg = args[0];
            if (args[1] && typeof args[1] === 'object' && !(args[1] instanceof URL)) options = args[1];
        } else if (args[0] && typeof args[0] === 'object') {
            options = args[0];
        } else {
            options = {};
        }
        const base = `${scheme}://x`;                  // 僅供相對解析;記錄目標只有 host
        const host = options?.hostname ?? options?.host
            ?? (urlArg != null ? hostOf(urlArg, base) : '(未知)');
        guard(options?.method, host);
        return original.apply(this, args);
    };
}
wrapRequest(http, 'http');
wrapRequest(https, 'https');

// 行程收尾:報告落地(同步寫;exit handler 內只能同步)
const reportPath = process.env.UP70_NET_GUARD_REPORT;
if (reportPath) {
    process.on('exit', () => {
        try { fs.writeFileSync(reportPath, JSON.stringify(report, null, 2)); }
        catch { /* 報告寫不進去屬於彩排環境問題,不掩蓋行程原本的結束原因 */ }
    });
}
