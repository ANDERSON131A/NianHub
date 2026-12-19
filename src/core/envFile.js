//envFile.js — 環境設定檔(.env)生命週期:解析 → 驗證 → 修復 → 套用
// 自帶解析器,外部依賴止於 node:fs 與 node:path —— 內核的依賴清單保持空白。
//
// 【異常分類原理】環境設定檔的異常分成兩類,處置完全不同:
//   1. 配置損壞(內容層面):格式錯誤、重複設定、引號不匹配 —— 檔案本身已失去
//      設定檔的資格,處置是「備份 → 重建範本」,讓使用者從乾淨的起點重填;
//      原始內容永遠先備份,重建失敗時把備份放回原位,資料零丟失
//   2. 環境問題(檔案系統層面):權限不足、磁碟異常 —— 設定檔內容完好,
//      動它的任何位元組都是錯的;處置是把錯誤往上拋,交給呼叫端決定
//   呼叫端據此決定行程壽命:兩類之後都繼續啟動或結束皆可,但環境問題
//   絕對觸發修復流程 —— 修復只屬於配置損壞
//
// 【首次啟動】.env 由程式自動建立範本。內核本身零必填設定(資料目錄與插件
//   目錄都有預設值,插件各自決定自己的金鑰策略),因此建立範本後照常啟動 ——
//   此時載入的是隨內核發佈的第一方插件(指令);使用者之後再補設定即可。
//   範本的內容不由手寫:核心段來自設定表(src/core/settings.js),第一方插件段是
//   下方的那份文件;.env.example 與 README 的設定表由 tools/gen-docs.mjs 以同一份產生
//
// 【套用規則】解析結果寫入 process.env 時,已存在的鍵維持原值 ——
//   外部注入(測試隔離、監督器、呼叫端 export)優先於設定檔,
//   .env 扮演初值來源的角色
//
// 【備份策略】修復時原始檔改名為 .env.old;同名存在則遞增為 .env.old.1、
//   .env.old.2…,舊備份覆蓋情形一律避免。備份可能包含機密,永遠留在版控外

import fs from 'node:fs';
import path from 'node:path';
import { SETTINGS, settingsTemplateLines } from './settings.js';

// 第一方插件與旗標的設定:由各插件自己讀取與驗證(ctx.config),核心不認識它們的值 ——
// 這裡只是文件。每個名字都要有程式在讀、每個被讀的名字都要在這裡(test/docs-sync.test.js
// 雙向釘住,預設值也與插件的程式對照);只給測試用的掛鉤不列入。
// 每一列:[環境變數名, 說明, 預設](沒有預設的不給第三項;預設不是字面值的以括號描述,如 (內建))
const FIRST_PARTY_GROUPS = Object.freeze([
    {
        title: '第一方插件:指令', reader: 'plugins.d/commands.mjs',
        notes: ['前綴必須是非空字串,空字串回到預設'],
        rows: [
            ['UP70_COMMAND_PREFIX', '一般指令前綴', '!'],
            ['UP70_ADMIN_PREFIX', '管理指令前綴', ';']
        ]
    },
    {
        title: '第一方插件:跨進程傳輸層', reader: 'plugins.d/transport.mjs',
        notes: [
            '以下都未設定 = 傳輸層待命(零端點、零計時器);規格見 docs/ancp.md §8;乾跑(UP70_DRY_RUN=1)下一律不啟動',
            'stdio 例:UP70_TRANSPORT_WORKERS="echo=node workers/echo.mjs"(多個以分號分隔、名稱不可重複)',
            '兩支參考 worker 都宣告 echo 這個服務,一次接一支 —— 同時接上時第二支以「端點 id 重複」被拒;部署見 docs/deployment.md §8'
        ],
        rows: [
            ['UP70_TRANSPORT_WORKERS', '本機子進程 worker:「名稱=指令 參數…」,多個以分號分隔'],
            ['UP70_TRANSPORT_LISTEN', '核心端監聽、等待對端連入:tcp://127.0.0.1:7070 或 pipe:<名稱>'],
            ['UP70_TRANSPORT_CONNECT', '核心端主動連出:tcp://127.0.0.1:7070 或 pipe:<名稱>'],
            ['UP70_TRANSPORT_HTTP', 'HTTP 橋接:server(核心端監聽)或 client(核心端連出)'],
            ['UP70_TRANSPORT_HTTP_HOST', 'HTTP 橋接 server 模式的監聽位址', '127.0.0.1'],
            ['UP70_TRANSPORT_HTTP_PORT', 'HTTP 橋接 server 模式的埠', '7080'],
            ['UP70_TRANSPORT_HTTP_URL', 'HTTP 橋接 client 模式的對端位址,例 http://127.0.0.1:7080'],
            ['UP70_TRANSPORT_TOKEN', '網路傳輸的共用密鑰(LISTEN / CONNECT / HTTP 必填;stdio 子進程受信任,不需要)'],
            ['UP70_TRANSPORT_HEARTBEAT_MS', '心跳間隔(毫秒;0 = 關閉)', '10000'],
            ['UP70_TRANSPORT_ACK_TIMEOUT_MS', '派送回執的期限(毫秒)', '30000'],
            ['UP70_TRANSPORT_RESTART_MAX', '連線失敗後的重連上限(次)', '5']
        ]
    },
    {
        title: '第一方插件:助手', reader: 'plugins.d/agent.mjs',
        notes: ['預設停用;啟用與操作方式見 docs/agent.md'],
        rows: [
            ['AGENT_ENABLED', '設為 1 才啟用'],
            ['AGENT_OWNER_IDS', '擁有者的作者 id,多個以逗號、分號或空白分隔(啟用時必填:只有名單上的人點名才回話)'],
            ['AGENT_NAME', '助手的名字,點名時用(1~32 個英數字元、底線或連字號)', 'agent'],
            ['AGENT_ADAPTER', '介面卡:script(內建劇本,離線)或 module(外掛模組)', 'script'],
            ['AGENT_ADAPTER_MODULE', '外掛模組的路徑(AGENT_ADAPTER=module 時必填)'],
            ['AGENT_DEADLINE_MS', '每個任務的總期限(毫秒;200~600000)', '6000'],
            ['AGENT_MAX_STEPS', '每個任務的步數上限(1~16)', '4'],
            ['AGENT_MAX_CALLS_PER_HOUR', '每小時的模型呼叫上限', '30'],
            ['AGENT_MAX_TASKS_PER_TOPIC', '每個話題的任務上限', '5'],
            ['AGENT_CONTEXT_LIMIT', '帶給模型的上下文則數(2~200)', '20'],
            ['AGENT_SETTLE_MS', '起動前的合併窗口(毫秒):短時間內的連續點名併成一個任務', '300'],
            ['AGENT_MAX_CHUNK_CHARS', '寫回時每段的上限(字元;80~20000)', '2000'],
            ['AGENT_THIRD_PARTY_CONTEXT', '設為 1 才把第三人的訊息也帶給模型(預設只帶擁有者點名的那一句)'],
            ['AGENT_PERSONA', '助手的人設', '(內建)'],
            ['AGENT_STATE_DIR', '任務日誌(journal.jsonl)的目錄', '(資料目錄)/agent-state']
        ]
    },
    {
        title: '旗標', reader: 'plugins.d/transport.mjs、plugins.d/agent.mjs',
        notes: ['由 dryrun.sh 設定(彩排腳本自己帶上)'],
        rows: [
            ['UP70_DRY_RUN', '設為 1 = 乾跑(彩排):傳輸層不啟動,插件據此改成唯讀行為']
        ]
    }
]);

// 設定的名稱樣板:內核(UP70_)與第一方插件(UP70_ / AGENT_)的命名空間。
// 其他前綴的鍵屬於使用者插件,內核一律不認識
export const SETTING_NAME_RE = /^(?:UP70|AGENT)_[A-Z0-9]+(?:_[A-Z0-9]+)*$/;

// 第一方插件段的每一個設定(扁平,依範本的順序):{ key, about, def, reader }
export const FIRST_PARTY_SETTINGS = Object.freeze(FIRST_PARTY_GROUPS.flatMap(group =>
    group.rows.map(([key, about, def]) => Object.freeze({ key, about, def, reader: group.reader }))));

// 範本的內容(不含標題):核心段之後接第一方插件段,最後是套用規則。全部是註解行 ——
// 使用者要改哪一項,才複製該行、拿掉開頭的 #。首次啟動的 .env、.env.example 共用這一份
export function envTemplateLines() {
    const width = Math.max(...SETTINGS.map(s => s.key.length), ...FIRST_PARTY_SETTINGS.map(s => s.key.length));
    const line = (key, about, def) => `# ${key.padEnd(width)} ${about}${def === undefined ? '' : `;預設 ${def}`}`;
    return [
        '# 內核的設定(都有預設值)。設錯的值會擋在啟動之前:逐項指出變數與規則,不印出值',
        ...settingsTemplateLines(width),
        '#',
        '# 第一方插件的設定(由各插件自己讀取與驗證;內核不認識這些值)',
        ...FIRST_PARTY_GROUPS.flatMap(group => [
            `# [${group.title}]`,
            `# 由 ${group.reader} 讀取`,
            ...group.notes.map(note => `# ${note}`),
            ...group.rows.map(([key, about, def]) => line(key, about, def))
        ]),
        '#',
        '# 內核不認識任何外部服務:那些全在 plugins/ 裡,每個插件讀取自己需要的環境變數。',
        '# 使用者插件的金鑰也放在這裡(同樣永不進版控),欄位名由插件自己定義(見各插件的說明)。',
        '# 套用規則:process.env 既有值優先於本檔(外部注入 —— 測試隔離、監督器、呼叫端 export ——',
        '# 蓋過設定檔,.env 只補上尚未存在的初值)。',
        '# 設定檔內容損壞時,程式會自動備份為 .env.old(同名遞增)並重建範本。'
    ];
}

// README 設定表的第一方插件段(Markdown 的表格列,不含表頭);核心段見 settings.js 的 settingsTableRows。
// 位址與 pipe 名稱以程式碼標示,不然表格裡的 <名稱> 會被當成標記
export function firstPartyTableRows() {
    const asCode = text => text.replace(/\b(?:tcp|https?):\/\/[^\s,，;();；]+|pipe:<[^>\s]+>/g, part => `\`${part}\``);
    const cell = value => `\`${value}\``;
    return FIRST_PARTY_SETTINGS.map(({ key, about, def, reader }) => {
        const shown = def === undefined ? '(無)' : def.startsWith('(') ? def : cell(def);   // 括號描述不是字面值,不套程式碼樣式
        return `| ${cell(key)} | ${shown} | ${asCode(about)} | ${cell(reader)} |`;
    });
}

// 自動建立與修復時使用的範本(與 .env.example 同一段內容)
const ENV_TEMPLATE = [
    '# 環境設定 —— 程式首次啟動時自動建立;機密永不進版控',
    '# 要改哪一項,就複製該一行、拿掉開頭的 #、在名字後面加上 =值(例:UP70_LOG_LEVEL=debug)。',
    ...envTemplateLines(),
    ''
].join('\n');

/**
 * 解析 .env 原始內容。
 *
 * 支援:空白行、# 整行註解、行尾 # 註解、單引號與雙引號包夾的值、
 * UTF-8 BOM、Windows CRLF 與 Linux LF。
 *
 * 同一鍵重複視為配置損壞(後者靜默覆蓋前者是常見的錯誤來源,
 * 在讀取階段就擋下,讓修復流程接手)。
 *
 * @param {string} raw 檔案原始內容
 * @returns {Array<{key: string, value: string}>} 依出現順序的設定項
 * @throws {Error} 缺少等號、引號不匹配、重複設定(錯誤訊息帶行號)
 */
export function parseEnvFile(raw) {
    const lines = String(raw ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
    const entries = [];
    const seen = new Set();

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith('#')) continue;

        const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
        if (!match) {
            throw new Error(`第 ${i + 1} 行缺少等號或鍵名格式錯誤`);
        }
        const key = match[1];
        let value = match[2].trim();

        // 引號包夾的值:結尾引號之後只允許行尾註解;缺結尾引號 = 配置損壞
        if (value.startsWith('"') || value.startsWith("'")) {
            const quote = value[0];
            const end = value.indexOf(quote, 1);
            const after = end === -1 ? '' : value.slice(end + 1).trim();
            if (end === -1 || (after && !after.startsWith('#'))) {
                throw new Error(`第 ${i + 1} 行引號不匹配`);
            }
            value = value.slice(1, end);
        } else {
            // 未包夾:移除行尾註解
            const hash = value.indexOf(' #');
            if (hash !== -1) value = value.slice(0, hash).trim();
            if (value.startsWith('#')) value = '';
        }

        if (seen.has(key)) {
            throw new Error(`第 ${i + 1} 行重複設定:${key}`);
        }
        seen.add(key);
        entries.push({ key, value });
    }
    return entries;
}

/**
 * 以 wx 旗標建立範本設定檔。
 *
 * wx 只在檔案不存在時寫入,與並行啟動的另一實例競爭時,
 * 輸的一方拿到 EEXIST,既有檔案安全。
 */
function createTemplate(envPath) {
    fs.writeFileSync(envPath, ENV_TEMPLATE, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
}

/**
 * 修復配置損壞的設定檔。
 *
 * 流程:遞增命名備份 → 重建範本;重建失敗時把備份放回原位再拋出,
 * 原始設定在任何一步失敗下都保持存在。
 *
 * @param {string} envPath 設定檔路徑
 * @param {string} reason  損壞原因(進日誌)
 * @throws {Error} 備份或重建的檔案系統錯誤(備份已放回原位)
 */
export function repairEnv(envPath, reason) {
    let backup = `${envPath}.old`;
    let index = 1;
    while (fs.existsSync(backup)) {
        backup = `${envPath}.old.${index++}`;
    }

    fs.renameSync(envPath, backup);
    try { fs.chmodSync(backup, 0o600); } catch { /* 部分檔案系統沒有 POSIX 權限 */ }

    try {
        createTemplate(envPath);
    } catch (error) {
        if (!fs.existsSync(envPath)) fs.renameSync(backup, envPath);   // 重建失敗 → 原設定歸位
        throw error;
    }
    return { backup: path.basename(backup), reason };
}

/**
 * 載入環境設定檔並套用到 process.env。
 *
 * 回傳狀態:
 *   { status: 'loaded',   applied }   正常載入,applied 為套用筆數
 *   { status: 'created' }             首次啟動,已建立範本(呼叫端照常啟動)
 *   { status: 'repaired', backup }    配置損壞,已備份重建(呼叫端照常啟動)
 *
 * @param {{ envPath?: string }} [opts] envPath 預設為當前工作目錄下的 .env
 * @returns {{ status: string, applied?: number, backup?: string }}
 * @throws {Error} 檔案系統層面的讀寫錯誤(環境問題,設定檔保持原狀)
 */
export function loadEnvFile(opts = {}) {
    const envPath = opts.envPath ?? path.resolve(process.cwd(), '.env');

    let raw;
    try {
        raw = fs.readFileSync(envPath, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') {
            createTemplate(envPath);
            return { status: 'created' };
        }
        throw error;                                   // 環境問題:內容完好,住手
    }

    let entries;
    try {
        entries = parseEnvFile(raw);
    } catch (error) {
        const fixed = repairEnv(envPath, error.message);
        return { status: 'repaired', backup: fixed.backup };
    }

    return { status: 'loaded', applied: applyEnv(entries) };
}

/**
 * 把設定項寫進 process.env。
 *
 * 已存在的鍵維持原值:外部注入(測試隔離、監督器、呼叫端環境)
 * 優先於設定檔,.env 只補上尚未存在的初值。
 *
 * @param {Array<{key: string, value: string}>} entries
 * @returns {number} 實際寫入的筆數
 */
export function applyEnv(entries) {
    let applied = 0;
    for (const { key, value } of entries) {
        if (process.env[key] !== undefined) continue;
        process.env[key] = value;
        applied++;
    }
    return applied;
}

// 進程壽命契約(呼叫端對照):
//   exit 0 = 正常停止(首次建立範本、修復完成時行程不結束:呼叫端記一行日誌之後照常啟動)
//   exit 1 = 非預期錯誤(含環境問題、設定的值不合規)—— 監督器據此決定重啟
export default { parseEnvFile, repairEnv, loadEnvFile, applyEnv };
