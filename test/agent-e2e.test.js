// agent-e2e.test.js — T17 端到端(子進程):終端機接入 + 真實的關機流程
// 子進程由隔離啟動器拉起:不載入 .env、只載入 repo 的第一方目錄,資料目錄與任務日誌都在暫存
import './_no-net.js';        // 離線守衛
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { REPO, tmpDir } from './_agent-harness.mjs';

const LAUNCHER = fileURLToPath(new URL('./_agent-e2e.mjs', import.meta.url));
const FUSE_MS = 8000;                      // 終端機接入層的關機保險絲(MockCliCatch)

// repo 真實資料目錄的檔名快照:只用來比對「有沒有變動」,不輸出內容
function snapshot() {
    const dir = path.join(REPO, 'tempjson');
    return fs.existsSync(dir) ? fs.readdirSync(dir).sort().join('|') : '';
}

function launch(input, extraEnv = {}) {
    const dir = tmpDir('e2e');
    const dataDir = path.join(dir, 'data');
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(dataDir);
    const env = {
        ...process.env,
        UP70_DATA_DIR: dataDir,
        AGENT_STATE_DIR: stateDir,
        AGENT_ENABLED: '1',
        AGENT_NAME: 'agent',
        AGENT_OWNER_IDS: 'user',
        ...extraEnv
    };
    const started = Date.now();
    const run = spawnSync(process.execPath, [LAUNCHER, dataDir], {
        input, env, encoding: 'utf8', timeout: 45000, cwd: dir
    });
    return {
        run, dataDir, stateDir, elapsed: Date.now() - started,
        cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
    };
}

test('T17 點名 → 回覆出現在終端機 → /quit 正常結束;回覆與任務日誌都落在隔離目錄', { timeout: 60000 }, () => {
    const before = snapshot();
    const r = launch('#general user:@agent #echo 你好嗎\n/quit\n');
    try {
        assert.equal(r.run.status, 0, r.run.stderr);
        assert.match(r.run.stdout, /\[general\] agent: 你好嗎/, '終端機看得到回覆,發言者是 agent');
        assert.ok(fs.existsSync(path.join(r.dataDir, 'general.cbox')), '話題容器落在隔離的資料目錄');
        assert.ok(fs.existsSync(path.join(r.stateDir, 'journal.jsonl')), '任務日誌落在隔離的狀態目錄');
        assert.equal(snapshot(), before, 'repo 的 tempjson 沒有變動');
        const loaded = [...r.run.stderr.matchAll(/已載入 ([a-z0-9-]+)/g)].map(m => m[1]).sort();
        assert.deepEqual(loaded, ['agent', 'commands', 'transport'], '只載入第一方目錄的三支');
        assert.equal(r.run.stderr.includes('unhandledRejection'), false);
    } finally { r.cleanup(); }
});

test('T17 控制詞:status 直接回覆,不進話題', { timeout: 60000 }, () => {
    const r = launch('#general user:@agent status\n/quit\n');
    try {
        assert.equal(r.run.status, 0, r.run.stderr);
        assert.match(r.run.stdout, /\[general\] ancraftbot: 助手狀態:進行中 0/);
        assert.equal(fs.existsSync(path.join(r.dataDir, 'general.cbox')), false, '控制詞沒有歸檔,頻道沒有容器檔');
    } finally { r.cleanup(); }
});

test('T17 關機時任務還在進行:寬限一結束就收手(K-a)—— 不等期限,結束碼 0,保險絲沒有跳', { timeout: 60000 }, () => {
    const r = launch('#general user:@agent #delay 20000 慢慢想\n/quit\n');
    try {
        assert.equal(r.run.status, 0, `結束碼 ${r.run.status}(保險絲會給 1)`);
        assert.ok(r.elapsed < FUSE_MS, `在保險絲之前結束(實測 ${r.elapsed} 毫秒)`);
        assert.ok(r.elapsed < 5500, `沒有等到任務的期限就結束了(實測 ${r.elapsed} 毫秒)`);
        assert.equal(/agent: 慢慢想/.test(r.run.stdout), false, '收手的任務沒有半個答案');
        assert.equal(/沒能在期限內答完/.test(r.run.stdout), false, '收手不是逾時:不留通知');
        // 任務日誌:收手的任務有結束紀錄,下一次啟動不會把它算成中斷
        const journal = fs.readFileSync(path.join(r.stateDir, 'journal.jsonl'), 'utf8');
        assert.match(journal, /"reason":"aborted"/);
        assert.equal(journal.includes('"interrupted"'), false);
    } finally { r.cleanup(); }
});

test('T17 未啟用:外掛清單多一個 agent,點名沒有反應,內核照常', { timeout: 60000 }, () => {
    const r = launch('#general user:@agent 你好\n!ping\n/quit\n', { AGENT_ENABLED: '0' });
    try {
        assert.equal(r.run.status, 0, r.run.stderr);
        assert.match(r.run.stdout, /\[general\] ancraftbot: 🏓 Pong!/, '第一方指令照常');
        assert.equal(/agent: /.test(r.run.stdout), false, '停用的插件不回話');
        assert.match(r.run.stderr, /已載入 agent/);
        assert.equal(fs.existsSync(path.join(r.stateDir, 'journal.jsonl')), false, '停用時連任務日誌都不建立');
    } finally { r.cleanup(); }
});
