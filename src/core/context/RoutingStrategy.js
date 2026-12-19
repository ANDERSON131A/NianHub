//RoutingStrategy.js — 分群策略:可替換的路由政策(預設實作 = 內建規則)
// 機制與政策分家:TopicDemuxer 是狀態機 —— 頻道狀態、索引、落檔、遷移、持久化與衍生狀態;
// 策略只回答兩個問題:「這則訊息該落在哪裡」(decide)與「這個話題該怎麼拆」(planSplit)。
// 策略不寫任何狀態:它讀 view(頻道狀態的唯讀視圖),把決定交回解複用器執行 ——
// 所以同一個接縫容得下純函數,也容得下把分群委託給遠端微服務的非同步實作
//
// 策略契約(自訂策略實作這四個成員;注入的三個入口:new TopicDemuxer({ strategy })、
// demuxer.useStrategy(),以及插件經 ctx.provideStrategy —— 後兩個是同一條路):
//   params                     路由參數;archiveTtlMs、humanOnlyKeywords、childVocabularyRebuild 由狀態機讀取
//                              (archiveTtlMs 沒有 = 永不歸檔)
//   coverage(terms, topic)     覆蓋率(觀測快照用)
//   decide(view, msg, terms)   → 決定物件,或它的 Promise(可為非同步)
//   planSplit(view, topic)     → [{ novel, moved: [{ entry, tail }], at }](同步)
// 決定的種類:reply / tag / answer / join / join-child 帶 topicId(既有話題);
//   spawn-child 帶 parentId(在其下誕生子話題);new 開頂層話題
// 給函式視為工廠:(params, kit) => 策略物件 —— params 是完整的路由參數,kit 是 ROUTING_KIT(見檔尾)
// view 的成員(唯讀):topics(話題 Map)· msgIndex(訊息 id → 話題)· authorLast(作者 → 最近落點)·
//   qa(開放問句)· lastRoutedTopicId(頻道最後落點)。前四者是即時參照,
//   lastRoutedTopicId 是基本型別 —— 視圖記的是取視圖當下的值
// 同步策略(含預設實作)的決定即回即用:決定與套用之間沒有讓出點。
// 非同步策略的決定由頻道序列鏈等候 —— 同頻道的訊息保持抵達順序;等待期間狀態可能已變,
// 套用時以「當下仍存在」的話題為準(見 TopicDemuxer._apply)

import { ACTIVITY_KIND } from '../box/entryFields.js';
import { DEFAULTS } from '../settings.js';
import { extractTerms, extractMentions, isQuestion, FOLLOWUP_Q_RE, coverage, sharedTerms, weightedCoverage } from './terms.js';

// 路由參數的預設值(定義在 settings.js):環境變數 UP70_<名稱轉大寫> 可覆寫,
// createKernel({ demuxerOptions }) 與 demuxer.configure() 以同名鍵調整,tools/replay.mjs --set 於重放時調整
export const ROUTING_DEFAULTS = Object.freeze({
    joinThreshold: DEFAULTS.joinThreshold,            // 詞彙覆蓋率蓋過「開放中的問答鏈」的門檻;0 = 有重疊就蓋過
    spawnThreshold: DEFAULTS.spawnThreshold,          // 0 < 覆蓋率 < 門檻且父為頂層 → 誕生子話題(軸下細分)
    archiveTtlMs: DEFAULTS.archiveTtlMs,              // 話題閒置歸檔(問答/歸屬的強信號可喚醒)
    maxDepth: DEFAULTS.maxDepth,                      // 演算法產生的話題層級上限(格式支援任意嵌套)
    splitWindow: DEFAULTS.splitWindow,                // 拆分檢查的尾窗大小
    coverageWindow: DEFAULTS.coverageWindow,          // 長訊息的覆蓋率窗口(詞數):超過者取滑動窗口內的最大覆蓋率;0 = 關閉
    // 分群調整(roadmap 7.6 與 3.2):四項自 2026-12-16 起是預設(次數加權、子話題重建詞彙、拆分至少遷走 3 則、詞彙只取人類訊息);
    // 其餘三項仍是候選 —— 預設值就是原本的行為
    coverageNormalize: DEFAULTS.coverageNormalize,            // 覆蓋率依話題大小常態化:1 = 分數本身;2 = 只在平手時決勝
    termCountWeighting: DEFAULTS.termCountWeighting,          // 1 = 次數加權:話題裡含這個詞的訊息愈多,證據力愈高(1 + ln 次數)
    keywordHalfLifeMs: DEFAULTS.keywordHalfLifeMs,            // 關鍵字的證據力隨時間衰減的半衰期(毫秒);0 = 不衰減
    childVocabularyRebuild: DEFAULTS.childVocabularyRebuild,  // 1 = 拆分後子話題的詞彙由遷入的訊息重建(由狀態機執行)
    splitMinSize: DEFAULTS.splitMinSize,                      // 拆分一次至少要遷走幾則訊息(以真正帶著新詞走的訊息計)
    humanOnlyKeywords: DEFAULTS.humanOnlyKeywords,            // 1 = 路由詞彙只取人類訊息:帶作者端點標記的 entry 不進詞彙
    minSharedTerms: DEFAULTS.minSharedTerms                   // 詞彙歸併至少要共用幾個詞;不足時視為沒有重疊
});

// 決定的種類(解複用器只接受這些)
export const DECISION_KINDS = Object.freeze(['reply', 'tag', 'answer', 'join', 'join-child', 'spawn-child', 'new']);

// tag 信號解析:第一個「在頻道內發過言」的被提及者 → 其最近落點話題。
// 被提及者尚未發言時,點名對象欠缺落點,信號交給後續規則
function resolveTagTopic(view, content) {
    for (const name of extractMentions(content)) {
        const loc = view.authorLast.get(name);
        if (loc) return loc.topicId;
    }
    return null;
}

export class DefaultRoutingStrategy {
    constructor(params = {}) {
        this.params = { ...ROUTING_DEFAULTS, ...params };
    }

    // 話題側的證據力(次數加權 × 時間衰減):每一個詞在話題裡的證據力,話題沒有這個詞 → null。
    // 兩個都關著時回傳 null(每一個詞等重)。now 是這一則訊息的時間 —— 重放時才會得到相同的結果
    _termWeight(topic, now) {
        const p = this.params;
        const weighting = p.termCountWeighting ? 1 : 0, halfLife = p.keywordHalfLifeMs > 0 ? p.keywordHalfLifeMs : 0;
        if (!weighting && !halfLife) return null;
        return term => {
            const count = topic.keywords.get(term);
            if (count === undefined) return null;
            let w = weighting ? 1 + Math.log(count) : 1;
            if (halfLife) w *= Math.pow(0.5, Math.max(0, now - (topic.termLastAt?.get(term) ?? topic.lastActiveAt)) / halfLife);
            return w;
        };
    }

    // 覆蓋率(觀測快照與判定共用)。context(可省略){ now }:這一則訊息的時間。
    // 次數加權與時間衰減都關著、而且不常態化時走原本的 coverage(每個詞等重);
    // 次數加權或時間衰減開著時走加權版;coverageNormalize = 1 時分母再乘上話題詞彙的長度
    // (2 = 只在平手時以常態化分數決勝,見 decide —— 這裡仍回傳未常態化的覆蓋率)
    coverage(terms, topic, context = null) {
        const p = this.params;
        const weightOf = this._termWeight(topic, context?.now ?? topic.lastActiveAt);
        if (!weightOf && p.coverageNormalize !== 1) return coverage(terms, topic.keywords, p.coverageWindow);
        return weightedCoverage(terms, topic.keywords, p.coverageWindow, weightOf, p.coverageNormalize === 1);
    }

    // 常態化分數:覆蓋率的分母乘上話題詞彙的長度 —— 同樣的命中,詞彙愈多的話題分數愈低
    _normalized(terms, topic, context) {
        return weightedCoverage(terms, topic.keywords, this.params.coverageWindow,
            this._termWeight(topic, context.now ?? topic.lastActiveAt), true);
    }

    // 這一則訊息與話題的詞彙共用幾個詞 —— 「至少共用幾個詞才算重疊」的門檻用
    _overlaps(terms, topic) {
        const minShared = this.params.minSharedTerms;
        return !(minShared > 1) || sharedTerms(terms, topic.keywords) >= minShared;
    }

    // 路由信號按「指向強度」排序 —— 明確的指向行為蓋過統計證據:
    //   1. reply 鏈 —— 直接指向:回覆誰,內容就屬於誰的話題(任意深度)
    //   2. tag 信號 —— 點名指向:@某人 = 歸入其最近一則訊息所在的話題
    //   3. 問答無中斷 —— 語言行為:回答針對問句而發,問句開啟一條問答鏈,
    //      之後詞彙定位不到的訊息視為回答;鏈以插話為界(落點異於鏈即斷),
    //      時間跨度與歸屬無關 —— 時間衰減屬於詞彙信號,問答是行為關係
    //   4. 詞彙覆蓋率 —— 統計證據:重疊即歸屬(話題關鍵字被本則訊息涵蓋的比例);
    //      重疊弱於細分門檻時在父軸下誕生子話題(軸下細分流),子話題覆蓋更高時歸子
    //   5. 全新話題;平手時先建立者勝
    decide(view, msg, terms) {
        // 1) reply 鏈:最強信號,直接歸屬(任意深度,含已歸檔話題)
        if (msg.replyToId != null && view.msgIndex.has(String(msg.replyToId))) {
            return { kind: 'reply', topicId: view.msgIndex.get(String(msg.replyToId)) };
        }

        // 2) tag 信號:@某人 → 歸入其最近一則訊息所在的話題(明確指定對象)
        const tagged = resolveTagTopic(view, msg.content);
        if (tagged) return { kind: 'tag', topicId: tagged };

        // 詞彙覆蓋率 argmax(話題側覆蓋:小而專注的子話題勝過大而雜的父)
        // minSharedTerms(候選)開著時,共用不到那麼多詞的話題不列入 —— 視為沒有重疊
        // coverageNormalize = 2(候選):平手時不再「先建立者勝」,改由常態化分數決勝 —— 詞彙較少的話題勝
        const context = { now: msg?.timestamp ?? Date.now() };
        const tieBySize = this.params.coverageNormalize === 2;
        let best = null, bestCov = -1, bestNorm = -1;
        for (const topic of view.topics.values()) {
            if (topic.archived) continue;
            if (!this._overlaps(terms, topic)) continue;
            const cov = this.coverage(terms, topic, context);
            if (cov > bestCov) {
                bestCov = cov; best = topic;
                bestNorm = tieBySize ? this._normalized(terms, topic, context) : -1;
            } else if (tieBySize && cov > 0 && cov === bestCov) {
                const norm = this._normalized(terms, topic, context);
                if (norm > bestNorm) { best = topic; bestNorm = norm; }
            }
        }

        // 3) 問答無中斷:問句之後、詞彙定位不到的訊息視為回答。逐條件原理:
        //    - 詞彙定位不到(bestCov 低於歸屬門檻):覆蓋率達門檻時以詞彙為準,
        //      鏈只在詞彙沉默時接手 —— 交錯話題的訊息保有各自的詞彙證據
        //    - 無中斷(lastRoutedTopicId 與鏈同話題):自問句以來,頻道的落點都留在
        //      鏈內;插話證明對話焦點已移轉,鏈在此斷開 —— 鏈的壽命以事件為界,
        //      時間跨度與歸屬無關,隔夜回答照樣成立
        //    - 答題者須在頻道內發過言(authorLast):新成員的首訊是開題的姿態,
        //      把它當回答會讓任何新話題都被現有的鏈吞掉
        //    - 接續型追問(那/那麼/然後/還有 開頭)屬同一場問答,照樣歸屬
        const qaTopic = view.qa ? view.topics.get(view.qa.topicId) : null;
        const qaGate = Math.max(this.params.joinThreshold, 1e-9);
        if (qaTopic && bestCov < qaGate && view.lastRoutedTopicId === qaTopic.topicId
            && view.authorLast.has(msg.authorId)
            && (!isQuestion(msg.content) || FOLLOWUP_Q_RE.test(String(msg.content ?? '')))) {
            return { kind: 'answer', topicId: qaTopic.topicId };
        }

        // 4) 詞彙覆蓋率(重疊即歸屬;弱重疊優先細分)
        if (best && bestCov > 0) {
            if (bestCov < this.params.spawnThreshold) {
                // 弱重疊 + 頂層話題 → 誕生子話題(軸下細分流;尾窗新詞群另由 planSplit 處理)
                if (best.depth === 0 && best.depth + 1 < this.params.maxDepth) {
                    return { kind: 'spawn-child', parentId: best.topicId, depth: 1 };
                }
            } else {
                // 階層:命中頂層話題時,子話題覆蓋率更高 → 歸子(細分流)。
                // 上面的 argmax 本來就涵蓋子話題:子話題覆蓋最高時,它就是 best,
                // 直接以 join 落檔(落點與歸子相同)—— 底下的分支因此在現行規則下不會命中,
                // 保留原狀;標籤的差異留待行為調整時一併處理
                if (best.depth === 0 && best.depth + 1 < this.params.maxDepth) {
                    let child = null, childCov = -1;
                    for (const t of view.topics.values()) {
                        if (t.parentId !== best.topicId || t.archived || !this._overlaps(terms, t)) continue;
                        const cov = this.coverage(terms, t, context);
                        if (cov > childCov) { childCov = cov; child = t; }
                    }
                    if (child && childCov > bestCov) {
                        return { kind: 'join-child', topicId: child.topicId };
                    }
                }
                return { kind: 'join', topicId: best.topicId };
            }
        }

        // 5) 全新頂層話題(軸下細分流由 planSplit 的尾窗新詞群處理)
        return { kind: 'new' };
    }

    // 階層拆分的規劃(純計算,不動狀態):尾窗內出現 ≥2 群互不重疊的新詞群 → 各群誕生一個子話題。
    // 每份計畫帶:新詞群(novel,成為子話題的種子詞)、要遷移的訊息(moved;tail 標記觸發拆分的那一則)
    // 與子話題的誕生時間(at)。活動事件對拆分靜默:尾窗與「既有詞彙」都只計有人說的話;
    // humanOnlyKeywords 開著時(預設),帶作者端點標記的 entry(端點的回覆)同樣靜默。
    // splitMinSize:一次拆分至少要遷走幾則帶著新詞的訊息(預設 3;2 = 兩則就拆)
    //
    // index(可省略):狀態機維護的增量索引 { spoken, first, termsOf, humanOnly } —— spoken 是這個話題裡
    // 不靜默的訊息(依序),first 是每個詞第一次出現的位置,termsOf(entry) 是它的詞。給了就用它:
    // 話題再大,每次落檔都只做固定的工。沒給(自訂的呼叫端),或索引的靜默規則與此刻的參數不同,就整份現算。
    // 「窗前出現過」在兩條路上是同一件事:這個詞第一次出現的位置,落在尾窗之前
    planSplit(view, topic, index = null) {
        if (topic.depth !== 0 || topic.depth + 1 >= this.params.maxDepth) return [];
        const win = this.params.splitWindow;
        const humanOnly = !!this.params.humanOnlyKeywords;
        const useIndex = !!index && index.humanOnly === humanOnly;
        const silent = m => m.kind === ACTIVITY_KIND || (humanOnly && m.authorEndpoint != null);
        const spoken = useIndex ? index.spoken : topic.msgs.filter(m => !silent(m));
        if (spoken.length <= win) return [];                    // 需窗前舊訊息作為「既有詞彙」基準
        const windowMsgs = spoken.slice(-win);
        let perMsg, isOlder;
        if (useIndex) {
            perMsg = windowMsgs.map(m => index.termsOf(m));
            const first = index.first, limit = spoken.length - win;
            isOlder = term => { const at = first.get(term); return at !== undefined && at < limit; };
        } else {
            const olderTerms = new Set();
            for (const m of spoken.slice(0, -win)) for (const t of extractTerms(m.content)) olderTerms.add(t);
            perMsg = windowMsgs.map(m => new Set(extractTerms(m.content)));
            isOlder = term => olderTerms.has(term);
        }

        // 連通分量:尾窗訊息共享任一 bigram 即連邊
        const union = new Array(win).fill(-1);
        const find = i => union[i] === -1 ? i : (union[i] = find(union[i]));
        for (let i = 0; i < win; i++) for (let j = i + 1; j < win; j++) {
            if ([...perMsg[i]].some(t => perMsg[j].has(t))) {
                const a = find(i), b = find(j);
                if (a !== b) union[b] = a;
            }
        }
        const comps = new Map();
        for (let i = 0; i < win; i++) {
            const root = find(i);
            if (!comps.has(root)) comps.set(root, []);
            comps.get(root).push(i);
        }

        const plans = [];
        const minMoved = this.params.splitMinSize;
        for (const comp of comps.values()) {
            if (comp.length < 2) continue;
            const compTerms = new Map();
            for (const i of comp) for (const t of perMsg[i]) compTerms.set(t, (compTerms.get(t) ?? 0) + 1);
            // 新詞群:分量內多數訊息共用、且窗前舊訊從未出現
            const need = Math.ceil(comp.length / 2);
            const novel = [...compTerms.keys()].filter(t =>
                compTerms.get(t) >= need && !isOlder(t));
            if (novel.length < 2) continue;                    // 新詞群不足 = 既有詞彙的延續,不拆

            const moved = [];
            for (const i of comp) {
                // 只遷移含新詞的訊息
                if ([...perMsg[i]].some(t => novel.includes(t))) {
                    moved.push({ entry: windowMsgs[i], tail: i === win - 1 });
                }
            }
            // splitMinSize:一次拆分至少要遷走幾則 —— 分量會被共同的舊詞(錨)撐大,以真正帶著新詞
            // 走的訊息數為準。給 2 就是不設門檻(兩則帶著新詞就拆)
            if (minMoved > 2 && moved.length < minMoved) continue;
            plans.push({ novel, moved, at: windowMsgs[comp[0]].timestamp });
        }
        return plans;
    }
}

// 策略的工具箱(純函數庫,原樣開放):預設策略、決定的種類,以及狀態機與預設實作共用的詞彙層。
// 它是策略工廠的第二個引數 —— 在核心之外寫的策略(另一個 repo 的分群研究)不必以相對路徑引用核心的
// 原始檔:打包後的部署沒有 src/,而且量測時與核心用同一套取詞,比較才站在同一個基準上
export const ROUTING_KIT = Object.freeze({
    DefaultRoutingStrategy, DECISION_KINDS,
    extractTerms, isQuestion, extractMentions, coverage, sharedTerms, weightedCoverage
});

// 策略契約的形狀查核(純函數):合格回傳 null,否則回傳一句說明 —— 只有規則,不含策略的內容。
// 經 useStrategy / ctx.provideStrategy 進來的策略在採用之前先過這一關:契約的四個成員缺一不可,
// 缺了之後的每一則訊息都會失敗。tools/strategy-check.mjs 以同一份實作檢查外部的策略模組
export function checkStrategy(strategy) {
    if (!strategy || typeof strategy !== 'object') return '策略必須是物件';
    if (!strategy.params || typeof strategy.params !== 'object') return '策略必須有 params(路由參數的物件)';
    for (const name of ['coverage', 'decide', 'planSplit']) {
        if (typeof strategy[name] !== 'function') return `策略必須實作 ${name}()`;
    }
    return null;
}

export default DefaultRoutingStrategy;
