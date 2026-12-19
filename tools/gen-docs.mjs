//gen-docs.mjs — 文件產生器:README 的 ctx API 表與設定表、docs/services.md、.env.example 由程式產生,與程式同步
// 原則:文件中「會隨程式變動」的部分不由手寫 —— API 表與 PluginContext 的公開成員做雙向核對
// (少了文件的成員、或寫了不存在的成員,產生時即拋錯),服務清冊直接讀 createKernel 註冊的服務名,
// 設定表讀 src/core/settings.js 的設定表與 src/core/envFile.js 的範本。
// 手改產生區塊會在下次產生時被覆蓋;--check 把「文件與程式同步」變成提交前的硬關卡。
//
// 用法:
//   node tools/gen-docs.mjs           重寫 README.md 的 API 表與設定表區塊、docs/services.md、.env.example
//   node tools/gen-docs.mjs --check   不寫檔;任一檔與將產生的內容不同 → 結束碼 1,同步 → 0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createKernel, KERNEL_OPTIONS, DEMUXER_OPTIONS_FREE, ServiceRegistry } from '../src/core/Kernel.js';
import PluginContext, { PLUGIN_API_VERSION } from '../src/core/plugins/PluginContext.js';
import { readManifestMeta } from '../src/core/plugins/PluginLoader.js';
import { settingsTableRows, SETTINGS } from '../src/core/settings.js';
import { FileTopicStore } from '../src/core/context/TopicStore.js';
import { envTemplateLines, firstPartyTableRows } from '../src/core/envFile.js';
import { TOOL_SETTINGS } from './env-names.mjs';

// 倉庫根目錄(本檔位於 tools/ 下):以 import.meta.url 定位,與行程的工作目錄無關
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── ctx 公開成員的文件表 ────────────────────────────────────────────
// 順序與措辭沿用既審過的 README 表。每列:members 列出該列涵蓋的每一個 ctx 成員名
// (雙向核對的最小單位);capability 對應 PLUGIN_CAPABILITIES 的詞彙,無對應者為 null。
// 措辭若要調整,改這裡再執行 node tools/gen-docs.mjs,README 跟著更新
const API_ROWS = [
    {
        members: ['registerEndpoint'], capability: 'endpoints',
        signature: 'ctx.registerEndpoint({ id, kind, deliver, dispose, activities, direct })',
        purpose: '註冊端點;`deliver` 收到的 entries 已排除自己產生的。`activities: true` 才會收到活動事件(預設不訂閱);`direct: true` 的端點另接受直接回覆(`deliver` 以 `topicId = null` 收到);`dispose` 是選填的清理回呼,端點自 hub 註銷時呼叫 —— 用來關閉該端點自己的資源(計時器、子進程等)'
    },
    {
        members: ['getTopicContext'], capability: 'topics',
        signature: 'ctx.getTopicContext(channelId, topicId, limit)',
        purpose: '讀取該話題的近期 entry'
    },
    {
        members: ['appendTopicEntry'], capability: 'topics',
        signature: 'ctx.appendTopicEntry(channelId, topicId, entry)',
        purpose: `寫一則 entry(自動標記作者端點;在 \`deliver\` 之外沒帶標記的寫入記為 \`<插件 id>:plugin\`,\`id\` 已存在就略過、回 \`false\`);\`entry\` 可帶 \`meta\`(不透明的 JSON 物件)、\`kind: 'activity'\`,或 \`audience\`(完整端點 id 的陣列:這則只派給名單上的端點)`
    },
    {
        members: ['activitiesSince'], capability: 'activity',
        signature: 'ctx.activitiesSince(channelId, sinceTs, sinceId)',
        purpose: '游標之後的資訊活動(4.8 的遠端回補):回 [{ topicId, entry }],依 (timestamp, id) 排序;只含資訊活動(接入層觀察到、不帶作者端點標記;端點產生的執行請求不回補);唯讀、不寫日誌(插件 API 1.9)'
    },
    {
        members: ['emitActivity'], capability: 'activity',
        signature: 'ctx.emitActivity(channelId, { activity, target, topicId, origin, meta })',
        purpose: '發出活動事件(`join` / `pin` / `purge`……):留在話題裡當上下文,對歸屬靜默;帶上該平台的 `origin` 即「讓平台做一件事」(平台端點認領後執行),`meta` 攜帶參數(如 `count`)'
    },
    {
        members: ['serializeTopic'], capability: 'topics',
        signature: 'ctx.serializeTopic(channelId, topicId)',
        purpose: '話題子樹 → ANCP bytes(轉發用)'
    },
    {
        members: ['deserializeTopic', 'importTopic'], capability: 'topics',
        signature: 'ctx.deserializeTopic(bytes) / ctx.importTopic(channelId, bytes, opts)',
        purpose: 'ANCP bytes → 子樹 / 套娃收納(支援 `{ source, as }`)'
    },
    {
        members: ['ingest'], capability: 'ingest',
        signature: 'ctx.ingest(channelId, msg)',
        purpose: '對稱入向:純資料訊息 → 冪等分群(同 `id` 重送回到原話題)並計入使用者統計;`msg` 可帶 `meta`'
    },
    {
        members: ['listTopics'], capability: 'topics',
        signature: 'ctx.listTopics(channelId)',
        purpose: '該頻道的話題摘要清單 `[{ topicId, depth, parentId, archived, msgCount, participants, lastActiveAt, tags }]`;`tags` 是由高頻詞推導的標籤(至少出現在兩則訊息裡的詞,次數多的在前、最多 5 個;只供顯示、不入持久化)'
    },
    {
        members: ['listChannels'], capability: 'topics',
        signature: 'ctx.listChannels()',
        purpose: '頻道清單 `[{ channelId, loaded }]`:已載入的,與儲存層看得到而還沒載入的都在;只列表、不載入'
    },
    {
        members: ['searchTopics'], capability: 'topics',
        signature: 'ctx.searchTopics({ keyword, author, since, channelId, limit })',
        purpose: '在已載入的頻道裡搜尋:關鍵字(內容的子字串、不分大小寫)、作者 id、時間(`since` 之後),條件同時成立才算;以話題為單位回傳命中(最近活動的在前),每個話題帶最近的幾則命中的 entry'
    },
    {
        members: ['exportTopic'], capability: 'topics',
        signature: 'ctx.exportTopic(channelId, topicId, { format })',
        purpose: '話題子樹(含子話題)→ 文字:`markdown`(給人讀的逐字稿)或 `json`(純資料);話題不存在回傳 `null`'
    },
    {
        members: ['moveTopicEntry'], capability: 'topics',
        signature: 'ctx.moveTopicEntry(channelId, entryId, targetTopicId)',
        purpose: '手動歸屬修正(回 `Promise`):把一則訊息搬到同一頻道的另一個話題,話題的詞彙與頻道的衍生狀態由訊息重算;不通知端點、不觸發拆分。回 `{ channelId, entryId, from, to }`;訊息或目標話題不存在回 `null`'
    },
    {
        members: ['forward'], capability: 'forward',
        signature: 'ctx.forward(message)',
        purpose: '平台訊息的入口:遠端平台的使用者訊息走完整管線(與行程內接入層同一條路 —— isBot 過濾 → 空內容略過 → 閘門 → 歸檔 → 派發 → 統計);`message` 為 `StandardMessage` 的形狀。`ctx.ingest` 是純資料面(直接分群、略過閘門),兩者的分工就在這裡'
    },
    {
        members: ['transport'], capability: 'transport',
        signature: 'ctx.transport',
        purpose: 'ANCP §8 的協議函式庫(幀編解碼 `encodeFrame` / `decodeFrame`、連線階段 `AncpSession`、`StandardMessage`):跨進程傳輸插件據此與核心說同一種語言,打包後的部署也拿得到'
    },
    {
        members: ['registerGate', 'unregisterGate'], capability: 'gates',
        signature: 'ctx.registerGate({ id, peek, handle }) / ctx.unregisterGate(id)',
        purpose: '閘門:歸檔前認領訊息(見下方「閘門」)'
    },
    {
        members: ['reply'], capability: 'reply',
        signature: 'ctx.reply(target, text, { replyToId })',
        purpose: '直接回覆:不經話題,只送到平台(`target` = 閘門收到的訊息,或 `{ platform, channelId }`)'
    },
    {
        members: ['unregisterEndpoint'], capability: 'endpoints',
        signature: 'ctx.unregisterEndpoint(id)',
        purpose: '註銷本插件的單一端點'
    },
    {
        members: ['onTeardown'], capability: null,
        signature: 'ctx.onTeardown(fn) / teardown(ctx)',
        purpose: '熱重載與關機時的清理(關 server、清 timer)'
    },
    {
        members: ['onStopping'], capability: null,
        signature: 'ctx.onStopping(fn)',
        purpose: '關機預告:`kernel.stop()` 一開始就執行(帶著停止的原因),在排空與落盤之前 —— 慢端點據此收手,不必等到期限。回呼應該很快返回;只在關機時執行,熱重載不執行'
    },
    {
        members: ['provideStatus'], capability: 'status',
        signature: 'ctx.provideStatus(fn)',
        purpose: '向部署端公開這支插件的狀態:`fn()` 回傳一個普通物件(只放狀態、計數、識別碼與時間 —— 不放訊息內容、作者、頻道名、設定值與錯誤訊息),放進唯讀的狀態摘要 `kernel.status().components[pluginId]`;核心每次取摘要時呼叫它。回傳的不是普通物件、太大(上限 16 KiB)或 `fn` 拋錯時,這一部分只留一個標記。每支插件一個,後登記的取代先前的'
    },
    {
        members: ['provideStrategy'], capability: 'strategy',
        signature: 'ctx.provideStrategy(strategy)',
        purpose: `提供分群策略(插件 API 1.10):換掉「這則訊息該落在哪裡、這個話題該怎麼拆」的答案來源;狀態機(頻道、索引、落檔、遷移、持久化)不換。\`strategy\` 給物件就直接用,給函式視為工廠 —— 以(完整的路由參數,工具箱)呼叫,回傳 \`{ params, coverage, decide, planSplit }\` 的策略物件(\`decide\` 可為非同步);工具箱是核心的預設策略與詞彙層的純函數。一顆內核同時只有一個策略:已有別支插件提供時 \`setup\` 拋錯(這支因此載入失敗,先載入的留著);形狀不合格也拋錯。只影響之後的判定;這支插件卸載(含熱重載)時退回原本的策略。契約見 [architecture.md §3.8](docs/architecture.md)`
    },
    {
        members: ['services'], capability: 'services',
        signature: 'ctx.services',
        purpose: '白名單內核服務的只讀視圖(預設僅 `logger`;`createKernel({ publicServices })` 可擴充)'
    },
    {
        members: ['api', 'ancp'], capability: null,
        signature: 'ctx.api / ctx.ancp',
        purpose: `插件 API 次版本(\`${PLUGIN_API_VERSION}\`)/ ANCP 主版本`
    },
    {
        members: ['config'], capability: null,
        signature: 'ctx.config',
        purpose: '環境變數(插件自己讀自己的金鑰);第一方指令插件以此設定指令與管理前綴(`UP70_COMMAND_PREFIX` / `UP70_ADMIN_PREFIX`);dry run 彩排會帶 `UP70_DRY_RUN=1`,插件可據此自行決定唯讀行為'
    },
    {
        members: ['log'], capability: null,
        signature: 'ctx.log(line, level)',
        purpose: '日誌(經內核的日誌器:等級 `debug` / `info` / `warn` / `error`,預設 `info`;輸出到 stderr、帶時間戳)。逐則訊息的追蹤請用 `debug` —— 預設不印,也不該帶作者名、頻道名與內容'
    },
    {
        members: ['pluginId'], capability: null,
        signature: 'ctx.pluginId',
        purpose: '本插件在內核的唯一 id;端點與閘門的完整 id 以它為前綴(`pluginId:name`)'
    }
];

// 記帳用陣列(載入器的簿記),不是插件的操作面:不要求有文件列
const INTERNAL = new Set(['registeredEndpointIds', 'registeredGateIds', '_usedCapabilities', 'capabilityAudit']);

// 雙向完整性核對:文件列 ↔ 程式的公開成員。探針 ctx 只為了枚舉成員(自己的屬性 + 原型上
// 不帶底線前綴的方法),不做任何呼叫。rows 開放傳入,測試才能以刪列 / 加幽靈成員釘住核對本身
export function pluginContextMembers() {
    const probe = new PluginContext({ pluginId: 'probe', log() {}, config: {} });
    const fromCode = new Set([
        ...Object.getOwnPropertyNames(probe),
        ...Object.getOwnPropertyNames(PluginContext.prototype)
            .filter(name => name !== 'constructor' && typeof PluginContext.prototype[name] === 'function')
    ]);
    return [...fromCode].filter(name => !name.startsWith('_') && !INTERNAL.has(name));
}

export function assertApiComplete(rows = API_ROWS) {
    const fromCode = new Set(pluginContextMembers());
    const publicMembers = [...fromCode];
    const documented = new Set(rows.flatMap(row => row.members));
    const missing = publicMembers.filter(name => !documented.has(name));
    const ghost = [...documented].filter(name => !fromCode.has(name));
    if (missing.length > 0 || ghost.length > 0) {
        throw new Error(`ctx 的文件表與程式不同步:${missing.length > 0 ? `缺少文件列的成員:${missing.join(', ')}` : ''}${missing.length > 0 && ghost.length > 0 ? ';':''}${ghost.length > 0 ? `不存在於程式的成員:${ghost.join(', ')}` : ''}`);
    }
}

// ── 型別宣告的同步(types/index.d.ts 是手寫的;這裡只核對「名稱」)──────────
// 宣告檔不由本工具產生,但它的成員名稱與程式雙向核對:Kernel、PluginContext、ServiceRegistry、
// TopicStore、KernelOptions、DemuxerOptions 的成員,以及入口(src/public.js)的每一個匯出 ——
// 少一個(程式有、宣告沒有)或多一個(宣告有、程式沒有)都算不同步。成員的型別由 tools/types-check.mjs 把關

// 宣告檔裡一個 interface 的頂層成員名稱:成員以區塊深度 0 的分號區隔,取每一段的第一個識別字
// (readonly 之後、泛型之前)。只看名稱,不解析型別
function interfaceMembers(body) {
    const names = [];
    let depth = 0;
    let start = 0;
    const flush = end => {
        const hit = /^(?:readonly\s+)?([A-Za-z_$][\w$]*)/.exec(body.slice(start, end).trim());
        if (hit) names.push(hit[1]);
    };
    for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (ch === '{' || ch === '(' || ch === '[') depth++;
        else if (ch === '}' || ch === ')' || ch === ']') depth--;
        else if (ch === ';' && depth === 0) { flush(i); start = i + 1; }
    }
    flush(body.length);
    return names;
}

// 宣告檔的介面:名稱 → 成員名稱。註解先剝掉 —— 註解裡的花括號與分號不參與計數
export function declaredInterfaces(typesText) {
    const text = typesText.replace(/\/\*[\s\S]*?\*\//g, '');
    const out = new Map();
    const re = /\binterface\s+([A-Za-z_$][\w$]*)[^{;]*\{/g;
    let match;
    while ((match = re.exec(text)) !== null) {
        let depth = 1;
        let i = re.lastIndex;
        const from = i;
        for (; i < text.length && depth > 0; i++) {
            if (text[i] === '{') depth++;
            else if (text[i] === '}') depth--;
        }
        out.set(match[1], interfaceMembers(text.slice(from, i - 1)));
        re.lastIndex = i;
    }
    return out;
}

// 宣告檔的匯出:值(const / function / class)與型別(interface / type)分開;export default <名稱> 記為名稱 default
export function declaredExports(typesText) {
    const text = typesText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const values = new Set();
    const types = new Set();
    for (const match of text.matchAll(/\bexport\s+(?:declare\s+)?(const|let|var|function|class|interface|type)\s+([A-Za-z_$][\w$]*)/g)) {
        (match[1] === 'interface' || match[1] === 'type' ? types : values).add(match[2]);
    }
    if (/\bexport\s+default\s+[A-Za-z_$][\w$]*\s*;/.test(text)) values.add('default');
    return { values, types };
}

// 類別原型上不帶底線前綴的方法(契約介面在程式裡的對應)
const methodsOf = Class => Object.getOwnPropertyNames(Class.prototype)
    .filter(name => name !== 'constructor' && !name.startsWith('_') && typeof Class.prototype[name] === 'function');

// 成員名稱的雙向核對。kernelMembers / statusKeys 由呼叫端在臨時目錄建一顆內核讀得:
// 前者是 createKernel 回傳的物件自己的鍵,後者是 kernel.status() 的鍵
export function assertTypesComplete(typesText, { kernelMembers, statusKeys }) {
    const declared = declaredInterfaces(typesText);
    const problems = [];
    const compare = (label, fromCode, declaredNames) => {
        const code = new Set(fromCode);
        const names = new Set(declaredNames ?? []);
        const missing = [...code].filter(name => !names.has(name));
        const ghost = [...names].filter(name => !code.has(name));
        if (!declared.has(label)) problems.push(`宣告檔缺少介面 ${label}`);
        else if (missing.length > 0 || ghost.length > 0) {
            problems.push(`${label}:${missing.length > 0 ? `缺少宣告的成員:${missing.join(', ')}` : ''}${missing.length > 0 && ghost.length > 0 ? ';' : ''}${ghost.length > 0 ? `程式沒有的成員:${ghost.join(', ')}` : ''}`);
        }
    };
    compare('PluginContext', pluginContextMembers(), declared.get('PluginContext'));
    compare('Kernel', kernelMembers, declared.get('Kernel'));
    compare('KernelStatus', statusKeys, declared.get('KernelStatus'));
    compare('ServiceRegistry', methodsOf(ServiceRegistry), declared.get('ServiceRegistry'));
    compare('TopicStore', methodsOf(FileTopicStore), declared.get('TopicStore'));
    compare('KernelOptions', KERNEL_OPTIONS, declared.get('KernelOptions'));
    compare('DemuxerOptions',
        [...SETTINGS.filter(s => s.via === 'demuxer').map(s => s.option), ...DEMUXER_OPTIONS_FREE], declared.get('DemuxerOptions'));
    if (problems.length > 0) throw new Error(`型別宣告與程式不同步:${problems.join(';')}`);
}

// 入口的匯出 ↔ 宣告檔的匯出:入口的每一個匯出都要有宣告;宣告為值的名稱都要真的存在於入口
export async function assertTypesExports(typesText) {
    const entry = await import(pathToFileURL(path.join(ROOT, 'src', 'public.js')).href);
    const runtime = new Set(Object.keys(entry));
    const { values } = declaredExports(typesText);
    const missing = [...runtime].filter(name => !values.has(name));
    const ghost = [...values].filter(name => !runtime.has(name));
    if (missing.length > 0 || ghost.length > 0) {
        throw new Error(`型別宣告與入口不同步:${missing.length > 0 ? `缺少宣告的匯出:${missing.join(', ')}` : ''}${missing.length > 0 && ghost.length > 0 ? ';' : ''}${ghost.length > 0 ? `入口沒有的匯出:${ghost.join(', ')}` : ''}`);
    }
}

// 型別宣告的整體核對:建一顆臨時內核讀成員(與服務清冊同一種做法),再核對成員與匯出
export async function assertTypesInSync(typesText) {
    const facts = await kernelFacts();
    assertTypesComplete(typesText, { kernelMembers: facts.members, statusKeys: facts.statusKeys });
    await assertTypesExports(typesText);
}

// README 的兩個產生區塊(各由一對標記包住)。標記之間的內容由本工具全權負責 ——
// README 的其餘部分不在管轄範圍
const API_START = '<!-- api-table:start(由 tools/gen-docs.mjs 產生,不要手改) -->';
const API_END = '<!-- api-table:end -->';
const SETTINGS_START = '<!-- settings-table:start(由 tools/gen-docs.mjs 產生,不要手改) -->';
const SETTINGS_END = '<!-- settings-table:end -->';

export function apiTable() {
    assertApiComplete();
    const rows = ['| 成員 | 用途 |', '|---|---|'];
    // 多成員的列以「 / 」隔開各成員,各自成一個程式碼片段
    for (const row of API_ROWS) {
        rows.push(`| ${row.signature.split(' / ').map(part => `\`${part}\``).join(' / ')} | ${row.purpose} |`);
    }
    return [API_START, ...rows, API_END].join('\n');
}

// ── README 的設定表區塊、.env.example ─────────────────────────────
// 兩者與首次啟動自動建立的 .env 範本共用同一份來源:核心段是設定表(src/core/settings.js),
// 第一方插件段是範本裡的那份文件(src/core/envFile.js)—— 改了設定表或範本,這裡跟著變。
// (表格的儲存格先以 code() 算好再代入:樣板字面量的三元運算裡再巢狀含跳脫反引號的樣板,解析器不接受)
export function settingsTable() {
    const code = value => `\`${value}\``;
    return [
        SETTINGS_START,
        '### 內核設定',
        '',
        '每一項都有預設值。優先序:明確的 `createKernel` 選項 > 環境變數 > 預設(空字串視為未設);值不合規時擋在啟動之前,逐項指出變數與規則。',
        '',
        '| 環境變數 | 預設 | 說明 | 對應的選項 |',
        '|---|---|---|---|',
        ...settingsTableRows(),
        '',
        '### 第一方插件的設定',
        '',
        '由各插件自己讀取與驗證(核心不認識這些值):',
        '',
        '| 環境變數 | 預設 | 說明 | 讀取者 |',
        '|---|---|---|---|',
        ...firstPartyTableRows(),
        '',
        '### 腳本、工具與 worker 的環境變數',
        '',
        '不經 `.env`(它們不載入 `.env`),只能由外部注入:',
        '',
        '| 環境變數 | 預設 | 用途 | 讀取者 |',
        '|---|---|---|---|',
        ...TOOL_SETTINGS.map(({ key, about, def, reader }) => {
            const shown = def === undefined ? '(無)' : code(def);
            return `| ${code(key)} | ${shown} | ${about} | ${code(reader)} |`;
        }),
        SETTINGS_END
    ].join('\n');
}

// .env.example(整檔產生):與首次啟動自動建立的範本是同一段內容
export function envExample() {
    return [
        '# 環境設定模板 —— 程式首次啟動時會自動建立同款範本為 .env(.env 永不進版控)',
        '# 本檔由 tools/gen-docs.mjs 產生,不要手改 —— 執行 node tools/gen-docs.mjs 重新產生。',
        '# 要改哪一項,就複製該一行、拿掉開頭的 #、在名字後面加上 =值(例:UP70_LOG_LEVEL=debug)。',
        ...envTemplateLines(),
        ''
    ].join('\n');
}

// 標記對的定位:必須恰好一對,而且 start 在 end 之前
function locateBlock(text, start, end, label) {
    const count = needle => text.split(needle).length - 1;
    if (count(start) !== 1 || count(end) !== 1) {
        throw new Error(`README 的${label}標記遺失或重複(需要恰好一對 start / end)`);
    }
    const from = text.indexOf(start);
    const to = text.indexOf(end);
    if (to < from) throw new Error(`README 的${label}標記順序錯誤(end 在 start 之前)`);
    return [from, to + end.length];
}

const README_BLOCKS = Object.freeze([
    Object.freeze({ label: 'API 表', start: API_START, end: API_END, render: () => apiTable() }),
    Object.freeze({ label: '設定表', start: SETTINGS_START, end: SETTINGS_END, render: () => settingsTable() })
]);

// README 的產生區塊之一,含標記本身;與產生的內容逐位元組比對即同步檢查
function readmeBlock(readmeText, label) {
    const block = README_BLOCKS.find(candidate => candidate.label === label);
    const [from, to] = locateBlock(readmeText, block.start, block.end, label);
    return readmeText.slice(from, to);
}

// 抽出 README 的 API 表區塊 / 設定表區塊(各含標記本身)
export const readmeApiBlock = readmeText => readmeBlock(readmeText, 'API 表');
export const readmeSettingsBlock = readmeText => readmeBlock(readmeText, '設定表');

// 以產生的內容換掉各標記對之間(含標記)的全部內容;標記外的任何文字原樣保留。
// 區塊的行尾跟隨檔案 —— 版控在 Windows 的簽出可能是 CRLF,逐位元組的同步檢查不該因行尾而失準
export function renderReadme(readmeText) {
    const eol = eolOf(readmeText);
    let out = readmeText;
    for (const { label, start, end, render } of README_BLOCKS) {
        const [from, to] = locateBlock(out, start, end, label);
        out = out.slice(0, from) + withEol(render(), eol) + out.slice(to);
    }
    return out;
}

// 行尾:產生的內容一律以 LF 組字,寫入與比照時跟隨目標檔案的行尾
// (同樣的內容在 LF 與 CRLF 的簽出之下都必須判定為同步)
export const eolOf = text => (text.includes('\r\n') ? '\r\n' : '\n');
export const withEol = (text, eol) => (eol === '\n' ? text : text.split('\n').join('\r\n'));

// ── 服務與插件清冊(docs/services.md,整檔產生)──────────────────────
// 內核服務的一行說明(工具內的小地圖):新服務註冊進 createKernel 而沒有條目 → servicesDoc 拋錯,
// 讓「新服務必須有說明」成為產生時的硬關卡(補上地圖條目即可)
const KERNEL_SERVICE_PURPOSES = {
    logger: '結構化日誌(層級過濾、前綴;內核與插件的輸出都走它)',
    store: '話題容器的落盤儲存(File / Memory 兩種實作)',
    hub: '端點匯流排:註冊端點、每端點序列派發、遞迴防護與熔斷',
    userService: '使用者統計與身分紀錄(userlist.json)',
    gates: '閘門登記表(歸檔前的詢問;Gateway 依登記序詢問)',
    gateway: '訊息管線入口:接收 → isBot 過濾 → 閘門 → 歸檔 → 派發 → 統計',
    demuxer: '話題解複用器的狀態機:索引、落檔、遷移、持久化與衍生狀態(分群政策在可替換的 RoutingStrategy)',
    plugins: '插件載入器(掃描 → 驗證 → scoped ctx → setup)'
};

// 內核的事實從程式讀,不從文件抄:在全新的臨時目錄建一顆內核 —— dataDir 指向臨時目錄、
// pluginsDirs: [] 完全不掃描插件目錄;不呼叫 start(),讀完服務名與核心物件的成員即 stop() 收尾並刪除臨時目錄
async function kernelFacts() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up70-gendocs-'));
    try {
        // logLevel: 'silent':建內核只為了讀事實,過程中的核心日誌不屬於產生器的輸出
        const kernel = createKernel({ dataDir: dir, pluginsDirs: [], logLevel: 'silent' });
        const facts = { names: kernel.services.list(), members: Object.keys(kernel), statusKeys: Object.keys(kernel.status()) };
        await kernel.stop();
        return facts;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// 第一方插件 manifest(掃描規則與 PluginLoader 相同:頂層、.mjs / .js、字母排序)。
// 只動態 import(求值模組、取得 manifest),永不呼叫 setup;中繼資料經 readManifestMeta 讀取,
// 與載入器共用同一份驗證實作 —— 文件看到的形狀就是載入器看到的形狀
async function firstPartyPlugins() {
    const dir = path.join(ROOT, 'plugins.d');
    const files = fs.readdirSync(dir)
        .filter(f => { const ext = path.extname(f); return ext === '.mjs' || ext === '.js'; })
        .sort()
        .map(f => path.join(dir, f));
    const plugins = [];
    for (const file of files) {
        const mod = await import(pathToFileURL(file).href);
        const plugin = mod.default ?? mod;
        plugins.push({ id: plugin.id, ancp: plugin.ancp, ...readManifestMeta(plugin) });
    }
    return plugins;
}

// 參考 worker(頂層 workers/*.mjs 與 workers/*.py,字母排序):說明取檔案的第一行註解
// (剝掉開頭的 # 或 //)—— 檔案頭本來就是定位說明,文件不再另外手寫一份
function workerDocs() {
    const dir = path.join(ROOT, 'workers');
    return fs.readdirSync(dir)
        .filter(f => f.endsWith('.mjs') || f.endsWith('.py'))
        .sort()
        .map(file => {
            const text = fs.readFileSync(path.join(dir, file), 'utf8');
            const first = text.split(/\r?\n/)
                .find(line => { const t = line.trim(); return t.startsWith('#') || t.startsWith('//'); })
                ?? '';
            const description = first.trim().replace(/^#+/, '').replace(/^\/\/+/, '').trim();
            return { file, description: description || '(未說明)' };
        });
}

export async function servicesDoc() {
    const { names } = await kernelFacts();
    const plugins = await firstPartyPlugins();
    const workers = workerDocs();

    const undocumented = names.filter(name => !Object.hasOwn(KERNEL_SERVICE_PURPOSES, name));
    const doc = [
        '<!-- 由 tools/gen-docs.mjs 產生;不要手改 —— 執行 node tools/gen-docs.mjs 重新產生 -->',
        '',
        '# 服務與插件清冊',
        '',
        '本清冊由程式讀取內核與第一方插件後產生:「會隨程式變動」的清單不由手寫,`node tools/gen-docs.mjs --check` 把同步釘成提交前的硬關卡。',
        '',
        '## 內核服務',
        '',
        '`createKernel` 註冊進 ServiceRegistry 的服務(依註冊序 start、逆序 dispose;每一項都能於建構時以選項替換):',
        '',
        '| 服務 | 用途 |',
        '|---|---|',
        ...names.map(name => `| \`${name}\` | ${KERNEL_SERVICE_PURPOSES[name] ?? '(未說明)'} |`),
        '',
        '## 第一方插件',
        '',
        '`plugins.d/` 頂層的插件 manifest(掃描規則與 PluginLoader 相同;capabilities 的詞彙見 `src/core/plugins/PluginContext.js` 的 `PLUGIN_CAPABILITIES`):',
        '',
        '| 插件 | ancp | version | 說明 | capabilities |',
        '|---|---|---|---|---|',
        ...plugins.map(p => `| \`${p.id}\` | ${p.ancp} | ${p.version} | ${p.description || '(未宣告)'} | ${p.capabilities.join(' / ')} |`),
        '',
        '## 參考 worker',
        '',
        '`workers/` 頂層的 ANCP 參考 worker(進版控、不自動載入;說明取自各檔的第一行註解):',
        '',
        '| worker | 說明 |',
        '|---|---|',
        ...workers.map(w => `| \`${w.file}\` | ${w.description} |`),
        ''
    ].join('\n');

    // 無說明的服務照樣列出(以「(未說明)」佔位),但拋錯擋下產生:清冊不能帶著空白出貨
    if (undocumented.length > 0) {
        throw new Error(`內核服務缺少一行說明(請在 tools/gen-docs.mjs 的 KERNEL_SERVICE_PURPOSES 補上):${undocumented.join('、')}`);
    }
    return doc;
}

// 整檔產生的內容:行尾跟隨既有檔案(第一次產生時為 LF;current = null 表示檔案還不存在)
const eolFollows = current => (current === null ? '\n' : eolOf(current));

// 三份文件與「將產生的內容」比對,回傳不同步的檔名(空陣列 = 同步)。
// 輸入是純資料,測試不必動到倉庫裡的檔案就能驗證「手改過會被偵測到」。
// typesText(手寫的型別宣告)有給時一併核對:成員名稱與入口匯出要與程式同步
export async function driftedFiles({ readmeRaw, servicesText, envText, typesText }) {
    const drifted = [];
    if (renderReadme(readmeRaw) !== readmeRaw) drifted.push('README.md(API 表與設定表區塊)');
    if (withEol(await servicesDoc(), eolFollows(servicesText)) !== servicesText) drifted.push('docs/services.md');
    if (withEol(envExample(), eolFollows(envText)) !== envText) drifted.push('.env.example');
    if (typesText !== undefined) {
        try { await assertTypesInSync(typesText); }
        catch { drifted.push('types/index.d.ts(公開介面的型別宣告:成員名稱與入口匯出)'); }
    }
    return drifted;
}

export async function main(argv = []) {
    const check = argv.includes('--check');
    const readmePath = path.join(ROOT, 'README.md');
    const servicesPath = path.join(ROOT, 'docs', 'services.md');
    const envPath = path.join(ROOT, '.env.example');
    const typesPath = path.join(ROOT, 'types', 'index.d.ts');
    const current = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
    const readmeRaw = fs.readFileSync(readmePath, 'utf8');
    const servicesText = current(servicesPath);
    const envText = current(envPath);
    const typesText = current(typesPath);
    if (check) {
        const drifted = await driftedFiles({ readmeRaw, servicesText, envText, typesText });
        if (drifted.length > 0) {
            // 型別宣告是手寫的,重新產生修不了它:不同步時把缺的是哪一個成員一併說出
            let detail = '';
            if (typesText !== undefined && drifted.some(name => name.startsWith('types/index.d.ts'))) {
                try { await assertTypesInSync(typesText); } catch (error) { detail = `(${error.message})`; }
            }
            console.error(`文件與程式不同步:${drifted.join('、')}${detail} —— 產生的文件執行 node tools/gen-docs.mjs 重新產生;型別宣告請手改 types/index.d.ts`);
            return 1;
        }
        console.log('文件與程式同步(README.md 的 API 表與設定表、docs/services.md、.env.example、types/index.d.ts 的成員名稱)');
        return 0;
    }
    fs.writeFileSync(readmePath, renderReadme(readmeRaw));
    fs.writeFileSync(servicesPath, withEol(await servicesDoc(), eolFollows(servicesText)));
    fs.writeFileSync(envPath, withEol(envExample(), eolFollows(envText)));
    console.log('已重寫 README.md 的 API 表與設定表區塊、docs/services.md、.env.example');
    // 型別宣告不產生,只核對:不同步時點名成員,結束碼 1(改法是手改 types/index.d.ts)
    try {
        await assertTypesInSync(typesText);
    } catch (error) {
        console.error(`型別宣告與程式不同步:${error.message} —— 請手改 types/index.d.ts`);
        return 1;
    }
    return 0;
}

// 直接執行時才跑 CLI(被測試匯入時不動作);Windows 的磁碟機代號不分大小寫
const norm = url => (process.platform === 'win32' ? url.toLowerCase() : url);
if (process.argv[1] && norm(import.meta.url) === norm(pathToFileURL(path.resolve(process.argv[1])).href)) {
    main(process.argv.slice(2)).then(
        code => { process.exitCode = code; },
        error => { console.error(`文件產生失敗:${error?.message ?? error}`); process.exitCode = 1; }
    );
}
