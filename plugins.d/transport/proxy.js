// proxy.js — 傳輸連結:遠端端點在本地的代理,以及對端送來的幀的落實
//
// 原理(ANCP §8.5):內核只認識 EndpointsHub 裡的端點。對端以 REGP 宣告的每個端點,本地建立一個
// 代理端點(完整 id = transport:<serviceId>/<endpointId>);deliver 時把 entry 以 DLVR 送過線、等 ACKN。
// 對端送來的幀在這裡落實:
//   INGT → ctx.forward:遠端平台的使用者訊息走完整管線(閘門 → 歸檔 → 派發 → 統計)
//   APND → ctx.appendTopicEntry:authorEndpoint 記為該代理端點(遞迴防護),entry id 去重
//   RPLY → ctx.reply:直接回覆該平台
//   QURY → 以 ctx 的讀取 API 應答(listTopics / getTopicContext / serializeTopic)
// 斷線時代理端點立即自 hub 摘除;重連成功後由對端重新註冊。
//
// 送達語意 at-most-once:DLVR 等 ACKN,期限到、對端回報錯誤、連線中斷 → deliver 拋錯,
// 由 EndpointsHub 記錄並觸發 onError。本層不重播。
//
// 本檔只靠公開的 ctx API 運作;協議與連線階段取自 ctx.transport。

export const DEDUPE_CAPACITY = 4096;      // 每個遠端端點記住的 entry id 數(重連後重送不重複寫入)

// entry id 去重(每端點一個 LRU):對端以 at-least-once 送出的 APND,重送時在此濾掉。
// 記憶體跟著連結走而不跟著連線走 —— 重連之後同一個端點的重送同樣被識別
export class EntryDedupe {
    constructor({ capacity = DEDUPE_CAPACITY } = {}) {
        this.capacity = capacity;
        this.seen = new Map();            // 端點完整 id → Set(entry id),插入順序即新舊
    }

    // 回傳 true = 第一次見到(應該寫入);false = 重送(略過)
    first(endpointId, entryId) {
        let ids = this.seen.get(endpointId);
        if (!ids) {
            ids = new Set();
            this.seen.set(endpointId, ids);
        }
        if (ids.has(entryId)) {
            ids.delete(entryId);
            ids.add(entryId);             // 刷新為最近使用
            return false;
        }
        ids.add(entryId);
        if (ids.size > this.capacity) ids.delete(ids.values().next().value);
        return true;
    }
}

// 一條傳輸連結上的代理:把「這條線上的服務」接進內核
export class TransportLink {
    /**
     * @param {object} opts
     * @param {PluginContext} opts.ctx     傳輸插件的 ctx(端點以此插件的 id 為前綴)
     * @param {string}      opts.name      連結名稱(診斷用)
     * @param {EntryDedupe} opts.dedupe    跨連線共用的去重快取
     * @param {Function}    opts.log       診斷日誌(一般)
     * @param {Function}    opts.warn      診斷日誌(警告)
     */
    constructor({ ctx, name, dedupe, log = () => {}, warn = () => {} }) {
        this.ctx = ctx;
        this.name = name;
        this.dedupe = dedupe;
        this.log = log;
        this.warn = warn;
        this.T = ctx.transport;                       // ANCP §8 的協議函式庫
        this.session = null;                          // 目前這條線的連線階段(斷線時為 null)
        this.peer = null;                             // 對端的 HELO
        this.serviceId = null;
        this.endpoints = new Map();                   // 遠端 endpointId → { fullId, direct, platform }
        this.seq = 0;
    }

    // 連線成立:之後這條線上的幀都由本代理處理
    // 連線建立後、交握完成前就開始收幀:對端常常在回 HELO 的同一瞬間就送出 REGP,
    // 等到交握完成才掛監聽的話,第一批幀會在期間被丟掉。服務身分(交握的結果)還沒確定,
    // 所以先排隊,由 online() 補處理
    attach(session) {
        this.session = session;
        this.peer = null;
        this.serviceId = null;
        this.queued = [];
        session.on('frame', frame => { (this.queued ?? []).push(frame); });
        session.onQuery = json => this._answerQuery(json);
    }

    // 交握完成:服務身分確定,之後的幀即時處理;交握完成前抵達的幀依序補處理
    online(peer) {
        this.peer = peer;
        this.serviceId = String(peer.serviceId);
        const session = this.session;
        if (!session) return;                              // 排隊期間連線已經結束
        const queued = this.queued;
        this.queued = null;
        session.removeAllListeners('frame');
        session.on('frame', frame => this._onFrame(frame));
        this.log(`${this.name}:已連上 ${peer.role} ${peer.serviceId}/${peer.instanceId}`);
        for (const frame of queued) this._onFrame(frame);
    }

    // 連線結束:代理端點立即自 hub 摘除(在途的派發由連線階段以拒絕結案)
    detach() {
        this.session = null;
        this.peer = null;
        this.serviceId = null;
        this.queued = null;
        for (const { fullId } of this.endpoints.values()) {
            this.ctx.unregisterEndpoint(fullId).catch(error => this.warn(`${this.name}:註銷端點 ${fullId} 失敗:${error?.message ?? error}`));
        }
        this.endpoints.clear();
    }

    _onFrame(frame) {
        const { FRAME } = this.T;
        switch (frame.type) {
            case FRAME.REGP: return this._register(frame.json);
            case FRAME.UNRG: return this._unregister(frame.json);
            case FRAME.INGT: return this._ingest(frame);
            case FRAME.APND: return this._append(frame);
            case FRAME.RPLY: return this._reply(frame);
            case FRAME.IMPX: return this._backfill(frame.json);
            default: return this.log(`${this.name}:略過非預期的幀 ${frame.type}`);
        }
    }

    // 遠端端點的完整 id:transport:<serviceId>/<endpointId> —— APND 寫回的 entry 以此為 authorEndpoint
    fullIdOf(endpointId) {
        return `${this.ctx.pluginId}:${this.serviceId}/${endpointId}`;
    }

    // 註冊遠端端點。direct + platform 者,行為比照平台端點(只認領該平台的 entry、略過人類訊息)
    _register(json) {
        const { endpointId } = json;
        if (endpointId.includes('/')) {
            return this.warn(`${this.name}:REGP 的 endpointId 不可含 '/'(收到 "${endpointId}"),已略過`);
        }
        const direct = json.direct === true;
        const platform = direct && typeof json.platform === 'string' ? json.platform : null;
        const existing = this.endpoints.get(endpointId);
        if (existing) {
            // 重複註冊:以最新的宣告為準
            this.endpoints.delete(endpointId);
            this.ctx.unregisterEndpoint(existing.fullId).catch(() => { /* 端點可能已不存在 */ });
        }
        const shortId = `${this.serviceId}/${endpointId}`;        // ctx 自行補上插件前綴
        const fullId = `${this.ctx.pluginId}:${shortId}`;
        try {
            this.ctx.registerEndpoint({
                id: shortId,
                kind: typeof json.kind === 'string' ? json.kind : 'service',
                activities: json.activities === true,
                direct,
                deliver: (channelId, topicId, entries) => this._deliver(endpointId, channelId, topicId, entries)
            });
        } catch (error) {
            // 同名的 serviceId 在另一條連結上已經註冊過:endpointId 必須全局唯一
            return this.warn(`${this.name}:註冊遠端端點 ${fullId} 失敗:${error?.message ?? error}`);
        }
        this.endpoints.set(endpointId, { fullId, direct, platform, activities: json.activities === true });
        this.log(`${this.name}:已註冊遠端端點 ${fullId}${direct ? `(直接回覆${platform ? `,平台 ${platform}` : ''})` : ''}${json.activities ? '(訂閱活動事件)' : ''}`);
    }

    _unregister(json) {
        const info = this.endpoints.get(json.endpointId);
        if (!info) return;
        this.endpoints.delete(json.endpointId);
        this.ctx.unregisterEndpoint(info.fullId).catch(() => { /* 端點可能已不存在 */ });
    }

    // 話題有新 entry:以 DLVR 送過線,等 ACKN。連線已結束、期限到、對端回報錯誤 → 拋錯(hub 記錄)
    async _deliver(endpointId, channelId, topicId, entries) {
        const session = this.session;
        if (!session || session.closed) {
            throw new Error(`傳輸連結 ${this.name} 已斷線,${endpointId} 無法送達`);
        }
        const info = this.endpoints.get(endpointId);
        if (!info) return;                                        // 端點已註銷:沒有送達的對象
        // 遠端平台端點比照 PlatformEndpoint:只認領自己平台的 entry;
        // 話題裡的人類訊息平台自己已經顯示過,只有別的端點寫進話題的才送
        const list = info.platform
            ? entries.filter(entry => entry.origin?.platform === info.platform && !(topicId !== null && entry.authorEndpoint === undefined))
            : entries;
        if (list.length === 0) return;
        try {
            await session.request(this.T.FRAME.DLVR, {
                correlationId: `${this.name}-${++this.seq}`,
                endpointId, channelId, topicId
            }, { entries: list });
        } catch (error) {
            // hub 的 onError 記錄只有 endpointId 與 message:把型別化錯誤碼帶進訊息,維運時分得出
            // 是期限到了(TIMEOUT)、對端回報錯誤,還是連線中斷
            error.message = `[${error?.code ?? 'INTERNAL'}] ${error?.message ?? error}`;
            throw error;
        }
    }

    // 回補(4.8):worker 重連後以 IMPX 自報游標,核心把它之後的資訊活動以 DLVR 分批送回。
    // 只送資訊活動 —— 接入層觀察到、不帶作者端點標記的(ctx.activitiesSince 已過濾、已排序);每批至多 100 則、
    // 一批一個話題(話題裡的活動續批);最後一批帶 backfill: true —— 對端收到就知道回補結束;
    // 沒有可回補的活動時不送(下次重連再問)。對端以活動 id 去重。
    async _backfill(json) {
        const session = this.session;
        if (!session || session.closed) return;
        const sinceTs = Number(json.sinceTs) || 0;
        const sinceId = typeof json.sinceId === 'string' ? json.sinceId : null;
        const wantChannel = typeof json.channelId === 'string' ? json.channelId : null;
        const targets = [...this.endpoints.entries()]
            .filter(([, info]) => info.activities && !info.platform).map(([id]) => id);
        if (targets.length === 0) return;
        const BATCH = 100;
        const channels = (await this.ctx.listChannels()).map(c => c.channelId)
            .filter(id => wantChannel === null || id === wantChannel);
        let remaining = false;                                  // 最後一批(任一頻道)之後還有沒有
        for (const channelId of channels) {
            const items = this.ctx.activitiesSince(channelId, sinceTs, sinceId);
            for (let i = 0; i < items.length; i += BATCH) {
                remaining = i + BATCH < items.length;
                const byTopic = new Map();
                for (const item of items.slice(i, i + BATCH)) {
                    if (!byTopic.has(item.topicId)) byTopic.set(item.topicId, []);
                    byTopic.get(item.topicId).push(item.entry);
                }
                for (const [topicId, entries] of byTopic) {
                    for (const endpointId of targets) {
                        await session.request(this.T.FRAME.DLVR, {
                            correlationId: `${this.name}-backfill-${++this.seq}`,
                            endpointId, channelId, topicId,
                            ...(remaining ? {} : { backfill: true })
                        }, { entries });
                    }
                }
            }
        }
    }

    // 遠端平台的入向訊息:走完整管線 —— 遠端平台的使用者因此同樣受閘門管轄。
    // TMSG 的 id 即冪等鍵:重送不重複歸檔(由 demuxer.route 去重)
    async _ingest(frame) {
        const entry = frame.entries[0];
        const author = frame.json.author ?? {};
        const origin = entry.origin;
        if (typeof origin?.platform !== 'string' || typeof origin?.channelId !== 'string') {
            return this.warn(`${this.name}:INGT 缺少 origin(平台與頻道),已略過`);
        }
        const message = new this.T.StandardMessage({
            id: entry.id,
            platform: origin.platform,
            author: {
                id: typeof author.id === 'string' ? author.id : entry.authorId,
                tag: typeof author.tag === 'string' ? author.tag : entry.authorId,
                isBot: author.isBot === true,
                permissions: Array.isArray(author.permissions) ? author.permissions : [],
                roles: Array.isArray(author.roles) ? author.roles : []
            },
            channel: { id: origin.channelId },
            content: entry.content,
            timestamp: entry.timestamp,
            replyToId: entry.replyToId ?? undefined,
            meta: entry.meta ?? null,
            ...(entry.kind === 'activity' ? { kind: entry.kind, activity: entry.activity, target: entry.target } : {})
        });
        try {
            await this.ctx.forward(message);
        } catch (error) {
            this.warn(`${this.name}:INGT 進入訊息管線失敗:${error?.message ?? error}`);
        }
    }

    // 遠端端點寫回話題:authorEndpoint 記為該代理端點,遞迴防護讓它收不到自己寫回的 entry
    _append(frame) {
        const { endpointId, channelId, topicId } = frame.json;
        const info = this.endpoints.get(endpointId);
        if (!info) {
            return this.warn(`${this.name}:APND 指向未註冊的端點 "${endpointId}",已略過`);
        }
        for (const entry of frame.entries) {
            if (entry.id != null && !this.dedupe.first(info.fullId, String(entry.id))) continue;    // 重送
            const ok = this.ctx.appendTopicEntry(channelId, topicId, { ...entry, authorEndpoint: info.fullId });
            if (!ok) this.warn(`${this.name}:APND 寫入失敗(話題不存在:${channelId}/${topicId})`);
        }
    }

    // 遠端的直接回覆:不進話題,送到認領該平台的端點
    _reply(frame) {
        const entry = frame.entries[0];
        const { platform, channelId, replyToId } = frame.json;
        try {
            const scheduled = this.ctx.reply({ platform, channelId }, entry.content, { replyToId });
            if (scheduled === 0) this.warn(`${this.name}:RPLY 沒有任何端點認領平台 ${platform}`);
        } catch (error) {
            this.warn(`${this.name}:RPLY 失敗:${error?.message ?? error}`);
        }
    }

    // 對端的查詢:以 ctx 的讀取 API 應答(ANCP §8.5)。失敗由連線階段轉為 QRES 的 error
    async _answerQuery(json) {
        const { QUERY_OPS } = this.T;
        const { op, channelId, topicId, limit } = json;
        if (op === QUERY_OPS[0]) return { json: { topics: this.ctx.listTopics(channelId) } };
        if (op === QUERY_OPS[1]) return { json: { entries: this.ctx.getTopicContext(channelId, topicId, limit ?? 10) } };
        // serializeTopic:話題子樹的原樣位元組放在資料箱
        const bytes = this.ctx.serializeTopic(channelId, topicId);
        if (!bytes) throw new Error(`話題不存在:${channelId}/${topicId}`);
        return { json: {}, topics: [bytes] };
    }
}
