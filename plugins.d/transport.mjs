// transport.mjs — 第一方傳輸插件:讓另一個進程(本機子進程或網路對端、任何語言)成為內核的一等端點
//
// 定位與邊界:
//   - 這是一支第一方插件(進版控、隨內核發布)。內核只含純資料的協議(ctx.transport:幀編解碼 + 連線階段);
//     位元組流的來源(子進程、socket、HTTP 橋)與連線監督全在這裡。
//   - 只靠公開的 ctx API 運作:ctx.registerEndpoint / unregisterEndpoint(遠端端點的本地代理)、
//     ctx.forward(遠端平台的入向訊息)、ctx.appendTopicEntry(寫回)、ctx.reply(直接回覆)、ctx.transport。
//   - 設定在 setup 時讀取一次(環境變數,見 parseConfig);之後不再讀。
//   - 未設定 = 待命:沒有任何連結、零端點、零計時器。乾跑(UP70_DRY_RUN=1)下完全不啟動 ——
//     唯讀守衛看不到子進程與原生 socket 內的對外行為,所以傳輸層在乾跑下一律不動。
//   - 信任:stdio 子進程由本端拉起,視為受信任;網路傳輸(CONNECT / LISTEN / HTTP)必須設定
//     UP70_TRANSPORT_TOKEN —— 未設定即拒絕啟動並說明原因。
//   - 傳輸模組(transport/stdio.js、net.js、http.js)只在有對應設定時才於執行期載入;
//     這個目錄不進 bundle,部署時與本檔一起帶走。

import { assertTransport } from './transport/contract.js';
import { Supervisor } from './transport/supervisor.js';
import { EntryDedupe, TransportLink } from './transport/proxy.js';

export const DEFAULTS = Object.freeze({
    heartbeatMs: 10000,       // 心跳間隔(0 = 關閉)
    ackTimeoutMs: 30000,      // 派送回執的期限
    restartMax: 5,            // 連續失敗後的重連上限
    httpHost: '127.0.0.1',
    httpPort: 7080
});

const FACTORIES = Object.freeze({ stdio: 'createStdioTransport', net: 'createNetTransport', http: 'createHttpTransport' });
const trimmed = value => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : '');

// 非負整數的環境變數值;空白或未設定回到預設值
function integer(name, value, fallback, { min = 0 } = {}) {
    if (value === undefined || value === null || String(value).trim() === '') return fallback;
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < min) {
        throw new Error(`${name} 必須是${min > 0 ? '正' : '非負'}整數(收到 "${value}")`);
    }
    return n;
}

// UP70_TRANSPORT_WORKERS:「名稱=指令 參數 …;名稱=指令 參數 …」(名稱不可重複;參數以空白分隔)
export function parseWorkers(raw) {
    const workers = [];
    for (const part of String(raw ?? '').split(';')) {
        const text = part.trim();
        if (!text) continue;
        const eq = text.indexOf('=');
        const name = eq === -1 ? '' : text.slice(0, eq).trim();
        const commandLine = eq === -1 ? '' : text.slice(eq + 1).trim();
        if (!/^[A-Za-z0-9_.-]+$/.test(name) || !commandLine) {
            throw new Error(`UP70_TRANSPORT_WORKERS 的項目格式為「名稱=指令 參數…」(收到 "${text}")`);
        }
        if (workers.some(w => w.name === name)) {
            throw new Error(`UP70_TRANSPORT_WORKERS 的名稱重複:"${name}"`);
        }
        const [command, ...args] = commandLine.split(/\s+/);
        workers.push({ name, command, args });
    }
    return workers;
}

// 環境變數 → 傳輸設定。每一條連結:{ name, kind(stdio / net / http), spec(傳輸 factory 的 spec), network(是否需要 token) }
export function parseConfig(env = process.env) {
    const connect = trimmed(env.UP70_TRANSPORT_CONNECT);
    const listen = trimmed(env.UP70_TRANSPORT_LISTEN);
    const http = trimmed(env.UP70_TRANSPORT_HTTP).toLowerCase();
    const url = trimmed(env.UP70_TRANSPORT_HTTP_URL);

    const links = [];
    for (const spec of parseWorkers(env.UP70_TRANSPORT_WORKERS)) {
        links.push({ name: `stdio:${spec.name}`, kind: 'stdio', spec, network: false });
    }
    if (connect) links.push({ name: `connect:${connect}`, kind: 'net', spec: { name: 'connect', connect }, network: true });
    if (listen) links.push({ name: `listen:${listen}`, kind: 'net', spec: { name: 'listen', listen }, network: true });
    if (http) {
        if (http !== 'server' && http !== 'client') {
            throw new Error(`UP70_TRANSPORT_HTTP 必須是 server 或 client(收到 "${http}")`);
        }
        if (http === 'client' && !url) {
            throw new Error('UP70_TRANSPORT_HTTP=client 需要 UP70_TRANSPORT_HTTP_URL(例 http://127.0.0.1:7080)');
        }
        links.push({
            name: `http:${http}`, kind: 'http', network: true,
            spec: {
                name: 'http', mode: http, url: url || undefined,
                host: trimmed(env.UP70_TRANSPORT_HTTP_HOST) || DEFAULTS.httpHost,
                port: integer('UP70_TRANSPORT_HTTP_PORT', env.UP70_TRANSPORT_HTTP_PORT, DEFAULTS.httpPort, { min: 1 })
            }
        });
    }

    return {
        links,
        token: trimmed(env.UP70_TRANSPORT_TOKEN),
        heartbeatMs: integer('UP70_TRANSPORT_HEARTBEAT_MS', env.UP70_TRANSPORT_HEARTBEAT_MS, DEFAULTS.heartbeatMs),
        ackTimeoutMs: integer('UP70_TRANSPORT_ACK_TIMEOUT_MS', env.UP70_TRANSPORT_ACK_TIMEOUT_MS, DEFAULTS.ackTimeoutMs, { min: 1 }),
        restartMax: integer('UP70_TRANSPORT_RESTART_MAX', env.UP70_TRANSPORT_RESTART_MAX, DEFAULTS.restartMax)
    };
}

// 預設的傳輸載入:plugins.d/transport/<kind>.js 於執行期載入(與本檔同一目錄,不進 bundle)
async function loadTransportModule(kind, spec, options) {
    const url = new URL(`./transport/${kind}.js`, import.meta.url).href;
    const mod = await import(/* webpackIgnore: true */ url);
    const factory = mod[FACTORIES[kind]];
    if (typeof factory !== 'function') throw new Error(`傳輸模組 ${url} 缺少 ${FACTORIES[kind]}`);
    return factory(spec, options);
}

// 傳輸插件本體。loadTransport 可注入(測試以記憶體雙工流代替真實的子進程與 socket),
// supervisorOptions 覆寫監督者的重連參數
export function createTransportPlugin({ loadTransport = loadTransportModule, supervisorOptions = {} } = {}) {
    let supervisor = null;
    return {
        id: 'transport',
        ancp: '1.0',
        version: '1.0.0',
        description: '第一方傳輸插件:stdio / net / http 傳輸、遠端端點的本地代理與連線監督',
        capabilities: ['endpoints', 'forward', 'reply', 'topics', 'transport', 'services', 'status'],
        async setup(ctx) {
            // 乾跑:傳輸層完全不啟動(設定也不解析 —— 乾跑不該因為傳輸設定而有任何動作)
            if (String(ctx.config.UP70_DRY_RUN ?? '') === '1') {
                ctx.log('乾跑模式:傳輸層不啟動');
                ctx.provideStatus(() => ({ mode: 'dry-run', links: [] }));
                return;
            }
            const config = parseConfig(ctx.config);
            if (config.links.length === 0) {
                ctx.log('未設定傳輸(UP70_TRANSPORT_WORKERS / CONNECT / LISTEN / HTTP):傳輸層待命');
                ctx.provideStatus(() => ({ mode: 'standby', links: [] }));
                return;
            }
            if (config.links.some(link => link.network) && !config.token) {
                throw new Error('網路傳輸必須設定 UP70_TRANSPORT_TOKEN(共用密鑰)—— 未設定即拒絕啟動');
            }

            const logger = ctx.services.get('logger');
            const log = line => logger?.debug(`[transport] ${line}`);
            const warn = line => (logger ? logger.warn(`[transport] ${line}`) : ctx.log(`[transport] ${line}`));

            // 建立每一條連結;中途失敗時,已建立的傳輸一律停掉再回報
            const dedupe = new EntryDedupe();
            const links = [];
            try {
                for (const { name, kind, spec, network } of config.links) {
                    const transport = assertTransport(
                        await loadTransport(kind, spec, { logger, token: network ? config.token : null }), `連結 ${name} 的傳輸`);
                    const link = new TransportLink({ ctx, name, dedupe, log, warn });
                    links.push({
                        name, transport, network,
                        onSession: session => link.attach(session),
                        onOpen: (session, peer) => link.online(peer),
                        onClose: () => link.detach()
                    });
                    ctx.log(`傳輸連結 ${name}:${transport.label}`);
                }
            } catch (error) {
                await Promise.all(links.map(({ transport }) => transport.stop().catch(() => { /* 建立失敗的連結 */ })));
                throw error;
            }

            supervisor = new Supervisor({
                ...supervisorOptions,
                links, log, warn, restartMax: config.restartMax,
                makeSession: (link, stream) => new ctx.transport.AncpSession({
                    stream,
                    heartbeatMs: config.heartbeatMs,
                    ackTimeoutMs: config.ackTimeoutMs,
                    token: link.network ? config.token : null,       // stdio 子進程受信任;網路傳輸在交握時驗證 token
                    log
                })
            });
            supervisor.startAll();                                   // 連線在背景成立,不擋內核開機
            ctx.onTeardown(() => supervisor?.stopAll());
            // 連結的現況公開給部署端(各連結的狀態、重連與斷線次數、對端的服務、心跳的來回時間)
            const current = supervisor;
            ctx.provideStatus(() => ({ mode: 'active', links: current.status() }));
        },

        // 熱重載與關機:停掉所有連結(與 onTeardown 重複呼叫時為無操作)
        async teardown() {
            await supervisor?.stopAll();
            supervisor = null;
        }
    };
}

export default createTransportPlugin();
