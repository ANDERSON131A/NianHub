// sitl-terminal.test.js — 終端機體驗台(子進程):生產同一條接入路徑 + 模擬台的指令
import './_no-net.js';        // 離線守衛
import { after } from 'node:test';
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const FRONT = path.join(REPO, 'tools', 'sitl', 'front-terminal.mjs');
const FUSE_MS = 8000;                      // 終端機接入層的關機保險絲(逾時會以結束碼 1 結束)

// 它是一般的程式,暫存目錄建在「系統暫存」之下,跑完必須一個不留。
// 每次啟動都把系統暫存指到自己的一份根目錄再比對:直接看系統暫存的清單,會被同時間在跑的
// 別份體驗台(或別的測試)干擾 —— 它的目錄出現又消失,與這個測試無關
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-'));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function launch(lines) {
    const root = fs.mkdtempSync(path.join(ROOT, 'term-'));
    const started = Date.now();
    const result = spawnSync(process.execPath, [FRONT], {
        input: `${lines.join('\n')}\n`, encoding: 'utf8', timeout: 45000, cwd: REPO,
        env: { ...process.env, TEMP: root, TMP: root, TMPDIR: root }
    });
    return { ...result, elapsed: Date.now() - started, leftovers: fs.readdirSync(root).sort().join('|') };
}

test('體驗台:倒人群 → 點名 → 回覆回到終端機 → 模擬台的指令 → /quit 正常結束', { timeout: 60000 }, () => {
    const r = launch([
        '/help',
        '/crowd mix 6',
        '#general owner:@agent 薄荷要怎麼照顧?',
        '/as alice',
        '>>我也是',                      // 回覆上一則(助手的回覆):alice 不在擁有者名單上,被拒絕
        '/as owner',
        '/time +30m',
        '/model slow 5000',
        '@agent 這一題會逾時',
        '/trace 12',
        '/topics',
        '/channels',
        '/find 薄荷',
        '/export t1',
        '/stats',
        '/corelog off',
        '核心訊息關掉之後的一句話',
        '!ping',
        '/corelog on',
        '核心訊息重新打開之後的一句話',
        '/quit'
    ]);
    assert.equal(r.leftovers, '', '沒有留下模擬台的暫存目錄');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.elapsed < FUSE_MS, `在保險絲之前結束(實測 ${r.elapsed} 毫秒)`);
    const out = r.stdout;

    assert.match(out, /〔軟體在環模擬台〕已載入:agent、commands、transport\(只載第一方目錄\)/, '只載第一方三支');
    assert.match(out, /» owner @ #general · .* · 模型 normal/, '開場的狀態列');
    assert.match(out, /\[mock-cli\] 開始輸入訊息/, '接入層自己的開場說明照常出現');

    assert.match(out, /» 模擬台的指令/, '/help');
    assert.match(out, /» 倒入 6 則對話:/, '/crowd');
    assert.match(out, /\[general\] agent: 關於「薄荷要怎麼照顧/, '點名之後,助手的回覆經平台端點回到終端機');
    assert.match(out, /» 之後以 alice 的身分發言/, '/as');
    assert.match(out, /» alice @ #general · .* · 模型 normal/, '切換身分後的狀態列');
    assert.match(out, /» 時間推進 \+30m → /, '/time');
    assert.match(out, /» 模擬模型:slow —— 想很久,超過任務期限\(思考時間 5000 毫秒/, '/model');
    assert.match(out, /» owner @ #general · .* · 模型 slow/, '切換模型後的狀態列');
    assert.match(out, /\[general\] ancraftbot: ⏱ 這一題沒能在期限內答完。/, '模型太慢:逾時通知走直接回覆,回到終端機');
    assert.match(out, /→ new t1/, '/trace 判出判定');
    assert.match(out, /» #general:\d+ 個話題/, '/topics');
    // 預設一次拆分至少要遷走 3 則:點名之後的追問留在 t1(不再拆出子話題),所以 t1 有 7 則、參與者多了 owner 與 agent。
    // 標籤的前兩個是真正重複談到的詞;後面幾個是助手的回覆引用問句時造成的雙字碎片(標籤仍然計端點的回覆)
    assert.match(out, /» +■ t1 +\d+ 則 · 薄荷、陽台、[^·\n]+ · alice、bob、carol、owner、agent/, '/topics:重複出現的詞成為標籤');
    assert.match(out, /» +■ t3 +1 則 · erin · 已歸檔/, '/topics:單一則訊息的話題沒有標籤');
    assert.match(out, /»   #general\n/, '/channels');
    const findBlock = out.slice(out.indexOf('»   #general t'), out.indexOf('» # t1 —— 頻道 general'));
    assert.match(findBlock, /»   #general t\d+  命中 \d+ \/ \d+ 則 · 最後活動 \d{2}-\d{2} \d{2}:\d{2}:\d{2}\n» {7}\S/, '/find:命中的話題,接著是命中各則的摘要');
    const stray = findBlock.split('\n').filter(line => line && !/^»(   #general t\d+  命中| {7}\S)/.test(line));
    assert.deepEqual(stray, [], '/find:每一行都是話題或摘要 —— 多行的內容(助手的回覆)壓成一行');
    assert.match(out, /» # t1 —— 頻道 general\n» \n» \d+ 則 · 標籤:薄荷、陽台、[^·\n]+ · 參與者:/, '/export:話題的逐字稿(事實行帶標籤)');
    assert.match(out, /» 匯流排    送達 \d+ · 略過 0 · 逾時 0 · 熔斷 0 · 錯誤 0/, '/stats:匯流排');
    assert.match(out, /» 助手      任務 2\(完成 1\) · 拒絕 1 · 逾時 1/, '/stats:任務、拒絕、逾時都算得到(alice 不在名單上)');

    // 點名 → 回覆 → 下一行:輸入排在同一條佇列上,助手的回覆先送達,下一行才生效
    assert.ok(out.indexOf('[general] agent: 關於「薄荷要怎麼照顧') < out.indexOf('» 之後以 alice 的身分發言'), '回覆先送達,下一行才進來');

    // /corelog off 之後,核心的逐則追蹤不再印;重新打開又印。
    // 追蹤是內核日誌的 debug 行;關掉它不影響接入層給人看的輸出(回覆照常印)
    const off = out.indexOf('» 核心訊息:隱藏');
    const on = out.indexOf('» 核心訊息:顯示');
    assert.ok(off > 0 && on > off, '兩次的切換都出現');
    assert.equal(out.slice(off, on).includes('收到訊息 | 頻道: general'), false, '關掉之後,核心的逐則追蹤不出現');
    assert.ok(out.slice(on).includes('收到訊息 | 頻道: general'), '重新打開之後又出現');
    assert.ok(out.slice(off, on).includes('[general] ancraftbot: 🏓 Pong!'), '關掉追蹤,終端機給人看的回覆照常印');
    assert.equal(out.includes('作者:'), false, '逐則追蹤只有頻道 id,沒有作者名');
    assert.equal(out.includes('.env'), true, '開場說明講明了不載 .env');
    assert.equal(r.stderr.includes('unhandledRejection'), false);
});

test('體驗台:關機時任務還在進行 —— 等到期限才收尾,結束碼 0,保險絲沒有跳', { timeout: 60000 }, () => {
    const r = launch(['/model slow 5000', '@agent 慢慢想', '/quit']);
    assert.equal(r.leftovers, '', '沒有留下模擬台的暫存目錄');
    assert.equal(r.status, 0, `結束碼 ${r.status}(保險絲會給 1)`);
    assert.ok(r.elapsed >= 700, `有等到任務的期限(實測 ${r.elapsed} 毫秒)`);
    assert.ok(r.elapsed < FUSE_MS, `在保險絲之前結束(實測 ${r.elapsed} 毫秒)`);
    assert.match(r.stdout, /沒能在期限內答完/);
});

test('體驗台:輸入一結束就正常關機(結束碼 0)', { timeout: 60000 }, () => {
    const r = launch([]);
    assert.equal(r.leftovers, '', '沒有留下模擬台的暫存目錄');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /〔軟體在環模擬台〕/);
    assert.match(r.stdout, /» owner @ #general · /, '開場的狀態列');
});
