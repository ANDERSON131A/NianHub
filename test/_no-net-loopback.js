// _no-net-loopback.js — 離線測試守衛的「只放行迴圈」變體(每個測試檔最先 import)
// 規則:連線目標是 127.0.0.1 / ::1 / localhost,或走作業系統本機管道(Unix socket / Named Pipe),
// 一律放行;net.Server.prototype.listen(監聽本身)不是對外行為,不攔。
// 其餘的對外連線意圖一律攔下並記數:net.Socket.connect / net.connect / net.createConnection、
// dns.lookup(非迴圈名稱)、http.request / http.get(非迴圈目標)、全域 fetch(非迴圈目標);
// https 一律攔 —— 本專案的測試不需要 TLS,誤設的 https:// 目標不該有機會溜出迴圈之外。
// 與 _no-net.js 相同:攔下時記錄,並在根層 after 斷言「本測試檔零被攔意圖」——
// 即使被測程式以 try/catch 吞掉守衛拋出的錯誤,測試檔收尾時仍會以斷言失敗揭露。
// 以 createRequire 取 CJS 匯出物件(可變);ESM namespace 是唯讀的不能直接賦值。

import { createRequire } from 'node:module';
import { after } from 'node:test';
import assert from 'node:assert/strict';

export const GUARD_MESSAGE = '離線測試僅允許連向 127.0.0.1 / ::1 / localhost 與本機管道(測試守衛 _no-net-loopback 觸發)';
const MESSAGE = GUARD_MESSAGE;
const guarded = { count: 0 };

const require = createRequire(import.meta.url);
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const dns = require('node:dns');

// 目標是否落在迴圈之內。未指定 host 時 Node 以 localhost 連線,視同迴圈;
// 名稱只認 localhost(含 *.localhost 子網域),IP 只認 127/8 與 ::1(含 IPv4 映射寫法)
function isLoopbackHost(host) {
    if (host === undefined || host === null || host === '') return true;
    const h = String(host).toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
    if (h === 'localhost' || h.endsWith('.localhost')) return true;
    if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
    if (h === '::1' || h === '::ffff:127.0.0.1' || h === '::ffff:7f00:1') return true;
    return false;
}

// 本機管道:Unix domain socket 的絕對路徑,或 Windows Named Pipe(\\.\pipe\;一般字串需雙寫反斜線)
const isLocalPipe = p => typeof p === 'string' && (p.startsWith('/') || p.startsWith('\\\\.\\pipe\\'));

const blocked = via => detail => {
    guarded.count++;
    throw new Error(`${MESSAGE}(${via} → ${detail})`);
};

// ── net:深層(任何 Socket 的 connect)與出口(net.connect / net.createConnection)都檢 ──
// net.connect 與 net.createConnection 在 Node 裡是兩個名字;內部最終都會走到 Socket.prototype.connect,
// 出口與原型兩層都攔,確保無論呼叫者從哪個入口進來都繞不過去
function checkConnectTarget(args) {
    // net.connect / createConnection 內部以「正規化後的引數陣列」呼叫 Socket.prototype.connect(Node 22+):
    // [選項, 回呼]。陣列不拆開會被當成「未指定 host 的 localhost」放行 —— 在守衛載入之前取得的
    // createConnection 引用(模組層的捕捉)正是走這條路,所以原型層必須自行拆解
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (first !== null && typeof first === 'object') {
        if (isLocalPipe(first.path)) return { allow: true, detail: `本機管道 ${first.path}` };
        const host = first.host;                     // 未指定 = localhost(視同迴圈)
        return { allow: isLoopbackHost(host), detail: `${host ?? '(localhost 預設)'}:${first.port ?? '?'}` };
    }
    if (typeof first === 'string') return { allow: true, detail: `本機管道 ${first}` };      // path 形式
    if (typeof first === 'number') {
        const host = typeof args[1] === 'string' ? args[1] : undefined;
        return { allow: isLoopbackHost(host), detail: `${host ?? '(localhost 預設)'}:${first}` };
    }
    return { allow: false, detail: String(first) };
}

const socketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    const verdict = checkConnectTarget(args);
    if (!verdict.allow) throw blocked('net.connect')(verdict.detail);
    return socketConnect.apply(this, args);
};

const rawCreateConnection = net.createConnection;
const checkedCreateConnection = function (...args) {
    const verdict = checkConnectTarget(args);
    if (!verdict.allow) throw blocked('net.createConnection')(verdict.detail);
    return rawCreateConnection.apply(this, args);
};
net.createConnection = checkedCreateConnection;
net.connect = checkedCreateConnection;

// ── dns.lookup:只放行迴圈名稱與迴圈 IP;對外的名稱解析本身就是對外行為 ──
const dnsLookup = dns.lookup;
dns.lookup = function (hostname, ...rest) {
    const name = String(hostname);
    if (!isLoopbackHost(name)) throw blocked('dns.lookup')(name);
    return dnsLookup.call(this, hostname, ...rest);
};

// ── http / https:出站請求逐一檢查目標(http.request 與 http.get 分別包裝,
// 兩者各自拋錯,不重複記數);走本機管道(socketPath)的請求視同迴圈 ──
function targetOf(args) {
    let url = null, options = null;
    for (const a of args) {
        if (typeof a === 'string' || a instanceof URL) url = url ?? a;
        else if (a !== null && typeof a === 'object') options = a;
    }
    let protocol = 'http:', host = '';
    if (url !== null) {
        const u = url instanceof URL ? url : new URL(url);
        protocol = u.protocol;
        host = u.hostname;
    }
    if (options !== null) {
        if (typeof options.host === 'string') host = options.host;
        if (typeof options.socketPath === 'string') return { protocol: 'pipe:', host: options.socketPath };
    }
    return { protocol, host };
}

function checkHttpTarget(args, via) {
    const { protocol, host } = targetOf(args);
    const allow = protocol === 'pipe:' || (protocol === 'http:' && isLoopbackHost(host));
    return { allow, detail: `${protocol}//${host || '(localhost 預設)'}`, via };
}

const httpRequest = http.request, httpGet = http.get;
http.request = function (...args) {
    const verdict = checkHttpTarget(args, 'http.request');
    if (!verdict.allow) throw blocked(verdict.via)(verdict.detail);
    return httpRequest.apply(this, args);
};
http.get = function (...args) {
    const verdict = checkHttpTarget(args, 'http.get');
    if (!verdict.allow) throw blocked(verdict.via)(verdict.detail);
    return httpGet.apply(this, args);
};

// https 一律攔(含迴圈位址)
for (const [name, fn] of [['request', https.request], ['get', https.get]]) {
    https[name] = function (...args) {
        const verdict = checkHttpTarget(args, `https.${name}`);
        throw blocked(verdict.via)(verdict.detail);
    };
}

// ── 全域 fetch:http 且目標在迴圈之內才放行 ──
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
    const spec = typeof input === 'string' ? input
        : input instanceof URL ? input.href
        : typeof input?.url === 'string' ? input.url
        : String(input);
    let parsed;
    try { parsed = new URL(spec); } catch {
        throw blocked('fetch')(`無法解析的目標 ${spec}`);
    }
    const allow = parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname);
    if (!allow) throw blocked('fetch')(spec);
    return originalFetch(input, init);
};

// 根層 after hook:每個測試檔結束時強制驗證零對外連線意圖(含被 try/catch 吞掉的呼叫)
after(() => {
    assert.strictEqual(guarded.count, 0, `測試過程中出現 ${guarded.count} 次對外連線意圖(只允許迴圈位址與本機管道)`);
});

// 亦保留顯式斷言函式供單一測試內即時檢核
export function assertNoNetworkAttempts(t) {
    if (t?.assert) t.assert.strictEqual(guarded.count, 0, '測試過程中出現對外連線意圖');
    else assert.strictEqual(guarded.count, 0, '測試過程中出現對外連線意圖');
}

export default guarded;
