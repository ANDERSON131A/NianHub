//PluginLoader.js — 插件載入器(Minecraft class loader 式)
// 掃描 PLUGINS_DIR → 動態 import → 驗證 ANCP 宣告 → 給每個插件一個 scoped ctx → setup(ctx)
// 熱重載:全卸載 → 以 query-bust 重新 import(模組快取失效)→ 重新 setup
// 內核對插件內容零認知:只驗證「協議相容」與「id 唯一」,其餘不管
// manifest 的中繼資料(version / description / capabilities)只驗形狀、只做記錄 ——
// 供插件清冊與文件使用,核心不據此限制插件

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import PluginContext, { PLUGIN_CAPABILITIES } from './PluginContext.js';
import { fallbackLogger } from '../Logger.js';
import { raceDeadline } from '../deadline.js';
import { Up70Error } from '../errors.js';

export { DEFAULT_PUBLIC_SERVICES } from './PluginContext.js';

const PLUGIN_EXT = new Set(['.mjs', '.js']);
const MAJOR = v => String(v).split('.')[0];

// 讀取 manifest 的選填中繼資料(version / description / capabilities)。載入器與文件產生器共用這一份實作:
// 兩邊對「什麼是合格的 manifest」必須有完全相同的答案,文件才可能與程式同步。
// 純函數:不改輸入、不做任何 I/O。capabilities 保留宣告順序、去除重複;
// unknown 是不在 PLUGIN_CAPABILITIES 詞彙內的名字(同樣去重、保序),不屬於 capabilities ——
// 未知的能力名一律略過、永不因此拒絕載入(與「未知的鍵一律略過」同一原則)
export function readManifestMeta(plugin) {
    const version = plugin.version ?? '0.0.0';
    if (typeof version !== 'string') throw new Error('version 須為字串');
    const description = plugin.description ?? '';
    if (typeof description !== 'string') throw new Error('description 須為字串');
    const capabilities = [];
    const unknown = [];
    if (plugin.capabilities !== undefined) {
        if (!Array.isArray(plugin.capabilities)
            || plugin.capabilities.some(name => typeof name !== 'string' || name.length === 0)) {
            throw new Error('capabilities 須為字串陣列');
        }
        const seen = new Set();
        for (const name of plugin.capabilities) {
            if (seen.has(name)) continue;
            seen.add(name);
            (Object.hasOwn(PLUGIN_CAPABILITIES, name) ? capabilities : unknown).push(name);
        }
    }
    return { version, description, capabilities, unknown };
}

export class PluginLoader {
    // pluginsDir:單一目錄或目錄陣列。陣列時依序掃描、依序載入 —— 排在前面的目錄先載入,
    // id 衝突時後載入者報錯、不覆蓋(第一方插件因此享有優先權)。
    // log(line, level):插件與載入器的日誌出口;未提供時走預設日誌器(createKernel 會注入內核的日誌器)
    constructor({ pluginsDir = './plugins', hub, demuxer, userService = null, services = null, publicServices = null, gates = null, gateway = null, log = null, config = process.env }) {
        this.pluginsDirs = (Array.isArray(pluginsDir) ? pluginsDir : [pluginsDir])
            .filter(dir => typeof dir === 'string' && dir.length > 0);
        this.pluginsDir = this.pluginsDirs[0] ?? './plugins';   // 相容:第一個目錄
        this.hub = hub;
        this.demuxer = demuxer;
        this.userService = userService;
        this.services = services;
        this.publicServices = publicServices;
        this.gates = gates;
        this.gateway = gateway;       // 訊息管線入口(ctx.forward)
        this.log = log ?? fallbackLogger('kernel').log;
        this.config = config;
        this.loaded = new Map();      // pluginId → { mod, ctx, file }
        this.errors = [];
    }

    // 掃描並載入全部插件;單一插件失敗不影響其他插件
    async loadAll() {
        await this.unloadAll();
        const files = this._scan();
        for (const file of files) {
            try { await this._loadOne(file); }
            catch (error) {
                this.errors.push({ file: path.basename(file), message: error?.message ?? String(error) });
                this.log(`[PluginLoader] 載入失敗 ${path.basename(file)}: ${error?.message ?? error}`, 'error');
            }
        }
        return this.list();
    }

    // 熱重載:卸載全部 → 重掃
    async reload() { return this.loadAll(); }

    // 關機預告(kernel.stop() 的第一步):依載入順序通知每個插件收手。單一插件的回呼失敗不影響其他插件。
    // capMs:每個回呼的期限上限(毫秒;預設不限時 —— kernel.stop() 傳入 1 秒上限)。回傳逾時的回呼數
    async notifyStopping(reason = 'stop', { capMs = Infinity } = {}) {
        let timedOut = 0;
        for (const { ctx } of this.loaded.values()) timedOut += await ctx._runStoppings(reason, capMs);
        return timedOut;
    }

    // 卸載全部。capMs:teardown / onTeardown 每個回呼的期限上限(毫秒;預設不限時 ——
    // 熱重載與 setup 失敗回滾維持原樣;kernel.stop() 傳入 1 秒上限,卡住的回呼不擋其他插件與服務釋放)。
    // 回傳逾時的回呼數。errors:kernel.stop() 提供的收集陣列;有它時非逾時錯誤也 push 進去讓關機回報失敗
    async unloadAll({ capMs = Infinity, errors = null } = {}) {
        let timedOut = 0;
        for (const { mod, ctx } of this.loaded.values()) {
            // 先執行插件層級 teardown 與 onTeardown 回呼(關閉 server / timer),再註銷端點
            if (typeof mod.teardown === 'function') {
                try {
                    await raceDeadline(() => mod.teardown(ctx), capMs, () => new Up70Error('ERR_UP70_STOP_TIMEOUT', `插件 ${mod.id} 的 teardown 逾時`));
                } catch (error) {
                    if (error?.code === 'ERR_UP70_STOP_TIMEOUT') { timedOut++; this.log(`[PluginLoader] teardown 逾時 ${mod.id}(${capMs}ms)`, 'error'); }
                    else if (Array.isArray(errors)) errors.push(error);
                    else this.log(`[PluginLoader] teardown 失敗 ${mod.id}: ${error?.message ?? error}`, 'error');
                }
            }
            timedOut += await ctx._runTeardowns(capMs, errors);
            await this._release(ctx, errors);
        }
        this.loaded.clear();
        this.errors = [];
        return timedOut;
    }

    list() {
        return [...this.loaded.values()].map(p => ({
            id: p.mod.id, ancp: p.mod.ancp,
            version: p.meta.version, description: p.meta.description, capabilities: [...p.meta.capabilities],
            endpoints: p.ctx.registeredEndpointIds,
            gates: [...p.ctx.registeredGateIds],
            audit: p.ctx.capabilityAudit([].concat(p.meta.capabilities))
        }));
    }

    // 有向部署端公開狀態的插件:pluginId → 取狀態的函式(ctx.provideStatus 登記的;卸載後就不在清單上)
    statusProviders() {
        return [...this.loaded.values()]
            .filter(p => typeof p.ctx._statusProvider === 'function')
            .map(p => [p.mod.id, p.ctx._statusProvider]);
    }

    // 註銷插件登記的端點與閘門(卸載、setup 失敗回滾共用):插件離開後不留半套
    async _release(ctx, errors = null) {
        for (const id of [...ctx.registeredEndpointIds]) await this.hub.unregister(id, errors);
        ctx.registeredEndpointIds.length = 0;
        for (const id of [...ctx.registeredGateIds]) {
            try { this.gates?.unregister(id); }
            catch (error) { if (Array.isArray(errors)) errors.push(error); else throw error; }
        }
        ctx.registeredGateIds.length = 0;
        // 這支插件提供著分群策略:退回建構時的策略(卸載、熱重載與 setup 失敗回滾共用)
        if (ctx._strategyProvided) {
            ctx._strategyProvided = false;
            this.demuxer.resetStrategy();
        }
    }

    // 依序掃描每個目錄(頂層、.mjs/.js、不遞迴、目錄內字母排序);目錄不存在即略過
    _scan() {
        const files = [];
        for (const dir of this.pluginsDirs) {
            if (!fs.existsSync(dir)) continue;
            const found = fs.readdirSync(dir)
                .filter(f => PLUGIN_EXT.has(path.extname(f)))
                .sort()
                .map(f => path.join(dir, f));
            files.push(...found);
        }
        return files;
    }

    async _loadOne(file) {
        const url = pathToFileURL(path.resolve(file)).href;
        let mod;
        try {
            // query-bust:確保 reload 時重新執行模組(繞過 ESM 模組快取)。
            // webpackIgnore:插件是執行期才出現的檔案,打包器不得接管這個 import ——
            // 被接管後它會編成「永遠找不到模組」的空殼,bundle 就載不了任何插件
            // (對原生 Node 而言只是註解;build.sh 的冒煙測試守著這一點)
            mod = await import(/* webpackIgnore: true */ `${url}?t=${Date.now()}`);
        } catch (error) {
            throw new Error(`import 失敗: ${error?.message ?? error}`);
        }

        const plugin = mod.default ?? mod;
        if (!plugin || typeof plugin !== 'object') throw new Error('缺少 default export');
        if (!plugin.id || typeof plugin.id !== 'string') throw new Error('缺少字串 id');
        if (!plugin.ancp) throw new Error('缺少 ancp 版本宣告');
        if (MAJOR(plugin.ancp) !== MAJOR(this.config.__ANCP_MAJOR__ ?? '1')) {
            throw new Error(`ANCP 主版本不相容(插件 ${plugin.ancp})`);
        }
        if (typeof plugin.setup !== 'function') throw new Error('缺少 setup(ctx)');
        if (this.loaded.has(plugin.id)) throw new Error(`插件 id 重複 "${plugin.id}"`);

        // 中繼資料與其他 manifest 檢查一起驗證:不合格的 manifest 永遠不執行 setup。
        // 未知的能力名只記錄一行、照樣載入 —— 宣告不會把插件擋下來
        const meta = readManifestMeta(plugin);
        for (const name of meta.unknown) {
            this.log(`[PluginLoader] ${plugin.id} 宣告了未知的能力 "${name}"(已略過;可用:${Object.keys(PLUGIN_CAPABILITIES).join(' / ')})`);
        }

        const ctx = new PluginContext({
            pluginId: plugin.id, hub: this.hub, demuxer: this.demuxer,
            userService: this.userService, services: this.services, publicServices: this.publicServices,
            gates: this.gates, gateway: this.gateway, log: this.log, config: this.config
        });

        try {
            await plugin.setup(ctx);
        } catch (error) {
            // setup 中途失敗:清理已註冊回呼並回滾端點與閘門,保持內核乾淨狀態
            await ctx._runTeardowns();
            await this._release(ctx);
            throw new Error(`setup 拋錯: ${error?.message ?? error}`);
        }

        this.loaded.set(plugin.id, { mod: plugin, ctx, file, meta });
        this.log(`[PluginLoader] 已載入 ${plugin.id}(ancp ${plugin.ancp},${ctx.registeredEndpointIds.length} 個端點${ctx.registeredGateIds.length ? `,${ctx.registeredGateIds.length} 個閘門` : ''}${ctx._strategyProvided ? ',提供分群策略' : ''})`);
    }
}

export default PluginLoader;
