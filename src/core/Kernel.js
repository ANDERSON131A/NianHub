// Kernel.js — 實用微內核工廠與服務註冊表
// 職責邊界:
//   - 提供無頭(headless)可組裝內核 createKernel(options),可在同行程建立多顆
//     資料目錄與狀態完全隔離的實例,對任何具體平台接入層零耦合
//   - ServiceRegistry 管理可替換內核服務的生命週期(依註冊序 start、逆序 dispose)
//   - 內建開箱即用的預設服務(Logger / TopicStore / EndpointsHub / UserService /
//     GateRegistry / Gateway / TopicDemuxer / PluginLoader),任一項皆可於建構時替換

import path from 'node:path';
import { createLogger } from './Logger.js';
import { resolveDataDir } from './dataDir.js';
import { SETTINGS, resolveSettings, settingByOption } from './settings.js';
import { FileTopicStore } from './context/TopicStore.js';
import EndpointsHub from './endpoints/EndpointsHub.js';
import UserService from './UserService.js';
import GateRegistry from './gates/GateRegistry.js';
import Gateway from './Gateway.js';
import PluginLoader, { DEFAULT_PUBLIC_SERVICES } from './plugins/PluginLoader.js';
import { VERSIONS } from './versions.js';
import { raceDeadline, startDeadline, CALLBACK_CAP_MS } from './deadline.js';
import { Up70Error } from './errors.js';

// 插件經 ctx.log 指定的等級:認這三個,其餘(含預設的 log)當 info
const PLUGIN_LOG_LEVELS = new Set(['debug', 'warn', 'error']);

// createKernel 認得的選項鍵 —— 公開介面的一部分:型別宣告(types/index.d.ts)與文件產生器據此核對。
// 設定表上屬於核心的選項(logLevel、gateTimeoutMs、breakerLimit …)也是頂層選項,由 resolveSettings 讀取,
// 一併列入。名單以外的鍵不會有任何作用
const BASE_OPTIONS = Object.freeze([
    'config', 'logger', 'logStream', 'logPrefix',                   // 設定來源與日誌
    'store', 'hub', 'userService', 'gates', 'gateway', 'plugins',   // 可替換的預設服務
    'services', 'publicServices',                                   // 額外的服務、插件看得到的服務白名單
    'onEndpointError', 'onGateError',                               // 錯誤的觀察者
    'historyProvider', 'botId', 'pluginsDirs',                      // 接入層與插件目錄
    'beforeMessage', 'stopHooks',                                   // 宿主線上輸入前處理與關機鉤子(ancraftbot 宿主契約)
    'demuxerOptions'                                                // 分群與持久化的參數
]);
export const KERNEL_OPTIONS = Object.freeze([...new Set([
    ...BASE_OPTIONS,
    ...SETTINGS.filter(s => s.via !== 'demuxer').map(s => s.option)
])]);

// demuxerOptions 裡不屬於設定表的鍵(設定表上其餘的 demuxer 選項也都在 demuxerOptions 之下,名稱相同)
export const DEMUXER_OPTIONS_FREE = Object.freeze(['strategy', 'historyFilter', 'onDecision', 'onSplit', 'onMove', 'onPersistError']);

export class ServiceRegistry {
    constructor() {
        this._entries = new Map();       // name → { instance, start, dispose }
    }

    register(name, instance, { start = null, dispose = null, replace = false } = {}) {
        if (!name || typeof name !== 'string') throw new Error('ServiceRegistry.register: 服務名稱必須為非空字串');
        if (this._entries.has(name) && !replace) {
            throw new Error(`ServiceRegistry.register: 服務 "${name}" 已存在`);
        }
        this._entries.set(name, { instance, start, dispose });
        return instance;
    }

    get(name) {
        return this._entries.get(name)?.instance;
    }

    has(name) {
        return this._entries.has(name);
    }

    list() {
        return [...this._entries.keys()];
    }

    // 依註冊序啟動;任一服務啟動失敗 → 已啟動的服務逆序釋放(回滾)後拋出原始錯誤。
    // 回滾的釋放同樣受每個服務 1 秒的上限保護(卡住的 dispose 不讓 start() 永遠等下去)
    async startAll(logger = null) {
        const started = [];
        try {
            for (const [name, entry] of this._entries.entries()) {
                if (typeof entry.start === 'function') await entry.start(entry.instance);
                started.push([name, entry]);
            }
        } catch (error) {
            await this._dispose(started.reverse(), logger, CALLBACK_CAP_MS);
            throw error;
        }
    }

    // 逆序(LIFO)釋放服務資源,單一服務釋放失敗不影響其餘服務收尾。
    // capMs:每個 dispose 的期限上限(毫秒;預設不限時 —— kernel.stop() 傳入 1 秒上限)。回傳逾時的服務數
    // errors:kernel.stop() 提供的收集陣列;有它時非逾時錯誤也 push 進去讓關機回報失敗
    async disposeAll(logger = null, { capMs = Infinity, errors = null } = {}) {
        return this._dispose([...this._entries.entries()].reverse(), logger, capMs, errors);
    }

    async _dispose(entries, logger, capMs, errors = null) {
        let timedOut = 0;
        for (const [name, { dispose, instance }] of entries) {
            if (typeof dispose !== 'function') continue;
            try {
                await raceDeadline(() => dispose(instance), capMs, () => new Up70Error('ERR_UP70_STOP_TIMEOUT', `服務 "${name}" 釋放逾時`));
            } catch (error) {
                if (error?.code === 'ERR_UP70_STOP_TIMEOUT') { timedOut++; logger?.error(`服務 "${name}" 釋放逾時(${capMs}ms)`); }
                else if (Array.isArray(errors)) errors.push(error);
                else logger?.error(`服務 "${name}" 釋放失敗`, error);
            }
        }
        return timedOut;
    }
}

export function createKernel(options = {}) {
    const config = options.config ?? process.env;
    // 設定:明確的選項 > 環境變數 > 預設 —— settings.js 是唯一來源(清單、範圍、預設、說明)。
    // 任一值不合規即拋出 ERR_UP70_SETTINGS:一次列出所有問題,訊息不含值
    const settings = resolveSettings(config, options);
    const dataDir = resolveDataDir(options.dataDir);
    const logger = options.logger ?? createLogger({
        level: settings.values.logLevel,
        stream: options.logStream ?? process.stderr,
        prefix: options.logPrefix ?? 'kernel'
    });
    // 名單以外的選項鍵不會有任何作用:啟動前記一行警告(只有名稱,不含值),不拋錯
    const unknownOptions = Object.keys(options ?? {}).filter(key => !KERNEL_OPTIONS.includes(key));
    if (unknownOptions.length > 0) {
        logger.warn(`createKernel:不認得的選項(${unknownOptions.join(', ')})—— 已忽略;認得的選項見 KERNEL_OPTIONS`);
    }

    const services = new ServiceRegistry();
    services.register('logger', logger);

    // 核心各模組的日誌器:都從同一個日誌器分出來(共用等級與輸出串流),前綴標出模組
    const store = options.store ?? new FileTopicStore({ dataDir, logger: logger.child('cbox') });
    services.register('store', store);

    const hub = options.hub ?? new EndpointsHub({
        deliverTimeoutMs: settings.values.deliverTimeoutMs,
        maxQueueDepth: settings.values.maxQueueDepth,
        breakerLimit: settings.values.breakerLimit,
        breakerWindowMs: settings.values.breakerWindowMs,
        onError: options.onEndpointError ?? (({ endpointId, message }) => {
            logger.error(`端點異常 ${endpointId}: ${message}`);
        })
    });
    services.register('hub', hub);

    const userService = options.userService ?? new UserService(path.join(dataDir, 'userlist.json'), { logger: logger.child('user') });
    services.register('userService', userService);

    // 閘門登記表:歸檔前的詢問(插件以 ctx.registerGate 登記;Gateway 依序詢問)。
    // 期限:gateTimeoutMs 是單一旋鈕(兩段一起設,0 = 不限時);沒給時 peek 有上限、handle 不限時
    // (預設值與環境變數 UP70_GATE_* 見 settings.js)。拋錯或逾時一律 fail-open
    const gates = options.gates ?? new GateRegistry({
        timeoutMs: settings.values.gateTimeoutMs,
        peekTimeoutMs: settings.values.gatePeekTimeoutMs,
        handleTimeoutMs: settings.values.gateHandleTimeoutMs,
        onError: options.onGateError ?? (({ gateId, phase, message }) => {
            logger.error(`閘門異常 ${gateId}(${phase}): ${message}`);
        })
    });
    services.register('gates', gates);

    // demuxerOptions:屬於設定表的鍵(分群門檻、持久化參數、重播深度)已由 settings 解析;
    // 其餘(strategy、觀測 hook、historyFilter……)原樣傳遞
    const demuxerOptions = { ...settings.demuxerOptions };
    for (const [key, value] of Object.entries(options.demuxerOptions ?? {})) {
        if (value !== undefined && !settingByOption(key)) demuxerOptions[key] = value;
    }
    const gateway = options.gateway ?? new Gateway({
        hub,
        historyProvider: options.historyProvider ?? null,
        botId: options.botId ?? 'ancraftbot',
        demuxerOptions,
        userService,
        store,
        dataDir,
        gates,
        logger: logger.child('gateway'),
        beforeMessage: options.beforeMessage ?? null
    });
    // Gateway 沒有需要釋放的資源(沒有計時器、沒有監聽器):在途訊息由 stop() 的 whenIdle() 等待
    services.register('gateway', gateway);

    const demuxer = gateway.talkHandler.demuxer;
    services.register('demuxer', demuxer);

    // 插件目錄:第一方(plugins.d/,進版控)先於使用者(plugins/,git 外)—— 兩邊 id 衝突時
    // 使用者插件報錯、不覆蓋第一方。呼叫端可傳 pluginsDirs(陣列)完全指定;
    // 傳字串或未傳時,使用者目錄接在第一方目錄之後
    const firstPartyDir = settings.values.firstPartyDir;
    const userDir = settings.values.pluginsDir;
    const pluginsDirs = options.pluginsDirs ?? [firstPartyDir, userDir];
    const plugins = options.plugins ?? new PluginLoader({
        pluginsDir: pluginsDirs,
        hub,
        demuxer,
        userService,
        services,
        gates,
        gateway,                        // 訊息管線入口:插件的 ctx.forward(遠端平台的訊息走完整管線)
        // 插件可見的內核服務白名單(預設僅 logger);部署端得以 publicServices 明確擴充
        publicServices: options.publicServices ?? DEFAULT_PUBLIC_SERVICES,
        // 插件的日誌(ctx.log)經內核的日誌器:同一個等級設定與輸出串流
        log: (line, level) => logger.log(line, PLUGIN_LOG_LEVELS.has(level) ? level : 'info'),
        config
    });
    services.register('plugins', plugins);

    // 允許呼叫端透過 options.services 覆寫或註冊額外服務
    if (options.services && typeof options.services === 'object') {
        for (const [name, spec] of Object.entries(options.services)) {
            if (spec && typeof spec === 'object' && 'instance' in spec) {
                services.register(name, spec.instance, {
                    start: spec.start ?? null,
                    dispose: spec.dispose ?? null,
                    replace: true
                });
            } else {
                services.register(name, spec, { replace: true });
            }
        }
    }

    const stopHooks = options.stopHooks && typeof options.stopHooks === 'object' ? options.stopHooks : null;
    const adapters = [];
    let started = false;
    let startPromise = null;                // 進行中的啟動(並行的 start() 呼叫共用同一個)
    let stopPromise = null;
    let phase = 'created';                  // created → starting → running → stopping → stopped
    let runningSince = null;
    let lastStop = null;                    // 最近一次關機的紀錄:原因、是否乾淨、逾時的步驟、耗時(status().guards.lastStop)
    let received = 0;                       // 經接入層收到的訊息總數(admission counter,關機 drain 用)

    // 唯讀的狀態摘要(部署端判讀健康用;手冊「健康狀態」一章):階段、計數、識別碼與時間 ——
    // 沒有訊息內容、作者、頻道名,也沒有錯誤訊息本身(那些只在日誌裡)。
    // components 是各插件經 ctx.provideStatus 公開的部分:核心只是轉述,不解釋其內容;
    // 插件的函式拋錯或回傳的不是普通物件(或太大,上限 16 KiB)時,這一部分只留一個標記,其餘照常
    const MAX_COMPONENT_JSON = 16 * 1024;
    function status() {
        const components = {};
        for (const [id, provider] of plugins.statusProviders?.() ?? []) {
            try {
                const value = provider();
                const json = JSON.stringify(value);
                if (value === null || typeof value !== 'object' || Array.isArray(value)) components[id] = { invalid: true };
                else if (json.length > MAX_COMPONENT_JSON) components[id] = { oversized: true };
                else components[id] = value;
            } catch {
                components[id] = { unavailable: true };
            }
        }
        return {
            phase,
            uptimeMs: runningSince === null ? 0 : Date.now() - runningSince,
            versions: VERSIONS,          // 執行中這顆核心的版本:ANCP、插件 API、版次(見 docs/versioning.md)
            plugins: {
                loaded: plugins.list().map(p => p.id),
                failed: plugins.errors?.length ?? 0
            },
            endpoints: hub.status?.() ?? null,
            gates: gates.status?.() ?? null,
            persist: demuxer.persistStatus?.() ?? null,
            guards: {
                strategyTimeouts: demuxer.strategyTimeouts ?? 0,   // 非同步分群策略逾時、退回內建規則的次數(累計)
                lastStop: lastStop === null ? null : {
                    reason: lastStop.reason,
                    clean: lastStop.clean,
                    timedOutSteps: [...lastStop.timedOutSteps],
                    durationMs: lastStop.durationMs
                }
            },
            components
        };
    }

    // 掛載平台接入層(任何實作 MessageCatch 事件契約的物件皆可掛載)
    function attachAdapter(adapter) {
        if (phase === 'stopping' || phase === 'stopped') {
            throw new Up70Error('ERR_UP70_STATE', '核心已關機或正在關機,不能再掛載接入層');
        }
        if (!adapter) throw new Error('attachAdapter: 需要有效的 adapter 實例');
        if (typeof adapter.registerTo === 'function') {
            adapter.registerTo(hub);
        }
        const onMessage = (message) => {
            received++;
            gateway.forward(message).catch(() => {
                logger.error('訊息轉發異常');
            });
        };
        if (typeof adapter.on === 'function') {
            adapter.on('newMessage', onMessage);
        }
        const record = { adapter, onMessage };
        adapters.push(record);
        return () => {
            const idx = adapters.indexOf(record);
            if (idx !== -1) adapters.splice(idx, 1);
            adapter.off?.('newMessage', onMessage);
            adapter.removeListener?.('newMessage', onMessage);
        };
    }

    // 啟動:依註冊序啟動服務 → 載入插件 → running。並行的呼叫共用同一個進行中的啟動;
    // 失敗時回滾(卸載已載入的插件、已啟動的服務逆序釋放)、階段回到 created,可以重試 ——
    // 仍以原始錯誤拒絕(結束碼與日誌不變)。正在關機時不能啟動(ERR_UP70_STATE)
    function start() {
        if (phase === 'stopping' || phase === 'stopped') {
            return Promise.reject(new Up70Error('ERR_UP70_STATE', phase === 'stopping' ? '核心正在關機,不能啟動' : '核心已關機,不能重新啟動'));
        }
        if (startPromise) return startPromise;
        if (started) return Promise.resolve({ plugins: plugins.list() });
        phase = 'starting';
        startPromise = (async () => {
            let servicesStarted = false;
            try {
                await services.startAll(logger);      // 失敗時它自己回滾已啟動的服務
                servicesStarted = true;
                const loaded = await plugins.loadAll();
                // 啟動期間已有人要求關機(phase 已被 stop() 改成 stopping):階段留給 stop(),不收成 running
                if (phase === 'starting') {
                    phase = 'running';
                    runningSince = Date.now();
                    started = true;
                }
                return { plugins: loaded };
            } catch (error) {
                try { await plugins.unloadAll(); } catch (unloadError) { logger.error('啟動回滾:卸載插件異常', unloadError); }
                if (servicesStarted) {
                    try { await services.disposeAll(logger, { capMs: CALLBACK_CAP_MS }); } catch (disposeError) { logger.error('啟動回滾:釋放服務異常', disposeError); }
                }
                started = false;
                if (phase === 'starting') phase = 'created';
                throw error;
            } finally {
                startPromise = null;
            }
        })();
        return startPromise;
    }

    async function attempt(errors, task) {
        try { await task(); }
        catch (error) {
            if (error instanceof AggregateError && Array.isArray(error.errors) && error.errors.length) errors.push(...error.errors);
            else errors.push(error);
        }
    }

    // Count admissions, not pending depth: a result can enter and finish
    // entirely between snapshots. Drain-induced flushes do not count.
    function counts() {
        return [received, gateway.workCount ?? 0, userService.workCount ?? 0, hub.workCount ?? 0, demuxer.workCount ?? 0];
    }

    // 等待所有已受理工作靜止:連續兩輪 admission counter 不變才算靜止;各步驟錯誤彙整後一次回報
    async function drain() {
        const errors = [];
        let stable = 0;
        while (stable < 2) {
            const before = counts();
            await attempt(errors, () => demuxer.flushAll());
            await attempt(errors, () => gateway.whenIdle?.());
            await attempt(errors, () => userService.whenIdle?.());
            await attempt(errors, () => hub.drain());
            await attempt(errors, () => demuxer.flushAll());
            stable = counts().every((n, i) => n === before[i]) ? stable + 1 : 0;
        }
        if (errors.length) throw new AggregateError(errors, 'Kernel drain failed');
    }

    // 確定性關機(防重入)。順序依賴次序:
    //   通知插件收手 → 停接輸入(pauseIncoming) → stopHooks.quiesce → 排空管線與端點 → stopHooks.drainExternal
    //   → 再排空 → 解除監聽 → 卸載插件 → 落盤 → 逆序釋放服務 → 最後關閉接入層
    // 期限:總期限 = options.timeoutMs ?? 設定表的 stopTimeoutMs(毫秒;0 = 不限時)。每個步驟以剩餘期限為界 ——
    // 逾時就記下步驟名、跳過,走完其餘收尾;每個插件回呼與服務釋放另以 1 秒為限(CALLBACK_CAP_MS)。
    // 落盤失敗與清理錯誤不中斷後續收尾:全部走完後以 AggregateError 拒絕(保留 code/details)。
    // 全部乾淨才進 stopped;否則階段停在 stopping。關機時碰到進行中的啟動:先等它底定。
    function stop(reason = 'stop', options = {}) {
        if (stopPromise) return stopPromise;
        const given = typeof reason === 'object' && reason !== null ? reason : null;
        const reasonText = String(given ? (given.reason ?? 'stop') : reason);
        const optionBox = { ...(options && typeof options === 'object' ? options : {}) };
        if (given) {
            if (given.deadline !== undefined) optionBox.deadline = given.deadline;
            if (given.timeoutMs !== undefined) optionBox.timeoutMs = given.timeoutMs;
        }
        const timeoutMs = optionBox.timeoutMs;
        if (timeoutMs !== undefined && !(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0)) {
            return Promise.reject(new TypeError('stop: timeoutMs 必須是 0 以上的數字'));
        }
        const budget = timeoutMs ?? settings.values.stopTimeoutMs;
        const began = Date.now();
        const context = { reason: reasonText, deadline: optionBox.deadline !== undefined ? optionBox.deadline : (budget > 0 ? began + budget : null) };
        phase = 'stopping';
        runningSince = null;
        stopPromise = Promise.resolve().then(async () => {
            const deadline = startDeadline(budget);
            const timedOutSteps = [];
            const errors = [];
            let persistError = null;
            const addTimedOut = name => { if (!timedOutSteps.includes(name)) timedOutSteps.push(name); };
            const capForCallback = () => {
                const left = deadline.remaining();
                return left === Infinity ? CALLBACK_CAP_MS : Math.min(CALLBACK_CAP_MS, left);
            };
            // 一個收尾步驟:以剩餘期限為界。逾時 → 記下步驟、記一行日誌、回 null;其他錯誤 → 回傳給呼叫端決定
            const bounded = async (name, fn) => {
                try {
                    const alsoTimedOut = await raceDeadline(fn, deadline.remaining(),
                        () => new Up70Error('ERR_UP70_STOP_TIMEOUT', `收尾步驟逾時:${name}`, { step: name, timeoutMs: budget }));
                    if (alsoTimedOut > 0) addTimedOut(name);        // 步驟走完,但其中有回呼超過各自的 1 秒上限
                    return null;
                } catch (error) {
                    if (error?.code === 'ERR_UP70_STOP_TIMEOUT') {
                        addTimedOut(name);
                        logger.error(`收尾步驟逾時(${name},已用 ${deadline.elapsed()} 毫秒)`);
                        return null;
                    }
                    return error;
                }
            };
            const collect = error => { if (error) errors.push(error); };
            const flushStep = async name => {
                const error = await bounded(name, () => demuxer.flushAll(deadline.remaining()));
                if (error) {
                    if (error?.code === 'ERR_UP70_PERSIST_TIMEOUT') addTimedOut(name);
                    else {
                        if (!persistError) persistError = error;
                        errors.push(error);
                    }
                }
            };
            logger.debug(`開始收尾(${reasonText})`);
            if (startPromise) {
                let outcome = 'ok';
                try {
                    await raceDeadline(startPromise, deadline.remaining(), () => new Up70Error('ERR_UP70_STOP_TIMEOUT', '等待啟動逾時'));
                } catch (error) {
                    if (error?.code === 'ERR_UP70_STOP_TIMEOUT') {
                        addTimedOut('start');
                        logger.error(`收尾步驟逾時(start,已用 ${deadline.elapsed()} 毫秒)`);
                    } else outcome = 'failed';
                }
                if (outcome === 'failed') {
                    // 啟動失敗:它的回滾已經卸載插件、釋放服務;這裡只把階段收掉
                    started = false;
                    phase = 'stopped';
                    lastStop = { reason: reasonText, clean: true, timedOutSteps: [], durationMs: Date.now() - began };
                    return;
                }
            }
            { const error = await bounded('notifyStopping', () => plugins.notifyStopping?.(reasonText, { capMs: capForCallback() }));
              if (error) logger.error('關機預告異常', error); }

            const closing = adapters.splice(0);
            const unique = [...new Set(closing.map(record => record.adapter))];
            for (const adapter of unique) collect(await bounded('pauseIncoming', () => adapter.pauseIncoming?.()));
            collect(await bounded('quiesce', () => stopHooks?.quiesce?.(context)));

            const drainPipeline = async () => {
                await flushStep('flush');
                collect(await bounded('gateway', () => gateway.whenIdle?.()));
                collect(await bounded('userService', () => userService.whenIdle?.()));
                collect(await bounded('endpoints', () => hub.drain()));
                await flushStep('flush');
            };
            await drainPipeline();
            if (typeof stopHooks?.drainExternal === 'function') {
                collect(await bounded('drainExternal', () => stopHooks.drainExternal(context)));
                await drainPipeline();
            }

            // 兩個 drain 都完成後才解除監聽:排空期間 adapter 仍能送出 late report
            for (const { adapter, onMessage } of closing) {
                await bounded('detach', () => {
                    adapter.off?.('newMessage', onMessage);
                    adapter.removeListener?.('newMessage', onMessage);
                });
            }
            { const error = await bounded('unload', () => plugins.unloadAll({ capMs: capForCallback(), errors })); if (error) errors.push(error); }
            await flushStep('flush');
            { const error = await bounded('dispose', () => services.disposeAll(logger, { capMs: capForCallback(), errors })); if (error) errors.push(error); }
            {
                await bounded('adapters', async () => {
                    for (const adapter of unique) {
                        try {
                            if (typeof adapter.close === 'function') await adapter.close();
                            else adapter.rl?.close?.();
                        } catch (closeError) { errors.push(closeError); }
                    }
                });
            }

            started = false;
            const clean = timedOutSteps.length === 0 && errors.length === 0 && persistError === null;
            lastStop = { reason: reasonText, clean, timedOutSteps: [...timedOutSteps], durationMs: Date.now() - began };
            if (clean) { phase = 'stopped'; return; }
            const all = [...errors];
            if (timedOutSteps.length > 0) {
                all.push(new Up70Error('ERR_UP70_STOP_TIMEOUT', `關機收尾逾時:${timedOutSteps.join(', ')}`, { steps: [...timedOutSteps], timeoutMs: budget }));
            }
            const failure = new AggregateError(all, `關機收尾失敗:${timedOutSteps.length > 0 ? timedOutSteps.join(', ') : `${all.length} 項`}`);
            failure.code = persistError?.code ?? (timedOutSteps.length > 0 ? 'ERR_UP70_STOP_TIMEOUT' : 'ERR_UP70_STOP_FAILED');
            if (timedOutSteps.length > 0) failure.details = Object.freeze({ steps: [...timedOutSteps], timeoutMs: budget });
            throw failure;
        });
        return stopPromise;
    }

    return {
        services,
        logger,
        store,
        hub,
        userService,
        gates,
        gateway,
        demuxer,
        plugins,
        dataDir,
        settings: settings.values,    // 這顆內核的有效設定(以選項名為鍵;唯讀)
        status,                      // 唯讀的狀態摘要(階段、計數、識別碼;給部署端判讀健康用)
        attachAdapter,
        start,
        drain,
        stop
    };
}

export default createKernel;
