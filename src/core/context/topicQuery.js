// topicQuery.js — 話題的查詢與匯出(純資料、純函數)
// 比對的對象是 ANCP §3 的 entry(TopicDemuxer.toEntry 的形狀);呈現的對象是 TopicDemuxer.readTopic 的子樹:
//   { channelId, topic:{…}, entries:[entry], children:[子樹] }
// 這裡不做 I/O、不碰分群狀態:讀取由分群器負責,這裡只看拿到的資料

import { ACTIVITY_KIND } from '../box/entryFields.js';
import { formatTaipeiTime } from '../Logger.js';

// ── 搜尋 ──────────────────────────────────────────────────────
// 搜尋條件的鍵。錯誤訊息只有規則、不帶值 —— 關鍵字是使用者打的字,不該因為打錯而進入日誌
const QUERY_KEYS = new Set(['keyword', 'author', 'since', 'channelId', 'limit']);

// 字串條件:單一字串或字串陣列,一律當陣列(關鍵字:全部都要出現;作者:其中之一)
function stringList(value, name) {
    if (value === undefined || value === null) return null;
    const list = Array.isArray(value) ? value : [value];
    if (list.length === 0 || list.some(v => typeof v !== 'string' || v.length === 0)) {
        throw new TypeError(`searchTopics: ${name} 必須是非空字串,或非空字串的陣列`);
    }
    return list;
}

// 條件 → entry 的篩選函數。 keyword / author / since 三個條件同時成立才命中;沒給的條件不看,全沒給 = 全部命中。
// keyword 是內容的子字串、不分大小寫;author 是作者 id 的完全比對;since 之後(含)的 entry 才算
export function makeMatcher(query = {}) {
    if (!query || typeof query !== 'object' || Array.isArray(query)) {
        throw new TypeError('searchTopics: 必須提供一個物件');
    }
    for (const key of Object.keys(query)) {
        if (!QUERY_KEYS.has(key)) throw new TypeError(`searchTopics: 不認得的條件「${key}」`);
    }
    const keywords = stringList(query.keyword, 'keyword')?.map(k => k.toLowerCase()) ?? null;
    const authors = stringList(query.author, 'author') ?? null;
    let since = query.since ?? null;
    if (since instanceof Date) since = since.getTime();
    if (since !== null && !(typeof since === 'number' && Number.isFinite(since))) {
        throw new TypeError('searchTopics: since 必須是毫秒時間戳(數字)或 Date');
    }
    return entry => {
        if (keywords && !keywords.every(k => String(entry.content ?? '').toLowerCase().includes(k))) return false;
        if (authors && !authors.includes(entry.authorId)) return false;
        if (since !== null && !((entry.timestamp ?? 0) >= since)) return false;
        return true;
    };
}

// 搜尋結果的筆數上限(每個話題最多帶幾則命中的 entry)
export const SEARCH_LIMIT_DEFAULT = 20;
export const SEARCH_LIMIT_MAX = 1000;

// ── 匯出 ──────────────────────────────────────────────────────
export const EXPORT_FORMATS = Object.freeze(['markdown', 'json']);

// JSON:子樹本身就是純資料(channel、topic 的摘要、ANCP entry、子話題),直接序列化
export function topicToJson(tree) {
    return `${JSON.stringify(tree, null, 2)}\n`;
}

// Markdown:給人讀的逐字稿。一個話題一個標題(子話題跟在父話題之後、標題降一級);
// 訊息是「**作者**(時間):內容」,活動是引用塊,回覆標出被回覆的訊息 id;多行的內容縮排成區塊。
// 時間與日誌同一個時區(Asia/Taipei)。內容原樣輸出、不轉義 —— 匯出的是話題本身
export function topicToMarkdown(tree) {
    const lines = [];
    const walk = (node, level) => {
        const topic = node.topic;
        const heading = `${'#'.repeat(Math.min(level + 1, 6))} ${topic.topicId}${level === 0 ? ` —— 頻道 ${node.channelId}` : ''}`;
        const facts = [`${node.entries.length} 則`];
        if (topic.parentId) facts.push(`上層話題 ${topic.parentId}`);
        if (topic.tags?.length) facts.push(`標籤:${topic.tags.join('、')}`);
        if (topic.participants.length > 0) facts.push(`參與者:${topic.participants.join('、')}`);
        facts.push(`建立 ${formatTaipeiTime(new Date(topic.createdAt))}`, `最後活動 ${formatTaipeiTime(new Date(topic.lastActiveAt))}`);
        if (topic.archived) facts.push('已歸檔');
        lines.push(heading, '', facts.join(' · '), '');
        for (const entry of node.entries) lines.push(...renderEntry(entry));
        for (const child of node.children) walk(child, level + 1);
    };
    walk(tree, 0);
    return `${lines.join('\n').trimEnd()}\n`;
}

// 一則 entry → Markdown 行。時間只取時:分:秒(日期在話題的標題下)
function renderEntry(entry) {
    const at = formatTaipeiTime(new Date(entry.timestamp ?? 0)).slice(11);
    if (entry.kind === ACTIVITY_KIND) {
        const target = entry.target === null || entry.target === undefined ? '' : ` ${entry.target}`;
        return [`> 〔活動〕${entry.activity}${target} —— ${entry.authorId}(${at})`, ''];
    }
    // 發言者:端點的回覆以該端點的作者名呈現,其餘以作者 id
    const who = entry.authorEndpoint ?? entry.authorId;
    const head = `**${who}**(${at}${entry.replyToId ? `,回覆 ${entry.replyToId}` : ''})`;
    const text = String(entry.content ?? '');
    if (!text.includes('\n')) return [`${head}:${text}`, ''];
    return [`${head}:`, '', ...text.split(/\r?\n/).map(line => `    ${line}`), ''];
}
