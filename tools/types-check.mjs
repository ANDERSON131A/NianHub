// types-check.mjs — 型別宣告的檢查:以一份型別消費者範例(tools/types/consumer.mts)實際編譯 types/index.d.ts
// 核心不依賴 TypeScript:這裡向機器上既有的 typescript.js 借編譯器(編輯器內附的那一份就可以),不安裝任何東西。
// 名稱的同步由 tools/gen-docs.mjs --check 把關;這裡把關的是「型別」—— 公開介面的成員在嚴格模式下
// 用得起來,不該過的用法(未知的選項、錯的參數型別)會被擋下。
//
// 用法:
//   node tools/types-check.mjs [--typescript <typescript.js 的路徑>]
//   --typescript 省略時依序找:環境變數 UP70_TYPESCRIPT_JS、倉庫的 node_modules/typescript/lib/typescript.js
//   都沒有 → 說明原因,以結束碼 2 結束(這不是型別錯誤)
// 結束碼:0 = 沒有診斷;1 = 有型別錯誤;2 = 沒有可用的編譯器
// 改了 types/index.d.ts、或改了它所描述的程式(公開入口、ctx、核心物件)之後執行一次

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function findTypeScript(argv = [], env = process.env) {
    const at = argv.indexOf('--typescript');
    const candidates = [
        at !== -1 ? argv[at + 1] : null,
        env.UP70_TYPESCRIPT_JS,
        path.join(ROOT, 'node_modules', 'typescript', 'lib', 'typescript.js')
    ].filter(Boolean);
    return candidates.find(candidate => { try { return fs.statSync(candidate).isFile(); } catch { return false; } }) ?? null;
}

export function typeCheck(ts, { typesFile, consumerFile }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-typescheck-'));
    try {
        // 嚴格模式、不輸出、連宣告檔本身也檢查(skipLibCheck: false);消費者範例以套件名稱匯入,
        // 經 paths 對到宣告檔 —— 使用者看到的就是這一份
        const configPath = path.join(dir, 'tsconfig.json');
        fs.writeFileSync(configPath, JSON.stringify({
            compilerOptions: {
                strict: true, noEmit: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext',
                skipLibCheck: false, types: [],
                paths: { up70: [typesFile] }
            },
            files: [typesFile, consumerFile]
        }));
        const config = ts.readConfigFile(configPath, ts.sys.readFile);
        if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, ' '));
        const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dir);
        const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
        const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
        const lines = diagnostics.map(diagnostic => {
            const where = diagnostic.file && diagnostic.start !== undefined
                ? `${path.relative(ROOT, diagnostic.file.fileName).split(path.sep).join('/')}(${diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1}): `
                : '';
            return `${where}TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`;
        });
        return { lines, version: ts.versionMajorMinor };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function main(argv = []) {
    const tscPath = findTypeScript(argv);
    if (!tscPath) {
        console.error('找不到 typescript.js:以 --typescript <路徑> 指定,或設環境變數 UP70_TYPESCRIPT_JS(編輯器內附的那一份就可以;這裡不安裝任何東西)');
        return 2;
    }
    const ts = createRequire(import.meta.url)(path.resolve(tscPath));
    const { lines, version } = typeCheck(ts, {
        typesFile: path.join(ROOT, 'types', 'index.d.ts'),
        consumerFile: path.join(ROOT, 'tools', 'types', 'consumer.mts')
    });
    for (const line of lines) console.error(line);
    console.log(`型別檢查:${lines.length} 個診斷(TypeScript ${version})`);
    return lines.length > 0 ? 1 : 0;
}

// 直接執行時才跑 CLI(被測試匯入時不動作);Windows 的磁碟機代號不分大小寫
const norm = url => (process.platform === 'win32' ? url.toLowerCase() : url);
if (process.argv[1] && norm(import.meta.url) === norm(pathToFileURL(path.resolve(process.argv[1])).href)) {
    process.exitCode = await main(process.argv.slice(2));
}
