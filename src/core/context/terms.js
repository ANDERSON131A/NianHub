//terms.js — 詞彙層:從訊息文字取出路由用的詞彙(純函數,無狀態、無 I/O)
// 取詞:CJK 雙字 bigram + 英數 token;取詞衛生;問句偵測;提及解析;覆蓋率。
// 分群政策(RoutingStrategy)與狀態機(TopicDemuxer)都只引用這裡的函數 ——
// 「一則訊息由哪些詞構成、是不是問句、點名了誰」的判斷只有一份

import { ACTIVITY_KIND } from '../box/entryFields.js';

// ── 詞彙提取:CJK 雙字 bigram + 英數 token ──────────
const STOP_BIGRAMS = new Set([
    '我的', '一個', '什麼', '這個', '那個', '就是', '但是', '還是', '我們', '你們',
    '自己', '已經', '現在', '時候', '可以', '應該', '可能', '所以', '因為', '如果',
    '雖然', '這樣', '那樣', '哪些', '哪個', '還有', '而且', '不過', '是不是',
    '要不要', '好不好', '你的', '他的', '她的', '他們', '她們', '一下', '起來',
    '出來', '過來', '這邊', '那邊', '什麼', '麼樣', '怎麼', '還沒', '沒有',
    '我喜', '喜歡', '我愛', '想做', '想要', '我有', '我沒'
]);

// ── 取詞衛生:下列內容是「管道」而非「語意」,取詞前以空格取代 ──────────
// 網址、@提及(點名是 tag 信號,由 extractMentions 另行解析)、角括號平台標記
// (提及 / 頻道 / 自訂表情的 <…> 形式)。以空格取代會斷開兩側的文字 ——
// 直接刪除會讓原本不相鄰的字黏成不存在的雙字詞。
// 網址本體到空白、CJK 或全形字元為止:中文書寫不留空格,緊接在網址後面的文字
// 屬於內容而非網址。純數字(編號、時間、識別碼)在 token 階段剔除。
// 量測依據(真實語料,只計數):帶角括號標記的人類訊息約佔三成,
// 人類訊息的詞彙歸併有四分之一只靠這類雜訊成立 —— 見 roadmap 1B.4
const MENTION_SRC = '[@＠]([a-zA-Z0-9_\\-]{1,32})';
const URL_BODY = '[^\\s\\u3000-\\u9fff\\uff00-\\uffef]+';
const NOISE_RE = new RegExp(
    `https?://${URL_BODY}|www\\.${URL_BODY}|mailto:${URL_BODY}|<[^>]{1,64}>|[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+|${MENTION_SRC}`,
    'g'
);

export function stripNoise(content) {
    return String(content ?? '').replace(NOISE_RE, ' ');
}

export function extractTerms(content) {
    const text = stripNoise(content).toLowerCase();
    const terms = new Set();
    for (const tok of text.match(/[a-z0-9][a-z0-9]*/g) ?? []) {
        if (tok.length >= 2 && !/^[0-9]+$/.test(tok) && !STOP_BIGRAMS.has(tok)) terms.add(tok);
    }
    for (const run of text.match(/[\u3400-\u9fff]+/g) ?? []) {
        const chars = [...run];
        for (let i = 0; i + 2 <= chars.length; i++) {
            const bi = chars[i] + chars[i + 1];
            if (!STOP_BIGRAMS.has(bi)) terms.add(bi);
        }
    }
    return [...terms];
}

// ── 問句偵測:問號結尾 / 句尾疑問助詞 / 英文疑問詞 ───────────
// 以問號結尾 / 句尾疑問助詞 / 英文疑問詞。疑問助詞只看句尾,壓低「我還沒吃呢」
// 這類陳述被誤判為問句的機率(誤判的代價是問答鏈漏接回答)
const Q_TAIL_PARTICLE_RE = /(嗎|呢|什麼|怎麼|如何|為什麼|哪裡|哪個|哪些|要不要|好不好|是不是|能不能|可不可以|有沒有|會不會|多少|幾點)/;
const Q_EN_RE = /\b(what|why|how|when|where|which|who)\b/i;
export function isQuestion(content) {
    const text = String(content ?? '').trim().replace(/[」』"']+$/u, '');
    if (!text) return false;
    if (/[?？]$/.test(text)) return true;
    if (Q_TAIL_PARTICLE_RE.test(text.slice(-8))) return true;
    return Q_EN_RE.test(text);
}

// 接續型問句:「那飲料呢?」是同一場問答的追問,而不是新話題的開場
export const FOLLOWUP_Q_RE = /^(那|那麼|然後|還有)/u;

// ── tag 信號:@某人(半形/全形 @;名稱取英數._-,貼近平台 tag 慣例)──
// 樣式來源與取詞衛生共用(MENTION_SRC):兩處對「提及長什麼樣」永遠一致
const MENTION_RE = new RegExp(MENTION_SRC, 'g');
export function extractMentions(content) {
    return [...String(content ?? '').matchAll(MENTION_RE)].map(m => m[1]);
}

// ── 覆蓋率:本則訊息被話題詞彙涵蓋的比例 ──────────────────────
// 長訊息改取「滑動窗口內的最大覆蓋率」:一篇長文的鋪陳會把頭尾或中段的主題句
// 稀釋到細分門檻以下 —— 同一句話,單獨說是歸屬,包進長文就變成另起子話題。
// 窗口以「一句短訊息的詞數」為單位,讓長文和短句用同一把尺量覆蓋密度;
// 0 = 關閉(整則計)。門檻(joinThreshold / spawnThreshold)的語義不變
export function coverage(terms, keywords, windowSize) {
    if (!terms.length || keywords.size === 0) return 0;
    if (!(windowSize > 0) || terms.length <= windowSize) {
        let hit = 0;
        for (const t of terms) if (keywords.has(t)) hit++;
        return hit / terms.length;                     // 本則訊息被話題詞彙涵蓋的比例
    }
    let inWindow = 0;
    for (let i = 0; i < windowSize; i++) if (keywords.has(terms[i])) inWindow++;
    let best = inWindow;
    for (let i = windowSize; i < terms.length; i++) {  // 窗口往後滑一格:離開一詞、進入一詞
        if (keywords.has(terms[i - windowSize])) inWindow--;
        if (keywords.has(terms[i])) inWindow++;
        if (inWindow > best) best = inWindow;
    }
    return best / windowSize;
}

// ── 共用幾個詞:本則訊息的詞裡,有幾個在話題詞彙裡 ──────────────
export function sharedTerms(terms, keywords) {
    let n = 0;
    for (const t of terms) if (keywords.has(t)) n++;
    return n;
}

// ── 加權覆蓋率(次數加權或時間衰減開著時用它;每個詞等重時走上面的 coverage)──────
// 每一個詞有自己的證據力。weightOf(term) 回傳這個詞在話題側的證據力(次數加權、時間衰減都在裡面),
// 話題沒有這個詞時回傳 null;沒給 weightOf 時,證據力一律是 1。
// 分數仍是「命中的證據力 / 全部的證據力」,範圍 0 ~ 1,門檻的語義不變:
//   常態化關閉 —— 分母是本則訊息所有詞的證據力:命中的詞用話題側的證據力,沒命中的詞算 1
//                 (剛出現一次的強度),所以全部命中時是 1;命中的詞在話題裡愈常出現,分數愈高
//   常態化開啟 —— 分母再乘上話題詞彙的長度(每一個詞的證據力平方和開根號):同樣的命中,
//                 落在詞彙愈多的話題身上分數愈低 —— 大話題不再只因為詞多而占便宜
// 長訊息一樣取滑動窗口內的最大值
export function weightedCoverage(terms, keywords, windowSize, weightOf = null, normalize = false) {
    if (!terms.length || keywords.size === 0) return 0;
    const n = terms.length;
    const hit = new Array(n), own = new Array(n);
    for (let i = 0; i < n; i++) {
        const w = typeof weightOf === 'function' ? weightOf(terms[i]) : (keywords.has(terms[i]) ? 1 : null);
        hit[i] = w === null || w === undefined ? 0 : w;
        own[i] = hit[i] > 0 ? hit[i] : 1;
    }
    let topicNorm = 1;
    if (normalize) {
        let sum = 0;
        keywords.forEach((count, term) => {
            const w = typeof weightOf === 'function' ? weightOf(term) : count > 0 ? 1 : 0;
            sum += w * w;
        });
        topicNorm = Math.sqrt(sum);
    }
    const score = (from, to) => {
        let hits = 0, total = 0, squares = 0;
        for (let i = from; i < to; i++) { hits += hit[i]; total += own[i]; squares += own[i] * own[i]; }
        const side = normalize ? Math.sqrt(squares) : total;
        return side > 0 && topicNorm > 0 ? hits / (side * topicNorm) : 0;
    };
    if (!(windowSize > 0) || n <= windowSize) return score(0, n);
    let best = 0;
    for (let i = 0; i + windowSize <= n; i++) best = Math.max(best, score(i, i + windowSize));
    return best;
}

// ── 標籤:話題的高頻詞(只供顯示,不入持久化)──────────────────
// 標籤直接數訊息,不讀路由用的詞彙表(topic.keywords):詞彙表是分群的索引 —— 開題的詞、拆分後的新詞
// 各有各的記法;標籤要的是「含有這個詞的訊息有幾則」。活動事件不算(它對詞彙靜默)。
// 只取至少出現在 minCount 則訊息裡的詞:只出現一次的雙字詞多半是跨詞邊界的碎片(「在陽」「台種」),
// 重複出現的才是話題真正在談的字眼。次數相同時先出現的在前;最多 limit 個。
// 這兩個函數不寫日誌:標籤是訊息文字的片段,只經由話題摘要給顯示的那一端
export const TAG_MIN_COUNT = 2;
export const TAG_LIMIT = 5;

// 訊息 → 詞 → 含有這個詞的訊息數
export function termCounts(msgs) {
    const counts = new Map();
    for (const m of msgs) {
        if (m.kind === ACTIVITY_KIND) continue;
        for (const t of extractTerms(m.content)) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    return counts;
}

export function topTerms(counts, { minCount = TAG_MIN_COUNT, limit = TAG_LIMIT } = {}) {
    const rows = [];
    counts.forEach((count, term) => { if (count >= minCount) rows.push({ term, count, order: rows.length }); });
    rows.sort((a, b) => b.count - a.count || a.order - b.order);
    return rows.slice(0, limit).map(row => row.term);
}
