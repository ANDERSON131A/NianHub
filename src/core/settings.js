// settings.js — 內核設定的唯一來源
// 每一個「部署時會想調」的核心參數在這張表上各有一列:環境變數名、對應的 createKernel 選項、
// 型別、範圍、預設與說明。讀取(createKernel)、首次啟動的 .env 範本、.env.example 與 README 的
// 設定表都從這張表來 —— 預設值只寫在這裡,各服務向它取;文件與程式不同步由 tools/gen-docs.mjs --check 擋下
//
// 規則:
//   優先序 —— 明確的 createKernel 選項 > 環境變數 > 預設;空字串(或全空白)視為未設
//   命名 —— 環境變數名 = UP70_ + 選項名轉大寫(例:gatePeekTimeoutMs → UP70_GATE_PEEK_TIMEOUT_MS)
//   驗證 —— 值不合規就擋在啟動之前:一次收集所有問題後拋出(ERR_UP70_SETTINGS);
//           問題的訊息只有名稱與規則,不含值(設定值可能敏感)
//   執行期 —— TopicDemuxer.configure({…}) 以同一張表驗證,只影響之後的判定
//   邊界 —— 協定內部常數(租約倍數、待回覆上限、關閉寬限、框大小上限、錯誤環大小)不在此列:
//           改了就不是同一個協定,也沒有因部署而異的需要
//   插件 —— 第一方插件自己的環境變數由插件自己讀取與驗證(ctx.config);核心對插件零認知,
//           它們只出現在範本的第一方插件段(手寫,由同步測試把關)
//
// 本模組不 import 任何「於模組載入時讀環境變數」的檔案:.env 由入口的第一個 import 套用,
// 而範本產生(envFile.js)會經由本檔被求值 —— 在那之前讀到的環境還沒有 .env 的內容

import path from 'node:path';
import { LOG_LEVELS } from './Logger.js';
import { DEFAULT_META_MAX_BYTES } from './box/entryFields.js';

// 預設資料目錄(dataDir.js 向這裡取)。以 base64 組出、非註解的程式碼不出現明文 ——
// 避開打包器的靜態路徑分析(見 dataDir.js 檔頭)
export const DEFAULT_DATA_DIR = path.join('.', Buffer.from('dGVtcGpzb24=', 'base64').toString());

// 分組與標題:範本與文件依此排序
export const SETTING_GROUPS = Object.freeze([
    ['log', '日誌'],
    ['dirs', '目錄'],
    ['gates', '閘門:歸檔前的詢問'],
    ['hub', '派發:端點匯流排'],
    ['replay', '冷啟動'],
    ['routing', '分群:話題怎麼歸屬'],
    ['persist', '持久化:落盤'],
    ['life', '生命週期:關機的期限']
]);

const snake = name => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();

// via:'kernel' = createKernel 的頂層選項;'demuxer' = demuxerOptions 的鍵;
//    'external' = 由他處讀取(dataDir.js 於模組載入時),在此只列文件
const define = rows => Object.freeze(rows.map(row => Object.freeze({
    key: `UP70_${snake(row.option)}`,
    via: 'kernel',
    ...row
})));

export const SETTINGS = define([
    { group: 'log', option: 'logLevel', kind: 'level', def: 'info', about: '內核日誌的等級(debug / info / warn / error / silent;log 同 info)' },

    { group: 'dirs', option: 'dataDir', via: 'external', kind: 'path', def: DEFAULT_DATA_DIR,
      about: '運行期資料目錄(生產資料與話題容器)' },
    { group: 'dirs', option: 'firstPartyDir', key: 'UP70_PLUGINS_D_DIR', kind: 'path', def: './plugins.d',
      about: '第一方插件目錄(隨內核發佈的插件,先於使用者插件載入)' },
    { group: 'dirs', option: 'pluginsDir', key: 'UP70_PLUGINS_DIR', kind: 'path', def: './plugins',
      about: '使用者插件目錄(啟動時掃描、動態載入)' },

    { group: 'gates', option: 'gateTimeoutMs', kind: 'int', min: 0, def: null,
      about: '閘門 peek 與 handle 的時限,兩段一起設(毫秒;0 = 不限時);沒設時兩段各用下面的預設' },
    { group: 'gates', option: 'gatePeekTimeoutMs', kind: 'int', min: 0, def: 500,
      about: '閘門 peek 的時限(毫秒;0 = 不限時);也是冷啟動重播詢問的上限' },
    { group: 'gates', option: 'gateHandleTimeoutMs', kind: 'int', min: 0, def: 0,
      about: '閘門 handle 的時限(毫秒;0 = 不限時)' },

    { group: 'hub', option: 'deliverTimeoutMs', kind: 'int', min: 0, def: 30000,
      about: '端點單次 deliver 的時限(毫秒;0 = 不限時):逾時記一次 timedOut 與一行錯誤、釋放該端點的序列(不取消背景工作,之後要對帳)' },
    { group: 'hub', option: 'maxQueueDepth', kind: 'int', min: 0, def: 0,
      about: '單一端點待處理佇列的上限,達上限後略過並回報(0 = 無上限)' },
    { group: 'hub', option: 'breakerLimit', kind: 'int', min: 1, def: 64,
      about: '熔斷門檻:單一話題在時間窗內的端點回覆上限' },
    { group: 'hub', option: 'breakerWindowMs', kind: 'int', min: 1, def: 10000,
      about: '熔斷的時間窗(毫秒)' },

    { group: 'replay', option: 'replayDepth', via: 'demuxer', kind: 'int', min: 0, def: 100,
      about: '冷啟動時向接入層索取的歷史則數(0 = 不重建);接入層給多少由它決定' },

    { group: 'routing', option: 'joinThreshold', via: 'demuxer', kind: 'number', min: 0, max: 1, def: 0,
      about: '詞彙覆蓋率要多高才蓋過開放中的問答鏈(0 = 有重疊就蓋過)' },
    { group: 'routing', option: 'spawnThreshold', via: 'demuxer', kind: 'number', min: 0, max: 1, def: 0.1,
      about: '弱重疊的門檻:覆蓋率低於它而命中頂層話題時,誕生子話題' },
    { group: 'routing', option: 'archiveTtlMs', via: 'demuxer', kind: 'int', min: 0, def: 600000,
      about: '話題閒置多久後歸檔(毫秒);歸檔後不再參與計分,強信號可喚醒' },
    { group: 'routing', option: 'maxDepth', via: 'demuxer', kind: 'int', min: 1, def: 2,
      about: '話題層級的上限(1 = 不產生子話題)' },
    { group: 'routing', option: 'splitWindow', via: 'demuxer', kind: 'int', min: 1, def: 4,
      about: '拆分檢查的尾窗大小(最近幾則對話)' },
    { group: 'routing', option: 'coverageWindow', via: 'demuxer', kind: 'int', min: 0, def: 24,
      about: '長訊息的覆蓋率窗口(詞數;0 = 整則計算)' },
    // 分群調整(roadmap 7.6 與 3.2):四項自 2026-12-16 起是預設(擁有者依 tools/cluster-eval.mjs 在合成語料上的量測決定採用;
    // 各設成括號裡的值就回到 2026-12-15 之前的行為);其餘三項仍是候選 —— 預設值就是原本的行為
    { group: 'routing', option: 'coverageNormalize', via: 'demuxer', kind: 'int', min: 0, max: 2, def: 0,
      about: '候選:詞彙覆蓋率依話題大小常態化 —— 1 = 分數本身常態化(同樣的命中,詞彙愈多的話題分數愈低);2 = 只在平手時以常態化分數決勝' },
    { group: 'routing', option: 'termCountWeighting', via: 'demuxer', kind: 'int', min: 0, max: 1, def: 1,
      about: '覆蓋率以次數加權(1 = 話題裡含這個詞的訊息愈多,證據力愈高;0 = 每個詞等重)' },
    { group: 'routing', option: 'keywordHalfLifeMs', via: 'demuxer', kind: 'int', min: 0, def: 0,
      about: '候選:關鍵字的證據力隨時間衰減的半衰期(毫秒;0 = 不衰減)' },
    { group: 'routing', option: 'childVocabularyRebuild', via: 'demuxer', kind: 'int', min: 0, max: 1, def: 1,
      about: '拆分之後子話題的詞彙由遷入的訊息整個重建(0 = 只有新詞,各計 1)' },
    { group: 'routing', option: 'splitMinSize', via: 'demuxer', kind: 'int', min: 2, def: 3,
      about: '拆分一次至少要遷走幾則帶著新詞的訊息才拆(2 = 兩則就拆)' },
    { group: 'routing', option: 'humanOnlyKeywords', via: 'demuxer', kind: 'int', min: 0, max: 1, def: 1,
      about: '路由詞彙只取人類訊息(1 = 端點寫進話題的回覆不進詞彙、也不參與拆分;0 = 回覆也算)' },
    { group: 'routing', option: 'minSharedTerms', via: 'demuxer', kind: 'int', min: 1, def: 1,
      about: '候選:詞彙歸併至少要共用幾個詞;不足時視為沒有重疊' },
    { group: 'routing', option: 'strategyTimeoutMs', via: 'demuxer', kind: 'int', min: 0, def: 5000,
      about: '非同步分群策略的 decide 時限(毫秒;0 = 不限時):逾時計數並退回內建規則當下的決定,遲來的決定略過;內建策略是同步的,不受影響' },

    { group: 'persist', option: 'persistDelayMs', via: 'demuxer', kind: 'int', min: 0, def: 300,
      about: '背景落盤的防抖延遲(毫秒)' },
    { group: 'persist', option: 'persistRetryMax', via: 'demuxer', kind: 'int', min: 0, def: 3,
      about: '背景落盤失敗時的退避重試次數' },
    { group: 'persist', option: 'persistRetryBaseMs', via: 'demuxer', kind: 'int', min: 0, def: 200,
      about: '退避重試的基準間隔(毫秒;逐次加倍)' },
    { group: 'persist', option: 'contextLimit', via: 'demuxer', kind: 'int', min: 1, def: 10,
      about: '讀取話題上下文的預設則數' },
    { group: 'persist', option: 'metaMaxBytes', via: 'demuxer', kind: 'int', min: 1, def: DEFAULT_META_MAX_BYTES,
      about: '每則 entry 的 meta 上限(位元組)' },
    { group: 'persist', option: 'maxMemoryEntries', via: 'demuxer', kind: 'int', min: 0, def: 0,
      about: '記憶體上界:已歸檔話題的 entry 內容在超過這個總數時從記憶體釋放(索引與則數保留;需要時由磁碟讀回或喚醒;0 = 不啟用)' },

    { group: 'life', option: 'stopTimeoutMs', kind: 'int', min: 0, def: 8000,
      about: '關機的總期限(毫秒;0 = 不限時):每個收尾步驟以剩餘期限為界,逾時的就記下並跳過、其餘照做;每個插件回呼與服務釋放另以 1 秒為限' }
]);

// 各設定的預設值(以選項名為鍵);external 的那一位也列入,文件產生用
export const DEFAULTS = Object.freeze(Object.fromEntries(SETTINGS.map(s => [s.option, s.def])));

export const settingByKey = key => SETTINGS.find(s => s.key === key) ?? null;
export const settingByOption = name => SETTINGS.find(s => s.option === name) ?? null;

// ── 驗證 ────────────────────────────────────────────────────────
// 規則敘述只有名稱與範圍,不含值
const LEVEL_LIST = Object.keys(LOG_LEVELS).join(' / ');

export function ruleOf(s) {
    if (s.kind === 'level') return `必須是 ${LEVEL_LIST} 之一`;
    if (s.kind === 'path') return '必須是字串';
    const noun = s.kind === 'int' ? '整數' : '數字';
    if (s.min !== undefined && s.max !== undefined) return `必須是 ${s.min} 到 ${s.max} 之間的${noun}`;
    if (s.min !== undefined) return `必須是 ${s.min} 以上的${noun}`;
    if (s.max !== undefined) return `必須是 ${s.max} 以下的${noun}`;
    return `必須是${noun}`;
}

// 值合不合規:合規回傳 null,否則回傳規則敘述
export function checkSetting(s, value) {
    if (s.kind === 'level') {
        return typeof value === 'string' && Object.hasOwn(LOG_LEVELS, value.toLowerCase()) ? null : ruleOf(s);
    }
    if (s.kind === 'path') return typeof value === 'string' ? null : ruleOf(s);
    if (typeof value !== 'number' || !Number.isFinite(value)) return ruleOf(s);
    if (s.kind === 'int' && !Number.isInteger(value)) return ruleOf(s);
    if ((s.min !== undefined && value < s.min) || (s.max !== undefined && value > s.max)) return ruleOf(s);
    return null;
}

// 環境變數的原始字串 → 值。沒有這個鍵、空字串(或全空白)= 未設。
// 回傳 { unset: true }、{ value } 或 { problem:規則敘述 };設定檢查(tools/check-settings.mjs)以它重現啟動時的判定
export function fromEnv(s, raw) {
    if (raw === undefined || raw === null) return { unset: true };
    const text = String(raw).trim();
    if (text === '') return { unset: true };
    if (s.kind === 'level') return { value: text.toLowerCase() };
    if (s.kind === 'path') return { value: text };
    if (s.kind === 'int' && !/^[+-]?\d+$/.test(text)) return { problem: ruleOf(s) };
    const num = Number(text);
    return Number.isFinite(num) ? { value: num } : { problem: ruleOf(s) };
}

// 設定錯誤:problems = [{ key, message }],key 是環境變數名(或選項名),message 是規則敘述
export class SettingsError extends Error {
    constructor(problems) {
        super(`設定錯誤:${problems.map(p => `${p.key} ${p.message}`).join(';')}`);
        this.name = 'SettingsError';
        this.code = 'ERR_UP70_SETTINGS';
        this.problems = problems;
    }
}

// 解析出有效設定。回傳 { values, demuxerOptions }(皆凍結):
//   values —— 以選項名為鍵的有效值(external 的不列入,由原處讀取)
//   demuxerOptions —— 屬於 demuxerOptions 的那一部分
// 任一值不合規即拋出 SettingsError(一次列出所有問題)
export function resolveSettings(config = {}, options = {}) {
    const problems = [];
    const values = {};
    const own = new Set();            // 有自己的值(明確選項或環境變數)的選項;其餘取預設
    const demuxerOptions = {};
    const given = options.demuxerOptions && typeof options.demuxerOptions === 'object' ? options.demuxerOptions : {};
    for (const s of SETTINGS) {
        if (s.via === 'external') continue;
        const explicit = s.via === 'demuxer' ? given[s.option] : options[s.option];
        let value = s.def;
        if (explicit !== undefined && explicit !== null) {
            value = explicit;
            own.add(s.option);
            const problem = checkSetting(s, explicit);
            if (problem) problems.push({ key: s.option, message: problem });     // 明確選項:以選項名回報
        } else {
            const parsed = fromEnv(s, config?.[s.key]);
            if (parsed.problem) problems.push({ key: s.key, message: parsed.problem });
            else if (!parsed.unset) {
                const problem = checkSetting(s, parsed.value);
                if (problem) problems.push({ key: s.key, message: problem });
                else { value = parsed.value; own.add(s.option); }
            }
        }
        values[s.option] = value;
        if (s.via === 'demuxer') demuxerOptions[s.option] = value;
    }
    if (problems.length) throw new SettingsError(problems);
    // 單一旋鈕有值、而某一段沒有自己的值時,那一段跟著單一旋鈕(兩段一起設)
    if (values.gateTimeoutMs !== null) {
        for (const phase of ['gatePeekTimeoutMs', 'gateHandleTimeoutMs']) {
            if (!own.has(phase)) values[phase] = values.gateTimeoutMs;
        }
    }
    return Object.freeze({ values: Object.freeze(values), demuxerOptions: Object.freeze(demuxerOptions) });
}

// ── 範本與文件(由設定表產生)──────────────────────────────────
// 文件上顯示的預設值:相對路徑補上 './'(與執行期的值無關 —— 那個維持原樣)
const displayDefault = s => (s.kind === 'path' && !/^(\.{1,2}[\\/]|[A-Za-z]:[\\/]|[\\/])/.test(s.def) ? `./${s.def}` : s.def);

// 每一設定的說明句:「說明;預設值」。未設即無預設的(兩段各用自己的預設)不寫預設
export function settingLine(s) {
    const def = s.def === null ? '' : `;預設 ${displayDefault(s)}`;
    return `${s.about}${def}`;
}

// .env 範本的核心段:每一行都是註解(取消註解、填上值才生效)。
// padTo:鍵名欄寬的下限 —— 第一方插件段與核心段共用同一個欄寬時傳入
export function settingsTemplateLines(padTo = 0) {
    const width = Math.max(padTo, ...SETTINGS.map(s => s.key.length));
    const lines = [];
    for (const [id, title] of SETTING_GROUPS) {
        lines.push(`# [${title}]`);
        for (const s of SETTINGS.filter(x => x.group === id)) {
            lines.push(`# ${s.key.padEnd(width)} ${settingLine(s)}`);
        }
    }
    return lines;
}

// README 的設定表(Markdown 的表格列,不含表頭)
export function settingsTableRows() {
    return SETTINGS.map(s => {
        const def = s.def === null ? '(未設)' : `\`${displayDefault(s)}\``;
        const how = s.via === 'external' ? `createKernel({ ${s.option} })`
            : s.via === 'demuxer' ? `createKernel({ demuxerOptions: { ${s.option} } })`
                : `createKernel({ ${s.option} })`;
        return `| \`${s.key}\` | ${def} | ${s.about} | \`${how}\` |`;
    });
}
