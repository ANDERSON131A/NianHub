// GateRegistry.js — 閘門登記表:歸檔前的詢問與認領(ANCP §4.2 的 GATE / GDEC)
// 閘門是分流政策所在的中立機制:指令、自訂指令、關鍵字回應、審核、忽略名單……
// 這些規則全由插件登記在這裡(隨內核發佈的第一方指令插件也是其中一個閘門),
// 內核對規則內容零認知 —— 只負責順序、認領、錯誤隔離與 deadline。
// 與 architecture.md §4.2 的 GATE / GDEC 控制幀同形,日後跨進程不必重新設計。
//
// 契約:
//   順序 —— 依登記順序詢問,第一個認領者勝;沒人認領才輪到對話歸檔
//   認領 —— peek 回傳真值即認領;被認領的訊息不歸檔、不派發,交給該閘門的 handle
//   fail-open —— peek 拋錯或逾時:記錄、視為放行(繼續問後面的閘門)。
//              一條壞掉的規則不該讓整個頻道靜默
//              handle 拋錯或逾時:記錄(訊息已被認領,維持不歸檔)
//   deadline —— peek 預設有上限,handle 預設不限時(預設值在 settings.js:
//              gatePeekTimeoutMs / gateHandleTimeoutMs,可由環境變數 UP70_GATE_* 覆寫)。
//              peek 是每則訊息歸檔前的必經詢問:卡住一次,該則訊息就停在歸檔之前,
//              管線靜止與關機都等著它 —— peek 本該是純函數,這個上限擋的是寫壞的規則。
//              handle 處理的是已認領的訊息,做完比準時重要,所以預設不限時。
//              逾時只記錄、不中止工作:逾時的 peek 之後才回傳的結果不再採用,
//              逾時的 handle 仍在背景做完
//   重播 —— 冷啟動重播比照線上路徑:線上會被閘門認領的內容不是對話,重播時同樣不進
//              話題。重播以 wouldClaim() 只問 peek、不執行 handle,並且一律有逾時上限
//              (設定表的 gatePeekTimeoutMs,即使線上設為不限時)—— 卡在一則歷史的 peek 上,
//              整個頻道都載入不了。因此 peek 必須是純函數:它也會被歷史訊息呼叫

import { DEFAULTS } from '../settings.js';

const ERROR_RING = 50;

export class GateRegistry {
    /**
     * @param {object} opts
     * @param {number} [opts.timeoutMs]        單一旋鈕:peek 與 handle 一起設(毫秒;0 表示不限時)
     * @param {number} [opts.peekTimeoutMs]    peek 的上限(毫秒;0 表示不限時);沒給 → 設定表的 gatePeekTimeoutMs
     * @param {number} [opts.handleTimeoutMs]  handle 的上限(毫秒;0 表示不限時);沒給 → 設定表的 gateHandleTimeoutMs
     * @param {Function} [opts.onError]  閘門拋錯 / 逾時時的觀察者:({ gateId, phase, message, at })
     */
    constructor({ timeoutMs = null, peekTimeoutMs = null, handleTimeoutMs = null, onError = null } = {}) {
        this.gates = new Map();       // id → { id, peek, handle }
        this.timeoutMs = timeoutMs;   // 單一旋鈕的原值(沒給 = null);實際生效的是下面兩個
        this.peekTimeoutMs = peekTimeoutMs ?? timeoutMs ?? DEFAULTS.gatePeekTimeoutMs;   // 單獨設定優先於單一旋鈕
        this.handleTimeoutMs = handleTimeoutMs ?? timeoutMs ?? DEFAULTS.gateHandleTimeoutMs;
        this.errors = [];             // 最近的閘門錯誤(Ring,上限 50)
        this.errorCount = 0;          // 閘門錯誤的總次數(觀測用;上面的 Ring 只留最近 50 筆)
        this.onError = onError;
        this.askedCount = 0;          // 詢問過的閘門次數(觀測用)
        this.claimedCount = 0;        // 認領次數(觀測用)
        this.timedOutCount = 0;       // peek / handle 逾時次數(觀測用)
        this.replayAskFaults = 0;     // 重播詢問時 peek 拋錯或逾時的次數(只計數,不逐一通報)
    }

    get size() {
        return this.gates.size;
    }

    /**
     * @param {object} gate
     * @param {string} [gate.id]      閘門唯一 ID
     * @param {Function} gate.peek    (message) => boolean | Promise<boolean>;真值 = 本則由本閘門處理
     * @param {Function} [gate.handle] (message, hit) => Promise<void>;認領後執行
     * @returns {string} 閘門 ID
     */
    register({ id = 'gate', peek, handle = null } = {}) {
        if (!id || typeof id !== 'string') throw new Error('GateRegistry.register: 閘門 id 必須為非空字串');
        if (typeof peek !== 'function') throw new Error('GateRegistry.register: peek 必須是函數');
        if (handle !== null && typeof handle !== 'function') throw new Error('GateRegistry.register: handle 必須是函數');
        if (this.gates.has(id)) throw new Error(`GateRegistry.register: 閘門 id 重複 "${id}"`);
        this.gates.set(id, Object.freeze({ id, peek, handle }));
        return id;
    }

    unregister(id) {
        return this.gates.delete(id);
    }

    list() {
        return [...this.gates.values()].map(g => ({ id: g.id, hasHandle: typeof g.handle === 'function' }));
    }

    // 唯讀的狀態與計數(kernel.status() 的一部分):閘門的數量與詢問、認領、逾時的次數 —— 錯誤訊息留在日誌裡
    status() {
        return {
            registered: this.gates.size,
            asked: this.askedCount,
            claimed: this.claimedCount,
            timedOut: this.timedOutCount,
            replayAskFaults: this.replayAskFaults,
            errors: this.errorCount
        };
    }

    // 依登記順序詢問。回傳 { claimed: true, gate, hit } 或 { claimed: false }
    async run(message) {
        for (const gate of this.gates.values()) {
            this.askedCount++;
            let hit;
            try {
                hit = await this._within(gate, 'peek', () => gate.peek(message), this.peekTimeoutMs);
            } catch (error) {
                this._record(gate.id, 'peek', error);
                continue;                                  // fail-open:視為放行
            }
            if (!hit) continue;
            this.claimedCount++;
            if (typeof gate.handle === 'function') {
                try {
                    await this._within(gate, 'handle', () => gate.handle(message, hit), this.handleTimeoutMs);
                } catch (error) {
                    this._record(gate.id, 'handle', error); // 已認領:維持不歸檔
                }
            }
            return { claimed: true, gate, hit };
        }
        return { claimed: false };
    }

    // 只問不領:任一閘門的 peek 回傳真值即為 true —— 冷啟動重播的收錄判準用。
    // 與 run 的差異:handle 不執行;逾時一律有上限(見設定表的 gatePeekTimeoutMs);
    // 錯誤只計數、不逐一通報 —— 重播一次可能問上百則歷史,逐一通報會淹沒日誌
    async wouldClaim(message) {
        for (const gate of this.gates.values()) {
            let hit = false;
            try {
                hit = await this._within(gate, 'peek', () => gate.peek(message), DEFAULTS.gatePeekTimeoutMs);
            } catch (error) {
                this.replayAskFaults++;
                continue;                                  // fail-open:視為不認領
            }
            if (hit) return true;
        }
        return false;
    }

    // 在 deadline 內執行(0 = 不限時);逾時時計數並拋錯(由呼叫端記錄)
    async _within(gate, phase, fn, timeoutMs) {
        const work = Promise.resolve().then(fn);
        if (!(timeoutMs > 0)) return work;
        let timer = null;
        try {
            return await Promise.race([
                work,
                new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        this.timedOutCount++;
                        reject(new Error(`閘門 ${gate.id} ${phase} 逾時(${timeoutMs}ms)`));
                    }, timeoutMs);
                })
            ]);
        } finally {
            if (timer !== null) clearTimeout(timer);
        }
    }

    _record(gateId, phase, error) {
        const record = { gateId, phase, message: error?.message ?? String(error), at: Date.now() };
        this.errorCount++;
        this.errors.push(record);
        if (this.errors.length > ERROR_RING) this.errors.shift();
        if (this.onError) {
            try { this.onError(record); } catch { /* 觀察者自身出錯不影響內核 */ }
        }
    }
}

export default GateRegistry;
