// strategy-module.mjs — 載入在核心之外寫的分群策略模組(replay / cluster-eval / strategy-check 共用)
// 模組的匯出:default 是策略物件,或工廠函式 (params, kit) => 策略物件;插件與策略寫在同一個檔案時,
// 以具名匯出 strategy 提供策略(default 留給插件物件)。策略的契約見 docs/architecture.md §3.8。
// 這裡只做 import 與「是不是策略」的初步判別;形狀的查核與採用在解複用器的 useStrategy —— 與插件同一條路,
// 所以重放量到的就是線上掛到的
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export class StrategyLoadError extends Error {}

export async function loadStrategyModule(file) {
    const name = path.basename(file);
    let mod;
    try { mod = await import(pathToFileURL(path.resolve(file)).href); }
    catch (error) { throw new StrategyLoadError(`策略模組載入失敗(${name}):${error?.message ?? error}`); }
    if (mod.strategy === undefined && mod.default && typeof mod.default.setup === 'function') {
        throw new StrategyLoadError(`策略模組的 default 是插件物件(${name}):策略請以具名匯出 strategy 提供`);
    }
    const exported = mod.strategy ?? mod.default ?? mod;
    const kind = typeof exported;
    if (kind !== 'function' && (kind !== 'object' || exported === null)) {
        throw new StrategyLoadError(`策略模組的匯出不是策略(${name}):需要策略物件,或 (params, kit) => 策略物件 的工廠函式`);
    }
    return exported;
}

// 報表上的名字:檔名(去掉副檔名)—— 檔名不是訊息內容,可以印
export const strategyLabel = file => path.basename(file).replace(/\.(mjs|js|cjs)$/i, '');
