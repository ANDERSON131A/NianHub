//backup-drill.test.js — 備份、還原與版本回退的隔離演練(tools/backup-drill.mjs)釘子:整套跑過、報表的形狀與結束碼、
// 演練目錄自己收掉(--keep 才留著)、報表不含訊息內容,以及不碰 repo(repo 的 .env 與 backups/ 只有中繼資料被比較)
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T = { timeout: 120000 };
// 只看這支演練自己的目錄(mkdtemp 的 6 個隨機字元):整套測試平行跑時,別的測試檔正在用 up70-test-drill-transport-*,
// 用前綴比對會把它們算進來 —— 出現或消失的瞬間剛好落在兩次清點之間,就會誤判成「留下了目錄」
const drillDirs = () => fs.readdirSync(os.tmpdir()).filter(name => /^up70-test-drill-[A-Za-z0-9]{6}$/.test(name));
const cleanEnv = () => { const env = { ...process.env }; for (const key of Object.keys(env)) if (/^UP70_|^AGENT_/.test(key)) delete env[key]; return env; };
const run = args => spawnSync(process.execPath, [path.join(REPO, 'tools', 'backup-drill.mjs'), ...args], { cwd: REPO, env: cleanEnv(), encoding: 'utf8', timeout: 110000 });
const hasSh = spawnSync('sh', ['-c', 'true']).status === 0;
const maybeSkip = t => { if (!hasSh) { t.skip('沒有 sh(演練需要 Bash)'); return true; } return false; };

// repo 裡可能放著真實資料的兩個路徑:只取中繼資料(.env 的大小與修改時間、backups/ 裡有哪些項目),不讀內容。
// 演練若漏了給備份腳本環境變數,腳本會往 repo 的 backups/ 寫一份 —— 這裡抓得到
function meta() {
    let envMeta = 'absent';
    try { const s = fs.statSync(path.join(REPO, '.env')); envMeta = `${s.size}/${s.mtimeMs}`; }
    catch { /* 沒有 .env */ }
    let backups = 'absent';
    try { backups = fs.readdirSync(path.join(REPO, 'backups')).sort().join(','); }
    catch { /* 沒有 backups/ */ }
    return { env: envMeta, backups };
}

test('備份、還原與回退的隔離演練:建立 → 備份 → 還原到 B → 只用 B 讀回、重啟,全部通過並收掉演練目錄', T, t => {
    if (maybeSkip(t)) return;
    const dirsBefore = drillDirs();
    const metaBefore = meta();
    const r = run([]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^\[1\] 目錄 A:/m);
    assert.match(r.stdout, /^\[2\] 備份:/m);
    assert.match(r.stdout, /^\[3\] 還原到空的目錄 B:/m);
    assert.match(r.stdout, /^\[4\] 只用 B 啟動:/m);
    assert.match(r.stdout, /^\[5\] 跨版本:略過/m);
    assert.match(r.stdout, /^演練通過 ✓\(13 項\)$/m);
    assert.doesNotMatch(r.stdout, /\n  FAIL/, r.stdout);
    // 報表只有計數、識別碼與摘要:合成對話裡的字不會出現在報表裡
    for (const word of ['薄荷', '陽台', '伺服器', '磁碟滿']) {
        assert.ok(!r.stdout.includes(word) && !r.stderr.includes(word), `報表不該含「${word}」`);
    }
    assert.deepEqual(drillDirs().filter(name => !dirsBefore.includes(name)), [], '演練目錄要自己收掉');
    assert.deepEqual(meta(), metaBefore, 'repo 的 .env 與 backups/ 不該有變動');
});

test('--keep:演練目錄留著,報表的最後一行的前一行寫出它的位置', T, t => {
    if (maybeSkip(t)) return;
    const r = run(['--keep']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const lines = r.stdout.trimEnd().split('\n');
    assert.match(lines.at(-1), /^演練通過 ✓\(13 項\)$/);
    const kept = /^演練目錄保留:(.+)$/.exec(lines.at(-2))?.[1];
    assert.ok(kept, '要有「演練目錄保留:」那一行');
    t.after(() => fs.rmSync(kept, { recursive: true, force: true }));
    assert.ok(path.basename(kept).startsWith('up70-test-drill-'), `演練目錄的名稱不對:${path.basename(kept)}`);
    assert.deepEqual(fs.readdirSync(kept).sort(), ['backups', 'cwd-A', 'cwd-B1', 'cwd-B2', 'data-A', 'data-B', 'no-plugins']);
});

test('用法錯誤 → 結束碼 2、說明原因;--help → 結束碼 0', () => {
    const dirsBefore = drillDirs();
    const bogus = run(['--bogus']);
    assert.equal(bogus.status, 2);
    assert.match(bogus.stderr, /無法辨識的選項:--bogus/);
    const missing = run(['--old', path.join(os.tmpdir(), 'up70-no-such-old-tree')]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /--old 要指向一份程式的目錄/);
    assert.equal(run(['--old']).status, 2);
    const help = run(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /用法:\n  node tools\/backup-drill\.mjs/);
    assert.deepEqual(drillDirs(), dirsBefore, '用法錯誤不該留下演練目錄');
});
