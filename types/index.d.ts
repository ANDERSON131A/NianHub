// types/index.d.ts — 一念之間(up70)公開介面的型別宣告
//
// 這一份是手寫的:核心以 JSDoc 撰寫、不依賴 TypeScript,宣告檔不從原始碼產生。
// 它只涵蓋公開介面 —— 別的專案以套件名稱匯入(import 'up70')拿得到的成員、插件經 ctx 用得到的形狀;
// 內部模組不在這裡。兩道把關:
//   名稱 —— tools/gen-docs.mjs --check 與程式雙向核對(Kernel、PluginContext、KernelOptions、DemuxerOptions
//           的成員,以及入口的每一個匯出):少一個或多一個都算不同步
//   型別 —— tools/types-check.mjs 以一份型別消費者範例實際編譯(需要一份 typescript.js)
// 改了公開介面:先改程式,再改這裡,並依 docs/versioning.md 判定是相容新增或破壞變更。
// 這一份不依賴任何型別套件:只用得到語言內建的型別,TypeScript 專案一匯入就能用

// ── 共用的資料形狀 ──────────────────────────────────────────────────

export interface AgentTask {
    id: string;
    trigger?: unknown;
    scope?: { topicId?: string; channelId?: string; [key: string]: unknown };
    signal: AbortSignal;
}
export interface AgentTool {
    name: string;
    description?: string;
    risk: 'read' | 'write';
    schema?: Record<string, { type: 'string' | 'integer'; maxLength?: number; min?: number; max?: number }>;
    run(args: Record<string, unknown>, task: AgentTask): unknown;
}
export interface AgentAdapter {
    complete(request: { messages: Array<{ role: string; content: string }>; tools: Array<Omit<AgentTool, 'run'>> },
        options: {signal: AbortSignal; timeoutMs: number}): Promise<{text?: string; calls?: Array<{name: string; args: Record<string, unknown>}>; usage?: {total_tokens?: number} | null}>;
}
export interface AgentOutcome {
    reason: string; steps: number; calls: number; tools: string[]; usage: {total_tokens: number}; durationMs: number;
}
export interface AgentRuntimeOptions {
    name?: string;
    adapter: AgentAdapter;
    tools?: AgentTool[];
    authorize?(trigger: unknown, task: AgentTask): boolean | Promise<boolean>;
    canWrite?(task: AgentTask, tool: AgentTool): boolean | Promise<boolean>;
    memory?: { recall(query: string, task: AgentTask): unknown; record(entry: {text: string}, task: AgentTask): unknown };
    limits?: Partial<Record<'maxSteps' | 'maxCallsPerHour' | 'maxTasksPerTopic' | 'maxWritesPerTask' | 'maxTokensPerHour' | 'deadlineMs', number>>;
    onOutcome?(task: AgentTask, outcome: AgentOutcome): unknown;
}
export function createAgentRuntime(ctx: {config?: {AGENT_OWNER_IDS?: string}; provideStatus?(fn: () => Record<string, number>): void; onTeardown?(fn: () => void): void}, options: AgentRuntimeOptions): {
    run(input: Omit<AgentTask, 'signal'> & {prompt: string; signal?: AbortSignal; context?: Array<{role: string; content: string}>}): Promise<AgentOutcome & {text: string}>;
    status(): Record<string, number>;
    stop(): void;
};
export function scriptAdapter(name: string): AgentAdapter;
export function mentionPattern(name: string): RegExp;
export function parseTrigger<T>(entry: T, name: string): {entry: T; text: string} | null;
export function repliesToAgent(entry: unknown, context: unknown[], endpointId: string): boolean;
export function controlVerb(content: string, name: string): 'status' | 'stop' | false;
export function validateArgs(schema: NonNullable<AgentTool['schema']>, args: unknown): {ok: true; value: Record<string, unknown>} | {ok: false; reason: string};
export function splitText(text: string, max?: number): string[];

/** 來源:一則 entry 或訊息來自哪個平台的哪個頻道。平台端點據此認領送達 */
export interface MessageOrigin {
    platform: string;
    channelId: string;
}

/** 訊息的作者(StandardMessage.author) */
export interface MessageAuthor {
    id: string;
    tag: string;
    isBot: boolean;
    permissions: string[];
    roles: string[];
}

/** 訊息所屬的頻道(StandardMessage.channel) */
export interface MessageChannel {
    id: string;
    name: string;
}

/** StandardMessage 的建構參數:id、replyToId、meta、活動欄位與 raw 都是選填 */
export interface StandardMessageInit {
    id?: string | number | null;
    platform: string;
    author: { id: string | number; tag?: string; isBot?: boolean; permissions?: string[]; roles?: string[] };
    channel: { id: string | number; name?: string };
    content?: string | null;
    timestamp?: number;
    raw?: unknown;
    replyToId?: string | number | null;
    meta?: Record<string, unknown> | null;
    kind?: string | null;
    activity?: string | null;
    target?: string | null;
}

/** 核心唯一認得的訊息形狀:任何接入層都把自己的訊息轉成它,再送進管線 */
export declare class StandardMessage {
    constructor(init: StandardMessageInit);
    /** 平台訊息 id;活動事件等沒有訊息 id 時為 null */
    id: string | null;
    platform: string;
    /** 被回覆那一則的 id(話題歸屬最強的信號);沒有回覆時為 undefined */
    replyToId?: string;
    meta: Record<string, unknown> | null;
    kind: string | null;
    activity: string | null;
    target: string | null;
    author: MessageAuthor;
    channel: MessageChannel;
    content: string;
    timestamp: number;
    /** 原始的平台物件;核心不觸碰 */
    raw: unknown;
    hasPermission(permission: string): boolean;
}

/** 話題裡的一則內容(ANCP §3 的 entry)。人類訊息沒有 authorEndpoint;端點寫進話題的 entry 一律帶著它 */
export interface Entry {
    id?: string | number | null;
    authorId?: string;
    content?: string | null;
    timestamp?: number;
    replyToId?: string | null;
    origin?: MessageOrigin | null;
    authorEndpoint?: string | null;
    kind?: 'activity' | null;
    activity?: string | null;
    target?: string | null;
    meta?: Record<string, unknown> | null;
    /** 受眾:完整端點 id 的陣列。帶了它,這一則只派給名單上的端點 */
    audience?: string[];
}

/** 寫入話題時接受的 entry 形狀(Entry 加上選填的受眾) */
export type AppendEntry = Entry;

/** 冷啟動重播時,接入層提供的歷史則 */
export interface HistoryEntry {
    id?: string | number | null;
    authorId: string;
    content: string;
    timestamp: number;
    replyToId?: string | null;
    origin?: MessageOrigin | null;
    isBot?: boolean;
}

/** 冷啟動時向接入層索取頻道歷史的來源 */
export interface HistoryProvider {
    /** 最新在前的歷史則;limit 是索取的則數,給多少由接入層決定 */
    fetchRecentMessages(channelId: string, limit: number): Promise<HistoryEntry[]> | HistoryEntry[];
}

/** 活動事件:不是誰說的話,卻是話題的上下文(成員加入、釘選、刪除……) */
export interface ActivityEvent {
    activity: string;
    target?: string | null;
    topicId?: string | null;
    id?: string | null;
    authorId?: string;
    content?: string | null;
    timestamp?: number;
    origin?: MessageOrigin | null;
    meta?: Record<string, unknown> | null;
}

/** 話題摘要:listTopics、搜尋結果與匯出共用的形狀 */
export interface TopicSummary {
    topicId: string;
    depth: number;
    parentId: string | null;
    archived: boolean;
    msgCount: number;
    participants: string[];
    lastActiveAt: number;
    /** 由高頻詞推導的標籤,只供顯示、不入持久化 */
    tags: string[];
}

/** 搜尋的命中:話題摘要加上頻道與命中的 entry */
export interface TopicHit extends TopicSummary {
    channelId: string;
    matched: number;
    entries: Entry[];
}

/** 頻道清單的一列 */
export interface ChannelInfo {
    channelId: string;
    loaded: boolean;
}

/** 游標之後的資訊活動 */
export interface ActivityRecord {
    topicId: string;
    entry: Entry;
}

/** 搜尋條件:條件同時成立才算 */
export interface SearchQuery {
    keyword?: string | string[];
    author?: string | string[];
    since?: number | Date;
    channelId?: string;
    limit?: number;
}

/** ctx.ingest 的訊息:純資料,帶 content 即可 */
export interface IngestMessage {
    id?: string | number | null;
    authorId?: string;
    authorTag?: string;
    roles?: string[];
    content: string;
    timestamp?: number;
    replyToId?: string | number | null;
    origin?: MessageOrigin | null;
    kind?: 'activity' | null;
    activity?: string | null;
    target?: string | null;
    meta?: Record<string, unknown> | null;
    audience?: string[];
}

/** 分群的結果 */
export interface RouteResult {
    topicId: string | null;
    deduplicated: boolean;
    decision: string;
}

/** 手動歸屬修正的結果 */
export interface MoveResult {
    channelId: string;
    entryId: string | number;
    from: string;
    to: string;
}

/** 匯入的選項:source 是來源的識別字;as 是執行匯入的端點(短名或完整 id) */
export interface ImportOptions {
    source?: string;
    as?: string;
}

/** 匯入的結果 */
export interface ImportResult {
    topicId: string | null;
    added: number;
    droppedMeta: number;
}

/** 話題子樹(反序列化與匯出用的形狀) */
export interface TopicTree {
    topic: TopicSummary & { createdAt?: number };
    entries: Entry[];
    children: TopicTree[];
}

// ── 日誌 ───────────────────────────────────────────────────────────

export type LogLevel = 'debug' | 'info' | 'log' | 'warn' | 'error' | 'silent';

/** 日誌器:等級、輸出串流與前綴;child() 分出共用設定的子日誌器 */
export interface Logger {
    readonly level: LogLevel;
    setLevel(next: LogLevel): void;
    debug(msg: unknown, meta?: unknown): boolean;
    info(msg: unknown, meta?: unknown): boolean;
    warn(msg: unknown, meta?: unknown): boolean;
    error(msg: unknown, meta?: unknown): boolean;
    log(msg: unknown, level?: LogLevel): boolean;
    child(tag: string): Logger;
}

/** createLogger 的選項 */
export interface LoggerOptions {
    level?: LogLevel;
    stream?: { write(line: string): boolean };
    prefix?: string;
    onWrite?: (level: LogLevel, line: string) => void;
}

export declare function createLogger(options?: LoggerOptions): Logger;

export declare const LOG_LEVELS: Readonly<Record<LogLevel, number>>;

// ── 錯誤 ───────────────────────────────────────────────────────────

/** 設定錯誤:訊息只有名稱與規則,不含值 */
export declare class SettingsError extends Error {
    constructor(problems: ReadonlyArray<{ key: string; message: string }>);
    readonly name: 'SettingsError';
    readonly code: 'ERR_UP70_SETTINGS';
    readonly problems: ReadonlyArray<{ key: string; message: string }>;
}

/** 核心的錯誤:機器可讀的 code(ERR_UP70_STOP_TIMEOUT / ERR_UP70_PERSIST_TIMEOUT / ERR_UP70_STATE),
 * 訊息只有名稱與計數;details 是唯讀的補充(步驟名、計數、期限),不放內容 */
export declare class Up70Error extends Error {
    constructor(code: string, message: string, details?: Record<string, unknown>);
    readonly name: 'Up70Error';
    readonly code: string;
    readonly details?: Readonly<Record<string, unknown>>;
}

// ── 儲存層 ─────────────────────────────────────────────────────────

/** 落盤的話題(儲存層讀寫的單位) */
export interface StoredTopic {
    topicId: string;
    depth: number;
    parentId: string | null;
    createdAt: number;
    lastActiveAt: number;
    participants: string[];
    msgs: Entry[];
}

/** 載入時發現的損壞:讀得到的內容照常回傳,讀不到的記在這裡 */
export interface DamageReport {
    kind: 'damaged' | 'unreadable';
    issues: string[];
    topicsLoaded: number;
    topicsSkipped: number;
    entriesDropped: number;
    kept?: boolean;
}

/** 載入的結果 */
export interface StoreLoadResult {
    meta?: { channelId?: string; lastUpdated?: number } | null;
    topics: StoredTopic[];
    /** ok = 總和檢查相符;unverified = 還沒有總和檢查的舊檔;mismatch = 對不上 */
    integrity?: 'ok' | 'unverified' | 'mismatch';
    damage?: DamageReport;
    fromV1?: boolean;
}

/** 話題容器的儲存契約:createKernel({ store }) 可以換成任何實作它的物件 */
export interface TopicStore {
    load(channelId: string): Promise<StoreLoadResult> | StoreLoadResult;
    save(channelId: string, topics: StoredTopic[], lastUpdated?: number): Promise<void>;
    /** 選填:儲存層看得到哪些頻道 —— 只列表、不載入 */
    channels?(): Promise<string[]> | string[];
    /** 選填:只讀指定話題的 entry(已歸檔話題的內容被釋放後由此讀回) */
    readTopicEntries?(channelId: string, topicIds: string[]): Promise<Map<string, Entry[]>>;
}

/** 預設的磁碟儲存層:每個頻道一個 .cbox 檔 */
export declare class FileTopicStore implements TopicStore {
    constructor(options?: { dataDir?: string; logger?: Logger | null });
    dataDir: string | undefined;
    logger: Logger;
    load(channelId: string): Promise<StoreLoadResult>;
    channels(): Promise<string[]>;
    readTopicEntries(channelId: string, topicIds: string[]): Promise<Map<string, Entry[]>>;
    save(channelId: string, topics: StoredTopic[], lastUpdated?: number): Promise<void>;
}

/** 純記憶體的儲存層:無磁碟環境、重放與隔離測試使用 */
export declare class MemoryTopicStore implements TopicStore {
    constructor();
    load(channelId: string): Promise<StoreLoadResult>;
    readTopicEntries(channelId: string, topicIds: string[]): Promise<Map<string, Entry[]>>;
    save(channelId: string, topics: StoredTopic[], lastUpdated?: number): Promise<void>;
    channels(): string[];
}

// ── 分群策略 ───────────────────────────────────────────────────────

/** 策略看得到的話題(唯讀視圖) */
export interface TopicView {
    topicId: string;
    depth: number;
    parentId: string;
    archived: boolean;
    createdAt: number;
    lastActiveAt: number;
    participants: Set<string>;
    /** 話題的詞彙:詞 → 含這個詞的訊息數 */
    keywords: Map<string, number>;
    termLastAt: Map<string, number>;
    msgs: Entry[];
}

/** 策略看得到的頻道狀態(唯讀視圖)。策略不寫任何狀態 */
export interface RoutingView {
    topics: Map<string, TopicView>;
    /** 訊息 id → 它所在的話題 */
    msgIndex: Map<string, string>;
    /** 作者 → 最近的落點 */
    authorLast: Map<string, { topicId: string; timestamp: number }>;
    /** 開放中的問句 */
    qa: { topicId: string; at: number } | null;
    lastRoutedTopicId: string | null;
}

export type DecisionKind = 'reply' | 'tag' | 'answer' | 'join' | 'join-child' | 'spawn-child' | 'new';

/** 分群的決定:既有話題、在其下誕生子話題,或開新的頂層話題 */
export type RoutingDecision =
    | { kind: 'reply' | 'tag' | 'answer' | 'join' | 'join-child'; topicId: string }
    | { kind: 'spawn-child'; parentId: string; depth?: number }
    | { kind: 'new' };

/** 狀態機維護的拆分索引(給了就用它,話題再大每次都只做固定的工) */
export interface SplitIndex {
    spoken: Entry[];
    first: Map<string, number>;
    termsOf(entry: Entry): Set<string>;
    humanOnly: boolean;
}

/** 一次拆分的計畫 */
export interface SplitPlan {
    novel: string[];
    moved: Array<{ entry: Entry; tail: boolean }>;
    at: number;
}

/** 路由參數:預設值見設定表 */
export interface RoutingParams {
    joinThreshold: number;
    spawnThreshold: number;
    archiveTtlMs: number;
    maxDepth: number;
    splitWindow: number;
    coverageWindow: number;
    coverageNormalize: number;
    termCountWeighting: number;
    keywordHalfLifeMs: number;
    childVocabularyRebuild: number;
    splitMinSize: number;
    humanOnlyKeywords: number;
    minSharedTerms: number;
}

/** 分群策略的契約:回答「這則訊息該落在哪裡」與「這個話題該怎麼拆」 */
export interface RoutingStrategy {
    params?: RoutingParams;
    coverage(terms: string[], topic: TopicView, context?: unknown): number | null;
    decide(view: RoutingView, msg: Entry, terms: string[]): RoutingDecision | Promise<RoutingDecision>;
    planSplit(view: RoutingView, topic: TopicView, index?: SplitIndex | null): SplitPlan[];
}

/** 以內建規則為底、只改一部分的策略從工具箱拿:核心的預設策略與詞彙層的純函數 */
export interface RoutingKit {
    DefaultRoutingStrategy: typeof DefaultRoutingStrategy;
    DECISION_KINDS: readonly DecisionKind[];
    extractTerms(content: string): string[];
    isQuestion(content: string): boolean;
    extractMentions(content: string): string[];
    coverage(...args: unknown[]): number;
    sharedTerms(...args: unknown[]): number;
    weightedCoverage(...args: unknown[]): number;
}

/** 策略工廠:以完整的路由參數與工具箱呼叫,回傳策略物件 */
export type StrategyFactory = (params: RoutingParams, kit: RoutingKit) => RoutingStrategy;

/** 契約檢查:合格回傳 null,否則回傳一句說明(只有規則) */
export declare function checkStrategy(strategy: unknown): string | null;

export declare const ROUTING_DEFAULTS: Readonly<RoutingParams>;

export declare const DECISION_KINDS: readonly DecisionKind[];

export declare const ROUTING_KIT: Readonly<RoutingKit>;

/** 內建規則:回覆鏈 → 點名 → 問答無中斷 → 詞彙覆蓋率 → 全新話題 */
export declare class DefaultRoutingStrategy implements RoutingStrategy {
    constructor(params?: Partial<RoutingParams>);
    params: RoutingParams;
    coverage(terms: string[], topic: TopicView, context?: unknown): number | null;
    decide(view: RoutingView, msg: Entry, terms: string[]): RoutingDecision;
    planSplit(view: RoutingView, topic: TopicView, index?: SplitIndex | null): SplitPlan[];
}

// ── 傳輸層(ANCP §8)─────────────────────────────────────────────────

/** 幀的型別(4CC) */
export declare const FRAME: Readonly<{
    HELO: 'HELO';
    REGP: 'REGP';
    UNRG: 'UNRG';
    DLVR: 'DLVR';
    ACKN: 'ACKN';
    INGT: 'INGT';
    APND: 'APND';
    RPLY: 'RPLY';
    GATE: 'GATE';
    GDEC: 'GDEC';
    QURY: 'QURY';
    QRES: 'QRES';
    PING: 'PING';
    PONG: 'PONG';
    SHUT: 'SHUT';
    IMPX: 'IMPX';
}>;

/** 型別化的錯誤碼 */
export declare const AERR: Readonly<{
    INCOMPAT: 'INCOMPAT';
    UNAUTHORIZED: 'UNAUTHORIZED';
    BAD_FRAME: 'BAD_FRAME';
    NO_ENDPOINT: 'NO_ENDPOINT';
    TIMEOUT: 'TIMEOUT';
    INTERNAL: 'INTERNAL';
}>;

export declare const ANCP_MAJOR: 1;
export declare const JSON_BOX: 'JSON';
export declare const DEFAULT_MAX_JSON_BYTES: number;
export declare const MAX_ID_CHARS: number;
export declare const MAX_TEXT_CHARS: number;
export declare const REPLY_OF: Readonly<Record<string, string>>;
export declare const REQUEST_OF: Readonly<Record<string, string>>;
export declare const QUERY_OPS: readonly string[];

/** 協定層的錯誤:code 是 AERR 之一 */
export declare class ProtocolError extends Error {
    constructor(code: string, message?: string);
    readonly name: 'ProtocolError';
    readonly code: string;
}

/** 版本字串('1.x'、'1.0'、1)→ 主版本;讀不出數字即 NaN */
export declare function ancpMajor(version: unknown): number;

export declare function isDefinedFrame(type: unknown): boolean;

/** 編碼時的選項 */
export interface EncodeOptions {
    entries?: Entry[];
    topics?: unknown[];
    layout?: number;
}

/** 解碼後的幀 */
export interface DecodedFrame {
    type: string;
    json: Record<string, unknown>;
    layout?: number;
    entries?: Entry[];
    topics?: unknown[];
    [key: string]: unknown;
}

export declare function encodeFrame(type: string, json?: Record<string, unknown>, options?: EncodeOptions): Uint8Array;

export declare function decodeFrame(frame: Uint8Array, options?: { maxJsonBytes?: number; maxFrameBytes?: number }): DecodedFrame;

export declare const DEFAULT_MAX_FRAME_BYTES: number;
export declare const DEFAULT_HEARTBEAT_MS: number;
export declare const DEFAULT_ACK_TIMEOUT_MS: number;
export declare const HANDSHAKE_TIMEOUT_MS: number;
export declare const MAX_PENDING: number;
export declare const LEASE_FACTOR: number;
export declare const CLOSE_GRACE_MS: number;

/** 連線階段的選項 */
export interface SessionOptions {
    /** Duplex:具備 on / write / end */
    stream: { on(event: string, listener: (...args: unknown[]) => void): unknown; write(chunk: Uint8Array): boolean; end(): unknown };
    role?: string;
    serviceId?: string;
    instanceId?: string | null;
    ancp?: string;
    heartbeatMs?: number;
    ackTimeoutMs?: number;
    maxPending?: number;
    token?: string | null;
    maxFrameBytes?: number;
    onQuery?: ((request: unknown) => unknown) | null;
    onGate?: ((request: unknown) => unknown) | null;
    log?: ((line: unknown, level?: LogLevel) => void) | null;
}

/** 連線階段:交握、請求配對、期限、心跳租約、背壓、半關閉。核心端與 Node 參考 worker 共用。
 * 執行期繼承 EventEmitter;這裡列出協議用得到的事件方法與全部公開方法 */
export declare class AncpSession {
    constructor(options: SessionOptions);
    on(event: string, listener: (...args: any[]) => void): this;
    off(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    open(options?: { initiate?: boolean; timeoutMs?: number }): Promise<void>;
    request(type: string, json?: Record<string, unknown>, data?: unknown, options?: { timeoutMs?: number }): Promise<unknown>;
    notify(type: string, json?: Record<string, unknown>, data?: unknown): Promise<void>;
    ack(correlationId: string): void;
    nack(correlationId: string, code?: string, message?: string): void;
    close(reason?: string, options?: { waitMs?: number }): Promise<void>;
}

/** ctx.transport 的內容:幀編解碼、連線階段與訊息的標準形狀 */
export interface TransportApi {
    FRAME: typeof FRAME;
    AERR: typeof AERR;
    ANCP_MAJOR: typeof ANCP_MAJOR;
    JSON_BOX: typeof JSON_BOX;
    REPLY_OF: typeof REPLY_OF;
    REQUEST_OF: typeof REQUEST_OF;
    QUERY_OPS: typeof QUERY_OPS;
    DEFAULT_MAX_JSON_BYTES: number;
    MAX_ID_CHARS: number;
    MAX_TEXT_CHARS: number;
    DEFAULT_MAX_FRAME_BYTES: number;
    ProtocolError: typeof ProtocolError;
    ancpMajor: typeof ancpMajor;
    isDefinedFrame: typeof isDefinedFrame;
    encodeFrame: typeof encodeFrame;
    decodeFrame: typeof decodeFrame;
    AncpSession: typeof AncpSession;
    DEFAULT_HEARTBEAT_MS: number;
    DEFAULT_ACK_TIMEOUT_MS: number;
    HANDSHAKE_TIMEOUT_MS: number;
    MAX_PENDING: number;
    LEASE_FACTOR: number;
    CLOSE_GRACE_MS: number;
    StandardMessage: typeof StandardMessage;
}

export declare const TRANSPORT_API: Readonly<TransportApi>;

// ── 插件 ───────────────────────────────────────────────────────────

/** 端點的規格 */
export interface EndpointSpec {
    /** 短名;省略時以 kind 為名。完整 id 是「插件 id:短名」 */
    id?: string;
    /** 自由標籤,核心不解讀 */
    kind?: string;
    /** 收到話題的新內容。topicId = null 表示直接回覆(direct: true 的端點) */
    deliver(channelId: string, topicId: string | null, entries: Entry[]): void | Promise<void>;
    dispose?: () => void | Promise<void>;
    /** 是否訂閱活動事件;預設不訂閱 */
    activities?: boolean;
    /** 是否接受直接回覆;預設不接受 */
    direct?: boolean;
}

/** 閘門的 peek:回傳真值即認領。必須是純函數 —— 冷啟動重播也會拿頻道歷史詢問 */
export type GatePeek = (message: StandardMessage) => boolean | Promise<boolean>;

/** 閘門的 handle:認領後的處理 */
export type GateHandle = (message: StandardMessage) => void | Promise<void>;

/** 能力對照:宣告與實際使用的差集 */
export interface CapabilityAudit {
    declared: string[];
    used: string[];
    declaredButUnused: string[];
    usedButUndeclared: string[];
}

/** 插件清冊的一列 */
export interface PluginInfo {
    id: string;
    ancp: string;
    version: string;
    description: string;
    capabilities: string[];
    endpoints: string[];
    gates: string[];
    audit: CapabilityAudit;
}

/** 插件的 manifest */
export interface Plugin {
    /** 唯一 */
    id: string;
    /** 支援的 ANCP 主版本(目前 '1.0') */
    ancp: string;
    version?: string;
    description?: string;
    /** 宣告用到的能力;只用於清冊與文件,核心不據此限制 */
    capabilities?: string[];
    setup(ctx: PluginContext): void | Promise<void>;
    /** 熱重載與關機時的清理 */
    teardown?(ctx: PluginContext): void | Promise<void>;
}

/** ctx.services:白名單內核服務的只讀視圖 */
export interface PublicServices {
    get(name: string): unknown;
    has(name: string): boolean;
    list(): string[];
}

/** 插件經它觸碰內核:看不到其他插件、拿不到內核內部物件 */
export interface PluginContext {
    readonly pluginId: string;
    /** ANCP 主版本 */
    readonly ancp: string;
    /** 插件 API 的次版本 */
    readonly api: string;
    /** 環境變數(插件自己讀自己的金鑰) */
    readonly config: Record<string, string | undefined>;
    readonly transport: TransportApi;
    readonly services: PublicServices;
    log(line: unknown, level?: 'debug' | 'info' | 'log' | 'warn' | 'error'): void;
    onTeardown(fn: () => void | Promise<void>): void;
    onStopping(fn: (reason: string) => void | Promise<void>): void;
    provideStatus(fn: () => Record<string, unknown>): void;
    provideStrategy(strategy: RoutingStrategy | StrategyFactory): void;
    unregisterEndpoint(id: string): Promise<boolean>;
    registerGate(gate: { id?: string; peek: GatePeek; handle?: GateHandle | null }): string;
    unregisterGate(id: string): boolean;
    /** 直接回覆:不經話題,只送到平台。回傳排入的平台端點數 */
    reply(target: StandardMessage | MessageOrigin, text: string, options?: { replyToId?: string | number | null }): number;
    /** 平台訊息的入口:走完整管線。回傳的 promise 在歸檔與統計寫入完成後解析;管線內部的錯誤由管線自行記錄 */
    forward(message: StandardMessage): Promise<void>;
    /** 回傳端點的完整 id */
    registerEndpoint(spec: EndpointSpec): string;
    getTopicContext(channelId: string, topicId: string, limit?: number): Entry[];
    listTopics(channelId: string): TopicSummary[];
    listChannels(): Promise<ChannelInfo[]>;
    searchTopics(query?: SearchQuery): TopicHit[];
    activitiesSince(channelId: string, sinceTs?: number, sinceId?: string | null): ActivityRecord[];
    exportTopic(channelId: string, topicId: string, options?: { format?: 'markdown' | 'json' }): string | null;
    ingest(channelId: string, msg?: IngestMessage): Promise<RouteResult>;
    emitActivity(channelId: string, event?: ActivityEvent): { topicId: string | null; deduplicated: boolean };
    /** 回傳是否寫入(false = 頻道或話題不存在、id 已存在) */
    appendTopicEntry(channelId: string, topicId: string, entry: AppendEntry): boolean;
    moveTopicEntry(channelId: string, entryId: string | number, targetTopicId: string): Promise<MoveResult | null>;
    serializeTopic(channelId: string, topicId: string): Uint8Array;
    deserializeTopic(bytes: Uint8Array): Promise<TopicTree | null>;
    importTopic(channelId: string, bytes: Uint8Array, options?: ImportOptions): Promise<ImportResult | null>;
}

export declare const PLUGIN_API_VERSION: string;
export declare const DEFAULT_PUBLIC_SERVICES: readonly string[];
export declare const PLUGIN_CAPABILITIES: Readonly<Record<string, string>>;

// ── 核心 ───────────────────────────────────────────────────────────

export declare const ANCP_VERSION: string;

export type KernelPhase = 'created' | 'starting' | 'running' | 'stopping' | 'stopped';

/** 執行中這顆核心的版本(彙集於 src/core/versions.js;規則見 docs/versioning.md) */
export interface KernelVersions {
    /** ANCP 的版本:插件 manifest 的 ancp、ctx.ancp */
    ancp: string;
    /** wire 交握檢查的主版本 */
    ancpMajor: number;
    /** 插件 API 的次版本(ctx.api) */
    pluginApi: string;
    /** 本版寫入的版次:wire 幀與落盤檔(舊式都讀;wire 對舊對端仍寫版次 1) */
    layout: number;
    /** 控制幀的型別數 */
    frames: number;
}

export declare const VERSIONS: Readonly<KernelVersions>;

/** 端點匯流排的計數 */
export interface HubStatus {
    registered: number;
    pending: number;
    delivered: number;
    dropped: number;
    timedOut: number;
    circuitBroken: number;
    suppressed: number;
    errors: number;
    items: Array<{ id: string; kind: string; pending: number }>;
}

/** 閘門登記表的計數 */
export interface GateStatus {
    registered: number;
    asked: number;
    claimed: number;
    timedOut: number;
    replayAskFaults: number;
    errors: number;
}

/** 落盤的狀態與計數 */
export interface PersistStatus {
    channels: number;
    dirty: number;
    retrying: number;
    failures: number;
    exhausted: number;
    lastOkAt: number | null;
    lastErrorCode: string | null;
    duplicateAppends: number;
}

/** 最近一次關機的紀錄(guard):原因、是否全部步驟都在期限內完成、逾時的步驟、耗時 */
export interface StopRecord {
    /** 呼叫 kernel.stop() 的原因(例:'SIGINT'、'done') */
    reason: string;
    /** 所有步驟都在期限內完成、而且落盤成功 */
    clean: boolean;
    /** 逾時的步驟名(空陣列 = 沒有逾時):notifyStopping、adapters、flush、gateway、userService、endpoints、unload、dispose、start */
    timedOutSteps: string[];
    /** 這次關機花的毫秒數 */
    durationMs: number;
}

/** 生命週期的保險絲留下的紀錄 */
export interface KernelGuards {
    /** 非同步分群策略逾時、退回內建規則的次數(累計) */
    strategyTimeouts: number;
    /** 最近一次關機的紀錄;還沒關過機是 null */
    lastStop: StopRecord | null;
}

/** 唯讀的狀態摘要:階段、計數、識別碼與時間 —— 給部署端判讀健康用 */
export interface KernelStatus {
    phase: KernelPhase;
    uptimeMs: number;
    versions: Readonly<KernelVersions>;
    plugins: { loaded: string[]; failed: number };
    endpoints: HubStatus | null;
    gates: GateStatus | null;
    persist: PersistStatus | null;
    guards: KernelGuards;
    /** 各插件經 ctx.provideStatus 公開的部分 */
    components: Record<string, Record<string, unknown>>;
}

/** 接入層:任何會發出 newMessage 事件的物件 */
export interface Adapter {
    on(event: 'newMessage', listener: (message: StandardMessage) => void): unknown;
    off?(event: 'newMessage', listener: (message: StandardMessage) => void): unknown;
    removeListener?(event: 'newMessage', listener: (message: StandardMessage) => void): unknown;
    registerTo?(hub: unknown): void;
    /** 關機第一步:停止接受新的入向訊息(可選;核心在 drain 前呼叫) */
    pauseIncoming?(): void | Promise<void>;
    close?(): void | Promise<void>;
    rl?: { close?(): void } | null;
}

/** 服務的註冊與生命週期:依註冊序 start、逆序 dispose */
export interface ServiceRegistry {
    register<T = unknown>(name: string, instance: T, options?: { start?: (instance: T) => void | Promise<void>; dispose?: (instance: T) => void | Promise<void>; replace?: boolean }): T;
    get<T = unknown>(name: string): T | undefined;
    has(name: string): boolean;
    list(): string[];
    startAll(logger?: Logger | null): Promise<void>;
    /** 逆序釋放;capMs = 每個 dispose 的期限上限(毫秒;預設不限時);回傳逾時的服務數
     * errors:收集非逾時錯誤的陣列(kernel.stop() 用) */
    disposeAll(logger?: Logger | null, options?: { capMs?: number; errors?: unknown[] | null }): Promise<number>;
}

/** 類別本身:new 得到一個 ServiceRegistry */
export declare const ServiceRegistry: new () => ServiceRegistry;

/** 端點匯流排(可替換的預設服務) */
export interface EndpointsHubLike {
    register(endpoint: { id: string; kind: string; activities?: boolean; direct?: boolean; deliver(channelId: string, topicId: string | null, entries: Entry[]): void | Promise<void>; dispose?(): void | Promise<void> }): unknown;
    /** 介面帶 cleanupErrors 時 dispose 失敗 push 進去,否則記在 errors ring */
    unregister(id: string, cleanupErrors?: unknown[] | null): Promise<unknown>;
    unregisterAll(): Promise<unknown>;
    list(): unknown[];
    status(): HubStatus;
    dispatch(channelId: string, topicId: string, entries: Entry[]): void;
    deliverDirect(channelId: string, entries: Entry[]): number;
    drain(): Promise<void>;
}

/** 閘門登記表(可替換的預設服務) */
export interface GateRegistryLike {
    register(gate: { id?: string; peek: GatePeek; handle?: GateHandle | null }): unknown;
    unregister(id: string): boolean;
    list(): Array<{ id: string; peek: GatePeek; handle?: GateHandle | null }>;
    status(): GateStatus;
    run(message: StandardMessage): Promise<boolean>;
    wouldClaim(message: StandardMessage): Promise<boolean>;
}

/** 使用者統計(可替換的預設服務) */
export interface UserServiceLike {
    loadUserData(): Promise<unknown>;
    saveUserData(): Promise<unknown>;
    updateUserRecord(message: { author: { id: string; tag?: string; roles?: string[] }; content: string }): Promise<unknown>;
    whenIdle(): Promise<void>;
    getUserData(): unknown;
}

/** 訊息管線入口(可替換的預設服務) */
export interface GatewayLike {
    forward(message: StandardMessage): Promise<void>;
    whenIdle(): Promise<void>;
}

/** 插件載入器 */
export interface PluginLoaderLike {
    loadAll(): Promise<PluginInfo[]>;
    reload(): Promise<PluginInfo[]>;
    /** capMs = 每個回呼的期限上限(毫秒;預設不限時);回傳逾時的回呼數 */
    notifyStopping(reason?: string, options?: { capMs?: number }): Promise<number>;
    /** capMs = 每個回呼的期限上限(毫秒;預設不限時);回傳逾時的回呼數
     * errors:收集非逾時錯誤的陣列(kernel.stop() 用) */
    unloadAll(options?: { capMs?: number; errors?: unknown[] | null }): Promise<number>;
    list(): PluginInfo[];
    statusProviders(): Array<[string, () => unknown]>;
}

/** 話題解複用器:狀態機(索引、落檔、遷移、持久化) */
export interface TopicDemuxerLike {
    route(channelId: string, msg?: IngestMessage, opts?: unknown): Promise<RouteResult>;
    /** 執行期調整參數:以設定表驗證,不合格拋出 SettingsError */
    configure(patch: Record<string, unknown>): Record<string, unknown>;
    settings(): Record<string, unknown>;
    flush(channelId: string): Promise<void>;
    /** timeoutMs = 總期限(毫秒;預設不限時):逐頻道以剩餘期限為界;逾時拋 ERR_UP70_PERSIST_TIMEOUT,落盤失敗拋第一個錯誤 */
    flushAll(timeoutMs?: number): Promise<void>;
    /** 非同步分群策略逾時、退回內建規則的次數(累計) */
    readonly strategyTimeouts: number;
    persistStatus(): PersistStatus;
}

/** 一顆內核:createKernel 回傳的物件 */
export interface Kernel {
    readonly services: ServiceRegistry;
    readonly logger: Logger;
    readonly store: TopicStore;
    readonly hub: EndpointsHubLike;
    readonly userService: UserServiceLike;
    readonly gates: GateRegistryLike;
    readonly gateway: GatewayLike;
    readonly demuxer: TopicDemuxerLike;
    readonly plugins: PluginLoaderLike;
    readonly dataDir: string;
    /** 這顆內核的有效設定(以選項名為鍵) */
    readonly settings: Readonly<Record<string, string | number | null>>;
    status(): KernelStatus;
    /** 掛載接入層;回傳卸下的函式 */
    attachAdapter(adapter: Adapter): () => void;
    start(): Promise<{ plugins: PluginInfo[] }>;
    /** 等待所有已受理工作靜止:連續兩輪 admission counter 不變;各步驟錯誤彙整為 AggregateError */
    drain(): Promise<void>;
    /** 確定性關機(總期限 options.timeoutMs ?? stopTimeoutMs;0 = 不限時):通知插件 → 停接輸入 → stopHooks.quiesce → 排空 → stopHooks.drainExternal → 排空 → 解除監聽 → 插件 teardown → 落盤 → 服務逆序釋放 → 關閉接入層。
     * 逾時的步驟記下並跳過、其餘照做;全部乾淨才進 stopped,否則停在 stopping 並以帶 code 的 AggregateError 拒絕 */
    stop(reason?: string, options?: StopOptions): Promise<void>;
}

/** kernel.stop() 的選項 */
export interface StopOptions {
    /** 這次關機的總期限(毫秒;0 = 不限時);沒給時用設定表的 stopTimeoutMs */
    timeoutMs?: number;
    /** 呼叫端已有的絕對 deadline(毫秒 epoch);提供時傳給 stopHooks 的 context */
    deadline?: number;
}

/** stopHooks 的 context */
export interface StopContext {
    reason: string;
    deadline: number | null;
}

/** createKernel({ stopHooks }) 的關機鉤子:宿主可在停接輸入後與排空管線後插自己的收尾 */
export interface StopHooks {
    quiesce?(context: StopContext): void | Promise<void>;
    drainExternal?(context: StopContext): void | Promise<void>;
}

/** demuxerOptions:分群與持久化的參數(設定表的 demuxer 選項,加上策略與觀察者) */
export interface DemuxerOptions {
    strategy?: RoutingStrategy | StrategyFactory | null;
    historyFilter?: ((entry: HistoryEntry, channelId: string) => boolean | Promise<boolean>) | null;
    onDecision?: ((event: unknown) => void) | null;
    onSplit?: ((event: unknown) => void) | null;
    onMove?: ((event: unknown) => void) | null;
    onPersistError?: ((event: { channelId: string; error: unknown; attempt: number; willRetry: boolean }) => void) | null;
    replayDepth?: number;
    joinThreshold?: number;
    spawnThreshold?: number;
    archiveTtlMs?: number;
    maxDepth?: number;
    splitWindow?: number;
    coverageWindow?: number;
    coverageNormalize?: number;
    termCountWeighting?: number;
    keywordHalfLifeMs?: number;
    childVocabularyRebuild?: number;
    splitMinSize?: number;
    humanOnlyKeywords?: number;
    minSharedTerms?: number;
    /** 非同步分群策略的 decide 時限(毫秒;0 = 不限時;預設 5000):逾時退回內建規則、遲來的決定略過 */
    strategyTimeoutMs?: number;
    persistDelayMs?: number;
    persistRetryMax?: number;
    persistRetryBaseMs?: number;
    contextLimit?: number;
    metaMaxBytes?: number;
    maxMemoryEntries?: number;
}

/** createKernel 的選項:名單見 KERNEL_OPTIONS —— 名單以外的鍵不會有任何作用。
 * 設定表上屬於核心的選項也在這裡(明確的選項 > 環境變數 > 預設;空字串視為未設) */
export interface KernelOptions {
    /** 設定來源(預設 process.env) */
    config?: Record<string, string | undefined>;
    logger?: Logger;
    logStream?: { write(line: string): boolean };
    logPrefix?: string;
    store?: TopicStore;
    hub?: EndpointsHubLike;
    userService?: UserServiceLike;
    gates?: GateRegistryLike;
    gateway?: GatewayLike;
    plugins?: PluginLoaderLike;
    /** 覆寫或追加服務 */
    services?: Record<string, unknown | { instance: unknown; start?: (instance: unknown) => void | Promise<void>; dispose?: (instance: unknown) => void | Promise<void> }>;
    /** 插件看得到的內核服務白名單(預設只有 logger) */
    publicServices?: string[];
    onEndpointError?: (record: { endpointId: string; message: string; at: number }) => void;
    onGateError?: (record: { gateId: string; phase: string; message: string; at: number }) => void;
    historyProvider?: HistoryProvider | null;
    botId?: string;
    pluginsDirs?: string | string[];
    demuxerOptions?: DemuxerOptions;
    /** 線上訊息在 isBot／閘門／歸檔之前的前處理:(message) => message | null;回 null 丟棄;歷史重播不呼叫 */
    beforeMessage?: ((message: StandardMessage) => StandardMessage | null | Promise<StandardMessage | null>) | null;
    /** 宿主關機鉤子:停接輸入後 quiesce、排空管線後 drainExternal */
    stopHooks?: StopHooks | null;
    logLevel?: LogLevel;
    dataDir?: string;
    firstPartyDir?: string;
    pluginsDir?: string;
    gateTimeoutMs?: number;
    gatePeekTimeoutMs?: number;
    gateHandleTimeoutMs?: number;
    deliverTimeoutMs?: number;
    maxQueueDepth?: number;
    breakerLimit?: number;
    breakerWindowMs?: number;
    stopTimeoutMs?: number;
}

export declare const KERNEL_OPTIONS: readonly string[];
export declare const DEMUXER_OPTIONS_FREE: readonly string[];

export declare function createKernel(options?: KernelOptions): Kernel;

export default createKernel;

// ── 宿主與接入層共用的資料形狀(以套件名稱匯入的專案使用)────────────────
/** 平台接入層基底類別(事件契約:newMessage / close) */
export declare class MessageCatch {
    constructor(options?: any);
    registerTo?(hub: unknown): void;
    close?(): void | Promise<void>;
    on(event: string, listener: (...args: any[]) => void): unknown;
    off?(event: string, listener: (...args: any[]) => void): unknown;
    removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}

/** 平台端點基底類別(認領自己平台的 entry 並送達) */
export declare class PlatformEndpoint {
    constructor(...args: any[]);
}

/** entry.kind 的活動事件常數 */
export declare const ACTIVITY_KIND: string;

/** 原子寫檔:先寫暫存檔再 rename */
export declare function atomicWrite(filePath: string, data: string | Uint8Array, opts?: Record<string, unknown>): Promise<void>;

/** 話題容器檔(.cbox)的讀寫類別 */
export declare class ContextBoxFile {
    constructor(...args: any[]);
    static loadTopics(channelId: string, options?: Record<string, unknown>): Promise<any>;
    static saveTopics?(...args: any[]): Promise<any>;
    [key: string]: any;
}

/** 端點匯流排(可獨立建構的類別;createKernel 的 hub 服務) */
export declare class EndpointsHub {
    constructor(options?: Record<string, unknown>);
    [key: string]: any;
}

/** 終端機模擬接入層(測試與離線 E2E) */
export declare class MockCliCatch extends MessageCatch {
    constructor(options?: any);
}
