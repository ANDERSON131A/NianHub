// _default-timeout.test.js — 測試的預設逾時:選項的合併規則、逾時真的會讓卡住的測試轉紅,
// 以及「每個測試檔都從 _default-timeout.js 拿 test」的約定(直接從 node:test 拿的測試沒有預設逾時:卡住就只會讓整套一直等)
import { test, withDefaultTimeout } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('預設逾時的合併:沒給選項 → 預設值;給了數字 → 以毫秒計;給了物件 → 補上預設值,自己的 timeout 優先', () => {
    const d = withDefaultTimeout;
    assert.deepEqual(d(undefined), { timeout: 60000 });
    assert.deepEqual(d(null), { timeout: 60000 });
    assert.deepEqual(d(250), { timeout: 250 });
    assert.deepEqual(d({ skip: true }), { skip: true, timeout: 60000 });
    assert.deepEqual(d({ timeout: 5, skip: false }), { timeout: 5, skip: false });
});

test('逾時真的會生效:卡住的測試在期限到了轉紅,整組照樣收尾(在另一個行程裡跑,才不會弄髒這一次的結果)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-timeout-'));
    try {
        const file = path.join(dir, 'hang.test.js');
        fs.writeFileSync(file, [
            `import { test } from '${pathToFileURL(path.join(HERE, '_default-timeout.js')).href}';`,
            "test('故意卡住(預期會逾時)', { timeout: 80 }, () => new Promise(() => {}));",
            "test('沒有卡住', () => {});",
            ''
        ].join('\n'));
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;                           // 巢狀的執行器:拿掉父行程的身分,輸出才是一般的規格
        const startedAt = Date.now();
        const r = spawnSync(process.execPath, ['--test', file], { encoding: 'utf8', timeout: 20000, env });
        const text = (r.stdout ?? '') + (r.stderr ?? '');
        assert.equal(r.status, 1, text);
        assert.match(text, /ℹ tests 2/);
        assert.match(text, /ℹ pass 1/);
        assert.match(text, /ℹ cancelled 1/, '逾時的測試記成取消(整組因此失敗),不是吊著');
        assert.match(text, /test timed out after 80ms/);
        assert.ok(Date.now() - startedAt < 10000, '逾時之後整組立刻收尾,不會吊著');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('約定:test/ 裡每個 *.test.js 的 test 都來自 ./_default-timeout.js', () => {
    const files = fs.readdirSync(HERE).filter(f => f.endsWith('.test.js')).sort();
    const offenders = files.filter(file => {
        const text = fs.readFileSync(path.join(HERE, file), 'utf8');
        return !/import \{[^}]*\btest\b[^}]*\} from '\.\/_default-timeout\.js';/.test(text) || /import \{[^}]*\btest\b[^}]*\} from 'node:test';/.test(text);
    });
    assert.ok(files.length >= 50, `測試檔的數量(目前 ${files.length})`);
    assert.deepEqual(offenders, [], `這些測試檔的 test 沒有預設逾時:${offenders.join('、')}`);
});
