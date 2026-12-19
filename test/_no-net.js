//_no-net.js — 離線測試守衛(每個測試檔最先 import)
// 攔截所有已知網路出口,觸發即 throw ——「無網路」由斷言強制執行,不是口頭保證
// 出口清單:globalThis.fetch(undici/fetch)、http/https.request、net.Socket.connect、dns.lookup
// 以 createRequire 取 CJS 匯出物件(可變);ESM namespace 是唯讀的不能直接賦值
// 自帶根層 after hook:即使被測程式吞掉守衛拋出的錯誤,測試檔收尾時仍以斷言失敗揭露網路呼叫意圖

import { createRequire } from 'node:module';
import { after } from 'node:test';
import assert from 'node:assert/strict';

const MESSAGE = '離線測試禁止網路請求(測試守衛 _no-net 觸發)';
const guarded = { count: 0 };

// 1) globalThis.fetch
globalThis.fetch = () => { guarded.count++; throw new Error(MESSAGE); };

// 2-4) node 內建模組(CJS 匯出物件可變,同步生效無競態)
const require = createRequire(import.meta.url);
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const dns = require('node:dns');

http.request = function () { guarded.count++; throw new Error(MESSAGE); };
https.request = function () { guarded.count++; throw new Error(MESSAGE); };
net.Socket.prototype.connect = function () { guarded.count++; throw new Error(MESSAGE); };
dns.lookup = function () { guarded.count++; throw new Error(MESSAGE); };

// 根層 after hook:每個測試檔結束時強制驗證零網路呼叫意圖(含被 try/catch 吞掉的呼叫)
after(() => {
    assert.strictEqual(guarded.count, 0, `測試過程中出現 ${guarded.count} 次網路呼叫意圖`);
});

// 亦保留顯式斷言函式供單一測試內即時檢核
export function assertNoNetworkAttempts(t) {
    if (t?.assert) t.assert.strictEqual(guarded.count, 0, '測試過程中出現網路呼叫意圖');
    else assert.strictEqual(guarded.count, 0, '測試過程中出現網路呼叫意圖');
}

export default guarded;
