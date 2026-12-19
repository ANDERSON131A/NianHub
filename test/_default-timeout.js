// _default-timeout.js — 測試的預設逾時。node:test 的預設是「不限時」:卡住的測試不會失敗,只會讓整套一直等
// (實例:變異檢查裡一個不結束的子進程,讓測試行程吊到被外部強制結束)。各測試檔從這裡拿 test;
// 個別測試仍然可以給自己的 timeout(明確給的優先)。node --test test/ 只執行 *.test.js,底線開頭的是輔助檔。
// 約定由 _default-timeout.test.js 守著:每個測試檔都從這裡拿 test
import { test as nodeTest } from 'node:test';

export const DEFAULT_TIMEOUT_MS = 60000;       // 最慢的合法測試約 30 秒(隔離演練);其餘都在數秒之內

// test(name, fn) / test(name, 毫秒, fn) / test(name, { timeout, skip, … }, fn) → 一律是帶著 timeout 的選項物件
export function withDefaultTimeout(options) {
    if (options === undefined || options === null) return { timeout: DEFAULT_TIMEOUT_MS };
    if (typeof options === 'number') return { timeout: options };
    return { timeout: DEFAULT_TIMEOUT_MS, ...options };
}

export function test(name, options, fn) {
    if (typeof options === 'function') return nodeTest(name, withDefaultTimeout(undefined), options);
    return nodeTest(name, withDefaultTimeout(options), fn);
}
