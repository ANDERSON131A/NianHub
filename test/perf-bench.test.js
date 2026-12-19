// perf-bench.test.js — 效能基準工具:跑得起來、輸出只有統計、自己的暫存目錄自己收掉;CLI 的結束碼
// 不釘時間(數字隨機器與負載而異)—— 拆分檢查的「只做固定的工」由 split-index.test.js 以計數證明
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import main, { runBench, render, parseArgs } from '../tools/perf-bench.mjs';

const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tools/perf-bench.mjs');

test('效能基準工具:兩種語料與冷啟動都量得到;數字是有限的非負數;只有統計', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-test-perfbench-'));
    try {
        const rows = await runBench({ sizes: [200, 400], tmpParent: work });
        assert.equal(rows.length, 2);
        for (const [i, row] of rows.entries()) {
            assert.equal(row.count, [200, 400][i]);
            assert.equal(row.oneTopic.messages, row.count);
            assert.equal(row.oneTopic.topics, 1, '一個大話題:不拆分');
            assert.equal(row.fourThemes.messages, row.count);
            assert.ok(row.fourThemes.topics > 1 && row.fourThemes.splits > 0, '四個主題交錯:會拆分');
            assert.equal(row.coldStart.messages, row.count);
            for (const value of [row.oneTopic.ms, row.oneTopic.perMessageMs, row.oneTopic.tailPerMessageMs, row.fourThemes.ms, row.coldStart.ms]) {
                assert.ok(Number.isFinite(value) && value >= 0, `數字有限而且非負:${value}`);
            }
        }
        assert.deepEqual(fs.readdirSync(work), [], '冷啟動的目錄自己收掉(延遲落盤的排程也收掉)');
        const text = render({ rows });
        for (const needle of ['一個大話題', '四個主題交錯', '冷啟動', '則數']) assert.ok(text.includes(needle));
        assert.ok(!/甲題|薄荷|陽台/.test(text), '報表不含語料的字句');
        assert.deepEqual(JSON.parse(JSON.stringify(rows)), rows);
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
    assert.deepEqual(parseArgs(['--sizes', '500,2000']), { sizes: [500, 2000], json: false, help: false });
    assert.throws(() => parseArgs(['--sizes', '99']), /100 到 50000/);
    assert.throws(() => parseArgs(['--sizes', '1,2,3,4,5,6']), /最多 5 個/);
    assert.throws(() => parseArgs(['--nope']), /不認得的引數/);
});

test('效能基準工具:CLI —— 用法 0、完成 0、參數錯誤 2', async () => {
    const run = args => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });
    const help = run(['--help']);
    assert.equal(help.status, 0);
    assert.ok(help.stdout.includes('--sizes'));
    for (const args of [['--sizes', '0'], ['--sizes', 'a'], ['--json', '--x']]) {
        const bad = run(args);
        assert.equal(bad.status, 2, `${args.join(' ')} → 2`);
        assert.ok(bad.stderr.includes('用法'));
    }
    const json = run(['--sizes', '200', '--json']);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0].count, 200);
    const text = run(['--sizes', '200']);
    assert.equal(text.status, 0, text.stderr);
    assert.ok(text.stdout.includes('冷啟動'));
    // 被匯入時呼叫 main 也一樣(用錯參數時說明寫到 stderr)
    const lines = [];
    const saved = [console.log, console.error];
    console.log = line => lines.push(line);
    console.error = line => lines.push(line);
    try { assert.equal(await main(['--seeds', '1']), 2); assert.equal(await main(['--sizes', '200', '--json']), 0); }
    finally { [console.log, console.error] = saved; }
    assert.ok(lines.some(line => line.includes('用法')));
    assert.equal(JSON.parse(lines.at(-1)).rows[0].count, 200);
});
