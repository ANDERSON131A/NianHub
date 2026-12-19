// supervisor.js — 連線監督者:對每一條傳輸連結反覆執行
//   建立串流 → 交握 → 上線 → 等待斷線 → 退避後重連
//
// 原理:
//   - 監督者只消費 transport 契約({ label, start(), stop() },見 contract.js)與 ctx.transport 的
//     連線階段:位元組流從哪裡來、幀怎麼配對,都不在這一層。
//   - 重連是「指數退避、有上限」:連續失敗時 200ms → 400ms → 800ms …… 最高 10 秒,
//     最多 restartMax 次(預設 5)。連線曾穩定存活 30 秒,額度重新計算 ——
//     偶發的崩潰永遠救得回來;起不來的設定則在幾秒內停下並留下紀錄。
//   - 啟動不等連線:startAll() 立即返回,各連結在背景各自連線;對端還沒出現並不擋內核開機。
//   - stopAll() 是確定性的:通知在線的對端(SHUT)→ 停掉每個 transport → 叫醒退避中的等待 → 等迴圈結束。
//     契約保證 stop() 之後尚未完成的 start() 會以錯誤拒絕,等待連線的迴圈因此都能收尾;
//     退避中的迴圈被叫醒之後直接結束,關機不必等退避時間走完(最長 10 秒)。
//
// 本層不重播任何派發:斷線時在途的 DLVR 由連線階段以拒絕結案(hub 記錄並觸發 onError)。

import { assertTransport } from './contract.js';

export const RESTART_BASE_MS = 200;        // 首次重連前的等待
export const RESTART_MAX_MS = 10000;       // 退避等待的上限
export const RESTART_RESET_MS = 30000;     // 連線存活超過此期間,重連額度重新計算
export const DEFAULT_RESTART_MAX = 5;

const unrefSleep = ms => new Promise(resolve => { setTimeout(resolve, ms).unref?.(); });
const messageOf = error => error?.message ?? String(error);

export class Supervisor {
    /**
     * @param {object}   opts
     * @param {Array}    opts.links        [{ name, transport, onSession?(session), onOpen?(session, peer), onClose?(info) }]
     * @param {Function} opts.makeSession  (link, stream) → AncpSession(核心端)
     * @param {Function} opts.log          診斷日誌(一般)
     * @param {Function} opts.warn         診斷日誌(警告)
     * @param {number}   [opts.restartMax] 連續失敗後的重連上限(預設 5)
     * @param {Function} [opts.sleep]      可注入的等待(測試用)
     */
    constructor({
        links, makeSession, log = () => {}, warn = () => {}, restartMax = DEFAULT_RESTART_MAX,
        restartBaseMs = RESTART_BASE_MS, restartMaxMs = RESTART_MAX_MS, restartResetMs = RESTART_RESET_MS,
        sleep = unrefSleep
    }) {
        if (!Number.isSafeInteger(restartMax) || restartMax < 0) {
            throw new RangeError(`Supervisor: restartMax 必須是非負整數(收到 ${restartMax})`);
        }
        this.links = links.map(link => {
            assertTransport(link.transport, `連結 ${link.name} 的 transport`);
            return {
                ...link, state: 'idle', restarts: 0, reason: null,
                session: null, peer: null, closes: 0, openedAt: 0
            };
        });
        this.makeSession = makeSession;
        this.log = log;
        this.warn = warn;
        this.restartMax = restartMax;
        this.restartBaseMs = restartBaseMs;
        this.restartMaxMs = restartMaxMs;
        this.restartResetMs = restartResetMs;
        this._sleep = sleep;
        this._sleepers = new Set();       // 退避中的等待:stopAll() 立刻叫醒它們
        this.stopping = true;             // 尚未 startAll
        this._loops = [];
    }

    // 每一條連結各跑一個迴圈;立即返回(連線在背景成立)。回傳各迴圈的結尾 promise
    startAll() {
        this.stopping = false;
        this._loops = this.links.map(link => this._run(link));
        return this._loops;
    }

    // 確定性關機:通知在線的對端 → 停掉每個 transport(等待中的 start() 隨之拒絕)→ 等所有迴圈收尾
    async stopAll() {
        this.stopping = true;
        for (const wake of [...this._sleepers]) wake();          // 退避中的連結不必等退避時間走完
        await Promise.all(this.links
            .filter(link => link.session && !link.session.closed)
            .map(link => link.session.close('DONE').catch(() => { /* 對端已斷 */ })));
        for (const link of this.links) {
            try {
                await link.transport.stop();
            } catch (error) {
                this.warn(`${link.transport.label}:stop 失敗:${messageOf(error)}`);
            }
        }
        await Promise.all(this._loops);
        for (const link of this.links) if (link.state !== 'down') link.state = 'stopped';
    }

    // 重連退避的等待:stopAll() 叫人起床時立刻結束(不等退避時間走完)。
    // 注入的 sleep 照樣被呼叫(測試可以觀察等待的長度);它自己的計時器不影響這裡的提早結束
    _wait(ms) {
        return new Promise(resolve => {
            let settled = false;
            const wake = () => {
                if (settled) return;
                settled = true;
                this._sleepers.delete(wake);
                resolve();
            };
            this._sleepers.add(wake);
            Promise.resolve(this._sleep(ms)).then(wake, wake);
        });
    }

    // 各連結的現況(診斷用;傳輸插件經 ctx.provideStatus 公開給部署端):狀態、重連與斷線次數、
    // 對端的服務、心跳的來回時間 —— 沒有訊息內容
    status() {
        return this.links.map(({ name, state, restarts, reason, peer, closes, session }) => ({
            name, state, restarts, reason, serviceId: peer?.serviceId ?? null, closes,
            rttMs: session?.rttMs ?? null, maxRttMs: session?.maxRttMs ?? 0
        }));
    }

    // 第 n 次重連前的等待:base × 2^(n-1),最高上限
    backoffMs(restarts) {
        return Math.min(this.restartBaseMs * 2 ** Math.max(restarts - 1, 0), this.restartMaxMs);
    }

    // 呼叫連結的斷線回呼:回呼本身拋錯只記錄,不中斷重連迴圈
    async _notifyClose(link, info) {
        try {
            await link.onClose?.(info);
        } catch (error) {
            this.warn(`${link.transport.label}:斷線回呼失敗:${messageOf(error)}`);
        }
    }

    async _run(link) {
        const label = link.transport.label;
        while (!this.stopping) {
            link.state = 'connecting';
            let session = null;
            try {
                const stream = await link.transport.start();
                session = this.makeSession(link, stream);
                link.session = session;
                // 交握之前就開始收幀:對端在回 HELO 的同一瞬間送出的幀,由連結排隊到交握完成
                await link.onSession?.(session);
                if (this.stopping) {                            // start() 期間收到了關機
                    await session.close('DONE').catch(() => { /* 串流已結束 */ });
                    break;
                }
                const closed = new Promise(resolve => session.once('close', resolve));
                const peer = await session.open();
                link.openedAt = Date.now();
                link.peer = peer;
                link.state = 'online';
                link.reason = null;
                this.log(`${label}:已上線(${peer.role} ${peer.serviceId}/${peer.instanceId},ancp ${peer.ancp})`);
                await link.onOpen?.(session, peer);

                const info = await closed;                      // 等待斷線
                link.closes++;
                link.state = 'offline';
                link.reason = info.reason;
                await this._notifyClose(link, info);
                this.log(`${label}:已斷線(${info.reason}${info.remote ? ',對端關閉' : ''})`);
                // 曾穩定存活的連線:這次是偶發的斷線,重連額度重新計算
                if (Date.now() - link.openedAt >= this.restartResetMs) link.restarts = 0;
            } catch (error) {
                // start() 失敗、交握被拒或逾時(連線階段已自行關閉)
                link.closes++;
                link.state = 'offline';
                link.reason = error?.code ?? messageOf(error);
                // 連線階段已建立(交握被拒或逾時):連結需要收尾;start() 本身失敗則沒有任何東西需要摘除
                if (session) await this._notifyClose(link, { reason: link.reason, error });
                if (!this.stopping) this.warn(`${label}:連線失敗:${messageOf(error)}`);
            }
            link.session = null;
            link.peer = null;
            if (this.stopping) break;

            link.restarts++;
            if (link.restarts > this.restartMax) {
                link.state = 'down';
                this.warn(`${label}:重連已達上限 ${this.restartMax} 次,停止重連`);
                break;
            }
            link.state = 'backoff';
            await this._wait(this.backoffMs(link.restarts));
        }
        if (link.state !== 'down') link.state = 'stopped';
    }
}

export default Supervisor;
