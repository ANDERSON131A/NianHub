//docs-sync.test.js — 文件與程式的同步釘子:README 的 API 表與設定表區塊、docs/services.md、.env.example
// 必須逐位元組等於產生器的輸出(行尾跟隨檔案:LF 與 CRLF 的簽出都必須判定為同步);
// 雙向核對(少列、幽靈成員;有人讀卻沒文件的設定、文件上有卻沒人讀的設定)、第一方插件與腳本的
// 預設值和程式對照,以及無副作用(臨時目錄、倉庫根)一併釘住
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    apiTable, assertApiComplete, readmeApiBlock, readmeSettingsBlock, renderReadme, servicesDoc,
    eolOf, withEol, envExample, settingsTable, driftedFiles,
    declaredInterfaces, declaredExports, assertTypesInSync
} from '../tools/gen-docs.mjs';
import { envTemplateLines, FIRST_PARTY_SETTINGS } from '../src/core/envFile.js';
import { SETTINGS } from '../src/core/settings.js';
import { TOOL_SETTINGS, TEST_HOOKS, scanEnvReads } from '../tools/env-names.mjs';
import { parseConfig } from '../plugins.d/transport.mjs';
import { readConfig } from '../plugins.d/agent.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

test('apiTable 產生成功;雙向核對 —— 少一列、或寫了不存在的成員都會拋錯', () => {
    const table = apiTable();
    assert.match(table, /api-table:start/);
    assert.match(table, /\| 成員 \| 用途 \|/);

    // 少了文件列:遺漏的成員名出現在錯誤訊息裡(此處以只含一列的名單製造大量遺漏)
    assert.throws(
        () => assertApiComplete([{ members: ['registerEndpoint'], capability: 'endpoints', signature: 'x', purpose: 'x' }]),
        /缺少文件列的成員.*\blog\b/
    );
    // 幽靈成員:程式裡不存在的名字出現在錯誤訊息裡
    assert.throws(
        () => assertApiComplete([{ members: ['noSuchMember'], capability: null, signature: 'x', purpose: 'x' }]),
        /不存在於程式的成員.*noSuchMember/
    );
});

test('README 的 API 表區塊與 apiTable() 逐位元組相同(行尾跟隨檔案)', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    assert.equal(readmeApiBlock(readme), withEol(apiTable(), eolOf(readme)));
});

test('renderReadme 只換標記之間的內容;標記缺席或重複即拋錯', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    assert.equal(renderReadme(readme), readme, '同步狀態下重繪不改變任何位元組(標記外的文字原樣保留)');
    assert.throws(() => renderReadme('沒有標記的文件'), /標記遺失或重複/);
    assert.throws(() => renderReadme('<!-- api-table:end --> 前後 <!-- api-table:end -->'), /標記遺失或重複/);
});

test('行尾不影響同步:同一份內容在 LF 與 CRLF 的簽出之下,重繪都不改變任何位元組', async () => {
    const lf = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').split('\r\n').join('\n');
    const crlf = withEol(lf, '\r\n');
    assert.equal(eolOf(lf), '\n');
    assert.equal(eolOf(crlf), '\r\n');
    assert.equal(renderReadme(lf), lf, 'LF 的簽出');
    assert.equal(renderReadme(crlf), crlf, 'CRLF 的簽出');
    assert.equal(readmeApiBlock(crlf), withEol(apiTable(), '\r\n'), '區塊跟隨檔案的行尾');

    const services = await servicesDoc();
    assert.equal(services.includes('\r'), false, '產生的內容以 LF 組字');
    assert.equal(withEol(services, '\r\n').split('\r\n').join('\n'), services, '轉成 CRLF 再轉回來,內容不變');
});

test('docs/services.md 與 servicesDoc() 逐位元組相同(整檔產生;行尾跟隨檔案)', async () => {
    const file = fs.readFileSync(path.join(ROOT, 'docs', 'services.md'), 'utf8');
    assert.equal(file, withEol(await servicesDoc(), eolOf(file)));
    assert.match(file.split('\n')[0], /^<!-- 由 tools\/gen-docs\.mjs 產生/);
});

test('產生器不留臨時目錄,也不在倉庫根製造任何東西(真實的資料目錄連讀都不讀)', async () => {
    const tmp = os.tmpdir();
    const gendocsLeftovers = () => fs.readdirSync(tmp).filter(n => n.startsWith('up70-gendocs-'));
    const rootBefore = fs.readdirSync(ROOT).sort().join('\n');
    // 內核的預設資料目錄(倉庫根下的 tempjson)可能存放真實資料:只看它在不在,不列內容
    const dataDirExisted = fs.existsSync(path.join(ROOT, 'tempjson'));

    assert.equal(gendocsLeftovers().length, 0, '執行前不該有殘留的臨時目錄');
    apiTable();
    await servicesDoc();
    await assertTypesInSync(read('types', 'index.d.ts'));

    assert.equal(gendocsLeftovers().length, 0, '臨時目錄在離開前已刪除');
    assert.equal(fs.readdirSync(tmp).filter(n => n.startsWith('up70-typescheck-')).length, 0, '型別檢查的臨時目錄沒有殘留');
    assert.equal(fs.readdirSync(ROOT).sort().join('\n'), rootBefore, '倉庫根目錄沒有任何新增');
    assert.equal(fs.existsSync(path.join(ROOT, 'tempjson')), dataDirExisted, '預設資料目錄沒有被建立或移除');
});

test('CLI --check:與提交的內容同步 → 結束碼 0', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-docscheck-'));
    try {
        const result = spawnSync(process.execPath, ['tools/gen-docs.mjs', '--check'], {
            cwd: ROOT,
            env: { ...process.env, UP70_DATA_DIR: dataDir },
            encoding: 'utf8'
        });
        assert.equal(result.status, 0, `--check 應以 0 結束(輸出:${result.stdout ?? ''}${result.stderr ?? ''})`);
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

// ── 設定表、.env.example 與範本 ────────────────────────────────

test('README 的設定表區塊與 settingsTable() 逐位元組相同;列出每一個設定,不多不少', () => {
    const readme = read('README.md');
    const table = settingsTable();
    assert.equal(readmeSettingsBlock(readme), withEol(table, eolOf(readme)));
    const listed = [...table.matchAll(/^\| `((?:UP70|AGENT)_[A-Z0-9_]+)` \|/gm)].map(match => match[1]);
    assert.deepEqual(listed.sort(), [...SETTINGS, ...FIRST_PARTY_SETTINGS, ...TOOL_SETTINGS].map(s => s.key).sort());
});

test('.env.example 與 envExample() 逐位元組相同(整檔產生;行尾跟隨檔案)', () => {
    const file = read('.env.example');
    assert.equal(file, withEol(envExample(), eolOf(file)));
    assert.match(file.split('\n')[0], /^# 環境設定模板/);
    assert.match(file, /由 tools\/gen-docs\.mjs 產生,不要手改/);
});

test('範本:全部是註解行;.env.example 與首次啟動自動建立的 .env 共用同一段內容', () => {
    const lines = envTemplateLines();
    assert.ok(lines.length > 0 && lines.every(line => line.startsWith('#')), '只有註解行:要改才取消註解');
    assert.deepEqual(envExample().split('\n').slice(3, -1), lines, '.env.example = 三行標題 + 範本內容');
    // 核心段在前(設定表的順序)、第一方插件段在後,每一個設定恰好是同一列的開頭
    const leading = lines.flatMap(line => line.match(/^# ((?:UP70|AGENT)_[A-Z0-9_]+)\s/)?.[1] ?? []);
    assert.deepEqual(leading, [...SETTINGS, ...FIRST_PARTY_SETTINGS].map(s => s.key));
});

test('名稱雙向同步:有人讀的設定都有文件,文件上的設定都有人讀', () => {
    const reads = scanEnvReads(ROOT);
    const documented = new Set([...SETTINGS, ...FIRST_PARTY_SETTINGS].map(s => s.key));
    const listed = new Set(TOOL_SETTINGS.map(s => s.key));
    const hooks = new Set(TEST_HOOKS);
    const where = name => Object.values(reads).flatMap(names => (names.get(name) ?? []));

    // 程式 → 文件:任何範圍裡被讀的名稱都要有文件(腳本與工具的清單、測試掛鉤除外)
    const readNames = new Set(Object.values(reads).flatMap(names => [...names.keys()]));
    const undocumented = [...readNames].filter(name => !documented.has(name) && !listed.has(name) && !hooks.has(name));
    assert.deepEqual(undocumented.map(name => `${name}:${where(name).join(', ')}`), [], '有人讀,卻沒有文件');

    // 文件 → 程式:第一方插件與腳本的設定要有讀者,測試掛鉤要真的還存在(名單不長灰塵)
    for (const key of [...FIRST_PARTY_SETTINGS, ...TOOL_SETTINGS, ...hooks].map(s => (typeof s === 'string' ? s : s.key))) {
        assert.ok(where(key).length > 0, `文件(或名單)上列了 ${key},卻沒有任何程式在讀`);
    }
});

test('第一方插件與腳本的預設值:文件上寫的 = 程式的', () => {
    const transport = parseConfig({});
    const http = parseConfig({ UP70_TRANSPORT_HTTP: 'server' }).links[0].spec;
    const agent = readConfig({ AGENT_ENABLED: '1', AGENT_OWNER_IDS: 'owner' });
    const prefixOf = name => read('plugins.d', 'commands.mjs').match(new RegExp(`prefixFrom\\(ctx\\.config\\.${name}, '(\\S+)'\\)`))?.[1];
    const fromSource = (file, pattern) => read(file).match(pattern)?.[1];

    const actual = {
        UP70_COMMAND_PREFIX: prefixOf('UP70_COMMAND_PREFIX'),
        UP70_ADMIN_PREFIX: prefixOf('UP70_ADMIN_PREFIX'),
        UP70_TRANSPORT_HTTP_HOST: http.host,
        UP70_TRANSPORT_HTTP_PORT: String(http.port),
        UP70_TRANSPORT_HEARTBEAT_MS: String(transport.heartbeatMs),
        UP70_TRANSPORT_ACK_TIMEOUT_MS: String(transport.ackTimeoutMs),
        UP70_TRANSPORT_RESTART_MAX: String(transport.restartMax),
        AGENT_NAME: agent.name,
        AGENT_ADAPTER: agent.adapter,
        AGENT_DEADLINE_MS: String(agent.deadlineMs),
        AGENT_MAX_STEPS: String(agent.maxSteps),
        AGENT_MAX_CALLS_PER_HOUR: String(agent.maxCallsPerHour),
        AGENT_MAX_TASKS_PER_TOPIC: String(agent.maxTasksPerTopic),
        AGENT_CONTEXT_LIMIT: String(agent.contextLimit),
        AGENT_SETTLE_MS: String(agent.settleMs),
        AGENT_MAX_CHUNK_CHARS: String(agent.maxChunkChars),
        // 不是字面值的預設,文件上以括號描述(行為在下方對照)
        AGENT_PERSONA: '(內建)',
        AGENT_STATE_DIR: '(資料目錄)/agent-state',
        UP70_BACKUP_DIR: fromSource('backup-data.sh', /\$\{UP70_BACKUP_DIR:-([^}]+)\}/),
        UP70_SITL_PORT: fromSource('tools/sitl/front-web.mjs', /DEFAULT_PORT = (\d+)/)
    };
    const withDefault = [...FIRST_PARTY_SETTINGS, ...TOOL_SETTINGS].filter(s => s.def !== undefined);
    assert.deepEqual(withDefault.map(s => s.key).sort(), Object.keys(actual).sort(), '寫了預設的每一項,都要在這裡對照程式');
    for (const s of withDefault) assert.equal(s.def, actual[s.key], s.key);

    assert.ok(agent.persona.length > 0, '人設有內建的預設');
    assert.equal(readConfig({ AGENT_ENABLED: '1', AGENT_OWNER_IDS: 'owner', AGENT_PERSONA: '   ' }).persona, agent.persona, '空白的人設回到內建');
    const dataDir = path.join(os.tmpdir(), 'up70-docs-state');
    const relocated = readConfig({ AGENT_ENABLED: '1', AGENT_OWNER_IDS: 'owner', UP70_DATA_DIR: dataDir });
    assert.equal(path.dirname(relocated.stateDir), dataDir, '任務日誌的目錄跟著資料目錄');
    assert.equal(path.basename(relocated.stateDir), 'agent-state');
});

test('driftedFiles:三份文件各自被手改過都會被點名;同步時回傳空陣列', async () => {
    const synced = { readmeRaw: read('README.md'), servicesText: read('docs', 'services.md'), envText: read('.env.example') };
    assert.deepEqual(await driftedFiles(synced), []);
    assert.deepEqual(await driftedFiles({ ...synced, readmeRaw: synced.readmeRaw.replace('| `UP70_LOG_LEVEL` |', '| `X` |') }), ['README.md(API 表與設定表區塊)']);
    assert.deepEqual(await driftedFiles({ ...synced, readmeRaw: synced.readmeRaw.replace('| `ctx.api` / `ctx.ancp` |', '| `ctx.x` |') }), ['README.md(API 表與設定表區塊)']);
    assert.deepEqual(await driftedFiles({ ...synced, envText: synced.envText.replace('# [日誌]', '# [日誌](手改)') }), ['.env.example']);
    assert.deepEqual(await driftedFiles({ ...synced, servicesText: synced.servicesText + '\n' }), ['docs/services.md']);
    // 檔案還不存在(第一次產生之前)視為不同步;行尾不同不算不同步
    assert.deepEqual(await driftedFiles({ ...synced, envText: null }), ['.env.example']);
    assert.deepEqual(await driftedFiles({ ...synced, envText: withEol(envExample(), '\r\n') }), []);
});

// ── 型別宣告(types/index.d.ts,手寫):成員的「名稱」與程式雙向核對 ──────────

test('declaredInterfaces:介面成員只取頂層的第一個識別字;註解、巢狀區塊與泛型不干擾', () => {
    const interfaces = declaredInterfaces([
        '/** 註解裡有 { 花括號 } 與 ; 分號 */',
        'export interface A {',
        '    /** x: { y: number; z: string } */',
        '    readonly id: string;',
        '    register<T = unknown>(name: string, options?: { start?: (x: T) => void; dispose?: () => void }): T;',
        '    [key: string]: unknown;',
        '    on(event: string, listener: (...args: any[]) => void): this;',
        '}',
        'export interface B extends A { extra(): void }',
        'export type C = { kind: "new" | "join" };'
    ].join('\n'));
    assert.deepEqual(interfaces.get('A'), ['id', 'register', 'on']);
    assert.deepEqual(interfaces.get('B'), ['extra']);
    assert.equal(interfaces.has('C'), false, 'type 不算介面');
});

test('declaredExports:值與型別分開;export default 記為 default;註解裡的 export 不算', () => {
    const { values, types } = declaredExports([
        '// export const comment_only: number;',
        'export declare const FRAME: Readonly<{ HELO: "HELO" }>;',
        'export declare function encodeFrame(type: string): Uint8Array;',
        'export declare class StandardMessage { constructor(init: unknown); }',
        'export interface Kernel { stop(reason?: string): Promise<void>; }',
        'export type DecisionKind = "new" | "join";',
        'export default createKernel;'
    ].join('\n'));
    assert.deepEqual([...values].sort(), ['FRAME', 'StandardMessage', 'default', 'encodeFrame']);
    assert.deepEqual([...types].sort(), ['DecisionKind', 'Kernel']);
});

test('型別宣告與程式同步:Kernel、PluginContext、ServiceRegistry、TopicStore、KernelOptions、DemuxerOptions 的成員,以及入口的每一個匯出', async () => {
    const typesText = read('types', 'index.d.ts');
    await assertTypesInSync(typesText);
    const interfaces = declaredInterfaces(typesText);
    assert.ok(interfaces.get('Kernel').includes('stop'));
    assert.ok(interfaces.get('PluginContext').includes('appendTopicEntry'));
    assert.ok(interfaces.get('KernelOptions').includes('demuxerOptions'));
    assert.ok(interfaces.get('DemuxerOptions').includes('strategy'));
});

test('型別宣告的雙向核對:少一個成員、多一個成員、少一個或多一個匯出的宣告,都會被點名', async () => {
    const typesText = read('types', 'index.d.ts');
    const withoutStop = /\n\s+stop\([^)\n]*\): Promise<void>;/;
    await assert.rejects(assertTypesInSync(typesText.replace(withoutStop, '')), /Kernel:缺少宣告的成員:stop/);
    await assert.rejects(
        assertTypesInSync(typesText.replace(/(export interface Kernel \{)/, '$1\n    ghostMember(): void;')),
        /Kernel:程式沒有的成員:ghostMember/
    );
    await assert.rejects(
        assertTypesInSync(typesText.replace(/export declare const DEMUXER_OPTIONS_FREE:[^;]*;/, '')),
        /缺少宣告的匯出:DEMUXER_OPTIONS_FREE/
    );
    await assert.rejects(
        assertTypesInSync(typesText.replace(/(export declare const ANCP_VERSION: string;)/, '$1\nexport declare const ghostExport: number;')),
        /入口沒有的匯出:ghostExport/
    );
});

test('driftedFiles:型別宣告有給且同步 → 不點名;被手改 → 點名 types/index.d.ts;沒給 → 不核對', async () => {
    const base = { readmeRaw: read('README.md'), servicesText: read('docs', 'services.md'), envText: read('.env.example') };
    const typesText = read('types', 'index.d.ts');
    assert.deepEqual(await driftedFiles({ ...base, typesText }), []);
    assert.deepEqual(
        await driftedFiles({ ...base, typesText: typesText.replace(/\n\s+stop\([^)\n]*\): Promise<void>;/, '') }),
        ['types/index.d.ts(公開介面的型別宣告:成員名稱與入口匯出)']
    );
    assert.deepEqual(await driftedFiles(base), [], '沒給型別宣告就不核對(三份文件的測試不受影響)');
});
