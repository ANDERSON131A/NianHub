// clock.mjs — 可控時鐘:讓「時間」成為情境的一部分
//
// 內核沒有可注入的時鐘,但時間只經由 Date.now() 進入內核:訊息的時間戳、話題的閒置歸檔、
// 匯流排的熔斷視窗、助手的額度視窗都讀它。接管 Date.now() 就能推進時間,不必真的等待。
//
// 兩種模式:
//   manual —— 時間凍結在起點,只有 advance() 會移動它(情境用:同一份輸入永遠得到同一份結果)
//   real   —— 時間跟著真實時間走,advance() 另外疊上跳躍(互動介面用:體感自然,又能瞬間跳到一小時後)
//
// 真實計時器(setTimeout)不受影響:期限、防抖、等待仍走真實時間 —— 所以情境要把期限調短。
// install() 一定成對 restore():離開時把 Date.now 還給執行環境。

// 起點與合成資料同一個時刻
export const T0 = 1_700_000_000_000;

// 模組載入時就記下原始的 Date.now:之後誰接管都影響不到它
const realDateNow = Date.now;

const UNIT_MS = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
const DURATION_RE = /(\d+(?:\.\d+)?)([smhd])/g;

// '+30m'、'1h'、'1h30m'、'90s'、'2d'、'1500'(純數字 = 毫秒)→ 毫秒;看不懂的 → null
export function parseDuration(text) {
    const raw = String(text ?? '').trim().replace(/^\+/, '');
    if (/^\d+$/.test(raw)) return Number(raw);
    let total = 0;
    for (const [, value, unit] of raw.matchAll(DURATION_RE)) total += Number(value) * UNIT_MS[unit];
    const rest = raw.replace(DURATION_RE, '');
    return total > 0 && rest === '' ? total : null;
}

const pad = n => String(n).padStart(2, '0');

// 給人看的時間(本地時區):MM-DD HH:MM:SS。報表另記原始毫秒
export function formatTime(ms) {
    const d = new Date(ms);
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function createClock({ start = T0, mode = 'manual' } = {}) {
    if (mode !== 'manual' && mode !== 'real') throw new Error(`時鐘模式須為 manual 或 real(收到 ${mode})`);
    if (!Number.isFinite(start)) throw new Error('時鐘起點須為有限數字');

    const anchor = realDateNow();        // real 模式的錨點:真實時間走了多久,模擬時間就跟著走多久
    let base = start;                    // 模擬時間的基準:advance() 只動這個
    let installed = null;                // 接管前的 Date.now
    const listeners = new Set();

    const now = () => base + (mode === 'real' ? realDateNow() - anchor : 0);

    return {
        mode,
        now,
        // 時間只往前走:倒退會讓「時間窗內的計數」與「閒置多久」失去意義
        advance(ms) {
            if (!(Number.isFinite(ms) && ms >= 0)) throw new Error('advance 需要不小於 0 的毫秒數');
            base += ms;
            for (const fn of listeners) fn(base);
            return base;
        },
        onChange(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
        install() {
            if (installed) throw new Error('這個時鐘已經接管 Date.now');
            installed = Date.now;
            Date.now = now;
        },
        restore() {
            if (!installed) return false;
            Date.now = installed;
            installed = null;
            return true;
        },
        get installed() { return installed !== null; }
    };
}
