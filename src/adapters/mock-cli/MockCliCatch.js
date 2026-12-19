//MockCliCatch.js
import readline from 'readline';
import MessageCatch from '../../core/MessageCatch.js';
import StandardMessage from '../../core/StandardMessage.js';
import PlatformEndpoint from '../../core/endpoints/PlatformEndpoint.js';
import { ACTIVITY_KIND } from '../../core/box/entryFields.js';
import MockCliHistory from './MockCliHistory.js';

// mock-cli 假想平台的接入層(終端機模擬版)
// 輸入格式:「#頻道 使用者:訊息內容」 例:#general alice:你好
// 只輸入一行文字時 視為在目前頻道以 user 身分發言
// 特殊語法: >>內容 回覆上一則(reply 鏈) · @名字 指定對象(tag 信號,歸入其話題)
// 特殊指令: /join #頻道 切換頻道(並發出 join 活動事件)  /pin 釘選該頻道最後一則(活動事件)
//           /quit 離開
// 內建使用者目錄:user(一般權限) admin(ADMINISTRATOR) 其他名字視為一般使用者
//
// 這一層的 console.log 是終端機「給人看的輸出」:對話的呈現、指令的回應、開場說明 —— 走 stdout,
// 不經日誌器(不帶時間戳,格式由終端機自己決定)。核心的診斷一律走日誌器到 stderr(見 core/Logger.js)

export default class MockCliCatch extends MessageCatch {
    constructor(options = {}) {
        super({ platform: 'mock-cli', autoConnect: false, botId: options.botId ?? 'ancraftbot' });
        this.history = new MockCliHistory();
        this.currentChannel = { id: options.defaultChannel ?? 'general', name: options.defaultChannel ?? 'general' };
        this.defaultUserId = options.userId ?? 'user';
        this.msgSeq = 0;
        this.lastMsgId = new Map();   // channelId → 最後一則訊息ID(`>>` 回覆語法用)
        this.rl = null;

        // 假想平台的使用者目錄 模擬不同權限以便測試分流
        this.directory = new Map([
            ['user', { id: 'user', tag: 'user', permissions: [], roles: [] }],
            ['admin', { id: 'admin', tag: 'admin', permissions: ['ADMINISTRATOR'], roles: ['Admin'] }]
        ]);
    }

    // 供 Gateway/TalkHandler 使用的頻道歷史查詢
    getHistoryProvider() {
        return this.history;
    }

    // 呈現一行給人看(對話的呈現、指令的回應、平台動作):終端機寫到 stdout,不經日誌器。
    // 子類可以換掉輸出的去處(例如無頭宿主把同一行轉給別的通道),呈現什麼、何時呈現都沿用這一層
    present(line) {
        console.log(line);
    }

    // 註冊平台端點:認領「別的端點(插件)寫進本平台頻道」的 entry,送達到終端機。
    // 這就是回覆回到平台的方式(ANCP §3 origin)—— 內核不知道終端機的存在。
    // 指令的即時回覆(ctx.reply 的直接回覆)也走這裡:送達方式相同,差別只在發言者名稱(見下)
    registerTo(hub) {
        const history = this.history;
        const botId = this.botId;
        this.endpoint = hub.register(new PlatformEndpoint(this.platform, async (entry, channelId, { topicId } = {}) => {
            // 活動事件(插件以活動表達「讓平台做一件事」):呈現該動作,不寫入頻道歷史 ——
            // 歷史是訊息的紀錄,冷啟動重播時不該把活動當成一則訊息
            if (entry.kind === ACTIVITY_KIND) {
                // purge:刪除該頻道最近 count 則訊息(活動名稱對內核不透明,由平台賦予意義)
                if (entry.activity === 'purge') {
                    const count = Number(entry.meta?.count ?? 0);
                    const removed = history.removeRecent(channelId, count);
                    this.present(`[${channelId}] ▸ 已刪除 ${removed} 條訊息`);
                    return;
                }
                this.present(`[${channelId}] ▸ ${entry.content}`);
                return;
            }
            // 發言者:話題裡的端點回覆以該端點的作者名呈現(終端機看得出是誰在回話);
            // 直接回覆(ctx.reply,不經話題、topicId 為 null)是機器人自己的話,以 botId 為作者 ——
            // 與舊版回覆閉包一致。經本平台送出的都標記 isBot
            const speaker = topicId == null ? botId : entry.authorId;
            this.present(`[${channelId}] ${speaker}: ${entry.content}`);
            const entryId = entry.id ?? `e-${Date.now()}`;
            history.record(channelId, {
                id: entryId, authorId: speaker, content: String(entry.content),
                timestamp: entry.timestamp ?? Date.now(), replyToId: entry.replyToId ?? null,
                origin: { platform: this.platform, channelId }, isBot: true
            });
            this.lastMsgId.set(channelId, entryId);
        }));
        return this.endpoint;
    }

    // 平台「登入」:終端機沒有帳號系統 直接開一條輸入通道
    async connect() {
        this.rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
        this.rl.on('line', (line) => this.handleLine(line.trim()));
        this.rl.on('close', () => {
            console.log('[mock-cli] 連線關閉,等管線收尾後結束…');
            // /quit 與 stdin 結束都走到這裡:對外發出 close 事件,入口據此進入
            // 優雅關機(SIGINT 與 /quit 同一出口);保險絲只接手關機卡死的情形,
            // 正常關機在保險絲到期前完成,先到的 process.exit(0) 會取消它
            this.emit('close');
            setTimeout(() => process.exit(1), 8000);
        });
        this.connected = true;
        await this.logStatistics();
        console.log('[mock-cli] 開始輸入訊息 | 格式: #頻道 使用者:內容 | >>內容 回覆上一則 | @名字 指定對象 | /join #頻道 切頻道 | /pin 釘選最後一則 | /quit 離開');
        console.log('[mock-cli] 內建使用者: user(一般) admin(ADMINISTRATOR) 其他名字視為一般使用者');
    }

    handleLine(line) {
        if (!line) return;

        if (line === '/quit') {
            this.rl.close();
            return;
        }

        if (line.startsWith('/join')) {
            const name = (line.split(/\s+/)[1] || 'general').replace(/^#/, '');
            this.currentChannel = { id: name, name };
            console.log(`[mock-cli] 已切換到頻道 #${name}`);
            // 切換頻道 = 成員加入:發出 join 活動事件(對象為終端機的使用者)
            this.receiveActivity(this.currentChannel, this.getUser(this.defaultUserId), 'join', this.defaultUserId);
            return;
        }

        if (line === '/pin') {
            const target = this.lastMsgId.get(this.currentChannel.id);
            if (!target) {
                console.log(`[mock-cli] #${this.currentChannel.name} 還沒有可釘選的訊息`);
                return;
            }
            console.log(`[mock-cli] 已釘選 ${this.currentChannel.name} 的最後一則訊息`);
            this.receiveActivity(this.currentChannel, this.getUser(this.defaultUserId), 'pin', target);
            return;
        }

        let channel = this.currentChannel;
        let userName = this.defaultUserId;
        let content = line;

        // #頻道 使用者:內容
        const m = line.match(/^#(\S+)\s+(\S+?)\s*:\s*(.+)$/);
        if (m) {
            channel = { id: m[1], name: m[1] };
            userName = m[2];
            content = m[3];
        }

        this.receiveMessage(channel, this.getUser(userName), content);
    }

    // 平台活動 → 標準化訊息(kind = 'activity')→ 核心管線。
    // 活動不是誰說的話:不寫入頻道歷史(歷史是訊息的紀錄,重播時不該把活動當訊息),
    // 也不佔用 lastMsgId(`>>` 回覆的對象是訊息)
    receiveActivity(channel, author, activity, target = null) {
        const standard = new StandardMessage({
            id: `act-${Date.now()}-${++this.msgSeq}`,
            platform: this.platform,
            author: { ...author, isBot: false },
            channel: { ...channel },
            content: null,
            timestamp: Date.now(),
            kind: ACTIVITY_KIND,
            activity,
            target,
            raw: null
        });
        this.emitMessage(standard);
    }

    getUser(name) {
        return this.directory.get(name) ?? { id: name, tag: name, permissions: [], roles: [] };
    }

    // 平台事件 → 標準化訊息 → 核心管線。
    // 訊息是純資料:回覆不靠訊息上掛函數,而是平台端點認領 entry 後送達(見 registerTo)
    // `>>內容` 語法 = 回覆該頻道最後一則訊息(reply 鏈:直接指向,話題歸屬最強信號)
    // `@名字` 隨 content 原樣送達內核,由 TopicDemuxer 解析(tag 信號:點名指向)
    receiveMessage(channel, author, content) {
        const msgId = `nd-${Date.now()}-${++this.msgSeq}`;
        const timestamp = Date.now();
        const history = this.history;
        const botId = this.botId;

        let replyToId;
        if (String(content).startsWith('>>')) {
            replyToId = this.lastMsgId.get(channel.id) ?? null;
            content = String(content).slice(2).trim();
        }

        // 記錄使用者訊息到頻道歷史(帶 id 與 replyToId 供話題上下文重建)
        history.record(channel.id, {
            id: msgId, authorId: author.id, content, timestamp, replyToId: replyToId ?? null,
            origin: { platform: this.platform, channelId: channel.id }, isBot: author.id === botId
        });
        this.lastMsgId.set(channel.id, msgId);

        const standard = new StandardMessage({
            id: msgId,
            platform: this.platform,
            author: { ...author, isBot: author.id === botId },
            channel: { ...channel },
            content,
            timestamp,
            replyToId,
            raw: null
        });

        this.emitMessage(standard);
    }
}


// 這是 mock-cli 平台的廣域接聽封裝
// 示範一個平台 adapter 需要做的全部事情:
// 1. 繼承 core/MessageCatch 覆寫 connect() 建立監聽
// 2. 平台事件包成 StandardMessage 後呼叫 emitMessage()(純資料,沒有閉包)
// 3. 註冊 PlatformEndpoint 認領插件寫進話題的回覆,以及指令的直接回覆(ctx.reply)
// 4. 於 send 內處理插件以活動事件表達的平台動作(如 purge)
// 5. 提供一個 HistoryProvider(fetchRecentMessages)供冷啟動重建上下文
// 核心管線(Gateway/TopicDemuxer/EndpointsHub)對 mock-cli 一無所知
