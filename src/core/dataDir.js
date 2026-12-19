//dataDir.js
// 運行期資料目錄(tempjson)統一出口
// 預設目錄的定義在 settings.js(核心設定的唯一來源),以 base64 組出 ——
// 刻意避開打包器(ncc)的靜態 fs-path 分析:
// 所有資料檔路徑皆由本模組動態解析,讓父表達式整體在執行期決定。
//
// 提供 resolveDataDir(override) 支援實例級隔離(同行程多顆內核各自獨立目錄),
// 並保留預設匯出 DATA_DIR 相容既有模組呼叫端。
// 本模組於載入時讀一次環境變數(供 UserService 這類模組層的預設路徑);
// 入口把 .env 的載入排在第一個 import,本模組因此拿到設定後的值

import path from 'path';
import { DEFAULT_DATA_DIR } from './settings.js';

const DEFAULT_DIR = DEFAULT_DATA_DIR;

export function resolveDataDir(override) {
    if (typeof override === 'string' && override.length > 0) return override;
    const envDir = process.env.UP70_DATA_DIR;
    return (typeof envDir === 'string' && envDir.length > 0) ? envDir : DEFAULT_DIR;
}

const DATA_DIR = resolveDataDir();

export default DATA_DIR;
