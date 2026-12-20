// Gateway.js
import path from 'node:path';
import TalkHandler from './handlers/TalkHandler/TalkHandler.js';
import UserService from './UserService.js';
import EndpointsHub from './endpoints/EndpointsHub.js';
import GateRegistry from './gates/GateRegistry.js';
import StandardMessage from './StandardMessage.js';
import { ACTIVITY_KIND } from './box/entryFields.js';
import { fallbackLogger } from './Logger.js';

// 歷史 entry → 標準化訊息:只有閘門的 peek 會看到(冷啟動重播的收錄判準)。
// 歷史裡沒有平台細節(權限、身分群、原始物件),一律以最基本的形狀呈現 ——
// 重播不對平台做任何事
function historyToMessage(entry, channelId) {
    const authorId = String(entry.authorId ?? 'unknown');
    return new StandardMessage({
        id: entry.id ?? null,
        platform: entry.origin?.platform ?? 'history',
        author: { id: authorId, tag: authorId, isBot: entry.isBot === true },
        channel: { id: String(entry.origin?.channelId ?? channelId) },
        content: String(entry.content ?? ''),
        timestamp: entry.timestamp,
        raw: null
    });
}

// 內核不認識任何分流政策。「! 開頭是指令」「; 開頭是管理指令」這類規則由插件以閘門
// 登記(見 GateRegistry);內核只負責順序:先問閘門,沒人認領才歸檔
export default class Gateway {
    /**
     * @param {object} opts
     * @param {EndpointsHub} [opts.hub]            端點匯流排;未提供則自建(外掛可透過 gateway.hub 取得)
     * @param {object}       [opts.demuxerOptions]  分群參數與觀測 hook(onDecision/onSplit/onMove);
     *                                              historyFilter 可覆寫冷啟動重播的收錄判準
     *                                              (預設:非空白即收錄;
     *                                              被閘門認領的舊內容在任何判準之下都排除)
     * @param {object|null}  [opts.historyProvider] 冷啟動時的頻道歷史來源
     * @param {UserService}  [opts.userService]     使用者統計服務(可注入以達多實例隔離)
     * @param {object}       [opts.store]           TopicStore 儲存實作(透傳給 TopicDemuxer)
     * @param {string}       [opts.dataDir]         實例級資料目錄(未注入 store/userService 時使用)
     * @param {GateRegistry} [opts.gates]           閘門登記表(歸檔前的詢問);未提供則自建
     * @param {object}      [opts.logger]           日誌器(與內核共用等級與輸出串流);分群器與自建的使用者統計
     *                                              各從這裡分出子日誌器。單獨建構時用預設日誌器
     * @param {Function}    [opts.beforeMessage]    線上訊息在 isBot／閘門／歸檔之前的可選前處理:
     *                                              (message) => message | null;回 null 表示丟棄。歷史重播不呼叫
     */
    constructor({ hub = null, historyProvider = null, botId = 'ancraftbot', demuxerOptions = {}, userService = null, store = undefined, dataDir = undefined, gates = null, logger = null, beforeMessage = null } = {}) {
        this.beforeMessage = typeof beforeMessage === 'function' ? beforeMessage : null;
        this.workCount = 0;
        this.hub = hub ?? new EndpointsHub();
        this.gates = gates ?? new GateRegistry();
        this.logger = logger ?? fallbackLogger('gateway');
        const mergedDemuxer = {
            ...(dataDir ? { dataDir } : {}),
            ...(store ? { store } : {}),
            ...demuxerOptions
        };
        // 冷啟動重播的收錄判準與線上同一把尺:線上會被閘門認領的內容,重播時同樣排除,不進話題 ——
        // 以同一組 peek 詢問歷史(GateRegistry.wouldClaim)。自訂 historyFilter 只是額外的篩選:
        // 被閘門認領的內容在任何篩選器之下都不是對話
        const baseFilter = demuxerOptions.historyFilter ?? (entry => String(entry?.content ?? '').trim().length > 0);
        this.talkHandler = new TalkHandler({
            hub: this.hub,
            historyProvider,
            botId,
            demuxerOptions: {
                ...mergedDemuxer,
                // 分群器的日誌器從這裡分出來;呼叫端以 demuxerOptions.logger 指定時照它的
                logger: demuxerOptions.logger ?? this.logger.child('demuxer'),
                historyFilter: async (entry, channelId) => {
                    if (!(await baseFilter(entry))) return false;
                    // 線上:機器人的內容在閘門之前就被略過;重播比照
                    if (this.gates.size === 0 || entry.isBot === true || entry.authorId === botId) return true;
                    return !(await this.gates.wouldClaim(historyToMessage(entry, channelId)));
                }
            }
        });
        this.botId = botId;

        // 使用者統計服務(優先採外部注入,否則依實例級 dataDir 建構)
        this.userService = userService ?? new UserService(dataDir ? path.join(dataDir, 'userlist.json') : undefined, { logger: this.logger.child('user') });

        this._inflight = new Set();   // 在途訊息的處理 promise(whenIdle 的靜止依據)
        this.logger.debug('初始化完成');
    }

    // 進入訊息(回傳 promise:閘門、歸檔與統計更新皆在統一錯誤邊界內完成)
    // 在途的處理記入 _inflight:關機流程以 whenIdle() 等待「閘門 + 歸檔 + 統計寫入」一併收尾
    async forward(message) {
        this.workCount++;
        // 先登記在途 promise 再執行使用者程式:同步重入時 whenIdle() 看不到缺口
        const run = Promise.resolve().then(() => this._process(message));
        this._inflight.add(run);
        try {
            await run;
        } finally {
            this._inflight.delete(run);
        }
    }

    // 訊息管線靜止信號:所有已進入 forward 的訊息都已完成歸檔與統計寫入。
    // 以迴圈取得快照:等待期間又有訊息進來時,同樣等到它收尾
    async whenIdle() {
        for (;;) {
            const pending = [...this._inflight];
            if (pending.length === 0) return;
            await Promise.allSettled(pending);
        }
    }

    // 逐則訊息的追蹤行一律 debug(預設不印,UP70_LOG_LEVEL=debug 才看得到),而且只有頻道 id 與長度:
    // 作者名、頻道名與內容都不進日誌 —— 日誌是診斷用的,不是訊息的副本
    async _process(message) {
        if (this.beforeMessage) {
            message = await this.beforeMessage(message);
            if (message === null) return;
        }
        const channelId = message.channel.id;
        this.logger.debug(`收到訊息 | 頻道: ${channelId}`);
        if (message.author.isBot) {
            this.logger.debug('機器人內容 | 略過');
            return; // 忽略機器人的訊息
        }

        try {
            // 空內容不是一句話:略過,不歸檔、不計統計
            const content = String(message.content ?? '').trim();
            if (content.length === 0) {
                this.logger.debug('非法 box (空內容): content.length=0 | 略過');
                return;
            }

            // 閘門(歸檔前的詢問,ANCP §4.2 的 GATE):依登記順序,第一個認領者勝。
            // 被認領的訊息不歸檔、不派發,由閘門自行處理(仍計統計)。沒有登記任何閘門時不進這一段
            if (this.gates.size > 0) {
                const verdict = await this.gates.run(message);
                if (verdict.claimed) {
                    this.logger.debug(`閘門認領 | 閘門: ${verdict.gate.id} | 頻道: ${channelId}`);
                    await this.userService.updateUserRecord(message);
                    return;
                }
            }

            // 活動事件:接入層觀察到的成員加入、釘選……(kind = 'activity');其餘是對話
            const activity = message.kind === ACTIVITY_KIND;
            if (activity) {
                this.logger.debug(`活動事件 | 動作: ${message.activity} | 頻道: ${channelId}`);
                this.logger.debug('box [ACTV]');
                await this.talkHandler.handleActivity(message);
            } else {
                // 日誌只記長度,不帶內容:訊息是使用者的文字,生產日誌不留副本
                this.logger.debug(`處理原始內容 | 長度: ${content.length}`);
                this.logger.debug('box [TALK]');
                await this.talkHandler.handleTalk(message);
            }

            // 更新使用者統計(寫入由 UserService 序列排隊);活動不是使用者打的字,不計
            if (!activity) await this.userService.updateUserRecord(message);
        } catch (error) {
            this.logger.error('處理訊息時發生錯誤', error);
        }
    }
}

// 這是訊息管線的入口:接收 → 閘門 → 歸檔。
// 內核不決定「什麼是指令」—— 那是插件的閘門;平台差異全部由 adapter 處理,
// 這裡只看 StandardMessage
