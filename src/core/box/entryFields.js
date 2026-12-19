// entryFields.js — ANCP §3 entry 的選填擴充欄位:唯一白名單
// entry 的必要欄位(authorId / content / timestamp …)在各處以明確的參數傳遞;
// 選填的擴充欄位則集中在此 —— 新增一個欄位只改這一份名單,
// 其餘程式(記憶體 → 磁碟 → wire)一律經由 pickEntryExt() 攜帶。
// 核心對欄位內容零解讀:原樣攜帶、原樣落盤、原樣轉發。
// 例外只有一個:kind = 'activity'(活動事件)。它改變的是 entry「怎麼被歸檔」
// (對歸屬靜默、只派給訂閱的端點),欄位內容本身核心依然不解讀。
//
// 兩種邊界(meta 與活動欄位相同):
//   本地 API(validateMeta / validateActivity)— 形狀或大小不合格即拋錯,錯誤回到呼叫端
//                  (插件在自己的呼叫做錯,當場知道)
//   入向與 wire(sanitizeExt)— 不合格就放下該欄位、保留 entry
//                  (一則訊息不因為一個選填欄位而遺失)
// 本模組是葉節點(不 import 任何核心模組),box 層與 context 層共用

export const DEFAULT_META_MAX_BYTES = 4096;

// 擴充欄位名單。meta:不透明的 JSON 物件;kind / activity / target:活動事件(見 ancp.md §3)
export const ENTRY_EXT_FIELDS = Object.freeze(['meta', 'kind', 'activity', 'target', 'audience']);

// 活動事件:不是誰說的話,卻是話題的上下文(成員加入、釘選、刪除……)
export const ACTIVITY_KIND = 'activity';
export const MAX_ACTIVITY_CHARS = 64;     // 活動動詞的長度上限(字元)
export const MAX_TARGET_CHARS = 256;      // 活動對象的長度上限(字元)

// 只帶出有值的擴充欄位 —— 一般訊息的 entry 形狀因此與擴充前完全相同
export function pickEntryExt(source) {
    const out = {};
    if (!source || typeof source !== 'object') return out;
    for (const field of ENTRY_EXT_FIELDS) {
        const value = source[field];
        if (value !== undefined && value !== null) out[field] = value;
    }
    return out;
}

// meta 的位元組數;形狀不合格(非純物件、無法序列化)回 -1
function metaBytes(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return -1;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return -1;
    try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); }
    catch { return -1; }
}

export function validateMeta(value, maxBytes = DEFAULT_META_MAX_BYTES) {
    if (value === undefined || value === null) return undefined;
    const bytes = metaBytes(value);
    if (bytes < 0) throw new Error('entry.meta 必須是 JSON 可序列化的純物件');
    if (bytes > maxBytes) throw new Error(`entry.meta 超過上限(${bytes} > ${maxBytes} 位元組)`);
    return value;
}

// 回傳 { meta, dropped }:dropped = 原本有 meta 但因不合格而放下
export function sanitizeMeta(value, maxBytes = DEFAULT_META_MAX_BYTES) {
    if (value === undefined || value === null) return { meta: undefined, dropped: false };
    const bytes = metaBytes(value);
    if (bytes < 0 || bytes > maxBytes) return { meta: undefined, dropped: true };
    return { meta: value, dropped: false };
}

// 活動欄位的形狀:kind 為 "activity"、activity 為非空字串(動詞)、
// target 為字串或數字(對象:訊息 id、成員 id……)或省略
export function activityShapeOk(entry) {
    if (entry?.kind !== ACTIVITY_KIND) return false;
    if (typeof entry.activity !== 'string' || entry.activity.trim().length === 0) return false;
    if (entry.activity.length > MAX_ACTIVITY_CHARS) return false;
    if (entry.target !== undefined && entry.target !== null) {
        const type = typeof entry.target;
        if (type !== 'string' && type !== 'number') return false;
        if (type === 'string' && entry.target.length > MAX_TARGET_CHARS) return false;
    }
    return true;
}

// 本地 API 邊界:帶了 kind 就必須是合格的活動事件;不帶 kind 的一般訊息直接放行
export function validateActivity(entry) {
    if (entry?.kind === undefined || entry?.kind === null) return;
    if (entry.kind !== ACTIVITY_KIND) throw new Error(`entry.kind 僅支援 "${ACTIVITY_KIND}"`);
    if (typeof entry.activity !== 'string' || entry.activity.trim().length === 0) {
        throw new Error('活動事件需要非空的 activity');
    }
    if (typeof entry.target === 'string' && entry.target.length > MAX_TARGET_CHARS) {
        throw new Error(`活動事件的 target 超過上限(${MAX_TARGET_CHARS} 字元)`);
    }
    if (entry.target !== undefined && entry.target !== null
        && typeof entry.target !== 'string' && typeof entry.target !== 'number') {
        throw new Error('活動事件的 target 必須是字串、數字或省略');
    }
}

// 受眾(K-c):收件端點的完整 id 清單;出現時匯流排只派給名單上的端點。形狀:非空陣列的
// 非空字串(每個 ≤256 字元、至多 16 個)。形狀不合格時視為沒有受眾(整組放下 —— 入向)或拋錯(本地 API)
export function audienceShapeOk(entry) {
    const a = entry?.audience;
    if (!Array.isArray(a) || a.length === 0 || a.length > 16) return false;
    return a.every(x => typeof x === 'string' && x.length > 0 && x.length <= 256);
}

export function validateAudience(entry) {
    if (entry?.audience === undefined || entry?.audience === null) return;
    if (!audienceShapeOk(entry)) throw new Error('entry.audience 必須是非空字串的陣列(至多 16 個,每個 ≤256 字元)');
}

// 活動事件的預設內容:「動詞 對象」。content 是必要欄位(落盤、摘要、轉發都看它),
// 活動以這個形式留下可讀的一行;呼叫端可自行提供 content 覆蓋
export function activityContent(activity, target = null) {
    return target === null || target === undefined ? String(activity) : `${activity} ${target}`;
}

// 入向與 wire 邊界的統一處理:帶出擴充欄位,不合格者放下。
// 形狀不合格的活動欄位整組放下 —— 該則視為一般訊息,內容照常歸檔
export function sanitizeExt(source, maxBytes = DEFAULT_META_MAX_BYTES) {
    const ext = pickEntryExt(source);
    ext.meta = sanitizeMeta(ext.meta, maxBytes).meta;
    if (ext.audience !== undefined && !audienceShapeOk({ audience: ext.audience })) delete ext.audience;
    if (ext.kind !== undefined && !activityShapeOk(ext)) {
        delete ext.kind;
        delete ext.activity;
        delete ext.target;
    }
    return ext;
}

// TMDT(JSON)→ entry:擴充欄位在磁碟與 wire 上都住在 TMDT,只帶出形狀正確者。
// 本地檔案的 meta 不設上限 —— 上限屬於寫入邊界,讀取自家落盤的資料不因日後
// 調降上限而失去既有內容
export function entryExtFromTmdt(tmdt) {
    const out = {};
    const meta = sanitizeMeta(tmdt?.meta, Infinity).meta;
    if (meta !== undefined) out.meta = meta;
    if (activityShapeOk(tmdt)) {
        out.kind = ACTIVITY_KIND;
        out.activity = tmdt.activity;
        if (tmdt.target !== undefined && tmdt.target !== null) out.target = String(tmdt.target);
    }
    return out;
}
