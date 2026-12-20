//EndpointsHub.js — 端點匯流排(ANCP §5)
// 話題有新 entry → 平等派發給所有訂閱端點。
// 內核的三個保證:
//   1. 每端點序列保證:同一端點的 deliver 不並發(逐端點 promise chain)
//   2. 遞迴防護:entry.authorEndpoint === 端點自身 → 略過(端點不對自己說話)
//   3. 錯誤隔離:端點拋錯只影響自己,內核與其他端點不受影響
// 活動事件(kind = 'activity')只派給訂閱的端點(endpoint.activities):
// 平台端點預設訂閱,其餘端點預設不訂閱。
// 直接回覆(deliverDirect,ANCP §4.2 的 RPLY)不進話題,只送到接受直接回覆的端點(平台端點)
// 效能:派發本身是 O(端點數),端點的慢 IO 不阻塞內核(僅阻塞該端點自己的後續派發)

import { ACTIVITY_KIND } from '../box/entryFields.js';
import { DEFAULTS } from '../settings.js';

export default class EndpointsHub {
    /**
     * @param {object}   opts
     * @param {Function} [opts.onError]          端點拋錯 / 逾時 / 背壓時的觀察者
     * @param {number}   [opts.breakerLimit]     單一話題在時間窗內的端點回覆上限(預設見 settings.js)
     * @param {number}   [opts.breakerWindowMs]  時間窗毫秒(預設見 settings.js)
     * @param {number}   [opts.deliverTimeoutMs] 單次 deliver 逾時上限(毫秒;0 表示不限時)
     * @param {number}   [opts.maxQueueDepth]    單端點待處理佇列背壓上限(0 表示無上限)
     */
    constructor({
        onError = null,
        breakerLimit = DEFAULTS.breakerLimit,
        breakerWindowMs = DEFAULTS.breakerWindowMs,
        deliverTimeoutMs = DEFAULTS.deliverTimeoutMs,
        maxQueueDepth = DEFAULTS.maxQueueDepth
    } = {}) {
        this.endpoints = new Map();     // id → endpoint
        this.chains = new Map();        // id → promise(該端點的序列鏈尾)
        this._pending = new Map();      // id → 目前排隊/執行中的派發數量(背壓計數)
        this.errors = [];               // 最近的派發錯誤(Ring,上限 50)
        this.errorCount = 0;            // 派發錯誤的總次數(觀測用;上面的 Ring 只留最近 50 筆)
        this.onError = onError;
        this.deliveredCount = 0;
        this.workCount = 0;             // 受理的派發總數(admission counter,關機 drain 用)
        this.droppedCount = 0;          // 觸發背壓被略過的派發數(觀測用)
        this.timedOutCount = 0;         // 單次 deliver 逾時次數(觀測用)
        this.breakerLimit = breakerLimit;
        this.breakerWindowMs = breakerWindowMs;
        this.deliverTimeoutMs = deliverTimeoutMs;
        this.maxQueueDepth = maxQueueDepth;
        this._rate = new Map();         // topicId → { start, count, open }
        this.circuitBroken = 0;         // 熔斷次數(觀測用)
        this.suppressedCount = 0;       // 熔斷期間被略過的派發批次數(含觸發熔斷的那一批;觀測用)
    }

    register(endpoint) {
        if (!endpoint?.id) throw new Error('Hub.register: 端點缺少 id');
        if (this.endpoints.has(endpoint.id)) {
            throw new Error(`Hub.register: 端點 id 重複 "${endpoint.id}"`);
        }
        this.endpoints.set(endpoint.id, endpoint);
        this.chains.set(endpoint.id, Promise.resolve());
        this._pending.set(endpoint.id, 0);
        return endpoint;
    }

    async unregister(id, cleanupErrors = null) {
        const ep = this.endpoints.get(id);
        if (!ep) return false;
        this.endpoints.delete(id);
        this.chains.delete(id);
        this._pending.delete(id);
        try { await ep.dispose?.(); }
        catch (error) {
            if (Array.isArray(cleanupErrors)) cleanupErrors.push(error);
            else this._record(id, error);
        }
        return true;
    }

    async unregisterAll() {
        for (const id of [...this.endpoints.keys()]) await this.unregister(id);
    }

    list() {
        return [...this.endpoints.values()].map(e => ({
            id: e.id, kind: e.kind, activities: e.activities === true, direct: e.direct === true
        }));
    }

    // 唯讀的狀態與計數(kernel.status() 的一部分):識別碼、佇列深度與計數 —— 錯誤訊息留在日誌裡,不進摘要。
    // suppressed 是「批次」數(一批 = 一次派給所有端點的端點回覆),其餘的計數是單一端點的派送次數
    status() {
        return {
            registered: this.endpoints.size,
            pending: [...this._pending.values()].reduce((sum, n) => sum + n, 0),
            delivered: this.deliveredCount,
            dropped: this.droppedCount,
            timedOut: this.timedOutCount,
            circuitBroken: this.circuitBroken,
            suppressed: this.suppressedCount,
            errors: this.errorCount,
            items: [...this.endpoints.values()].map(e => ({
                id: e.id, kind: e.kind, pending: this._pending.get(e.id) ?? 0
            }))
        };
    }

    // 話題新 entry 的入口:對每個端點排入其序列鏈
    // entries 中帶有 origin 的 entry 屬於某平台,該平台端點需認領送達(見 §3);
    // 但「認領」是平台端點自己的決定,內核只負責平等派發
    dispatch(channelId, topicId, entries) {
        if (!Array.isArray(entries) || entries.length === 0) return 0;

        // ── 熔斷器(結構性保險)──────────────────────────────────────
        // 遞迴防護(authorEndpoint)是第一道防線。此為第二道:不依賴 id 鏈的完整,
        // 而是「單一話題在時間窗內產出的端點回覆數」—— 任何形狀的互相回覆循環,
        // 無論是否偽造 authorEndpoint、無論分支因子多大,都會讓這個速率暴增。
        if (!this._admit(topicId, entries)) {
            this.suppressedCount++;
            return 0;
        }

        let scheduled = 0;
        for (const endpoint of this.endpoints.values()) {
            // 遞迴防護;活動事件只派給訂閱的端點(未訂閱者收到的批次不含活動);
            // 受眾(K-c):帶 audience 的 entry 只送名單上的端點(定向投遞)
            const forMe = entries.filter(e => e.authorEndpoint !== endpoint.id
                && (e.audience === undefined || e.audience.includes(endpoint.id))
                && (endpoint.activities === true || e.kind !== ACTIVITY_KIND));
            if (forMe.length > 0 && this._enqueue(endpoint, channelId, topicId, forMe)) scheduled++;
        }
        return scheduled;
    }

    // 直接回覆(ANCP §4.2 的 RPLY):不進話題、不觸發 onAppend,只送到接受直接回覆的端點
    // (平台端點)。熔斷器以 direct:<channelId> 為鍵 —— 閘門回覆的循環同樣會讓速率暴增。
    // 回傳排入的端點數(0 = 沒有可送達的平台)
    deliverDirect(channelId, entries) {
        if (!Array.isArray(entries) || entries.length === 0) return 0;
        if (!this._admit(`direct:${channelId}`, entries)) {
            this.suppressedCount++;
            return 0;
        }

        let scheduled = 0;
        for (const endpoint of this.endpoints.values()) {
            if (endpoint.direct !== true) continue;
            // 遞迴防護 + 受眾(K-c)
            const forMe = entries.filter(e => e.authorEndpoint !== endpoint.id
                && (e.audience === undefined || e.audience.includes(endpoint.id)));
            if (forMe.length > 0 && this._enqueue(endpoint, channelId, null, forMe)) scheduled++;
        }
        return scheduled;
    }

    // 把一批 entry 排入端點的序列鏈(背壓保護在此);回傳是否已排入
    _enqueue(endpoint, channelId, topicId, forMe) {
        // 背壓保護:單端點排隊深度達上限時立即回報並略過,防止慢消費者無限累積記憶體
        const depth = this._pending.get(endpoint.id) ?? 0;
        if (this.maxQueueDepth > 0 && depth >= this.maxQueueDepth) {
            this.droppedCount++;
            this._record(endpoint.id, new Error(`端點 ${endpoint.id} 佇列已達背壓上限(${this.maxQueueDepth}),略過本次派發`));
            return false;
        }
        this._pending.set(endpoint.id, depth + 1);
        this.workCount++;
        const prev = this.chains.get(endpoint.id) ?? Promise.resolve();
        const next = prev.then(async () => {
            try {
                await this._run(endpoint, channelId, topicId, forMe);
            } finally {
                if (this._pending.has(endpoint.id)) {
                    this._pending.set(endpoint.id, Math.max(0, (this._pending.get(endpoint.id) ?? 1) - 1));
                }
            }
        });
        this.chains.set(endpoint.id, next.catch(() => {}));   // 鏈不因錯誤中斷
        return true;
    }

    // 端點產生的 entry(authorEndpoint 非空)在一個時間窗內超過額度 → 該話題熔斷
    _admit(topicId, entries) {
        const now = Date.now();
        const WINDOW = this.breakerWindowMs, LIMIT = this.breakerLimit;
        let bucket = this._rate.get(topicId);
        if (!bucket || now - bucket.start > WINDOW) {
            bucket = { start: now, count: 0, open: false };
            this._rate.set(topicId, bucket);
            if (this._rate.size > 2048) this._rate.delete(this._rate.keys().next().value);   // 有界
        }
        if (bucket.open) return false;                         // 已熔斷:本窗內靜默

        bucket.count += entries.filter(e => e.authorEndpoint !== undefined).length;
        if (bucket.count > LIMIT) {
            bucket.open = true;
            this.circuitBroken++;
            this._record(topicId, new Error(
                `話題 ${topicId} 在 ${WINDOW / 1000} 秒內產出 ${bucket.count} 則端點回覆(上限 ${LIMIT}),已熔斷 —— 可能為端點互相回覆的循環`));
            return false;
        }
        return true;
    }

    async _run(endpoint, channelId, topicId, entries) {
        let timer = null;
        try {
            const work = Promise.resolve().then(() => endpoint.deliver(channelId, topicId, entries));
            if (this.deliverTimeoutMs > 0) {
                await Promise.race([
                    work,
                    new Promise((_, reject) => {
                        timer = setTimeout(() => {
                            this.timedOutCount++;
                            reject(new Error(`端點 ${endpoint.id} deliver 逾時(${this.deliverTimeoutMs}ms)`));
                        }, this.deliverTimeoutMs);
                    })
                ]);
            } else {
                await work;
            }
            this.deliveredCount++;
        } catch (error) {
            this._record(endpoint.id, error);
        } finally {
            if (timer !== null) clearTimeout(timer);
        }
    }

    _record(endpointId, error) {
        const record = { endpointId, message: error?.message ?? String(error), at: Date.now() };
        this.errorCount++;
        this.errors.push(record);
        if (this.errors.length > 50) this.errors.shift();
        if (this.onError) {
            try { this.onError(record); } catch { /* 觀察者自身出錯不影響內核 */ }
        }
    }

    // 等待所有端點的序列鏈排空(測試與優雅關閉用)
    // 排空期間端點可能寫回新 entry、產生新的派發,該端點的鏈尾會被換掉。
    // 每輪記下各端點的鏈尾,等待後比對:有任一鏈尾變動就再等一輪,
    // 全數沒變才算真正靜止 —— 關機流程據此保證排空期間產生的回覆都已收尾
    async drain() {
        for (;;) {
            const snapshot = new Map(this.chains);
            await Promise.all(snapshot.values());
            let settled = true;
            for (const [id, tail] of snapshot) {
                if (this.chains.get(id) !== tail) { settled = false; break; }
            }
            if (settled) return;
        }
    }
}
