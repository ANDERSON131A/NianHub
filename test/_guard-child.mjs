// _guard-child.mjs — 子進程離線守衛(node --import ./test/_guard-child.mjs <script> 預載)
// test/_no-net.js 的子進程版、fail-closed 變體:攔下任何網路意圖 → stderr 一行 → 立即 process.exit(3)。
// 結束碼 3 = 子進程嘗試連網;傳輸層會把非零結束轉成串流錯誤,測試據此斷言「worker 連了網」。
//
// stdio 的管道是 spawn 時就接好的既有 handle,不經過 connect / listen,因此正常的 stdio worker
// 完全不受守衛影響 —— 這一點由 transport-stdio.test.js 的完整往返(守衛下照常交握、收發幀)證明。
// 攔截面與 _no-net.js 同一份清單:net.Socket.prototype.connect、net.createConnection / net.connect、
// net.Server.prototype.listen、dns.lookup、http / https 的 request / get、全域 fetch。
// patch 打在 CJS 匯出物件上(require 與 ESM 的 default / 具名匯入都讀同一份屬性),
// 打在 prototype 上則涵蓋任何取得實例的方式 —— 實例方法一定走 prototype。
// --import 保證本模組先於被測腳本執行:patch 在任何應用程式碼取得模組之前就緒。

import { createRequire } from 'node:module';
import { writeSync } from 'node:fs';

const require = createRequire(import.meta.url);
const net = require('node:net');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');

// 以 writeSync 寫 fd 2:緊接著的 process.exit 不給非同步寫入被截斷的機會
const die = what => {
    try { writeSync(2, `[guard-child] 網路意圖: ${what}\n`); } catch { /* fd 2 不可寫:仍以結束碼回報 */ }
    process.exit(3);
};

net.Socket.prototype.connect = function (...args) { die(`net.Socket.prototype.connect(${args.length} 個引數)`); };
for (const fn of ['connect', 'createConnection']) {
    net[fn] = function (...args) { die(`net.${fn}(${args.length} 個引數)`); };
}
net.Server.prototype.listen = function (...args) { die(`net.Server.prototype.listen(${args.length} 個引數)`); };

dns.lookup = function (...args) { die(`dns.lookup(${args.length} 個引數)`); };
if (dns.promises) dns.promises.lookup = function (...args) { die('dns.promises.lookup(...)'); };

for (const [name, mod] of [['http', http], ['https', https]]) {
    mod.request = function (...args) { die(`${name}.request(...)`); };
    mod.get = function (...args) { die(`${name}.get(...)`); };
}

globalThis.fetch = function (...args) { die(`fetch(${String(args[0]).slice(0, 200)})`); };
