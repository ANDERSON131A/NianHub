// versions.js — 核心的版本常數彙集(唯讀):執行中的核心在哪幾個版本上,從這裡一次看全
// 各常數的定義處不動(ANCP、插件 API 與版次由各自的模組持有),這裡只轉錄 —— kernel.status().versions
// 與套件入口的 VERSIONS 都從這裡取。每一個版本怎麼變、什麼算相容,見 docs/versioning.md
import { ANCP_VERSION } from './endpoints/Endpoint.js';
import { ANCP_MAJOR, FRAME, LAYOUT_VERSION } from './transport/protocol.js';
import { PLUGIN_API_VERSION } from './plugins/PluginContext.js';

export const VERSIONS = Object.freeze({
    ancp: ANCP_VERSION,                 // ANCP 的版本:插件 manifest 的 ancp、ctx.ancp('1.0' = 主版本 1)
    ancpMajor: ANCP_MAJOR,              // wire 交握檢查的主版本
    pluginApi: PLUGIN_API_VERSION,      // 插件 API 的次版本(ctx.api)
    layout: LAYOUT_VERSION,             // 本版寫入的版次:wire 幀(對舊對端仍寫版次 1);落盤檔的版次同為 2(box/ContextBoxFile.js)
    frames: Object.keys(FRAME).length   // 控制幀的型別數
});
