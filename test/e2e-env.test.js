// e2e-env.test.js — .env 生命週期的端到端(整個行程:node index.js):在一個隔離的工作目錄裡啟動終端機入口,
// 所以讀寫的是那個目錄的 .env 與 tempjson/,不碰 repo 的。四件事:首次啟動建立範本、內容損壞時備份並重建、
// .env 的值生效而外部環境變數優先、.env 裡的值不合規時擋在啟動之前
import './_no-net.js';        // 離線守衛(終端機入口不開連線)
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(REPO, 'index.js');
const work = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-e2e-env-'));
    fs.mkdirSync(path.join(dir, 'plugins'));                  // 使用者插件目錄:空的
    return dir;
};
const cleanEnv = extra => { const env = { ...process.env }; for (const k of Object.keys(env)) if (/^UP70_|^AGENT_/.test(k)) delete env[k]; return Object.assign(env, extra); };
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');

// 在 dir 啟動終端機入口,餵完輸入列,等它自己結束;回傳結束碼與合併的輸出(stdout + stderr)。
// 有上限:不結束就收掉整棵行程樹並讓測試轉紅,不吊著
async function run(dir, lines, { env = {}, timeout = 20000 } = {}) {
    const child = spawn(process.execPath, [ENTRY], {
        cwd: dir,
        env: cleanEnv({ UP70_PLUGINS_D_DIR: path.join(REPO, 'plugins.d'), UP70_PLUGINS_DIR: path.join(dir, 'plugins'), ...env }),
        stdio: ['pipe', 'pipe', 'pipe']
    });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    child.stdin.end(lines.length ? `${lines.join('\n')}\n` : '');
    let killer = null;
    const result = await Promise.race([exited, new Promise(resolve => { killer = setTimeout(() => resolve(null), timeout); })]);
    clearTimeout(killer);
    if (result === null) {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        else child.kill('SIGKILL');
        await exited;
        assert.fail(`終端機入口在 ${timeout} 毫秒內沒有結束;輸出的最後一段:\n${out.slice(-600)}`);
    }
    return { code: result.code, out };
}
const onlyComments = text => text.split(/\r?\n/).filter(l => l.trim() && !l.startsWith('#')).length === 0;

test('.env 首次啟動:工作目錄裡沒有 .env → 建立範本(只有註解)、記一行、以預設值運行;!ping 有回應、對話落在工作目錄的 tempjson/、結束碼 0', async t => {
    const dir = work();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const r = await run(dir, ['!ping', '想在陽台種薄荷', '/quit']);
    assert.equal(r.code, 0, r.out);
    assert.ok(onlyComments(read(dir, '.env')), '範本只有註解:要改哪一項才拿掉 #');
    assert.match(r.out, /\[INFO\] \[env\] 首次啟動:已建立 \.env 範本,內核以預設值運行;需要自訂時開啟 \.env 填寫/);
    assert.match(r.out, /Pong/);
    assert.ok(fs.existsSync(path.join(dir, 'tempjson', 'general.cbox')), '資料目錄的預設是工作目錄下的 tempjson/');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['.env', 'plugins', 'tempjson'], '工作目錄只多出 .env 與 tempjson/');
});

test('.env 內容損壞 → 備份成 .env.old、重建範本、以預設值運行(警告一行);原本的內容一個位元組都沒少', async t => {
    const dir = work();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const broken = 'UP70_LOG_LEVEL=debug\n這一行沒有等號\n';
    fs.writeFileSync(path.join(dir, '.env'), broken);
    const r = await run(dir, ['!ping', '/quit']);
    assert.equal(r.code, 0, r.out);
    assert.equal(read(dir, '.env.old'), broken, '原檔完整備份');
    assert.ok(onlyComments(read(dir, '.env')), '新的 .env 是範本');
    assert.match(r.out, /\[WARN\] \[env\] 設定檔內容損壞:已備份為 \.env\.old 並重建範本;內核以預設值運行,插件金鑰請重填/);
    assert.match(r.out, /Pong/, '修復之後照常啟動');
    assert.ok(!r.out.includes('收到訊息'), '以預設值運行:損壞檔案裡的 debug 等級沒有留下來');
    assert.ok(!r.out.includes('這一行沒有等號'), '日誌不照錄設定檔的內容');
});

test('.env 裡的值生效、外部環境變數優先:UP70_LOG_LEVEL=debug 寫在 .env → 逐則追蹤看得到;外部給 info → 看不到,而且 .env 不被改寫', async t => {
    const dir = work();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, '.env'), 'UP70_LOG_LEVEL=debug\n');
    const fromFile = await run(dir, ['想在陽台種薄荷', '/quit']);
    assert.equal(fromFile.code, 0, fromFile.out);
    assert.match(fromFile.out, /收到訊息/, '.env 的值生效');
    const fromOutside = await run(dir, ['想在陽台種薄荷', '/quit'], { env: { UP70_LOG_LEVEL: 'info' } });
    assert.equal(fromOutside.code, 0, fromOutside.out);
    assert.ok(!fromOutside.out.includes('收到訊息'), '外部環境變數優先於 .env');
    assert.equal(read(dir, '.env'), 'UP70_LOG_LEVEL=debug\n', '外部環境變數不會被寫回 .env');
});

test('.env 裡的值不合規 → 擋在啟動之前:結束碼 1、指出變數與規則、訊息不含值;.env 保持原狀(不備份、不重建)', async t => {
    const dir = work();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const bad = 'UP70_BREAKER_LIMIT=secret-value-XYZ\n';
    fs.writeFileSync(path.join(dir, '.env'), bad);
    const r = await run(dir, []);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /設定錯誤:UP70_BREAKER_LIMIT 必須是 1 以上的整數/);
    assert.match(r.out, /啟動失敗\(ERR_UP70_SETTINGS\)/);
    assert.ok(!r.out.includes('secret-value-XYZ'), '錯誤訊息不含設定的值');
    assert.equal(read(dir, '.env'), bad, '值不合規不是配置損壞:設定檔保持原狀');
    assert.ok(!fs.existsSync(path.join(dir, '.env.old')));
    assert.ok(!fs.existsSync(path.join(dir, 'tempjson')), '沒有啟動,就沒有資料目錄');
});
