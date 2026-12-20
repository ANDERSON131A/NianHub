//PluginContext.js — 每個插件專屬的作用域服務面
// 插件只能透過 ctx 觸碰內核:看不到其他插件、拿不到內核內部物件
// ctx 只提供「內核能力」(讀話題 / 查詢與匯出 / 寫 entry / 手動搬移 / 序列化 / 註冊端點 / 發出活動 / 閘門 / 直接回覆 / 日誌 /
// 訊息管線入口 / 傳輸協議),不提供任何特定外部服務的知識 —— 那是插件自己的事

import Endpoint from '../endpoints/Endpoint.js';
import { ANCP_VERSION } from '../endpoints/Endpoint.js';
import { ACTIVITY_KIND, pickEntryExt, validateActivity, validateAudience, validateMeta } from '../box/entryFields.js';
import { EXPORT_FORMATS, topicToMarkdown, topicToJson } from '../context/topicQuery.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import TRANSPORT_API from '../transport/index.js';
import { raceDeadline } from '../deadline.js';
import { Up70Error } from '../errors.js';

// 1.10:ctx.provideStrategy(strategy) —— 插件提供分群策略:換掉「這則訊息該落在哪裡、這個話題該怎麼拆」的答案來源
// 1.9:ctx.activitiesSince(channelId, sinceTs, sinceId) —— 4.8 的遠端回補:某頻道游標之後的資訊活動(唯讀)
// 1.8:ctx.appendTopicEntry 的兩條規則(agent.md §11 的 K-d、K-e)—— id 已存在就略過(冪等);
//     在 deliver 之外、沒帶作者標記的寫入一律標記 "<插件 id>:plugin"(原本是未標記,會被當成人類訊息)
// 1.7:ctx.provideStatus(插件向部署端公開自己的狀態與計數;kernel.status().components[pluginId])
// 1.6:ctx.moveTopicEntry(手動歸屬修正:把一則訊息搬到另一話題)
// 1.5:ctx.listChannels(頻道清單)、ctx.searchTopics(搜尋)、ctx.exportTopic(話題 → Markdown / JSON)
// 1.4:ctx.onStopping(關機預告)
// 1.3:ctx.forward(遠端平台的訊息走完整管線)、ctx.registerEndpoint({ direct })、ctx.transport(ANCP §8 的協議函式庫)
export const PLUGIN_API_VERSION = '1.10';

// 預設公開給插件的內核服務白名單:其餘服務(hub / demuxer / plugins / gateway …)屬內核內部物件
export const DEFAULT_PUBLIC_SERVICES = Object.freeze(['logger']);

// 能力宣告詞彙:manifest 的 capabilities 從這裡取名(用於插件清冊與文件;核心不據此限制插件)
export const PLUGIN_CAPABILITIES = Object.freeze({
    endpoints: 'registerEndpoint / unregisterEndpoint',
    gates: 'registerGate / unregisterGate',
    reply: 'reply',
    forward: 'forward',
    ingest: 'ingest',
    activity: 'emitActivity / activitiesSince',
    topics: 'getTopicContext / listTopics / appendTopicEntry / serializeTopic / deserializeTopic / importTopic / listChannels / searchTopics / exportTopic / moveTopicEntry',
    transport: 'transport',
    services: 'services',
    status: 'provideStatus',
    strategy: 'provideStrategy'
});

// 標示「目前正在 deliver 的端點」—— appendTopicEntry 據此標記 authorEndpoint
const currentEndpoint = new AsyncLocalStorage();

export class PluginContext {
    constructor({ pluginId, hub, demuxer, log, config = process.env, userService = null, services = null, publicServices = null, gates = null, gateway = null }) {
        this.pluginId = pluginId;
        this.ancp = ANCP_VERSION;      // 插件據此確認協議版本相容
        this.api = PLUGIN_API_VERSION; // 插件 API 次版本(major.minor)
        this.config = config;          // 環境資料(.env / process.env)—— 機密永不進版控
        this._hub = hub;
        this._demuxer = demuxer;
        this._userService = userService;
        this._gates = gates;           // 閘門登記表(歸檔前的詢問;見 registerGate)
        this._gateway = gateway;       // 訊息管線入口(見 forward)
        this._log = log;
        // 傳輸協議(ANCP §8):幀編解碼、連線階段與訊息的標準形狀。純資料函式庫,原樣開放 ——
        // 跨進程的插件(本機子進程、網路對端)據此與核心說同一種語言
        this.transport = TRANSPORT_API;
        this.registeredEndpointIds = [];
        this.registeredGateIds = [];
        this._usedCapabilities = new Set();          // 實際用到的能力(能力對照;見 capabilityAudit)
        this._teardowns = [];
        this._stoppings = [];
        this._statusProvider = null;
        this._strategyProvided = false;               // 本插件目前提供著分群策略(卸載時退回;見 provideStrategy)
        // 只讀內核服務視圖(白名單):僅公開 publicServices 列出的服務,
        // 維持「插件只能透過 ctx 取得內核能力、拿不到內核內部物件」的隔離原則
        const registry = services ?? null;
        const allowed = new Set(publicServices ?? DEFAULT_PUBLIC_SERVICES);
        const isPublic = name => allowed.has(name) && Boolean(registry?.has?.(name));
        this.services = Object.freeze({
            get: name => (isPublic(name) ? registry.get(name) : undefined),
            has: isPublic,
            list: () => [...allowed].filter(isPublic)
        });
    }

    log(line, level = 'log') { this._log(`[${this.pluginId}] ${line}`, level); }

    // 內部:標記「這個能力真的被用到」—— 能力對照(7.7)的實際側;宣告側是 manifest 的 capabilities
    _use(capability) { this._usedCapabilities.add(capability); }

    // 能力對照(唯讀):宣告與實際使用兩側的差集(7.7;核心只對照、不限制)
    capabilityAudit(declared = []) {
        const used = [...this._usedCapabilities];
        return {
            declared: [...declared],
            used,
            declaredButUnused: declared.filter(name => !used.includes(name)),
            usedButUndeclared: used.filter(name => !declared.includes(name))
        };
    }

    // 註冊插件層級清理函式(熱重載與關機時以 LIFO 順序執行,例如關閉監聽器或計時器)
    onTeardown(fn) {
        if (typeof fn !== 'function') throw new Error('onTeardown: 必須提供函式');
        this._teardowns.push(fn);
    }

    // 關機預告:kernel.stop() 一開始就執行(帶著停止的原因),在排空與落盤之前。
    // 慢端點據此收手 —— 中止進行中的工作,讓端點的序列鏈不必等到期限就靜止。
    // 回呼應該很快返回:核心會等它。只在關機時執行,熱重載不執行(卸載時的收尾靠 teardown / onTeardown)
    onStopping(fn) {
        if (typeof fn !== 'function') throw new Error('onStopping: 必須提供函式');
        this._stoppings.push(fn);
    }

    // 向部署端公開這支插件的狀態:fn() 回傳一個普通物件,放進唯讀的狀態摘要(kernel.status().components[pluginId])。
    // 只放狀態、計數、識別碼與時間 —— 不放訊息內容、作者、頻道名、設定值與錯誤訊息(那些只在日誌裡);
    // 核心在每次取摘要時呼叫它,回傳的物件太大或不是普通物件時只留一個標記。每支插件一個,後登記的取代先前的;
    // 登記之後一直有效,直到這支插件卸載(含熱重載)。fn 拋錯只讓這一部分記成「取不到」,不影響摘要的其餘部分與內核
    provideStatus(fn) {
        this._use('status');
        if (typeof fn !== 'function') throw new Error('provideStatus: 必須提供函式');
        this._statusProvider = fn;
    }

    // 提供分群策略:換掉內核「這則訊息該落在哪裡、這個話題該怎麼拆」的答案來源(插件 API 1.10)。
    // 策略的契約見 docs/architecture.md §3.8 —— 四個成員:params、coverage(terms, topic)、
    // decide(view, msg, terms)(可為非同步)、planSplit(view, topic, index)。狀態機(頻道、索引、落檔、
    // 遷移、持久化)不換,策略不寫狀態:它讀 view,把決定交回解複用器執行。
    // 給物件就直接用;給函式視為工廠 —— 以(完整的路由參數,工具箱)呼叫,回傳策略物件。工具箱是核心的
    // 預設策略與詞彙層(純函數):以內建規則為底、只改一部分的策略從這裡拿,不必引用核心的原始檔。
    // 一顆內核同時只有一個策略:已有別支插件提供時拋錯 —— 這支插件因此載入失敗,先載入的留著;
    // 形狀不合格(缺 params、缺三個函數……)也拋錯。只影響之後的判定:已載入的頻道不重建、已歸檔的
    // entry 不搬動。這支插件卸載(含熱重載)時退回原本的策略;熱重載後重新提供 —— 改策略不必重啟內核
    provideStrategy(strategy) {
        this._use('strategy');
        if (!this._demuxer || typeof this._demuxer.useStrategy !== 'function') {
            throw new Error('provideStrategy: 內核未提供分群策略的接縫');
        }
        const holder = this._demuxer.strategySource;
        if (holder != null && holder !== this.pluginId) {
            throw new Error(`provideStrategy: 分群策略已由插件 "${holder}" 提供(一顆內核同時只有一個策略)`);
        }
        this._demuxer.useStrategy(strategy, this.pluginId);
        this._strategyProvided = true;
        this.log('已提供分群策略');
    }

    // 註銷本插件註冊的單一端點(可傳短名或完整 pluginId:id)
    async unregisterEndpoint(id) {
        const raw = String(id ?? '');
        const full = raw.startsWith(`${this.pluginId}:`) ? raw : `${this.pluginId}:${raw}`;
        const idx = this.registeredEndpointIds.indexOf(full);
        if (idx === -1) return false;
        this.registeredEndpointIds.splice(idx, 1);
        return this._hub.unregister(full);
    }

    // 內部使用:依 LIFO 順序執行所有清理函式,單一清理失敗紀錄後繼續執行其餘項目。
    // capMs 是每個回呼的期限上限(毫秒;Infinity = 不限時 —— 熱重載與 setup 失敗回滾維持原樣;
    // kernel.stop() 傳入 1 秒上限,卡住的回呼不擋其他插件與後續收尾)。回傳逾時的回呼數。
    // cleanupErrors:kernel.stop() 提供的收集陣列;有它時非逾時錯誤也 push 進去讓關機回報失敗
    async _runTeardowns(capMs = Infinity, cleanupErrors = null) {
        const list = this._teardowns.splice(0).reverse();
        let timedOut = 0;
        for (const fn of list) {
            try { await raceDeadline(() => fn(), capMs, () => new Up70Error('ERR_UP70_STOP_TIMEOUT', 'teardown 逾時')); }
            catch (error) {
                if (error?.code === 'ERR_UP70_STOP_TIMEOUT') { timedOut++; this.log(`teardown 逾時(${capMs}ms)`, 'error'); }
                else if (Array.isArray(cleanupErrors)) cleanupErrors.push(error);
                else this.log(`teardown 執行失敗: ${error?.message ?? error}`, 'error');
            }
        }
        return timedOut;
    }

    // 內部使用:關機預告只通知一次 —— 依登記順序執行所有回呼(帶著停止的原因),
    // 單一回呼失敗紀錄後繼續執行其餘項目。capMs 同 _runTeardowns;回傳逾時的回呼數
    async _runStoppings(reason, capMs = Infinity, cleanupErrors = null) {
        const list = this._stoppings.splice(0);
        let timedOut = 0;
        for (const fn of list) {
            try { await raceDeadline(() => fn(reason), capMs, () => new Up70Error('ERR_UP70_STOP_TIMEOUT', '關機預告逾時')); }
            catch (error) {
                if (error?.code === 'ERR_UP70_STOP_TIMEOUT') { timedOut++; this.log(`關機預告逾時(${capMs}ms)`, 'error'); }
                else if (Array.isArray(cleanupErrors)) cleanupErrors.push(error);
                else this.log(`關機預告執行失敗: ${error?.message ?? error}`, 'error');
            }
        }
        return timedOut;
    }

    // ── 閘門:歸檔前的詢問(分流政策所在之處;ANCP §4.2 的 GATE / GDEC)────
    // 內核依登記順序詢問,第一個認領者勝:被認領的訊息不歸檔、不派發,
    // 交給該閘門的 handle —— 指令、自訂指令、關鍵字回應、審核……這些規則全在插件
    // (隨內核發佈的第一方指令插件也是一個閘門),內核對規則內容零認知。
    // peek / handle 拋錯或逾時一律記錄後放行(fail-open);handle 拋錯時訊息維持不歸檔。
    // peek 必須是純函數:冷啟動重播也會拿頻道歷史(以歷史 entry 組成的基本形狀詢問 ——
    // 沒有權限、身分群等平台細節),據此排除「線上會被認領」的舊內容。回傳閘門的完整 ID
    registerGate({ id = 'gate', peek, handle = null } = {}) {
        this._use('gates');
        if (!this._gates) throw new Error('registerGate: 內核未提供閘門登記表');
        const gateId = `${this.pluginId}:${id}`;
        this._gates.register({ id: gateId, peek, handle });
        this.registeredGateIds.push(gateId);
        this.log(`已註冊閘門 ${gateId}`);
        return gateId;
    }

    // 註銷本插件註冊的單一閘門(可傳短名或完整 pluginId:id)
    unregisterGate(id) {
        const raw = String(id ?? '');
        const full = raw.startsWith(`${this.pluginId}:`) ? raw : `${this.pluginId}:${raw}`;
        const idx = this.registeredGateIds.indexOf(full);
        if (idx === -1) return false;
        this.registeredGateIds.splice(idx, 1);
        return this._gates.unregister(full);
    }

    // 直接回覆(ANCP §4.2 的 RPLY):不進話題、不派給其他端點,只送到平台。
    // 適用於閘門認領後的即時回覆(訊息本身不歸檔,回覆也不該留下來當上下文)。
    // target:閘門收到的訊息(以它的平台與頻道為去向、它的 id 為引用),
    //        或 { platform, channelId };replyToId 可覆蓋引用對象。
    // 回傳排入的平台端點數(0 = 沒有任何平台端點)。認不認領 —— origin 是不是自己的
    // 平台 —— 由平台端點在 deliver 決定,內核不等它、也不替它決定
    reply(target, text, { replyToId = null } = {}) {
        this._use('reply');
        const platform = target?.platform;
        const channelId = target?.channel?.id ?? target?.channelId;
        if (!platform || typeof platform !== 'string' || !channelId || typeof channelId !== 'string') {
            throw new Error('reply: target 必須是訊息,或 { platform, channelId }');
        }
        if (typeof text !== 'string' || text.length === 0) {
            throw new Error('reply: text 必須為非空字串');
        }
        return this._hub.deliverDirect(channelId, [{
            id: `rpy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            authorId: this.pluginId,
            content: text,
            timestamp: Date.now(),
            replyToId: replyToId ?? (target.id != null ? String(target.id) : null),
            origin: { platform, channelId },
            authorEndpoint: currentEndpoint.getStore() ?? `${this.pluginId}:reply`
        }]);
    }

    // 平台訊息的入口:與行程內接入層走同一條管線(isBot 過濾 → 空內容略過 → 閘門 → 歸檔 → 派發 → 統計)。
    // 遠端平台的使用者訊息由此進入,因此同樣受閘門管轄(指令照常可用)。
    // message 為 StandardMessage 的形狀(可用 ctx.transport.StandardMessage 組成)。
    // ingest() 是純資料面:直接分群、刻意略過閘門 —— 兩者的分工就在這裡。
    // 回傳的 promise 在歸檔與統計寫入完成後解析;管線內部的錯誤由管線自行記錄
    forward(message) {
        this._use('forward');
        if (!this._gateway) throw new Error('forward: 內核未提供訊息管線');
        if (!message?.author || !message?.channel) throw new Error('forward: 訊息必須具備 author 與 channel(StandardMessage 的形狀)');
        return this._gateway.forward(message);
    }

    // 註冊端點:deliver 收到的 entries 已排除自己產生的 entry(遞迴防護由 hub 保證)。
    // activities:是否訂閱活動事件(kind = 'activity');預設不訂閱 ——
    // 只回應人類話語的端點不被加入、釘選這類事件打擾。
    // direct:是否接受直接回覆(閘門的 ctx.reply);開啟後 deliver 會以 topicId = null 收到這類 entry。
    // 遠端平台的端點需要它:指令的即時回覆才有管道送回該平台
    registerEndpoint({ id, kind = 'plugin', deliver, dispose, activities = false, direct = false }) {
        this._use('endpoints');
        if (typeof deliver !== 'function') throw new Error('registerEndpoint: deliver 必須是函數');
        const endpointId = `${this.pluginId}:${id ?? kind}`;
        class ScopedEndpoint extends Endpoint {
            async deliver(channelId, topicId, entries) {
                // 在此端點的 deliver 期間,appendTopicEntry 自動標記本端點為作者
                return currentEndpoint.run(endpointId, () => deliver(channelId, topicId, entries));
            }
            async dispose() { if (dispose) await dispose(); }
        }
        const ep = new ScopedEndpoint(endpointId, kind, { activities, direct });
        this._hub.register(ep);
        this.registeredEndpointIds.push(endpointId);
        this.log(`已註冊端點 ${endpointId}${activities ? '(訂閱活動事件)' : ''}${direct ? '(接受直接回覆)' : ''}`);
        return endpointId;
    }

    // 讀取話題上下文(ANCP §3 entry 陣列)
    getTopicContext(channelId, topicId, limit = 10) {
        this._use('topics');
        return this._demuxer.getTopicContext(channelId, topicId, limit);
    }

    // 列出指定頻道的話題摘要清單
    listTopics(channelId) {
        this._use('topics');
        return this._demuxer.listTopics(channelId);
    }

    // 頻道清單:[{ channelId, loaded }]。已載入的,與儲存層看得到而還沒載入的都在;只列表、不載入
    listChannels() {
        return this._demuxer.listChannels();
    }

    // 搜尋話題(只找已載入的頻道):ctx.searchTopics({ keyword, author, since, channelId, limit })
    //   keyword   內容的子字串、不分大小寫(給陣列時,全部都要出現在同一則裡)
    //   author    作者 id(給陣列時其中之一)
    //   since     這個毫秒時間戳(或 Date)之後的 entry
    //   channelId 只找這個頻道(預設:全部已載入的頻道)
    //   limit     每個話題最多帶幾則命中的 entry(預設 20)
    // 條件同時成立才算;回傳 [{ channelId, …話題摘要, matched, entries }],最近活動的在前。
    // 這是讀取訊息內容的操作:過程不寫日誌
    searchTopics(query = {}) {
        return this._demuxer.searchTopics(query);
    }

    // 游標之後的資訊活動(4.8 的遠端回補):回 [{ topicId, entry }],依 (timestamp, id) 排序;
    // 只含資訊活動 —— 接入層觀察到、不帶作者端點標記的活動(端點產生的執行請求不回補,
    // 判準見 TopicDemuxer._backfillActivities 的註解);唯讀、不寫日誌
    activitiesSince(channelId, sinceTs = 0, sinceId = null) {
        this._use('activity');
        if (!channelId || typeof channelId !== 'string') {
            throw new TypeError('activitiesSince: channelId 必須是非空字串');
        }
        return this._demuxer.collectActivitiesSince(channelId, sinceTs, sinceId);
    }

    // 匯出話題子樹(含子話題)為文字:format 是 'markdown'(給人讀的逐字稿)或 'json'(純資料)。
    // 純讀取;話題不存在回傳 null。匯出的是訊息內容本身 —— 送到哪裡由呼叫端決定
    exportTopic(channelId, topicId, { format = 'markdown' } = {}) {
        if (!EXPORT_FORMATS.includes(format)) {
            throw new TypeError(`exportTopic: format 必須是 ${EXPORT_FORMATS.join(' / ')}`);
        }
        const tree = this._demuxer.readTopic(channelId, topicId);
        if (!tree) return null;
        return format === 'json' ? topicToJson(tree) : topicToMarkdown(tree);
    }

    // 對稱入向入口:驗證純資料訊息 → 冪等分群(demuxer.route) → 計入使用者統計
    // 外部來源插件與遠端微服務由此將新訊息送進內核,與出向端點形成對稱接入面。
    // 活動事件(kind = 'activity',見 emitActivity)同樣可由此進入,但不計入使用者統計
    async ingest(channelId, msg = {}) {
        this._use('ingest');
        if (!channelId || typeof channelId !== 'string') {
            throw new Error('ingest: channelId 必須為非空字串');
        }
        if (!msg || typeof msg.content !== 'string' || msg.content.trim().length === 0) {
            throw new Error('ingest: content 必須為非空字串');
        }
        validateActivity(msg);
        const entry = {
            id: msg.id != null ? String(msg.id) : null,
            authorId: String(msg.authorId ?? this.pluginId),
            content: msg.content,
            timestamp: msg.timestamp ?? Date.now(),
            replyToId: msg.replyToId != null ? String(msg.replyToId) : null,
            origin: msg.origin ?? { platform: this.pluginId, channelId },
            ...pickEntryExt(msg)
        };
        const result = await this._demuxer.route(channelId, entry);
        // 僅對實際新收納的訊息累計統計,重送去重不重複計數;活動不是使用者打的字,不計
        if (!result.deduplicated && entry.kind !== ACTIVITY_KIND && this._userService) {
            await this._userService.updateUserRecord({
                author: {
                    id: entry.authorId,
                    tag: msg.authorTag ?? entry.authorId,
                    roles: Array.isArray(msg.roles) ? msg.roles : []
                },
                content: entry.content
            });
        }
        return result;
    }

    // 發出活動事件(ANCP §3 kind = 'activity'):成員加入、釘選、刪除……不是誰說的話,
    // 卻是話題的上下文。歸檔進話題、對歸屬靜默,只派給訂閱活動的端點。
    // 平台端點預設訂閱 —— 以活動表達「讓平台做一件事」時,帶上該平台的 origin。
    // 落點:指定的 topicId → target 是訊息 id → target 是發過言的作者 → 頻道最後落點 → 新話題。
    // 作者標記(authorEndpoint):位於 deliver 內時為該端點(與遞迴防護的比對值一致),
    // 否則為 "<插件>:activity"。活動不計入使用者統計。
    // 端點產生的活動是執行請求:啟動與重連後的回補(4.8)一律略過它,平台端點只執行這一種活動。
    // 回傳 { topicId, deduplicated }(id 已存在 → deduplicated)
    emitActivity(channelId, { activity, target = null, topicId = null, id = null, authorId = this.pluginId, content = null, timestamp = Date.now(), origin = null, meta = null } = {}) {
        this._use('activity');
        if (!channelId || typeof channelId !== 'string') {
            throw new Error('emitActivity: channelId 必須為非空字串');
        }
        validateActivity({ kind: ACTIVITY_KIND, activity, target });
        validateMeta(meta);
        return this._demuxer.appendActivity(channelId, {
            id: id ?? null,
            authorId: String(authorId),
            activity,
            target: target ?? null,
            topicId: topicId ?? null,
            content,
            timestamp,
            origin: origin ?? { platform: this.pluginId, channelId },
            authorEndpoint: currentEndpoint.getStore() ?? `${this.pluginId}:activity`,
            meta
        });
    }

    // 寫入一則 entry 到指定話題。
    // authorEndpoint 標記為本插件「目前所在端點」的完整 id(deliver 期間由 AsyncLocalStorage 提供),
    // 與 hub 的遞迴防護比對值完全一致 —— 外掛絕不會收到自己剛寫入的 entry。
    // 在 deliver 之外、又沒有明寫 authorEndpoint 的寫入,一律標記 "<插件 id>:plugin"(活動事件是 "<插件 id>:activity")——
    // 沒有標記的 entry 會被當成人類訊息(只認人類訊息的端點會被它觸發),所以這條路不留下寫入人類訊息的後門:
    // 明寫 null 或 undefined 一樣得到預設標記;人類訊息應該走 ctx.forward 或 ctx.ingest。
    // 回傳值:寫入是否成功(false = 沒有寫入:頻道或話題不存在、id 已存在)。id 已存在就略過(冪等,與 ctx.ingest 相同),
    // 略過的次數計在 kernel.status() 的 persist.duplicateAppends。
    // 選填擴充欄位(meta 等)原樣攜帶;meta 不合格時拋錯,錯誤回到呼叫端(在 deliver 內則由 hub 記錄為該端點的錯誤)。
    // 活動事件(kind = 'activity')可不帶 content(以「動詞 對象」為內容),歸檔後對歸屬靜默;欄位不合格時拋錯
    appendTopicEntry(channelId, topicId, entry) {
        this._use('topics');
        if (!entry) return false;
        const activity = entry.kind !== undefined && entry.kind !== null;
        if (!activity && typeof entry.content !== 'string') return false;
        validateAudience(entry);                      // 受眾(K-c):不合格即拋錯,錯誤回到呼叫端
        const current = currentEndpoint.getStore();   // undefined = 不在 deliver 內(由使用者動作觸發)
        return this._demuxer.append(channelId, topicId, {
            id: entry.id ?? null,
            authorId: entry.authorId ?? this.pluginId,
            content: entry.content ?? null,
            timestamp: entry.timestamp ?? Date.now(),
            replyToId: entry.replyToId ?? null,
            origin: entry.origin ?? null,
            authorEndpoint: entry.authorEndpoint ?? current ?? `${this.pluginId}:${activity ? 'activity' : 'plugin'}`,
            ...pickEntryExt(entry)
        });
    }

    // 手動歸屬修正:把一則訊息搬到同一頻道的另一個話題(回 Promise)。
    // 兩個話題的詞彙、頻道的衍生狀態由訊息重算;不通知端點、不觸發拆分。
    // 回傳 { channelId, entryId, from, to };訊息或目標話題不存在回 null;
    // 參數不合格、或要搬的是活動事件 → 一律以 TypeError 拒絕(不會同步拋錯)
    moveTopicEntry(channelId, entryId, targetTopicId) {
        return this._demuxer.moveEntry(channelId, entryId, targetTopicId);
    }

    // 序列化話題子樹為 ANCP bytes(轉發 / 匯出用)
    serializeTopic(channelId, topicId) {
        this._use('topics');
        return this._demuxer.serializeTopic(channelId, topicId);
    }

    // 反序列化 ANCP bytes 為話題子樹(匯入 / 檢視用)
    async deserializeTopic(bytes) {
        return this._demuxer.deserializeTopic(bytes);
    }

    // 匯入 ANCP bytes 為本地話題(ANCP §6:套娃收納,可遞迴)
    // 作者端點解析原則(使 authorEndpoint 與 EndpointsHub 比對的完整端點 ID 一致):
    //   1. 呼叫端顯式傳入 { as }(短名或完整 pluginId:id):驗證屬於本插件後採用
    //   2. 位於某端點 deliver() 內:由 AsyncLocalStorage 自動採用該端點 ID
    //   3. 位於 deliver() 之外且本插件僅註冊單一端點:採用該唯一端點 ID
    //   4. 位於 deliver() 之外且本插件註冊多個端點:要求顯式 { as },防止多端點誤收自匯入條目
    // 回傳 { topicId, added, droppedMeta }:added = 本次實際新增的 entry 數(upsert:已存在者略過);
    // droppedMeta = wire 上 meta 不合格而被放下的 entry 數
    async importTopic(channelId, bytes, { source = this.pluginId, as } = {}) {
        const authorEndpoint = this._resolveImportAuthor(as);
        return this._demuxer.importTopic(channelId, bytes, { source, authorEndpoint });
    }

    _resolveImportAuthor(as) {
        if (as !== undefined && as !== null) {
            const raw = String(as);
            const full = raw.startsWith(`${this.pluginId}:`) ? raw : `${this.pluginId}:${raw}`;
            if (!this.registeredEndpointIds.includes(full)) {
                throw new Error(`importTopic: 指定的端點 "${as}"(${full}) 尚未由插件 "${this.pluginId}" 註冊`);
            }
            return full;
        }
        const current = currentEndpoint.getStore();
        if (current) return current;
        if (this.registeredEndpointIds.length === 1) return this.registeredEndpointIds[0];
        if (this.registeredEndpointIds.length === 0) return this.pluginId;
        throw new Error(
            `importTopic: 插件 "${this.pluginId}" 註冊了多個端點(${this.registeredEndpointIds.join(', ')}),在 deliver 之外匯入請以 { as } 指定執行匯入的端點`
        );
    }
}

export default PluginContext;
