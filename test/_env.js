//_env.js — 測試資料目錄隔離(每個測試檔第一行 import)
// 必須在載入任何 src 模組「之前」設定:src/core/dataDir.js 於模組載入時讀取 env
// 每個測試檔是獨立子程序 → 各自取得獨立臨時目錄,完全不觸碰真實 tempjson/

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-'));
process.env.UP70_DATA_DIR = TEST_DATA_DIR;
