//env-names.mjs — 環境變數名稱的盤點:哪些名稱有人讀、讀者是誰
// 內核與第一方插件的設定有文件(核心:src/core/settings.js 的設定表;第一方插件:src/core/envFile.js
// 範本的那一段),兩邊的同步由 test/docs-sync.test.js 以本模組的掃描釘住。
// 腳本、工具與 worker 自己讀的名稱不經 .env(它們不載入 .env,只能由外部注入),列在 TOOL_SETTINGS:
// 設定檢查(tools/check-settings.mjs)據此不把這些名稱誤報成「沒有人讀」,README 的設定表據此列出
//
// 用法(程式內):import { TOOL_SETTINGS, scanEnvReads } from './env-names.mjs'

import fs from 'node:fs';
import path from 'node:path';

// 每一項:{ key, about, def, reader }。def = undefined 表示沒有預設
export const TOOL_SETTINGS = Object.freeze([
    Object.freeze({ key: 'UP70_BACKUP_DIR', about: '備份檔的存放目錄', def: 'backups', reader: 'backup-data.sh' }),
    Object.freeze({ key: 'UP70_SITL_PORT', about: '體驗台網頁儀表板的埠(0 = 系統挑一個)', def: '7789', reader: 'tools/sitl/front-web.mjs' }),
    Object.freeze({ key: 'UP70_NET_GUARD_REPORT', about: '唯讀守衛的報告檔(設了才寫)', reader: 'test/_net-readonly.mjs(dryrun.sh 帶上)' }),
    Object.freeze({ key: 'UP70_WORKER_TOKEN', about: '參考 worker 的 token(--token 未給時才用)', reader: 'workers/echo.mjs、workers/echo.py' }),
    Object.freeze({ key: 'UP70_TYPESCRIPT_JS', about: '型別檢查借用的 typescript.js 路徑(--typescript 未給時才用;省略時找倉庫的 node_modules,都沒有就以結束碼 2 結束)', reader: 'tools/types-check.mjs' })
]);

// 只給測試用的掛鉤:不是設定,不列入文件
export const TEST_HOOKS = Object.freeze(['AGENT_TEST_HOOKS', 'UP70_COMMANDS_TEST_HOOKS']);

// 名稱的形狀:UP70_ 或 AGENT_ 開頭,其後是大寫字母、數字與底線(萬用寫法如 UP70_GATE_* 不算一個名稱)
const NAME = '(?:UP70|AGENT)_[A-Z0-9]+(?:_[A-Z0-9]+)*';

// 三個範圍,各認一種「讀取的形狀」—— 只認讀取,不認註解與訊息字串裡順帶提到的名字:
//   core   src/、index.js、plugins.d/ ── process.env.X、env.X、ctx.config.X
//   shell  根目錄的 *.sh ────────────── "$X"、${X:-…}
//   tool   tools/、workers/、唯讀守衛 ─ process.env.X、os.environ.get('X')、os.environ['X']
const SCOPES = Object.freeze([
    Object.freeze({
        id: 'core',
        pattern: new RegExp(String.raw`\b(?:env|config)\.(${NAME})\b`, 'g'),
        roots: Object.freeze([['src'], ['index.js'], ['plugins.d']])
    }),
    Object.freeze({
        id: 'shell',
        pattern: new RegExp(String.raw`\$\{?(${NAME})\b`, 'g'),
        roots: Object.freeze([['.', { shallow: true, test: /\.sh$/ }]])
    }),
    Object.freeze({
        id: 'tool',
        pattern: new RegExp(String.raw`\benv(?:iron)?(?:\.get\(\s*|\[|\.)['"]?(${NAME})\b`, 'g'),
        roots: Object.freeze([['tools'], ['workers'], ['test/_net-readonly.mjs']])
    })
]);

const SOURCE_EXT = /\.(?:[cm]?js|sh|py)$/;
const SKIP_DIRS = new Set(['node_modules']);

// 一個目標底下的原始碼檔(相對路徑,已排序)。目標不存在就當作沒有;
// shallow:只看這一層、不往下走
function* sourceFiles(root, target, { shallow = false, test = SOURCE_EXT } = {}) {
    const abs = path.join(root, target);
    let stat;
    try { stat = fs.statSync(abs); } catch { return; }
    if (!stat.isDirectory()) {
        if (test.test(target)) yield target;
        return;
    }
    for (const name of fs.readdirSync(abs).sort()) {
        const rel = path.join(target, name);
        if (fs.statSync(path.join(root, rel)).isDirectory()) {
            if (!shallow && !SKIP_DIRS.has(name)) yield* sourceFiles(root, rel);
        } else if (test.test(name)) {
            yield rel;
        }
    }
}

// 掃描 repo,回傳 { core, shell, tool }:各為 Map<名稱, Array<'檔:行'>>
export function scanEnvReads(root) {
    const out = Object.fromEntries(SCOPES.map(scope => [scope.id, new Map()]));
    for (const scope of SCOPES) {
        for (const [target, options] of scope.roots) {
            for (const file of sourceFiles(root, target, options)) {
                const text = fs.readFileSync(path.join(root, file), 'utf8');
                text.split('\n').forEach((chunk, index) => {
                    for (const match of chunk.matchAll(scope.pattern)) {
                        const list = out[scope.id].get(match[1]) ?? [];
                        list.push(`${file.split(path.sep).join('/')}:${index + 1}`);
                        out[scope.id].set(match[1], list);
                    }
                });
            }
        }
    }
    return out;
}
