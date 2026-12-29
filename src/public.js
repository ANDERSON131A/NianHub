// public.js — 套件的公開入口:別的專案以套件名稱匯入(import 'up70')拿到的就是這裡轉匯出的成員
// 只轉匯出公開介面 —— 建立內核、兩種儲存層、內建的分群策略與工具箱、傳輸層的協議函式庫、
// 日誌器、版本常數與錯誤類別。內部模組不經由這裡:入口與型別宣告(types/index.d.ts)的成員
// 由 tools/gen-docs.mjs --check 與程式雙向核對,少一個或多一個都不同步。
// 這裡只做轉匯出:沒有任何程式在載入時執行,匯入本模組不會建立核心、不讀 .env、不碰檔案系統

export { createKernel, ServiceRegistry, KERNEL_OPTIONS, DEMUXER_OPTIONS_FREE } from './core/Kernel.js';
export { default } from './core/Kernel.js';
export { VERSIONS } from './core/versions.js';
export { createAgentRuntime, scriptAdapter, parseTrigger, repliesToAgent, controlVerb,
    validateArgs, splitText, mentionPattern } from '../plugins.d/agent/Runtime.js';
export { FileTopicStore, MemoryTopicStore } from './core/context/TopicStore.js';
export {
    DefaultRoutingStrategy, ROUTING_DEFAULTS, DECISION_KINDS, ROUTING_KIT, checkStrategy
} from './core/context/RoutingStrategy.js';
export * from './core/transport/index.js';
export { createLogger, LOG_LEVELS } from './core/Logger.js';
export { SettingsError } from './core/settings.js';
export { Up70Error } from './core/errors.js';
export {
    PLUGIN_API_VERSION, PLUGIN_CAPABILITIES, DEFAULT_PUBLIC_SERVICES
} from './core/plugins/PluginContext.js';
export { ANCP_VERSION } from './core/endpoints/Endpoint.js';
// 宿主與接入層共用的核心資料形狀(ancraftbot 等以套件名稱嵌入的專案使用)
export { default as MessageCatch } from './core/MessageCatch.js';
export { default as PlatformEndpoint } from './core/endpoints/PlatformEndpoint.js';
export { ACTIVITY_KIND } from './core/box/entryFields.js';
export { atomicWrite } from './core/box/atomicWrite.js';
export { default as ContextBoxFile } from './core/box/ContextBoxFile.js';
export { default as EndpointsHub } from './core/endpoints/EndpointsHub.js';
export { default as MockCliCatch } from './adapters/mock-cli/MockCliCatch.js';
