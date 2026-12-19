// coverage.test.js — tools/coverage.mjs:lcov 逐段合併、彙總與報表、門檻與結束碼、實跑一次並清掉暫存
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mergeLcov, summarize, formatReport, parseArgs } from '../tools/coverage.mjs';
import { ROOT as REPO_ROOT } from '../tools/coverage.mjs';

const TOOL = path.join(REPO_ROOT, 'tools', 'coverage.mjs');
// 自己就在 node --test 之下:子行程裡的 node --test 不該繼承測試情境
const ENV = { ...process.env };
delete ENV.NODE_TEST_CONTEXT;

// 同一個檔在兩個行程裡各有一段(行 1、3 只在其中一段命中)、另一個檔一段、
// 系統暫存裡的測試插件一段(repo 之外,不該算進來)、repo 內以絕對路徑寫出的一段
const OUTSIDE = path.join(os.tmpdir(), 'up70-test-none', 'plug.mjs');
const INSIDE_ABS = path.join(REPO_ROOT, 'plugins.d', 'x.js');
const FIXTURE = [
    'SF:src/a.js', 'FN:1,f', 'FN:3,g', 'FNDA:1,f', 'FNDA:0,g', 'BRDA:2,0,0,1', 'BRDA:2,0,1,0', 'DA:1,3', 'DA:2,1', 'DA:3,0', 'end_of_record',
    'TN:', 'SF:src/core/b.js', 'DA:5,0', 'end_of_record',
    `SF:${OUTSIDE}`, 'DA:1,9', 'end_of_record',
    'SF:src/a.js', 'FN:1,f', 'FN:3,g', 'FNDA:0,f', 'FNDA:2,g', 'BRDA:2,0,0,0', 'BRDA:2,0,1,-', 'DA:1,0', 'DA:2,0', 'DA:3,2', 'end_of_record',
    `SF:${INSIDE_ABS}`, 'DA:1,1', 'end_of_record'
].join('\n');

const counts = (map) => Object.fromEntries([...map].sort((x, y) => x[0] - y[0]));

test('mergeLcov:同一個檔的多段相加;repo 之外的檔不算;repo 內的絕對路徑轉成相對路徑', () => {
    const entries = mergeLcov(FIXTURE);
    assert.deepEqual(entries.map(e => e.file), ['src/a.js', 'src/core/b.js', 'plugins.d/x.js']);
    const [a, b, x] = entries;
    assert.deepEqual(counts(a.lineHits), { 1: 3, 2: 1, 3: 2 });
    assert.deepEqual(counts(a.fnHits), { '1,f': 1, '3,g': 2 });           // 函式以「行,名稱」為鍵
    assert.deepEqual(counts(a.brHits), { '2,0,0': 1, '2,0,1': 0 });     // '-'(沒評估到)= 沒命中
    assert.deepEqual(counts(b.lineHits), { 5: 0 });
    assert.deepEqual(counts(x.lineHits), { 1: 1 });
    assert.deepEqual(summarize(entries), { lines: 5, linesHit: 4, fns: 2, fnsHit: 2, brs: 2, brsHit: 1 });
    assert.deepEqual(summarize([]), { lines: 0, linesHit: 0, fns: 0, fnsHit: 0, brs: 0, brsHit: 0 });
});

test('formatReport:各目錄一列、偏低的檔逐一列出、沒被載入的檔如實列出', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-coverage-'));
    try {
        for (const rel of ['src/never.js', 'src/core/b.js', 'plugins.d/x.js', 'src/node_modules/skip.js']) {
            fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
            fs.writeFileSync(path.join(dir, rel), '');
        }
        const entries = mergeLcov(FIXTURE);
        const report = formatReport(entries, { root: dir, sourceDirs: ['src', 'plugins.d'] });
        const lines = report.split('\n');
        assert.match(lines[0], /^src\/\s+行\s+75\.0% \(3\/4\)\s+分支\s+50\.0% \(1\/2\)\s+函式\s+100\.0% \(2\/2\)$/);
        assert.match(lines[1], /^ {2}src\/core\/\s+行\s+0\.0% \(0\/1\)/);
        assert.match(lines[2], /^plugins\.d\/\s+行 100\.0% \(1\/1\)/);
        assert.deepEqual(lines.slice(3, 5), ['行覆蓋率 ≤ 80% 的檔:', '  src/core/b.js   行 0.0%   分支 —   函式 —']);
        assert.equal(lines[5], '沒出現在報告裡(沒有測試在行程內載入,覆蓋率看不到它們):1 個檔');
        assert.equal(lines[6], '  src/never.js');                        // node_modules 不算來源檔
        assert.equal(lines.length, 7);
        // 沒有偏低、沒有缺席時,兩段都要明說
        const clean = formatReport([entries[0], entries[2]], { root: dir, sourceDirs: ['plugins.d'] }).split('\n');
        assert.ok(clean.includes('沒有行覆蓋率 ≤ 80% 的檔。'));
        assert.equal(clean.at(-1), '沒有缺席的檔。');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('parseArgs:測試檔、--lcov、--floor(可只給行)、--help;不合格的引數以 UsageError 說明', () => {
    assert.deepEqual(parseArgs([]), { targets: [], lcov: null, floor: null, help: false });
    assert.deepEqual(parseArgs(['test/a.test.js', 'test/b.test.js']), { targets: ['test/a.test.js', 'test/b.test.js'], lcov: null, floor: null, help: false });
    assert.deepEqual(parseArgs(['--lcov', 'x.lcov', '--floor', '98/90']), { targets: [], lcov: 'x.lcov', floor: { lines: 98, branches: 90 }, help: false });
    assert.deepEqual(parseArgs(['--floor', '97.5']).floor, { lines: 97.5, branches: 0 });
    assert.equal(parseArgs(['--help']).help, true);
    for (const bad of [['--floor', 'abc'], ['--floor', '98/'], ['--lcov'], ['--floor'], ['--nope']]) {
        assert.throws(() => parseArgs(bad), err => err.message.length > 0 && err.constructor.name === 'UsageError', JSON.stringify(bad));
    }
});

const run = args => spawnSync(process.execPath, [TOOL, ...args], { cwd: REPO_ROOT, env: ENV, encoding: 'utf8', timeout: 60000 });

test('指令:合併現成的 lcov、門檻通過為 0、未達為 1;用法錯誤為 2 並列出用法', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-coverage-'));
    try {
        const lcov = path.join(dir, 'fixture.lcov');
        fs.writeFileSync(lcov, FIXTURE);
        const pass = run(['--lcov', lcov, '--floor', '70/50']);
        assert.equal(pass.status, 0, pass.stderr);
        assert.match(pass.stdout, /^src\/\s+行\s+75\.0% \(3\/4\)/m);
        assert.match(pass.stdout, /門檻 src\/ 行 ≥ 70%、分支 ≥ 50%:通過$/m);
        const branchOnly = run(['--lcov', lcov, '--floor', '70/51']);
        assert.equal(branchOnly.status, 1);
        assert.match(branchOnly.stdout, /門檻 src\/ 行 ≥ 70%、分支 ≥ 51%:未達$/m);
        assert.equal(run(['--lcov', lcov, '--floor', '76']).status, 1);
        for (const bad of [['--floor', 'abc'], ['--nope'], ['--lcov']]) {
            const usage = run(bad);
            assert.equal(usage.status, 2, JSON.stringify(bad));
            assert.match(usage.stdout, /用法:node tools\/coverage\.mjs/);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('實跑一個測試檔:有 src/ 的數字、結束碼 0,暫存目錄自己收掉', () => {
    const before = fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('up70-coverage-'));
    const run1 = run(['test/checksum.test.js']);
    assert.equal(run1.status, 0, run1.stderr + run1.stdout);
    assert.match(run1.stdout, /^ℹ tests \d+$/m);                    // 測試結果只帶出摘要行
    assert.doesNotMatch(run1.stdout, /coverage report|✔ /);
    assert.match(run1.stdout, /^src\/\s+行\s+\d+\.\d% \(\d+\/\d+\)/m);
    assert.match(run1.stdout, /^src\/core\/box\/checksum\.js\s|沒出現在報告裡/m);
    const left = fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('up70-coverage-'));
    assert.deepEqual(left, before);
});
