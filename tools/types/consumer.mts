// consumer.mts — 型別消費者範例:以嚴格模式編譯,釘住「公開介面的型別用得起來」。
// 它不執行、不進測試的執行模式(副檔名 .mts 不在任何測試的搜尋範圍內):由 tools/types-check.mjs
// 以 TypeScript 編譯 types/index.d.ts 與本檔,任何診斷都是型別宣告的缺陷。
// 每一段都是一種使用者的處境:嵌入核心、寫插件、寫分群策略、換儲存層、用傳輸層。
// 結尾「必須被擋下的用法」以 @ts-expect-error 釘住:那些行要是通了,表示型別失去了把關的作用

import createKernel, {
    createKernel as namedCreateKernel, ServiceRegistry, KERNEL_OPTIONS, DEMUXER_OPTIONS_FREE,
    MemoryTopicStore, FileTopicStore,
    DefaultRoutingStrategy, ROUTING_DEFAULTS, ROUTING_KIT, checkStrategy,
    encodeFrame, decodeFrame, FRAME, AERR, AncpSession, StandardMessage, ProtocolError,
    createLogger, SettingsError, Up70Error, PLUGIN_API_VERSION, VERSIONS, TRANSPORT_API,
    type Kernel, type KernelOptions, type KernelStatus, type KernelVersions, type KernelGuards, type StopRecord, type StopOptions, type DemuxerOptions,
    type Plugin, type PluginContext, type EndpointSpec, type Entry, type RouteResult,
    type RoutingStrategy, type RoutingDecision, type RoutingView, type TopicView, type RoutingKit,
    type TopicStore, type StoredTopic, type StoreLoadResult, type Logger, type IngestMessage
} from 'up70';

// ── 嵌入核心 ──────────────────────────────────────────────────────

const strategy: RoutingStrategy = {
    params: { ...ROUTING_DEFAULTS, spawnThreshold: 0.3 },
    coverage(terms: string[], topic: TopicView): number | null {
        return terms.length > 0 ? topic.keywords.get(terms[0]) ?? 0 : null;
    },
    decide(view: RoutingView, msg: Entry, terms: string[]): RoutingDecision {
        void msg;
        return terms.length > 1 ? { kind: 'join', topicId: view.lastRoutedTopicId ?? '' } : { kind: 'new' };
    },
    planSplit() { return []; }
};

const demuxerOptions: DemuxerOptions = {
    joinThreshold: 0.2, strategy, archiveTtlMs: 600_000, maxMemoryEntries: 0, strategyTimeoutMs: 4000,
    onPersistError: event => void event.willRetry
};
const options: KernelOptions = {
    dataDir: './data',
    store: new MemoryTopicStore(),
    logLevel: 'silent',
    deliverTimeoutMs: 30_000,
    pluginsDirs: ['./plugins.d', './plugins'],
    demuxerOptions
};

const kernel: Kernel = createKernel(options);
const again: Kernel = namedCreateKernel({});
const registry: ServiceRegistry = kernel.services;
const fresh: ServiceRegistry = new ServiceRegistry();
void fresh;
const recognized: readonly string[] = KERNEL_OPTIONS;
void DEMUXER_OPTIONS_FREE;
void recognized;

const phase: KernelStatus['phase'] = kernel.status().phase;
const failed: number = kernel.status().plugins.failed;
const effective: Readonly<Record<string, string | number | null>> = kernel.settings;
const versions: Readonly<KernelVersions> = VERSIONS;
const running: Readonly<KernelVersions> = kernel.status().versions;
const frames: number = versions.frames + running.frames;
const guards: KernelGuards = kernel.status().guards;
const lastStop: StopRecord | null = guards.lastStop;
const cleanStop: boolean = lastStop?.clean ?? true;
const strategyTimeouts: number = guards.strategyTimeouts + kernel.demuxer.strategyTimeouts;
void phase; void failed; void effective; void frames; void cleanStop; void strategyTimeouts;

async function embed(): Promise<void> {
    const detach: () => void = kernel.attachAdapter({
        on(_event: 'newMessage', _listener: (message: StandardMessage) => void) { return undefined; },
        async close() {}
    });
    const loaded: { plugins: Array<{ id: string }> } = await kernel.start();
    await kernel.gateway.forward(new StandardMessage({
        id: 'm1', platform: 'demo',
        author: { id: 'u1', isBot: false },
        channel: { id: 'general' },
        content: '你好'
    }));
    kernel.demuxer.configure({ joinThreshold: 0.4 });
    const stopOptions: StopOptions = { timeoutMs: 5000 };
    await kernel.stop('done', stopOptions);
    await kernel.demuxer.flushAll();
    detach();
    void loaded;
    void registry;
}

// ── 插件 ───────────────────────────────────────────────────────────

const plugin: Plugin = {
    id: 'demo',
    ancp: '1.0',
    version: '1.0.0',
    description: '型別消費者範例',
    capabilities: ['endpoints', 'topics'],
    async setup(ctx: PluginContext) {
        ctx.registerEndpoint({
            id: 'main',
            deliver(channelId: string, topicId: string, entries: Entry[]) {
                void channelId; void topicId; void entries;
            }
        });
        ctx.registerGate({ id: 'ask', peek: message => message.content.startsWith('?') });
        ctx.onStopping(reason => void reason);
        ctx.onTeardown(() => {});
        ctx.provideStatus(() => ({ handled: 0 }));
        ctx.provideStrategy(params => new ROUTING_KIT.DefaultRoutingStrategy({ ...params }));
        const hits = ctx.searchTopics({ keyword: '薄荷', limit: 5 });
        void hits[0]?.entries[0]?.content;
        const bytes: Uint8Array = ctx.serializeTopic('general', 't1');
        const tree = await ctx.deserializeTopic(bytes);
        void tree?.children[0]?.topic.topicId;
        const result: RouteResult = await ctx.ingest('general', { id: 'm2', authorId: 'u1', content: '想架一台伺服器' } satisfies IngestMessage);
        await ctx.forward(new StandardMessage({
            platform: 'demo', author: { id: 'u2' }, channel: { id: 'general' }, content: '我也是'
        }));
        void result.decision;
        const activity = ctx.emitActivity('general', { activity: 'pin', target: 'm1', origin: { platform: 'demo', channelId: 'general' } });
        void activity.topicId;
        await ctx.moveTopicEntry('general', 'm2', 't2');
        await ctx.unregisterEndpoint('main');
        const api: string = `${ctx.api}/${ctx.ancp}/${PLUGIN_API_VERSION}`;
        void api;
    }
};

// ── 儲存層 ─────────────────────────────────────────────────────────

class KeepEverything implements TopicStore {
    async load(channelId: string): Promise<StoreLoadResult> {
        void channelId;
        return { meta: null, topics: [], integrity: 'unverified' };
    }
    async save(channelId: string, topics: StoredTopic[], lastUpdated?: number): Promise<void> {
        void channelId; void topics; void lastUpdated;
    }
    channels(): string[] { return []; }
}

const store: TopicStore = new FileTopicStore({ dataDir: './data', logger: null });
const memory: TopicStore = new MemoryTopicStore();
void store; void memory; void new KeepEverything();

// ── 傳輸層 ─────────────────────────────────────────────────────────

const stream = {
    on(_event: string, _listener: (...args: unknown[]) => void) { return stream; },
    write(_chunk: Uint8Array) { return true; },
    end() { return undefined; }
};
const frame: Uint8Array = encodeFrame(FRAME.PING);
const decoded = decodeFrame(frame);
const type: string = decoded.type;
void type;
const session = new AncpSession({ stream, role: 'worker', token: null });
void session;
void AERR.TIMEOUT;
void TRANSPORT_API.encodeFrame;
void checkStrategy(strategy);
void DefaultRoutingStrategy;
const kit: RoutingKit = ROUTING_KIT;
void kit.isQuestion('你好嗎?');

// ── 日誌與錯誤 ─────────────────────────────────────────────────────

const logger: Logger = createLogger({ level: 'info', prefix: 'host' });
void logger.child('x').warn('...');
try {
    void embed;
} catch (error) {
    if (error instanceof SettingsError) void error.problems.map(problem => problem.key);
    if (error instanceof ProtocolError) void error.code;
    if (error instanceof Up70Error) { void error.code; void error.details; }
}

// ── 必須被擋下的用法(每一行都要是型別錯誤)────────────────────────────

// @ts-expect-error 未知的選項鍵:名單以外的鍵不會有任何作用,型別上也不該通過
createKernel({ noSuchOption: 1 });
// @ts-expect-error 選項的值有型別:deliverTimeoutMs 是數字
createKernel({ deliverTimeoutMs: 'soon' });
// @ts-expect-error demuxerOptions 只收設定表的 demuxer 選項與策略相關的鍵
createKernel({ demuxerOptions: { logLevel: 'debug' } });
// @ts-expect-error strategyTimeoutMs 是數字(毫秒)
createKernel({ demuxerOptions: { strategyTimeoutMs: 'slow' } });
// @ts-expect-error stop 的原因是一般字串
kernel.stop(42);
// @ts-expect-error stop 的 timeoutMs 是數字
kernel.stop('x', { timeoutMs: 'slow' });
// @ts-expect-error 插件的 setup 是函式,不是字串
const badPlugin: Plugin = { id: 'x', ancp: '1.0', setup: 'nope' };
void badPlugin;
// @ts-expect-error 決定的種類只有契約列出的那幾種
const badDecision: RoutingDecision = { kind: 'maybe', topicId: 't1' };
void badDecision;
// @ts-expect-error 端點的 deliver 是必要成員
const badEndpoint: EndpointSpec = { id: 'main' };
void badEndpoint;
// @ts-expect-error 日誌等級是列舉
createLogger({ level: 'loud' });
