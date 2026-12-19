// Logger.js — 內核結構化日誌模組(零依賴)
// 設計原則:
//   - 診斷輸出預設導向 stderr,保留 stdout 給互動介面或串流協議幀
//   - 統一單行格式、Asia/Taipei 時間戳與等級過濾(debug / info / warn / error / silent)
//   - child(tag) 共用根日誌器的等級設定與輸出串流,支援執行期動態調整等級
//   - 核心各模組的診斷一律經過這裡(createKernel 注入,單獨建構時用 fallbackLogger):
//     等級與時間戳才對齊,UP70_LOG_LEVEL 才管得到每一行。stdout 只留給互動介面與隨需的傾印

export const LOG_LEVELS = Object.freeze({
    debug: 10,
    info: 20,
    log: 20,
    warn: 30,
    error: 40,
    silent: 99
});

const TAIPEI_FMT = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
});

export function formatTaipeiTime(date = new Date()) {
    return TAIPEI_FMT.format(date);
}

function normalizeLevel(level) {
    const key = String(level ?? 'info').toLowerCase();
    return Object.prototype.hasOwnProperty.call(LOG_LEVELS, key) ? key : 'info';
}

function sanitizeLine(text) {
    return String(text ?? '').replace(/\r?\n/g, ' ');
}

function formatMeta(meta) {
    if (meta === undefined || meta === null) return '';
    if (meta instanceof Error) return ` (${meta.code ?? meta.name}: ${sanitizeLine(meta.message)})`;
    if (typeof meta === 'object') {
        try { return ' ' + JSON.stringify(meta); }
        catch { return ` ${String(meta)}`; }
    }
    return ` ${sanitizeLine(meta)}`;
}

// options.level / stream / prefix:等級(未給時讀 UP70_LOG_LEVEL)、輸出串流(要有 write(line))、前綴
// options.onWrite(level, line):每寫出一行之前先通知一次(等級與整行文字)—— 觀測端據此分級,
//   不必去解析整行文字;被等級濾掉的行不會通知
export function createLogger(options = {}) {
    const state = {
        level: normalizeLevel(options.level ?? process.env.UP70_LOG_LEVEL ?? 'info'),
        stream: options.stream ?? process.stderr
    };
    const onWrite = typeof options.onWrite === 'function' ? options.onWrite : null;

    function make(prefix) {
        const tag = prefix ? `[${prefix}] ` : '';

        function write(lvl, msg, meta) {
            const norm = normalizeLevel(lvl);
            const rank = LOG_LEVELS[norm];
            if (rank < LOG_LEVELS[state.level] || state.level === 'silent') return false;
            const label = (norm === 'log' ? 'INFO' : norm.toUpperCase()).padEnd(5);
            const line = `${formatTaipeiTime()} [${label.trim()}] ${tag}${sanitizeLine(msg)}${formatMeta(meta)}\n`;
            onWrite?.(norm === 'log' ? 'info' : norm, line);
            state.stream.write(line);
            return true;
        }

        return {
            get level() { return state.level; },
            setLevel(next) { state.level = normalizeLevel(next); },
            debug: (msg, meta) => write('debug', msg, meta),
            info: (msg, meta) => write('info', msg, meta),
            warn: (msg, meta) => write('warn', msg, meta),
            error: (msg, meta) => write('error', msg, meta),
            // 對齊 PluginLoader / PluginContext 的 (line, level) 簽名
            log: (msg, level = 'info') => write(level, msg),
            child(childTag) {
                const combined = prefix ? `${prefix}:${childTag}` : String(childTag ?? '');
                return make(combined);
            }
        };
    }

    return make(options.prefix ?? '');
}

// 沒有注入日誌器的呼叫端(單獨建構的模組、工具、測試)用的預設日誌器:同一個前綴共用一個實例,
// 各前綴共用同一個等級與輸出串流(等級同樣讀 UP70_LOG_LEVEL)。
// createKernel 組裝時改注入自己的日誌器,核心各模組因此共用一份設定
let fallbackRoot = null;
const fallbackChildren = new Map();
export function fallbackLogger(tag = '') {
    fallbackRoot ??= createLogger({});
    if (!tag) return fallbackRoot;
    if (!fallbackChildren.has(tag)) fallbackChildren.set(tag, fallbackRoot.child(tag));
    return fallbackChildren.get(tag);
}

export default createLogger;
