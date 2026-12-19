// index.mjs — 情境清冊(依序執行)
// 前三個與第五、六個看的是內核本身(助手停用或只是旁觀);後兩個把助手放進來
// 之後是資料情境:同一個目錄裡的 *.json,每一份都是一個情境(訊息腳本與期望都寫在資料裡)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import hub from './hub.mjs';
import mention from './mention.mjs';
import split from './split.mjs';
import limits from './limits.mjs';
import discipline from './discipline.mjs';
import time from './time.mjs';
import tour from './tour.mjs';
import { DataScenarioError, loadDataScenarios } from '../data-scenario.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JS = [hub, mention, split, limits, discipline, time, tour];
const DATA = loadDataScenarios(HERE);

const seen = new Set();
for (const scenario of [...JS, ...DATA]) {
    if (seen.has(scenario.id)) throw new DataScenarioError(`情境 id 重複:${scenario.id}`);
    seen.add(scenario.id);
}

export default [...JS, ...DATA];
