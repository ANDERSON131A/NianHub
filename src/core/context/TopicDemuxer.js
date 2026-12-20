//TopicDemuxer.js — 話題解複用器:把交錯的訊息流解析成可嵌套的話題容器
// 頻道 = 交錯混流的容器;話題 = 裡面的軌道;本器 = demuxer
// 機制與政策分家:本器是狀態機 —— 頻道狀態、索引、落檔、遷移、持久化與衍生狀態;
// 「這則訊息該落在哪裡、這個話題該怎麼拆」由可替換的分群策略回答(RoutingStrategy;
// 預設 = 內建規則:reply 鏈 → tag 信號 → 問答無中斷 → 詞彙覆蓋率 → 全新話題,平手時先建立者勝)
// 階層:頂層話題(軸)在「部分覆蓋」的訊息下誕生子話題(軸下的細分流)
// 分群結果 = 可嵌套的 TOPC 容器森林;下游(封存/匯出/摘要/端點)皆為可插拔消費者
// 活動事件(kind = 'activity',ANCP §3):成員加入、釘選……不是誰說的話,卻是話題的上下文。
// 歸檔進話題、對歸屬靜默 —— 不更新關鍵字與任何路由衍生狀態,也不參與拆分
// 並行模型:分類依頻道串行(_chains),出向分發交由 EndpointsHub 按端點序列、端點間平行執行

import ContextBoxFile, { BOX_TYPE } from '../box/ContextBoxFile.js';
import { FileTopicStore } from './TopicStore.js';
import BoxWriter from '../box/BoxWriter.js';
import BoxReader from '../box/BoxReader.js';
import { BufferRandomReader } from '../box/RandomReader.js';
import {
    ACTIVITY_KIND, activityContent,
    pickEntryExt, sanitizeExt, validateActivity, validateMeta
} from '../box/entryFields.js';
import { DEFAULTS as KERNEL_DEFAULTS, SETTINGS, SettingsError, checkSetting, settingByOption } from '../settings.js';
import { fallbackLogger } from '../Logger.js';
import { raceDeadline } from '../deadline.js';
import { Up70Error } from '../errors.js';
import { makeMatcher, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX } from './topicQuery.js';

import { extractTerms, isQuestion, termCounts, topTerms, sharedTerms } from './terms.js';
import { DefaultRoutingStrategy, ROUTING_DEFAULTS, DECISION_KINDS, ROUTING_KIT, checkStrategy } from './RoutingStrategy.js';

// 相容再匯出:取詞與問句偵測已移至 terms.js;早期直接向本檔具名匯入的呼叫端(本機工具、測試)不受影響
export { stripNoise, extractTerms, isQuestion, extractMentions } from './terms.js';

// 狀態機的參數(預設值定義在 settings.js;路由參數見 RoutingStrategy.js 的 ROUTING_DEFAULTS)。
// createKernel({ demuxerOptions }) 的同名鍵、環境變數 UP70_<名稱轉大寫> 可覆寫;configure() 可於執行期調整
const DEFAULTS = {
    persistDelayMs: KERNEL_DEFAULTS.persistDelayMs,          // 防抖持久化
    persistRetryMax: KERNEL_DEFAULTS.persistRetryMax,        // 背景落盤失敗時的退避重試次數上限
    persistRetryBaseMs: KERNEL_DEFAULTS.persistRetryBaseMs,  // 退避重試基準間隔(依嘗試次數倍增)
    contextLimit: KERNEL_DEFAULTS.contextLimit,              // 話題上下文窗口
    metaMaxBytes: KERNEL_DEFAULTS.metaMaxBytes,              // 每則 entry 的 meta 上限(位元組;見 box/entryFields.js)
    maxMemoryEntries: KERNEL_DEFAULTS.maxMemoryEntries,      // 記憶體上界:歸檔話題的 entry 內容釋放門檻(0 = 不啟用)
    replayDepth: KERNEL_DEFAULTS.replayDepth,                // 冷啟動時向接入層索取的歷史則數(0 = 不重建)
    strategyTimeoutMs: KERNEL_DEFAULTS.strategyTimeoutMs     // 非同步分群策略的 decide 時限(0 = 不限時)
};

// 內容指紋:與 entry id 無關的穩定去重鍵(跨轉發跳數不變)
// 用 authorId + timestamp + content 三段拼接;分隔符取 \u0000 —— 三個欄位的內容
// 都攜帶了這個位元組以外的完整資訊,拼接結果與欄位邊界一一對應,兩則不同的訊息
// 拼出同一把指紋的情形只剩「三段全同」。目的只是去重,雜湊強度到此為止
export function entryFingerprint(e) {
    return `${e.authorId ?? ''}\u0000${e.timestamp ?? ''}\u0000${String(e.content ?? '')}`;
}
// 匯入的 id 只在尚未帶 imp: 前綴時才加(避免每經一跳就多一層)
export function ensurePrefix(id) {
    return String(id).startsWith('imp:') ? String(id) : `imp:${id}`;
}

export class TopicDemuxer {
    constructor(options = {}) {
        const { strategy = null, logger = null, ...rest } = options;
        this.cfg = { ...DEFAULTS, ...rest };
        this.botId = options.botId ?? 'ancraftbot';
        // 日誌:由組裝端注入(與內核共用等級與輸出串流);單獨建構時用預設日誌器
        this.logger = logger ?? fallbackLogger('demuxer');
        // 觀測性 hook(可選):判定過程、階層拆分與手動搬移的外部可視化介面
        this.onDecision = typeof options.onDecision === 'function' ? options.onDecision : null;
        this.onSplit = typeof options.onSplit === 'function' ? options.onSplit : null;
        this.onMove = typeof options.onMove === 'function' ? options.onMove : null;
        // 背景落盤錯誤回呼(可選):({ channelId, error, attempt, willRetry })
        this.onPersistError = typeof options.onPersistError === 'function' ? options.onPersistError : null;
        // 冷啟動重播的收錄判準(可選):(historyEntry, channelId) => boolean | Promise<boolean>;
        // 回傳假值的內容不進話題
        this.historyFilter = typeof options.historyFilter === 'function' ? options.historyFilter : null;
        // 頻道歷史來源(頻道當資料庫的接入層提供),作為實例級預設:頻道第一次被觸及時
        // 據此重建話題。重建的機會只有一次 —— 不論先抵達的是話語(route)、活動
        // (appendActivity)還是插件入向(ctx.ingest),都不能因為進入點不同而錯過
        this.historyProvider = options.historyProvider ?? null;
        // 儲存後端(對稱讀寫接縫:預設 FileTopicStore,支援 MemoryTopicStore 或自訂儲存實作)
        this._store = options.store ?? new FileTopicStore({ dataDir: options.dataDir, logger: logger ? logger.child('cbox') : undefined });
        // 寫入實作(預設委派至 this._store.save,保留 options.persistFn 方便錯誤注入測試)
        this._persistFn = typeof options.persistFn === 'function'
            ? options.persistFn
            : (ch, topics, ts) => this._store.save(ch, topics, ts);
        // 落盤的觀測計數(唯讀狀態摘要的一部分,見 persistStatus):失敗的次數、退避重試用盡的次數、最近一次寫成功的時間、
        // 最近一次失敗的類別
        this._persistStats = { failures: 0, exhausted: 0, lastOkAt: null, lastErrorCode: null };
        // append 因 id 已存在而略過的次數(累計;見 persistStatus)—— 略過是靜默的,留在狀態摘要裡才看得到
        this._duplicateAppends = 0;
        // 話題有新 entry 時呼叫:(channelId, topicId, entries) —— 端點匯流排的驅動源
        this.onAppend = typeof options.onAppend === 'function' ? options.onAppend : null;
        this.channels = new Map();          // channelId → state(同步註冊,防並發重複載入)
        this._channelPromises = new Map();  // channelId → 載入 promise
        this._chains = new Map();           // channelId → 最後一筆 classify 的 promise(關機排空用,見 flushAll)
        this.workCount = 0;                 // 受理的分類／寫入／排程工作總數(admission counter,關機 drain 用)
        // 話題序號隨實例獨立計數(新實例等同冷啟動行程),還原磁碟時會推進至既有最大值
        this._topicSeq = 0;
        // 話題標籤的快取:話題物件 → { head, tail, length, tags }(見 _tagsOf)
        this._tagCache = new WeakMap();
        // entry → 它的詞(取詞的結果按 entry 快取:內容不變,取一次就夠 —— 拆分檢查與詞彙重建都來這裡拿)
        this._terms = new WeakMap();
        // 話題 → 拆分檢查的增量索引(見 _splitIndexOf)
        this._splitIndex = new WeakMap();
        // 分群策略:路由參數(joinThreshold …)餵給預設實作;給物件就直接用,
        // 給函式視為工廠(以完整的路由參數與工具箱呼叫,回傳策略物件);省略 = 內建規則
        const routing = {};
        for (const key of Object.keys(ROUTING_DEFAULTS)) if (key in rest) routing[key] = rest[key];
        this._strategy = typeof strategy === 'function'
            ? strategy({ ...ROUTING_DEFAULTS, ...routing }, ROUTING_KIT)
            : (strategy ?? new DefaultRoutingStrategy(routing));
        // 建構時的策略留著:執行期換上的策略(插件經 ctx.provideStrategy)在插件卸載時退回它
        this._baseStrategy = this._strategy;
        // 逾時時的退路:內建規則(路由參數與建構時的策略一致;configure() 的調整也同步套用到這裡)。
        // 非同步策略超過 strategyTimeoutMs 沒回應時,這一則訊息改由內建規則當下決定
        this._fallbackStrategy = new DefaultRoutingStrategy({ ...routing });
        this._strategyTimeouts = 0;      // 策略逾時、退回內建規則的次數(累計;見 kernel.status().guards.strategyTimeouts)
        this._strategySource = null;
    }

    // 目前的分群策略(唯讀)
    get strategy() { return this._strategy; }

    // 策略逾時、退回內建規則的次數(累計)
    get strategyTimeouts() { return this._strategyTimeouts; }

    // 目前的策略是誰提供的:null = 建構時的策略(內建規則,或 createKernel 的 demuxerOptions.strategy);
    // 插件提供時是它的 id(狀態摘要與插件清冊用的識別字)
    get strategySource() { return this._strategySource; }

    // 執行期換掉分群策略(插件經 ctx.provideStrategy 提供時走這裡;tools/replay.mjs 的 --strategy 也是)。
    // 給物件就直接用 —— params 原樣使用:狀態機自己會讀 archiveTtlMs、humanOnlyKeywords、childVocabularyRebuild,
    // 缺了就等於該項關閉(與契約相同:archiveTtlMs 沒有 = 永不歸檔)。給函式視為工廠 —— 以「目前的完整路由參數」
    // (設定表的值,加上 configure() 調整過的)與工具箱呼叫,回傳策略物件:要沿用核心的設定,用這一種形式。
    // 形狀先查核(checkStrategy):不合格的不採用、拋出 TypeError —— 它會讓之後的每一則訊息都失敗。
    // 只影響之後的判定:進行中的判定用它啟動當下的策略,已載入的頻道不重建、已歸檔的 entry 不搬動。
    // source 是提供者的識別字;回傳被採用的策略物件
    useStrategy(strategy, source = null) {
        const made = typeof strategy === 'function' ? strategy({ ...this._strategy.params }, ROUTING_KIT) : strategy;
        const problem = checkStrategy(made);
        if (problem) throw new TypeError(`TopicDemuxer.useStrategy: ${problem}`);
        this._strategy = made;
        this._strategySource = source;
        return made;
    }

    // 退回建構時的策略(策略插件卸載時由載入器呼叫)
    resetStrategy() {
        this._strategy = this._baseStrategy;
        this._strategySource = null;
    }

    // 執行期調整參數:分群門檻(寫入策略的 params)與狀態機參數(寫入 cfg)。
    // 清單與範圍見 settings.js 的 demuxer 設定 —— 以同一張表驗證,不認得的鍵、超出範圍的值
    // 一律拋出 SettingsError(訊息只有鍵名與規則,不含值),全部合格才套用,不會套用一半。
    // 只影響之後的判定與落盤排程:已歸檔的 entry 不搬動
    configure(patch = {}) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw new TypeError('TopicDemuxer.configure: 需要一個物件');
        }
        const problems = [];
        const routing = [];
        const state = [];
        for (const [key, value] of Object.entries(patch)) {
            const spec = settingByOption(key);
            if (!spec || spec.via !== 'demuxer') { problems.push({ key, message: '不是可調整的參數' }); continue; }
            const problem = checkSetting(spec, value);
            if (problem) problems.push({ key, message: problem });
            else (key in ROUTING_DEFAULTS ? routing : state).push([key, value]);
        }
        const params = this._strategy.params;
        if (routing.length && (!params || typeof params !== 'object')) {
            problems.push({ key: routing[0][0], message: '目前的分群策略沒有 params,無法調整路由參數' });
        }
        if (problems.length) throw new SettingsError(problems);
        // 路由參數寫進目前的策略;建構時的策略與退路(內建規則)同步記一份 —— 插件卸載退回原策略、
        // 或策略逾時退回內建規則時,這段期間的調整不會不見
        const targets = [...new Set([params, this._baseStrategy.params, this._fallbackStrategy.params].filter(p => p && typeof p === 'object'))];
        for (const [key, value] of routing) for (const p of targets) p[key] = value;
        for (const [key, value] of state) this.cfg[key] = value;
        return this.settings();
    }

    // 目前的有效參數(以選項名為鍵):路由參數取自策略,其餘取自狀態機
    settings() {
        const out = {};
        for (const s of SETTINGS) {
            if (s.via !== 'demuxer') continue;
            out[s.option] = s.option in ROUTING_DEFAULTS ? this._strategy.params?.[s.option] : this.cfg[s.option];
        }
        return out;
    }

    // ── 頻道狀態(冷啟動:磁碟 v2 → v1 遷移 → 頻道歷史重建)──────
    // promise 記憶化:並發呼叫共用同一份載入,狀態物件同步註冊避免雙實例
    // currentMsg:觸發本次 classify 的訊息 —— mock/web 型 adapter 會「先記錄歷史再分類」,
    // 冷啟動重建需排除它,否則該訊息會被重播一次(雙重計數)
    // 呼叫端可逐次指定 historyProvider(測試與舊呼叫者);未指定時用實例級預設
    ensureChannel(channelId, opts = {}) {
        const historyProvider = opts.historyProvider ?? this.historyProvider ?? null;
        if (!this._channelPromises.has(channelId)) {
            const state = {
                channelId, topics: new Map(), msgIndex: new Map(),
                persistTimer: null, persistRetries: 0, persistChain: Promise.resolve(),
                pendingIds: new Set(),       // 已排隊、尚未分類的訊息 id(冷啟動重建據此排除)
                replaying: false,            // 歷史重建進行中:只還原結構,不派發
                authorLast: new Map(),        // authorId → { topicId, timestamp }:作者最近落點(tag 信號索引;時間戳守衛見 _appendToTopic)
                qa: null,                     // 開放問句綁定 { topicId, entry, at }:問答鏈的依據;entry 引用讓拆分遷移可重映射
                lastRoutedTopicId: null,      // 頻道最後落點:問答「無中斷」的判定依據
                lastActivityTopicId: null,    // 最後一則活動的落點:頻道還沒有任何話語時,活動的接續依據(見 _placeActivity)
                dirtySeq: 0                   // 變動序號:自上次寫成功以來有沒有變動(0 = 乾淨;見 _schedulePersist 與 flush)
            };
            this.channels.set(channelId, state);
            this._channelPromises.set(channelId, this._hydrateChannel(state, historyProvider, opts.currentMsg ?? null));
        }
        return this._channelPromises.get(channelId);
    }

    async _hydrateChannel(state, historyProvider, currentMsg = null) {
        try {
            const { topics, damage } = await this._store.load(state.channelId);
            if (damage) {
                // 容器檔有損壞或讀不到:讀到的內容照用,其餘由下面的頻道歷史重建補上。
                // 原檔由儲存層在下一次落盤前改名保留(FileTopicStore;damage.kept),內容一個位元組都不丟。
                // 算作有變動:即使這一輪沒有新訊息,關機時也要寫出完好的新檔、讓原檔被保留下來
                state.dirtySeq++;
                this._reportDamage(state, damage, topics.length, !!historyProvider);
            }
            if (topics.length > 0) {
                for (const t of topics) {
                    const topic = {
                        topicId: t.topicId, depth: t.depth ?? 0, parentId: t.parentId ?? '',
                        createdAt: t.createdAt ?? 0, lastActiveAt: t.lastActiveAt ?? 0,
                        archived: false,
                        participants: new Set(t.participants ?? []),
                        keywords: new Map(), termLastAt: new Map(), msgs: []
                    };
                    for (const m of t.msgs ?? []) {
                        const authorId = m.authorId ?? m.speaker ?? (m.role === 'assistant' ? this.botId : 'unknown');
                        topic.msgs.push({
                            id: m.id ?? null, authorId, content: m.content, timestamp: m.timestamp,
                            replyToId: m.replyToId ?? null, origin: m.origin ?? null,
                            authorEndpoint: m.authorEndpoint,
                            ...pickEntryExt(m)
                        });
                    }
                    this._rebuildKeywords(topic);
                    state.topics.set(t.topicId, topic);
                    this._bumpTopicSeq(t.topicId);
                    for (const m of topic.msgs) if (m.id) state.msgIndex.set(String(m.id), t.topicId);
                }
                // 跨話題衍生狀態(作者落點 / 問答鏈)從磁碟內容完全重推 —— 衍生狀態以
                // 記憶體為準,但話題容器本身就是完整的真相來源:按時間軸重放一次鏈維護
                // 邏輯即可重建,問答鏈跨越重啟依然成立(隔夜的回答照樣歸屬)
                this._rebuildDerivedState(state);
                this._backfillActivities(state);                 // 容器裡的資訊活動回補一次(4.8;見方法註解)
                return state;
            }
        } catch (error) {
            this.logger.error('話題容器載入失敗', error);
        }
        // 頻道歷史冷啟動重建:無本地容器時,拉取歷史依時間軸重新 demux。
        // 重建只還原結構 —— 歷史是既有對話的形狀,端點的工作從即時訊息開始
        if (historyProvider) {
            try {
                // 重播深度只是「向接入層要幾則」;給多少由接入層決定(0 = 不重建)
            const depth = this.cfg.replayDepth;
            const fetched = depth > 0 ? await historyProvider.fetchRecentMessages(state.channelId, depth) : [];
                // 契約:歷史為新→舊。先反轉成舊→新再做穩定排序,同時間戳的訊息維持發言順序
                const ordered = [...(Array.isArray(fetched) ? fetched : [])]
                    .reverse().sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
                // 排除「已排隊、尚未分類」的訊息(含觸發本次重建的當則):adapter 先記錄歷史
                // 再分類,同批抵達的訊息已在歷史裡,由序列鏈依到達順序各自路由 ——
                // 重播只處理更早的內容,reply 鏈因此能指向已落檔的訊息
                let currentSeen = false;       // 當則已由 id 比對排除
                const kept = [];
                for (const h of ordered) {
                    if (h?.id != null && state.pendingIds.has(String(h.id))) {
                        if (currentMsg?.id != null && String(h.id) === String(currentMsg.id)) currentSeen = true;
                        continue;
                    }
                    kept.push(h);
                }
                // 歷史來源未帶 id 時:僅排除時間軸尾端與當則同作者同內容者,保留更早的同文舊訊
                if (currentMsg && !currentSeen && kept.length > 0) {
                    const tail = kept[kept.length - 1];
                    if (tail.authorId === currentMsg.authorId && tail.content === currentMsg.content) kept.pop();
                }
                const excluded = new Set();    // 被收錄判準排除的內容(其機器人回覆一併略過)
                const replay = [];
                for (const h of kept) {
                    if (!h || h.authorId == null || typeof h.content !== 'string' || !h.content.trim()) continue;
                    // 收錄判準可為同步或非同步(閘門的 peek 可能是非同步的);回傳假值即排除
                    if (this.historyFilter && !(await this.historyFilter(h, state.channelId))) {
                        if (h.id != null) excluded.add(String(h.id));
                        continue;
                    }
                    if (h.authorId === this.botId) {
                        // 本機器人先前的回覆留作上下文,標記為非人類 entry(以該平台端點的 ID
                        // 代表;原始產生端點不明)。沒有 origin 就無從歸屬 → 略過;
                        // 回覆對象是被排除的內容(線上同樣不歸檔)時,回覆本身一併略過
                        if (!h.origin?.platform) continue;
                        if (h.replyToId != null && excluded.has(String(h.replyToId))) continue;
                        replay.push([h, `platform:${h.origin.platform}`]);
                    } else if (h.isBot === true) {
                        continue;               // 其他機器人的內容,比照線上路徑略過
                    } else {
                        replay.push([h, undefined]);
                    }
                }
                // 重播期間不派發:歷史裡的內容不送進端點
                state.replaying = true;
                try {
                    for (const [h, authorEndpoint] of replay) {
                        const routed = this._route(state, {
                            id: h.id ?? null,
                            authorId: h.authorId,
                            content: h.content,
                            timestamp: h.timestamp,
                            replyToId: h.replyToId ?? null,
                            origin: h.origin ?? null,
                            authorEndpoint,
                            ...pickEntryExt(h)
                        });
                        if (routed !== null && typeof routed.then === 'function') await routed;   // 非同步策略才等待
                    }
                } finally {
                    state.replaying = false;
                }
                this._schedulePersist(state.channelId);
                this.logger.info(`頻道 ${state.channelId} 冷啟動:歷史重建 ${replay.length} 則 → ${state.topics.size} 個話題`);
            } catch (error) {
                this.logger.error('頻道歷史重建失敗', error);
            }
        }
        return state;
    }

    // 容器檔有損壞(或讀不到)時的通報:哪裡讀不到、載入了多少、原檔的去處。
    // 說明只有型別、位址與計數 —— 日誌不帶訊息內容
    _reportDamage(state, damage, loaded, canRebuild) {
        const parts = [...(damage.issues ?? [])];
        parts.push(`載入到 ${damage.topicsLoaded ?? loaded} 個話題`
            + (damage.topicsSkipped ? `(略過 ${damage.topicsSkipped} 個)` : '')
            + (damage.entriesDropped ? `(放下 ${damage.entriesDropped} 則訊息)` : ''));
        if (loaded === 0) parts.push(canRebuild ? '改以頻道歷史重建' : '以空頻道啟動');
        // 總和檢查對不上:結構可能還讀得到,但讀到的位元組不能全信
        if (parts.some(text => text.startsWith('總和檢查不符'))) parts.push('載入到的內容可能有錯');
        if (damage.kept) parts.push('原檔會在下一次落盤前改名保留');
        this.logger.error(`頻道 ${state.channelId} 的容器檔有損壞或讀不到:${parts.join(';')}`);
    }

    // ── 分類與冪等路由:訊息 → { topicId, deduplicated, decision } ─────
    // 冪等保證:同頻道串鏈內若 id 已存在於 state.msgIndex,直接回傳原話題且不重複
    // 落檔與派發 —— 滿足外部來源與微服務「至少送達一次」的重試語義
    // 選填擴充欄位(meta 等)經由 rest 進入,白名單見 box/entryFields.js
    async route(channelId, { id = null, authorId = 'unknown', content, timestamp = Date.now(), replyToId = null, origin = null, ...ext } = {}, opts = {}) {
        // 頻道註冊保持在同步段:async 函式本體呼叫當下即執行,flushAll 迭代的
        // this.channels 因此「最晚在本則呼叫後」必定含此頻道 ——
        // /quit 與訊息同一個 tick 到達也不會漏(拆鏈到微任務就會破壞這個保證)
        const loading = this.ensureChannel(channelId, { historyProvider: opts.historyProvider, currentMsg: { id, authorId, content } });
        // 已排隊的訊息 id 於同步段登記:冷啟動重建據此排除「已記錄到歷史、還沒輪到分類」
        // 的訊息,交給下面的序列鏈依到達順序路由。登記必須在同步段 —— 重建歷經 awaits
        // 才會讀這份名單,此刻之後抵達的訊息同樣已登記在案
        const state = this.channels.get(channelId);
        const key = id != null ? String(id) : null;
        if (key !== null) state.pendingIds.add(key);
        // 同頻道的 route/classify 串成鏈:載入與路由都是 async 起點,關機事件與最後一則
        // 訊息會競爭;鏈讓 flushAll 能「等在途訊息落檔後再落盤」,亦保證重複 id 判定無競態
        const prev = this._chains.get(channelId) ?? Promise.resolve();
        const run = prev.catch(() => {}).then(async () => {
            await loading;
            if (key !== null && state.msgIndex.has(key)) {
                return {
                    topicId: state.msgIndex.get(key),
                    deduplicated: true,
                    decision: 'dedup'
                };
            }
            // 入向邊界:形狀或大小不合格的選填欄位在此放下,訊息本身照常歸檔
            const entry = { id, authorId, content, timestamp, replyToId, origin, ...sanitizeExt(ext, this.cfg.metaMaxBytes) };
            // 活動事件不走歸屬規則:依活動的落點規則歸檔(見 appendActivity),對路由靜默
            if (entry.kind === ACTIVITY_KIND) {
                const placed = this._placeActivity(state, entry);
                return { topicId: placed?.topicId ?? null, deduplicated: false, decision: 'activity' };
            }
            let routed = this._route(state, entry);
            if (routed !== null && typeof routed.then === 'function') routed = await routed;   // 非同步策略才等待
            if (this.onDecision) this.onDecision({
                channelId,
                msg: { id: id ?? null, authorId, content },
                terms: routed.terms,
                scores: routed.scores,
                decision: routed.decision,
                topicId: routed.topicId
            });
            return {
                topicId: routed.topicId,
                deduplicated: false,
                decision: routed.decision
            };
        }).finally(() => {
            if (key !== null) state.pendingIds.delete(key);
        });
        this.workCount++;
        this._chains.set(channelId, run);
        return run;
    }

    // 相容入口:直接回傳 topicId
    async classify(channelId, msg = {}, opts = {}) {
        const res = await this.route(channelId, msg, opts);
        return res.topicId;
    }

    // 路由:歸檔掃描 → 取詞 → 策略決定 → 套用決定。回傳 { topicId, decision, terms, scores } 供 onDecision 觀測
    // 同步策略(含預設實作)的決定即回即用 —— 決定與套用之間沒有讓出點;
    // 非同步策略回傳 Promise 時才等待:順序由頻道序列鏈保證(同頻道的訊息保持抵達順序),
    // flushAll 等得出在途的決定。
    // 非同步策略的期限:strategyTimeoutMs(0 = 不限時)。逾時 → 計數、記一行(只有頻道 id 與期限)、
    // 由內建規則當下決定這一則(退路的參數與目前設定一致);遲來的決定不套用、不落檔;
    // 策略自己的拒絕(不是逾時)照原樣傳出
    _route(state, msg) {
        const now = msg.timestamp ?? Date.now();
        this._archiveInactive(state, now);
        const terms = extractTerms(msg.content);
        // 判定快照在任何新話題誕生前取樣,確保 new / spawn-child 只呈現既有的候選話題;
        // 僅在註冊 onDecision 觀察者時計算,避免平常路徑徒增覆蓋率掃描
        const scores = this.onDecision ? this._scoresOf(state, terms, now) : [];
        const decided = this._strategy.decide(this._view(state), msg, terms);
        if (decided === null || typeof decided.then !== 'function') {
            return this._apply(state, msg, decided, terms, scores, now);
        }
        const limit = this.cfg.strategyTimeoutMs > 0 ? this.cfg.strategyTimeoutMs : Infinity;
        return raceDeadline(decided, limit, () => new Up70Error('ERR_UP70_STRATEGY_TIMEOUT', '分群策略逾時')).then(
            decision => this._apply(state, msg, decision, terms, scores, now),
            error => {
                if (error?.code !== 'ERR_UP70_STRATEGY_TIMEOUT') throw error;
                this._strategyTimeouts++;
                this.logger.warn(`分群策略逾時(頻道: ${state.channelId},${limit}ms):退回內建規則的決定`);
                return this._apply(state, msg, this._fallbackStrategy.decide(this._view(state), msg, terms), terms, scores, now);
            });
    }

    // 策略可見的頻道狀態(唯讀視圖):策略只讀不寫 —— 寫入一律經由決定交回本器執行
    _view(state) {
        return {
            topics: state.topics, msgIndex: state.msgIndex, authorLast: state.authorLast,
            qa: state.qa, lastRoutedTopicId: state.lastRoutedTopicId
        };
    }

    // 套用策略的決定:spawn-child / new 由本器建立話題,其餘決定指向既有話題。
    // 非同步策略等待期間狀態可能已變:決定指向的話題必須此刻仍在,否則改開新話題並
    // 如實以 new 回報 —— 頻道不因一次過期的決定而漏掉一則訊息。
    // 決定的形狀不對(缺少 topicId / parentId、種類不明)是策略的缺陷:明確拋錯
    // 新話題不先記種子詞:詞彙由隨後落檔的這則訊息帶進來(_appendToTopic)—— 詞的次數一律是
    // 「含有這個詞的訊息數」,與拆分、重新載入之後重建的結果相同
    _apply(state, msg, decision, terms, scores, now) {
        const kind = decision?.kind;
        if (!DECISION_KINDS.includes(kind)) {
            throw new Error(`[TopicDemuxer] 分群策略回傳了無法辨識的決定:${String(kind)}`);
        }
        let effective = kind;
        let topicId = null;
        if (kind === 'spawn-child') {
            if (typeof decision.parentId !== 'string') throw new Error('[TopicDemuxer] spawn-child 決定缺少 parentId');
            if (state.topics.has(decision.parentId)) {
                topicId = this._newTopic(state, { depth: decision.depth ?? 1, parentId: decision.parentId, timestamp: now }).topicId;
            } else effective = 'new';
        } else if (kind !== 'new') {
            if (typeof decision.topicId !== 'string') throw new Error(`[TopicDemuxer] ${kind} 決定缺少 topicId`);
            if (state.topics.has(decision.topicId)) topicId = decision.topicId;
            else effective = 'new';
        }
        if (topicId === null) {
            topicId = this._newTopic(state, { depth: 0, timestamp: now }).topicId;
        }
        return this._decide(state, msg, topicId, effective, terms, scores);
    }

    // 路由統一出口:落檔 → 喚醒歸檔話題(reply/tag/answer 是明確歸屬的強信號)→
    // 維護問答鏈:問句開啟新鏈;訊息落到鏈外 = 插話,鏈斷。scores 由 _route 於任何
    // 新話題誕生前取樣,如實反映判定當下的候選覆蓋率。qa 綁定存 entry 引用 ——
    // 拆分遷移動的就是同一批物件,引用比對即可讓鏈跟著問句走(_maybeSplit)。
    // 插話判定以「路由落點 vs 落檔前的鏈位置」為準:_appendToTopic 內部的拆分
    // 遷移會先把鏈重映射到子話題,若在落檔後才比對,同話題的訊息會被誤判成插話
    _decide(state, msg, topicId, decision, terms, scores = []) {
        const topic = state.topics.get(topicId);
        if (topic?.archived) topic.archived = false;
        const qaBefore = state.qa ? state.qa.topicId : null;
        const entry = this._appendToTopic(state, topicId, msg, terms);
        if (isQuestion(msg.content)) state.qa = { topicId, entry, at: msg.timestamp ?? Date.now() };
        else if (qaBefore && qaBefore !== topicId) state.qa = null;
        return { topicId, decision, terms, scores };
    }

    _scoresOf(state, terms, now = null) {
        return [...state.topics.values()]
            .filter(t => !t.archived)
            .map(t => ({
                topicId: t.topicId, coverage: this._strategy.coverage(terms, t, { now }),
                shared: sharedTerms(terms, t.keywords)       // 共用幾個詞(計數;量測「只靠一個詞成立」的歸併用)
            }));
    }

    // ── 活動事件的回補(4.8)────────────────────────────────
    // 冷啟動(磁碟載入)期間的活動一律不派發 —— 回補在載入完成之後進行:把容器裡的
    // 「資訊活動」(接入層觀察到、已經在平台上發生的 join、pin 之類;不帶作者端點標記)
    // 逐話題派發一次給訂閱活動的端點。
    // 端點產生的活動(帶 authorEndpoint)是「讓平台做一件事」的執行請求 —— 平台端點只執行這一種 ——
    // 照既有原則不回補(重複派發等於重新執行;匯入的活動只歸檔不派發也是同一條規則)。
    // 判準是作者端點標記、不是 origin:接入層轉進來的活動一律帶 origin(2026-12-17 修正 ——
    // 以 origin 為判準時,真實管線裡沒有任何活動會被回補)。不設上限(擁有者的決定);歷史重建的路徑沒有活動。
    // 只在磁碟載入後進行一次(state.backfilled);活動事件照常派給訂閱的端點、執行請求照常認領
    _backfillActivities(state) {
        if (state.backfilled) return;
        state.backfilled = true;
        if (!this.onAppend) return;
        for (const topic of state.topics.values()) {
            const activities = topic.msgs.filter(m => m.kind === ACTIVITY_KIND && m.authorEndpoint == null);
            if (activities.length > 0) this.onAppend(state.channelId, topic.topicId, activities.map(m => this.toEntry(m)));
        }
    }

    // 唯讀:某頻道裡「since 游標之後」的資訊活動,依 (timestamp, id) 排序 —— 給遠端 IMPX 的回補
    // (只含已載入頻道的資訊活動;端點產生的執行請求不回補,見 _backfillActivities 的註解)
    collectActivitiesSince(channelId, sinceTs = 0, sinceId = null) {
        const state = this.channels.get(channelId);
        if (!state) return [];
        const out = [];
        for (const topic of state.topics.values()) {
            for (const m of topic.msgs) {
                if (m.kind !== ACTIVITY_KIND || m.authorEndpoint != null) continue;
                const ts = m.timestamp ?? 0;
                if (ts < sinceTs || (ts === sinceTs && sinceId !== null && String(m.id ?? '') <= String(sinceId))) continue;
                out.push({ topicId: topic.topicId, entry: this.toEntry(m) });
            }
        }
        out.sort((a, b) => (a.entry.timestamp - b.entry.timestamp) || String(a.entry.id ?? '').localeCompare(String(b.entry.id ?? '')));
        return out;
    }

    // 磁碟還原後重建跨話題衍生狀態:按時間軸重放鏈維護邏輯(與 _decide 同一規則)。
    // 衍生狀態以記憶體為準,話題容器本身即完整真相來源 —— 重放一遍即可重建,
    // 問答鏈與作者落點跨越重啟依然成立。活動事件不在時間軸內(對歸屬靜默),
    // 只另外記下最後一則活動的落點
    _rebuildDerivedState(state) {
        state.authorLast = new Map();
        const timeline = [];
        let lastActivity = null;
        for (const t of state.topics.values()) {
            for (const m of t.msgs) {
                if (m.kind === ACTIVITY_KIND) {
                    if (!lastActivity || (m.timestamp ?? 0) >= lastActivity.ts) lastActivity = { topicId: t.topicId, ts: m.timestamp ?? 0 };
                    continue;
                }
                timeline.push({ topicId: t.topicId, m });
            }
        }
        timeline.sort((a, b) => (a.m.timestamp ?? 0) - (b.m.timestamp ?? 0));
        state.lastActivityTopicId = lastActivity?.topicId ?? null;
        let qa = null, last = null;
        for (const { topicId, m } of timeline) {
            const ts = m.timestamp ?? 0;
            const prev = state.authorLast.get(m.authorId);
            if (!prev || ts >= prev.timestamp) state.authorLast.set(m.authorId, { topicId, timestamp: ts });
            if (isQuestion(m.content)) qa = { topicId, entry: m, at: ts };
            else if (qa && topicId !== qa.topicId) qa = null;
            last = topicId;
        }
        state.qa = qa;
        state.lastRoutedTopicId = last;
    }

    // ── 歸檔/查詢 ──────────────────────────────────────────────
    // 把一則訊息歸檔進指定話題(端點的回覆、匯入的內容都走這裡)。
    // 本地 API 邊界:擴充欄位不合格即拋錯(validateMeta / validateActivity),錯誤回到呼叫端。
    // 帶 kind = 'activity' 的 entry 以活動事件歸檔(對歸屬靜默)
    // 冪等(與 route、活動事件、APND 一致):id 已存在於這個頻道 → 略過,不重複落檔、不派發,回傳 false。
    // 第一次的落點為準 —— id 是 entry 的身分,指定別的話題也一樣略過(要更動落點用 moveEntry);id 是 null 的寫入不檢查
    append(channelId, topicId, { id = null, authorId = 'unknown', content, timestamp = Date.now(), replyToId = null, origin = null, authorEndpoint, ...ext } = {}) {
        const state = this.channels.get(channelId);
        const topic = state?.topics.get(topicId);
        if (!state || !topic) return false;
        if (id != null && state.msgIndex.has(String(id))) {
            this._duplicateAppends++;
            this.logger.debug(`寫入略過(id 已存在) | 頻道: ${channelId} | 話題: ${topicId}`);
            return false;
        }
        const msg = { id, authorId, content, timestamp, replyToId, origin, authorEndpoint, ...pickEntryExt(ext) };
        if (msg.kind === ACTIVITY_KIND && msg.content == null) msg.content = activityContent(msg.activity, msg.target);
        this._appendToTopic(state, topicId, msg, extractTerms(msg.content));
        return true;
    }

    // ── 活動事件(ANCP §3 kind = 'activity')──────────────────────────
    // 成員加入、釘選、刪除……不是誰說的話,卻是話題的上下文:歸檔進話題、對歸屬靜默
    // (見 _appendToTopic),只派給訂閱活動的端點(EndpointsHub 依 activities 過濾)。
    // 落點依序:指定的 topicId → target 是訊息 id → target 是發過言的作者 →
    // 頻道最後落點 → 前一則活動的落點(僅在頻道還沒有任何話語時輪得到)→ 才開新話題
    // (指定的 topicId 不存在時同樣開新話題)。
    // 與 route 共用頻道序列鏈(同頻道的訊息與活動保持抵達順序);id 已存在 → deduplicated。
    // 回傳 { topicId, deduplicated }。入向邊界:不合格的選填欄位放下;
    // 插件 API 的嚴格檢查在 PluginContext.emitActivity
    appendActivity(channelId, { activity, target = null, topicId = null, id = null, authorId = 'unknown', content = null, timestamp = Date.now(), origin = null, authorEndpoint, ...ext } = {}) {
        if (typeof activity !== 'string' || !activity.trim()) throw new Error('appendActivity: activity 必須為非空字串');
        const loading = this.ensureChannel(channelId);
        const state = this.channels.get(channelId);
        const key = id != null ? String(id) : null;
        if (key !== null) state.pendingIds.add(key);
        const act = {
            id, authorId, content, timestamp, replyToId: null, origin, authorEndpoint,
            kind: ACTIVITY_KIND, activity, target: target ?? null, topicId: topicId ?? null,
            ...sanitizeExt(ext, this.cfg.metaMaxBytes)
        };
        const prev = this._chains.get(channelId) ?? Promise.resolve();
        const run = prev.catch(() => {}).then(async () => {
            await loading;
            if (key !== null && state.msgIndex.has(key)) {
                return { topicId: state.msgIndex.get(key), deduplicated: true };
            }
            const placed = this._placeActivity(state, act);
            return placed ? { topicId: placed.topicId, deduplicated: false } : false;
        }).finally(() => {
            if (key !== null) state.pendingIds.delete(key);
        });
        this.workCount++;
        this._chains.set(channelId, run);
        return run;
    }

    // 活動的落點規則(同步;在頻道序列鏈內執行)。回傳 { topicId } 或 null。
    // 頻道裡還沒有任何話語時(lastRoutedTopicId 為空),以「前一則活動的落點」接續 ——
    // 活動對路由靜默,不能藉由更新 lastRoutedTopicId 來記住自己落在哪裡;
    // 少了這條,安靜頻道裡每一則對象認不得的活動都會各開一個新話題
    _placeActivity(state, act) {
        const target = act.target == null ? null : String(act.target);
        let topicId = act.topicId == null ? null : String(act.topicId);
        if (topicId === null && target !== null && state.msgIndex.has(target)) {
            topicId = state.msgIndex.get(target);
        } else if (topicId === null && target !== null && state.authorLast.has(target)) {
            topicId = state.authorLast.get(target).topicId;
        } else if (topicId === null && state.lastRoutedTopicId) {
            topicId = state.lastRoutedTopicId;
        } else if (topicId === null && state.lastActivityTopicId) {
            topicId = state.lastActivityTopicId;
        }
        if (topicId === null || !state.topics.has(topicId)) {
            topicId = this._newTopic(state, { depth: 0, timestamp: act.timestamp ?? Date.now() }).topicId;
        }
        const entry = this._appendToTopic(state, topicId, {
            ...act, target, content: act.content ?? activityContent(act.activity, target)
        }, [], { wire: true });
        if (entry) state.lastActivityTopicId = topicId;
        return entry ? { topicId } : null;
    }

    // ── 手動歸屬修正 ────────────────────────────────────────────
    // 把一則訊息搬到同一頻道的另一個話題(人認為分群歸錯了)。這是最明確的歸屬信號:
    //   - 目標話題已歸檔就喚醒(與回覆鏈、點名相同);被搬的訊息排在目標話題的最後
    //   - 兩個話題的詞彙與指紋、頻道的衍生狀態(作者落點、問答鏈、最後落點)都由訊息重算 ——
    //     與重新載入之後的結果相同;之後回覆這則訊息的人,落到它現在所在的話題
    //   - 不通知端點(它不是新的訊息)、不觸發拆分(人才剛說了它屬於哪裡);活動事件不搬
    // 與 route 共用頻道序列鏈(回 Promise)。回傳 { channelId, entryId, from, to };訊息或目標話題不存在回 null。
    // 參數不合格、或要搬的是活動事件 → 一律以 TypeError 拒絕(訊息只有規則、不帶值)
    async moveEntry(channelId, entryId, targetTopicId) {
        if (typeof channelId !== 'string' || channelId.length === 0) throw new TypeError('moveEntry: channelId 必須是非空字串');
        if ((typeof entryId !== 'string' || entryId.length === 0) && typeof entryId !== 'number') {
            throw new TypeError('moveEntry: entryId 必須是非空字串或數字');
        }
        if (typeof targetTopicId !== 'string' || targetTopicId.length === 0) throw new TypeError('moveEntry: targetTopicId 必須是非空字串');
        const loading = this.ensureChannel(channelId);
        const state = this.channels.get(channelId);
        const key = String(entryId);
        const target = String(targetTopicId);
        const prev = this._chains.get(channelId) ?? Promise.resolve();
        const run = prev.catch(() => {}).then(async () => {
            await loading;
            await this._ensureEntries(state, state.topics.get(state.msgIndex.get(key) ?? '') ?? null);   // 來源話題可能被驅逐
            await this._ensureEntries(state, state.topics.get(target) ?? null);                           // 目標話題也是
            return this._moveEntry(state, key, target);
        });
        this.workCount++;
        this._chains.set(channelId, run);
        return run;
    }

    // 搬移的執行(同步;在頻道序列鏈內執行)
    _moveEntry(state, key, targetId) {
        const fromId = state.msgIndex.get(key);
        const from = fromId === undefined ? null : state.topics.get(fromId);
        const to = state.topics.get(targetId);
        if (!from || !to) return null;
        const index = from.msgs.findIndex(m => String(m.id) === key);
        const entry = from.msgs[index];
        if (!entry) return null;
        if (entry.kind === ACTIVITY_KIND) throw new TypeError('moveEntry: 活動事件不是誰說的話,不能搬移');
        const moved = { channelId: state.channelId, entryId: entry.id, from: fromId, to: targetId };
        if (from === to) return moved;
        from.dirty = true;
        to.dirty = true;
        from.msgs.splice(index, 1);
        to.msgs.push(entry);
        this._splitIndex.delete(from);                       // 兩個話題的訊息都變了:拆分索引下次重建
        this._splitIndex.delete(to);
        state.msgIndex.set(key, targetId);
        to.participants.add(entry.authorId);
        if (to.parentId) state.topics.get(to.parentId)?.participants.add(entry.authorId);   // 子活躍同步父軸參與者
        to.lastActiveAt = Math.max(to.lastActiveAt, entry.timestamp ?? 0);
        to.archived = false;
        this._rebuildKeywords(from);
        this._rebuildKeywords(to);
        this._rebuildDerivedState(state);
        this._schedulePersist(state.channelId);
        // 日誌只記頻道與話題的 id:搬的是哪一則、內容是什麼,不留在生產日誌(觀測端由 onMove 取得)
        this.logger.debug(`手動搬移 | 頻道: ${state.channelId} | 話題: ${fromId} → ${targetId}`);
        if (this.onMove) this.onMove(moved);
        return moved;
    }

    // 話題上下文窗口(排除 excludeId —— 剛 classify 進來的本則訊息)
    // 內容被記憶體上界驅逐的歸檔話題:讀回之前是空的(先 await loadArchivedEntries())
    getTopicContext(channelId, topicId, limit = this.cfg.contextLimit, excludeId = null) {
        const state = this.channels.get(channelId);
        const topic = state?.topics.get(topicId);
        if (!topic || topic.evicted) return [];
        return topic.msgs
            .filter(m => excludeId == null || m.id !== excludeId)
            .slice(-limit)
            .map(m => this.toEntry(m));
    }

    listTopics(channelId) {
        const state = this.channels.get(channelId);
        if (!state) return [];
        return [...state.topics.values()].map(t => this._topicSummary(t));
    }

    // 話題摘要(對外的形狀):listTopics、搜尋結果與匯出共用。
    // tags 是由高頻詞推導的標籤 —— 讀取時才算,只供顯示:容器檔裡沒有它,日誌也不記
    _topicSummary(topic) {
        return {
            topicId: topic.topicId, depth: topic.depth, parentId: topic.parentId,
            archived: !!topic.archived,
            msgCount: topic.evicted ? topic.evictedCount + (topic.pendingAfterEvict?.length ?? 0) : topic.msgs.length,
            participants: [...topic.participants], lastActiveAt: topic.lastActiveAt,
            tags: [...this._tagsOf(topic)]
        };
    }

    // 話題的標籤:直接數訊息(詞彙表是分群的索引,記法與「含有這個詞的訊息數」不一定是同一件事 —— 見 terms.js)。
    // 結果按話題快取:訊息只增不減(拆分會搬走),以第一則、最後一則與則數辨識 ——
    // 這個話題有新訊息或被搬走才重算,其餘的話題直接用快取
    _tagsOf(topic) {
        const { msgs } = topic;
        const head = msgs[0];
        const tail = msgs.at(-1);
        const hit = this._tagCache.get(topic);
        if (hit && hit.head === head && hit.tail === tail && hit.length === msgs.length) return hit.tags;
        const tags = topTerms(termCounts(msgs));
        this._tagCache.set(topic, { head, tail, length: msgs.length, tags });
        return tags;
    }

    // 頻道清單:已載入的(記憶體裡有狀態)∪ 儲存層看得到的(磁碟上有容器、還沒載入)。
    // 只列表、不載入 —— 載入會觸發冷啟動重建與落盤排程,那是有副作用的事。
    // 儲存層沒有提供 channels() 時只列已載入的;列目錄失敗時記一行,同樣只列已載入的
    async listChannels() {
        const ids = new Set(this.channels.keys());
        if (typeof this._store.channels === 'function') {
            try {
                for (const id of await this._store.channels()) ids.add(String(id));
            } catch (error) {
                this.logger.error('列頻道失敗', error);
            }
        }
        return [...ids].sort().map(channelId => ({ channelId, loaded: this.channels.has(channelId) }));
    }

    // 搜尋話題(只找已載入的頻道):符合條件的 entry 以話題為單位回傳 ——
    //   [{ channelId, …話題摘要, matched: 命中的則數, entries: 最近 limit 則命中的 entry }]
    // 最近活動的話題排前面。條件的規則見 topicQuery.js 的 makeMatcher;頻道與筆數在這裡驗證
    searchTopics(query = {}) {
        const match = makeMatcher(query);
        const { channelId = null, limit = SEARCH_LIMIT_DEFAULT } = query;
        if (channelId !== null && (typeof channelId !== 'string' || channelId.length === 0)) {
            throw new TypeError('searchTopics: channelId 必須是非空字串');
        }
        if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_LIMIT_MAX) {
            throw new TypeError(`searchTopics: limit 必須是 1~${SEARCH_LIMIT_MAX} 的整數`);
        }
        const hits = [];
        for (const [channel, state] of this.channels) {
            if (channelId !== null && channel !== channelId) continue;
            for (const topic of state.topics.values()) {
                if (topic.evicted) continue;                    // 內容被驅逐的歸檔話題:讀回之前不參與搜尋
                const matched = topic.msgs.filter(m => match(this.toEntry(m)));
                if (matched.length === 0) continue;
                hits.push({
                    channelId: channel, ...this._topicSummary(topic),
                    matched: matched.length,
                    entries: matched.slice(-limit).map(m => this.toEntry(m))
                });
            }
        }
        return hits.sort((a, b) => b.lastActiveAt - a.lastActiveAt
            || (a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0)
            || a.topicId.localeCompare(b.topicId, 'en', { numeric: true }));
    }

    // 話題子樹的完整內容:依序的全部 entry 與子話題(給匯出用)。純讀取,不產生新 entry;找不到回傳 null
    readTopic(channelId, topicId) {
        const state = this.channels.get(channelId);
        const topic = state?.topics.get(topicId);
        if (!topic) return null;
        const children = [...state.topics.values()]
            .filter(t => t.parentId === topicId)
            .map(t => this.readTopic(channelId, t.topicId));
        return {
            channelId,
            topic: { ...this._topicSummary(topic), createdAt: topic.createdAt },
            entries: topic.msgs.map(m => this.toEntry(m)),
            children
        };
    }

    // ── ANCP §6:序列化 / 反序列化 / 匯入(分片轉發的基礎)──────
    // 話題子樹 → 單一 TOPC box bytes(含所有子話題,套娃嵌套)
    // 不經過 onAppend:序列化是讀取操作,不產生新 entry
    serializeTopic(channelId, topicId) {
        const state = this.channels.get(channelId);
        const topic = state?.topics.get(topicId);
        if (!topic) return null;
        if (topic.evicted) {
            // 轉發是資料的出口:內容不在記憶體就明確拒絕,不悄悄送出半份
            throw new Error(`話題 ${topicId} 的內容已因記憶體上界被驅逐;先以 loadArchivedEntries() 讀回再序列化`);
        }
        const build = (t) => {
            const children = [BoxWriter.leaf(BOX_TYPE.TINF, ContextBoxFile.encodeTinf({
                topicId: t.topicId, depth: t.depth, parentId: t.parentId,
                createdAt: t.createdAt, lastActiveAt: t.lastActiveAt, participants: [...t.participants]
            }))];
            for (const m of t.msgs) children.push(ContextBoxFile.entryBox(m));
            for (const child of state.topics.values()) {
                if (child.parentId === t.topicId) children.push(build(child));
            }
            return BoxWriter.container(BOX_TYPE.TOPC, children);
        };
        return BoxWriter.encode(build(topic));
    }

    // TOPC box bytes → 話題子樹(純資料,不寫入任何狀態)
    // 回傳 { topic:{…}, entries:[entry], children:[子樹] } 或 null(格式無效)
    async deserializeTopic(bytes) {
        try {
            const reader = BoxReader.fromReader(BufferRandomReader.from(Buffer.from(bytes)), '<ancp>');
            const topLevel = await reader.scanLevel();
            const root = topLevel.find(b => b.boxType === BOX_TYPE.TOPC);
            if (!root) return null;
            return await this._readTopicTree(reader, root);
        } catch (error) {
            return null;
        }
    }

    // 遞迴讀取一個 TOPC 子樹
    async _readTopicTree(reader, box) {
        const kids = await reader.enter(box);
        let info = null; const entries = []; const children = [];
        for (const k of kids) {
            const con = await reader.read(k.contentOffset, k.boxSize - k.headerSize);
            if (k.boxType === BOX_TYPE.TINF) info = ContextBoxFile.decodeTinf(con);
            else if (k.boxType === BOX_TYPE.MSG) { const e = ContextBoxFile.decodeEntry(con); if (e) entries.push(e); }
            else if (k.boxType === BOX_TYPE.TOPC) children.push(await this._readTopicTree(reader, k));
        }
        if (!info) return null;
        return { topic: info, entries, children };
    }

    // 匯入:把 ANCP bytes 的話題子樹收納為本地話題(遞迴套娃)
    // 命名 imp:{source}-{原topicId};provenance 由 topicId 鏈累積
    // 語義是「upsert」:話題已存在 → 只補上尚未存在的 entry。
    //   轉發是快照式的,同一話題會被重複送來且內容持續增長;
    //   若做成「只取第一次」,下游會永遠停在最初的版本。
    // 去重鍵是「內容指紋」(authorId + timestamp + content),而非 entry id ——
    //   id 每經過一跳就多一層 imp: 前綴(m1 → imp:m1 → imp:imp:m1),以 id 去重會在
    //   多跳轉發時把同一則誤判為新內容而重複收納。內容指紋跨跳數穩定。
    // 匯入會觸發 onAppend(每則「新增」的一般訊息)→ 訂閱端點都會收到,可再轉發(遞迴)。
    // 活動事件例外:只歸檔、不派發(見 _appendToTopic)
    async importTopic(channelId, bytes, { source = 'remote', authorEndpoint } = {}) {
        const tree = await this.deserializeTopic(bytes);
        if (!tree) return null;
        const state = await this.ensureChannel(channelId);

        let added = 0;
        let droppedMeta = 0;          // wire 上 meta 不合格而被放下的 entry 數
        const place = (node, parentLocal) => {
            const localId = `imp:${source}-${node.topic.topicId}`;
            let topic = state.topics.get(localId);
            if (!topic) {
                topic = this._newTopic(state, {
                    topicId: localId,
                    depth: parentLocal ? parentLocal.depth + 1 : 0,
                    parentId: parentLocal?.topicId ?? '',
                    seedTerms: [], timestamp: node.topic.createdAt || Date.now()
                });
            }
            if (node.topic.lastActiveAt && node.topic.lastActiveAt > topic.lastActiveAt) topic.lastActiveAt = node.topic.lastActiveAt;
            for (const p of node.topic.participants ?? []) topic.participants.add(p);

            for (const e of node.entries) {
                const fingerprint = entryFingerprint(e);
                if (topic.fingerprints.has(fingerprint)) continue;          // 已存在 → 略過(upsert)
                const localEntryId = e.id != null ? ensurePrefix(e.id) : null;      // 只在尚未帶前綴時加,避免跨跳堆疊
                // wire 邊界:選填欄位不合格時放下該欄位、保留 entry(轉發來的資料不因一個欄位整批進不來)。
                // 活動事件不取詞:wire 上轉發來的活動,對歸屬同樣靜默。
                // imported:匯入的活動只歸檔、不派發(見 _appendToTopic)
                const put = this._appendToTopic(state, localId, {
                    id: localEntryId,
                    authorId: e.authorId, content: e.content, timestamp: e.timestamp,
                    replyToId: e.replyToId != null ? ensurePrefix(e.replyToId) : null,
                    origin: e.origin, authorEndpoint: authorEndpoint ?? e.authorEndpoint,
                    ...pickEntryExt(e)
                }, e.kind === ACTIVITY_KIND ? [] : extractTerms(e.content), { wire: true, imported: true });
                if (e.meta != null && put?.meta === undefined) droppedMeta++;
                topic.fingerprints.add(fingerprint);
                added++;
            }
            for (const child of node.children) place(child, topic);
            return topic;
        };
        const imported = place(tree, null);
        this._schedulePersist(channelId);
        return { topicId: imported.topicId, added, droppedMeta };
    }

    // 防抖持久化(v2 格式):背景 timer 的失敗由本模組吸收、記錄、通知並以指數退避重試,
    // 確保短暫 I/O 鎖定轉為自動復原而非未捕獲異常
    // 髒追蹤:會落盤的內容有變動,一定會走到這裡排程(落檔、拆分、活動、匯入、歷史重建都一樣)。
    // 每排程一次就把變動序號加一;寫成功之後才歸零(見 flush)。沒有變動的頻道不寫 ——
    // 關機時 flushAll 對每一個已載入的頻道各走一次,沒有新訊息的頻道因此不必重寫
    _schedulePersist(channelId, delay = this.cfg.persistDelayMs) {
        const state = this.channels.get(channelId);
        if (!state) return;
        this.workCount++;
        state.dirtySeq++;
        clearTimeout(state.persistTimer);
        state.persistTimer = setTimeout(() => {
            state.persistTimer = null;
            void this._runBackgroundFlush(channelId);
        }, delay);
    }

    async _runBackgroundFlush(channelId) {
        const state = this.channels.get(channelId);
        if (!state) return;
        try {
            await this.flush(channelId);
        } catch (error) {
            state.persistRetries = (state.persistRetries ?? 0) + 1;
            const attempt = state.persistRetries;
            const willRetry = attempt <= this.cfg.persistRetryMax;
            this.logger.error(
                `頻道 ${channelId} 落盤失敗(第 ${attempt} 次${willRetry ? ',將退避重試' : ',已達重試上限'}): ${error?.code ?? error?.message ?? error}`
            );
            this.onPersistError?.({ channelId, error, attempt, willRetry });
            if (!willRetry) this._persistStats.exhausted++;
            if (willRetry) {
                const backoff = this.cfg.persistRetryBaseMs * (2 ** (attempt - 1));
                this._schedulePersist(channelId, backoff);
            }
        }
    }

    // 單頻道落盤:同頻道寫入串成序列鏈,確保相鄰落盤依序完成、最新快照最終勝出。
    // 自上次寫成功以來沒有變動就不寫(仍然排進序列鏈、等在途的寫入結束,呼叫端得到的保證不變)。
    // 寫入失敗時序號不動:頻道維持髒的,下一次 flush 或退避重試會再寫
    async flush(channelId) {
        const state = this.channels.get(channelId);
        if (!state) return;
        const prev = state.persistChain ?? Promise.resolve();
        const run = prev.catch(() => {}).then(async () => {
            if (!state.dirtySeq) return;
            await this._ensureAllEntries(state);               // 被驅逐的歸檔話題先讀回:落盤的資料不缺
            const written = state.dirtySeq;                   // 這一次寫的是第幾版;寫的期間若又有變動,序號會再前進
            const topics = [...state.topics.values()].map(t => ({
                topicId: t.topicId, depth: t.depth, parentId: t.parentId,
                createdAt: t.createdAt, lastActiveAt: t.lastActiveAt,
                participants: [...t.participants],
                msgs: t.msgs                                   // ANCP entry 形狀,直接交給 encodeEntry
            }));
            try {
                await this._persistFn(state.channelId, topics, Date.now());
            } catch (error) {
                this._persistStats.failures++;
                this._persistStats.lastErrorCode = persistErrorCode(error);
                throw error;
            }
            this._persistStats.lastOkAt = Date.now();
            for (const t of state.topics.values()) t.dirty = false;   // 寫成功了:每個話題的內容都在磁碟上
            if (state.dirtySeq === written) state.dirtySeq = 0;
            state.persistRetries = 0;
        });
        state.persistChain = run;
        return run;
    }

    // 落盤的狀態與計數(唯讀;kernel.status() 的一部分):只有數量、時間與錯誤類別 —— 哪個頻道留在日誌裡,不進摘要。
    // dirty = 有變動還沒寫成功的頻道數;retrying = 失敗過、仍在退避重試(還沒用盡)的頻道數;
    // duplicateAppends = append 因 id 已存在而略過的次數(累計;正常的重送也會計入 —— 持續上升代表插件重複使用 id)
    persistStatus() {
        let dirty = 0;
        let retrying = 0;
        for (const state of this.channels.values()) {
            if (!state.dirtySeq) continue;
            dirty++;
            if (state.persistRetries > 0 && state.persistRetries <= this.cfg.persistRetryMax) retrying++;
        }
        return {
            channels: this.channels.size, dirty, retrying,
            failures: this._persistStats.failures, exhausted: this._persistStats.exhausted,
            lastOkAt: this._persistStats.lastOkAt, lastErrorCode: this._persistStats.lastErrorCode,
            duplicateAppends: this._duplicateAppends
        };
    }

    // 全頻道立即落盤:關機流程呼叫 —— 排空順序即依賴順序:
    // 1) 等該頻道在途的 classify 落檔(鏈尾)
    // 2) 清掉防抖 timer(要寫的內容由第 3 步親自寫,timer 不再需要)
    // 3) 落盤 —— 停止路徑與 300ms 防抖的時機脫鉤,「最後一則訊息」確定進容器。
    //    只寫有變動的頻道:kernel.stop() 前後呼叫兩次,第一次寫出這一輪的變動,
    //    第二次只剩排空期間端點寫回的回覆
    // 關機時把每個已載入頻道落盤一次(只寫有變動的頻道)。timeoutMs = 總期限(毫秒;Infinity = 不限時):
    // 逐頻道以剩餘期限為界 —— 卡住的頻道保持待寫、其餘照寫;全部走完才拋:有真正的落盤錯誤拋第一個,
    // 否則有逾時的頻道拋 ERR_UP70_PERSIST_TIMEOUT(只有頻道數,不含頻道名)
    async flushAll(timeoutMs = Infinity) {
        const bounded = Number.isFinite(timeoutMs);
        const until = Date.now() + Math.max(0, timeoutMs);
        const stuck = [];
        let firstError = null;
        for (const [channelId, state] of this.channels) {
            clearTimeout(state.persistTimer);
            state.persistTimer = null;
            const work = (async () => {
                await this._chains.get(channelId)?.catch(() => {});
                await this.flush(channelId);
            })();
            try {
                if (!bounded) {
                    await work;
                } else {
                    // 剩餘期限為 0 時仍給一個微任務的機會:不用寫的頻道(沒有變動)照常放行,真的要寫的才算逾時
                    await raceDeadline(work, Math.max(0, until - Date.now()), () => new Up70Error('ERR_UP70_PERSIST_TIMEOUT', '落盤逾時'));
                }
            } catch (error) {
                if (error?.code === 'ERR_UP70_PERSIST_TIMEOUT') stuck.push(channelId);
                else if (!firstError) firstError = error;
            }
        }
        if (firstError) throw firstError;
        if (stuck.length > 0) {
            throw new Up70Error('ERR_UP70_PERSIST_TIMEOUT', `落盤逾時:${stuck.length} 個頻道在期限內沒有寫入`,
                { channels: stuck.length, timeoutMs: bounded ? timeoutMs : 0 });
        }
    }

    // ── 內部機制 ───────────────────────────────────────────────

    // 把一則訊息落檔進話題,回傳落檔的 entry 物件(_decide 用它做問答鏈綁定)。
    // 擴充欄位的邊界:本地 API 嚴格(拋錯,錯誤回到呼叫端);wire 寬鬆(放下欄位、保留 entry)。
    // 入向(route)在進來時已寬鬆處理過。
    // 活動事件(kind = 'activity')對歸屬靜默:只留下 entry 本身 —— 關鍵字、作者落點、
    // 頻道最後落點、參與者、活躍時間、拆分一概不碰。一則「加入:散熱風扇」的活動
    // 不該讓下一則聊散熱風扇的訊息被歸到這裡;成員加入也不該打斷進行中的問答鏈
    _appendToTopic(state, topicId, msg, terms, { wire = false, imported = false } = {}) {
        const topic = state.topics.get(topicId);
        if (!topic) return null;
        let ext;
        if (wire) {
            ext = sanitizeExt(msg, this.cfg.metaMaxBytes);
        } else {
            validateMeta(msg.meta, this.cfg.metaMaxBytes);
            validateActivity(msg);
            ext = pickEntryExt(msg);
        }
        const entry = {
            id: msg.id ?? null,
            authorId: msg.authorId,
            content: String(msg.content ?? ''),
            timestamp: msg.timestamp ?? Date.now(),
            replyToId: msg.replyToId ?? null,
            origin: msg.origin ?? null,                       // ANCP §3:訊息來源(跨平台認領送達的依據)
            authorEndpoint: msg.authorEndpoint ?? undefined,  // ANCP §3:產生此則的端點(遞迴防護)
            ...ext,                                           // ANCP §3 選填擴充欄位(白名單見 box/entryFields.js)
            meta: ext.meta
        };
        const activity = entry.kind === ACTIVITY_KIND;
        if (topic.evicted) {
            // 內容被記憶體上界驅逐的話題來了新 entry:先排在 pending,讀回時與磁碟上的合而為一
            // (索引、指紋與詞彙照常維護 —— 它們不依賴舊的 entry 內容)
            (topic.pendingAfterEvict ??= []).push(entry);
            this._terms.set(entry, new Set(terms));
            topic.fingerprints.add(entryFingerprint(entry));
            if (msg.id) state.msgIndex.set(String(msg.id), topicId);
            return entry;
        }
        topic.dirty = true;                                     // 內容變了:驅逐的安全門(要重新落盤才可再釋放)
        topic.msgs.push(entry);
        this._terms.set(entry, new Set(terms));
        topic.fingerprints.add(entryFingerprint(entry));
        if (msg.id) state.msgIndex.set(String(msg.id), topicId);
        if (!activity) {
            // 作者最近落點(點名指向的依據):時間戳守衛 —— 匯入回填的舊 entry
            // 蓋不過作者較新的落點,拆分遷移時也用同一把尺重映射
            const prev = state.authorLast.get(entry.authorId);
            if (!prev || entry.timestamp >= prev.timestamp) {
                state.authorLast.set(entry.authorId, { topicId, timestamp: entry.timestamp });
            }
            state.lastRoutedTopicId = topicId;                 // 問答「無中斷」判定用:頻道最後落點
            topic.participants.add(msg.authorId);
            if (!this._vocabularySilent(entry)) {
                // 詞的次數一律是「含有這個詞的訊息數」,與拆分、重新載入之後重建的結果相同
                for (const t of terms) {
                    topic.keywords.set(t, (topic.keywords.get(t) ?? 0) + 1);
                    topic.termLastAt.set(t, entry.timestamp);
                }
            }
            topic.lastActiveAt = msg.timestamp ?? Date.now();
            if (topic.parentId) {
                state.topics.get(topic.parentId)?.participants.add(msg.authorId);   // 子活躍同步父軸參與者
            }
        }
        this._schedulePersist(state.channelId);

        // 先通知端點(訊息此刻確定屬於本話題),再嘗試拆分 ——
        // 拆分可能把訊息遷往子話題,端點必須拿到訊息真正落點的 topicId。
        // 歷史重播只還原結構,不派發(重播中的訊息是既有對話,端點的工作從即時訊息開始)。
        // 匯入的活動同樣不派發:活動是「讓平台做一件事」的請求,轉發而來的活動是別處
        // 已經發生過的紀錄 —— 再派發一次等於在本機重新執行(匯入的 purge 會讓本地平台
        // 再刪一輪)。一般訊息的匯入照舊派發:A→B→C 的中繼轉發靠它
        if (this.onAppend && !state.replaying && !(imported && activity)) this.onAppend(state.channelId, topicId, [this.toEntry(entry)]);

        if (!activity) this._maybeSplit(state, topic);
        this._enforceMemoryBound(state);                       // 落檔之後再查一次上界:最後一則之後也生效
        return entry;                                      // 拆分遷移後仍指向同一物件(現居子話題)
    }

    // 內部訊息 → ANCP §3 entry(對外的形狀)
    // id 必須輸出:端點據此建立 replyToId(reply 鏈是話題歸屬的最強信號)
    toEntry(m) {
        const e = {
            id: m.id ?? null,
            authorId: m.authorId, content: m.content, timestamp: m.timestamp,
            origin: m.origin ?? null, replyToId: m.replyToId ?? null
        };
        if (m.authorEndpoint !== undefined) e.authorEndpoint = m.authorEndpoint;
        Object.assign(e, pickEntryExt(m));      // ANCP §3 選填擴充欄位:有值才帶出,一般訊息的形狀不變
        return e;
    }

    // 推進實例序號至既有 t<N> 最大值,確保跨重啟新話題永遠取得嚴格遞增的 ID
    _bumpTopicSeq(topicId) {
        const m = /^t(\d+)$/.exec(String(topicId ?? ''));
        if (!m) return;
        const n = Number(m[1]);
        if (Number.isSafeInteger(n) && n > this._topicSeq) this._topicSeq = n;
    }

    _newTopic(state, { topicId = null, depth = 0, parentId = '', seedTerms = [], timestamp = Date.now() } = {}) {
        if (topicId === null) {
            this._topicSeq++;
            topicId = `t${this._topicSeq}`;
        } else {
            this._bumpTopicSeq(topicId);
        }
        // 防覆寫不變量:既有話題容器只能追加或遷移,新建路徑一律拒絕同名覆蓋
        if (state.topics.has(topicId)) {
            throw new Error(`[TopicDemuxer] 話題 ID 衝突(${state.channelId}/${topicId})：拒絕覆蓋既有話題`);
        }
        const topic = {
            topicId, depth, parentId,
            createdAt: timestamp, lastActiveAt: timestamp, archived: false,
            participants: new Set(), keywords: new Map(), msgs: [],
            termLastAt: new Map(),        // 詞 → 最近一次出現在話題裡的時間(時間衰減的依據;由訊息重建,不入持久化)
            fingerprints: new Set()       // 已收納 entry 的內容指紋(匯入 upsert 的去重鍵)
        };
        for (const t of seedTerms) {
            topic.keywords.set(t, (topic.keywords.get(t) ?? 0) + 1);
            topic.termLastAt.set(t, timestamp);
        }
        state.topics.set(topicId, topic);
        return topic;
    }

    // 這則 entry 對路由詞彙靜默嗎:活動事件一律靜默;humanOnlyKeywords 開著時(預設),
    // 帶作者端點標記的 entry(端點寫進話題的回覆)也靜默 —— 回覆範本裡的詞不該變成話題的關鍵字
    _vocabularySilent(entry) {
        return entry.kind === ACTIVITY_KIND
            || (entry.authorEndpoint != null && !!this._strategy.params?.humanOnlyKeywords);
    }

    // entry 的詞:落檔時取過一次就留著;從磁碟還原的 entry 第一次用到時才取
    _termsOf(entry) {
        let terms = this._terms.get(entry);
        if (!terms) { terms = new Set(extractTerms(entry.content)); this._terms.set(entry, terms); }
        return terms;
    }

    // 由訊息重建衍生狀態(關鍵字 + 每個詞最近出現的時間 + 指紋)—— 磁碟還原、拆分遷移、手動搬移後呼叫。
    // 活動事件留指紋(匯入去重用)但不貢獻詞彙
    _rebuildKeywords(topic) {
        topic.keywords = new Map();
        topic.termLastAt = new Map();
        topic.fingerprints = new Set();
        for (const m of topic.msgs) {
            topic.fingerprints.add(entryFingerprint(m));
            if (this._vocabularySilent(m)) continue;
            for (const t of this._termsOf(m)) {
                topic.keywords.set(t, (topic.keywords.get(t) ?? 0) + 1);
                topic.termLastAt.set(t, m.timestamp ?? 0);
            }
        }
    }

    // 拆分檢查的增量索引(每個話題一份,只在記憶體裡):策略每一則落檔都要看「尾窗裡的新詞,窗前有沒有出現過」。
    // 以前是每次都把整個話題的訊息重新取詞一遍 —— 話題越大,每一則越慢(平方成長)。
    // 索引記:對拆分不靜默的訊息(依序)、每個詞第一次出現的位置(第一次出現在尾窗之前 = 窗前出現過)。
    // 落檔時只追加一則;話題的訊息被別的方式改動過(拆分遷移、手動搬移,或靜默的規則變了)就整份重建 ——
    // 取詞的結果有快取,重建不重新取詞
    _splitIndexOf(state, topic, appended) {
        const humanOnly = !!this._strategy.params?.humanOnlyKeywords;
        let index = this._splitIndex.get(topic);
        const fresh = !!index && index.humanOnly === humanOnly
            && index.msgsLength + 1 === topic.msgs.length && topic.msgs[topic.msgs.length - 1] === appended;
        if (fresh) {
            if (!this._vocabularySilent(appended)) this._splitIndexAdd(index, appended);
        } else {
            index = { spoken: [], first: new Map(), termsOf: entry => this._termsOf(entry), humanOnly, msgsLength: 0 };
            for (const m of topic.msgs) if (!this._vocabularySilent(m)) this._splitIndexAdd(index, m);
            this._splitIndex.set(topic, index);
        }
        index.msgsLength = topic.msgs.length;
        return index;
    }

    _splitIndexAdd(index, entry) {
        const at = index.spoken.push(entry) - 1;
        for (const term of this._termsOf(entry)) if (!index.first.has(term)) index.first.set(term, at);
    }

    // 歸檔掃描:閒置超過策略訂定 TTL 的話題標為歸檔(不再參與計分;強信號歸屬可喚醒)
    _archiveInactive(state, now) {
        const ttl = this._strategy.params?.archiveTtlMs;
        if (ttl === undefined) return;                          // 策略沒有給 TTL = 永不歸檔
        for (const topic of state.topics.values()) {
            if (!topic.archived && now - topic.lastActiveAt > ttl) topic.archived = true;
        }
        this._enforceMemoryBound(state);
    }

    // ── 記憶體上界(4.5 後半):已歸檔話題的 entry 內容從記憶體釋放 ──
    // 記憶體佔用超過 maxMemoryEntries 時,最久沒動的歸檔話題先釋放(內容在磁碟上,索引與則數保留)。
    // 釋放的話題:不參與計分(歸檔)、不參與拆分;逐則查詢(getTopicContext / searchTopics / serializeTopic)
    // 在讀回之前看到的是空 —— 喚醒(回覆它的內容)、落盤或 loadArchivedEntries() 會把它讀回來。
    // 0 = 不啟用(預設);儲存層必須支援 readTopicEntries(第一方兩種都支援)
    _enforceMemoryBound(state) {
        const bound = this.cfg.maxMemoryEntries;
        if (!(bound > 0)) return;
        let total = 0;
        for (const topic of state.topics.values()) total += topic.msgs.length;
        if (total <= bound) return;
        // 只釋放「已成功落盤、而且之後沒有再變動」的話題(topic.dirty 為假)——
        // 內容還只在記憶體裡的話題一釋放就會丟資料
        const candidates = [...state.topics.values()]
            .filter(t => t.archived && t.msgs.length > 0 && !t.dirty)
            .sort((a, b) => a.lastActiveAt - b.lastActiveAt);   // 最久沒動的先釋放
        for (const topic of candidates) {
            if (total <= bound) break;
            total -= topic.msgs.length;
            this._evictArchivedTopic(topic);
        }
    }

    _evictArchivedTopic(topic) {
        topic.evictedCount = topic.msgs.length;
        topic.msgs = [];
        topic.evicted = true;
    }

    // 被驅逐的歸檔話題讀回 entry(內容由儲存層從磁碟帶回;次序即落盤順序)。
    // 驅逐期間排到 pending 的新 entry 排在後面 —— 磁碟上的在前,新的在後
    async _ensureEntries(state, topic) {
        if (!topic?.evicted) return;
        const map = await this._store.readTopicEntries(state.channelId, [topic.topicId]);
        topic.msgs = [...(map.get(topic.topicId) ?? []), ...(topic.pendingAfterEvict ?? [])];
        topic.evicted = false;
        topic.pendingAfterEvict = null;
        this._schedulePersist(state.channelId);                 // 讀回的內容要及時回到記憶體(寫入以記憶體為準)
    }

    // 公開:把歸檔話題的 entry 從磁碟讀回(topicId 省略 = 全部被驅逐的)。回傳讀回了幾個話題
    async loadArchivedEntries(channelId, topicId = null) {
        const state = this.channels.get(channelId);
        if (!state) return 0;
        const targets = [...state.topics.values()].filter(t => t.evicted && (topicId === null || t.topicId === topicId));
        for (const topic of targets) await this._ensureEntries(state, topic);
        return targets.length;
    }

    // 落盤之前:全部被驅逐的話題先讀回(寫入以記憶體為準,缺了就會把磁碟上的內容覆蓋掉)
    async _ensureAllEntries(state) {
        for (const topic of state.topics.values()) {
            if (topic.evicted) await this._ensureEntries(state, topic);
        }
    }

    // 階層拆分:規劃交給策略(planSplit:哪些訊息因新詞群而自成一個子話題),本器負責執行 ——
    // 建子話題、遷移訊息、讓衍生狀態跟著遷移走
    _maybeSplit(state, topic) {
        const plans = this._strategy.planSplit(this._view(state), topic, this._splitIndexOf(state, topic, topic.msgs[topic.msgs.length - 1]));
        if (!plans?.length) return;
        const moved = new Set();                             // 遷移的訊息物件
        for (const plan of plans) {
            const child = this._newTopic(state, {
                depth: topic.depth + 1, parentId: topic.topicId,
                seedTerms: plan.novel, timestamp: plan.at
            });
            for (const { entry: m, tail } of plan.moved) {
                moved.add(m);
                child.dirty = true;
                topic.dirty = true;
                child.msgs.push(m);
                child.fingerprints.add(entryFingerprint(m));
                if (m.id) state.msgIndex.set(String(m.id), child.topicId);
                // 衍生狀態跟著遷移走:msgIndex 之外,問答鏈、頻道最後落點、
                // 作者最近落點都以「訊息實際所在的話題」為準
                if (state.qa?.entry === m) state.qa.topicId = child.topicId;          // 問句被遷移 → 鏈跟著走
                if (tail) state.lastRoutedTopicId = child.topicId;                    // 觸發拆分的訊息被遷移
                const prev = state.authorLast.get(m.authorId);
                if (prev && m.timestamp >= prev.timestamp) {
                    state.authorLast.set(m.authorId, { topicId: child.topicId, timestamp: m.timestamp });
                }
                child.participants.add(m.authorId);
                child.lastActiveAt = Math.max(child.lastActiveAt, m.timestamp);
            }
            if (this.onSplit) this.onSplit({
                parent: topic.topicId, child: child.topicId,
                novel: plan.novel, movedMsgIds: child.msgs.map(m => m.id).filter(Boolean)
            });
            // 日誌只記新詞的詞數:詞彙是訊息文字的片段,生產日誌不留副本(完整的詞群在 onSplit 事件裡)
            this.logger.info(`話題拆分:${topic.topicId} → 子話題 ${child.topicId}(新詞:${plan.novel.length} 個)`);
            // childVocabularyRebuild 開著時(預設):子話題的詞彙改由遷入的訊息整個重建(關掉:只有新詞,各計 1)
            if (this._strategy.params?.childVocabularyRebuild) this._rebuildKeywords(child);
        }
        this._splitIndex.delete(topic);                       // 父話題的訊息被遷走:拆分索引下次重建
        topic.msgs = topic.msgs.filter(m => !moved.has(m));   // 遷移的訊息從父話題移除(避免雙重計數)
        this._rebuildKeywords(topic);
        this._schedulePersist(state.channelId);
    }
}

// 錯誤的類別(狀態摘要用):只取形狀像識別字的短字串 —— 作業系統的錯誤碼(ENOSPC、EACCES …),其次錯誤的類型名稱;
// 其餘一律記 Error。訊息本身(可能帶路徑)只在日誌裡
function persistErrorCode(error) {
    const code = typeof error?.code === 'string' ? error.code : '';
    if (/^[A-Z][A-Za-z0-9_]{1,31}$/.test(code)) return code;
    const name = typeof error?.name === 'string' ? error.name : '';
    if (/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name)) return name;
    return 'Error';
}

export default TopicDemuxer;
