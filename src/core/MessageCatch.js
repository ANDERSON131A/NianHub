//MessageCatch.js
import EventEmitter from 'events';
import { fallbackLogger } from './Logger.js';

// 訊息接入基底類 繼承自 EventEmitter
// 核心只負責:接入生命週期與事件轉發介面
// 實際的平台連線與監聽 由各平台的 adapter(繼承本類)覆寫 connect() 實作
// adapter 收到平台事件後 呼叫 emitMessage(standardMessage) 轉發進核心管線

export default class MessageCatch extends EventEmitter {
    constructor(options = { autoConnect: true }) { // 增加 options 參數,預設為自動接入
        super();

        this.platform = options.platform ?? 'unknown'; // 平台名稱
        this.botId = options.botId ?? 'ancraftbot';    // 機器人在該平台上的使用者ID
        this.startTime = Date.now();
        this.connected = false;
        this.logger = options.logger ?? null;          // 診斷日誌(接入失敗之類);單獨建構時用預設日誌器

        // 如果 options.autoConnect 為 true,則自動接入
        if (options.autoConnect) {
            this.connect().catch(err => { // 使用 .catch 處理可能的接入錯誤
                (this.logger ?? fallbackLogger('adapter')).error('自動接入過程中發生錯誤', err);
            });
        }
    }//預建構結束

    // 平台 adapter 必須覆寫此方法
    // 完成平台連線(登入、監聽)後 發 standardMessage 時呼叫 emitMessage()
    async connect() {
        throw new Error('平台 adapter 必須覆寫 connect()');
    }

    // 接入時的統計 子類可覆寫。這是接入層對使用者的開場白,不是診斷:走 stdout(console),
    // 與接入層呈現對話的輸出同一條路(日誌走 stderr,見 Logger.js)
    async logStatistics() {
        console.log(`[${this.platform}] 機器人已上線,準備接收消息!`);
        console.log(`啟動時間: ${Date.now() - this.startTime} 毫秒`);
    }

    // 事件轉發:平台訊息(標準化後) → newMessage
    emitMessage(standardMessage) {
        this.emit('newMessage', standardMessage);
    }
}

export { MessageCatch };


// 這是一個廣域接聽的封裝(平台無關版)
// 不再綁定任何特定平台 只約定:接入層發出 newMessage 事件
// 事件內容必須是 StandardMessage 統一訊息模型
// 並且包含了自動接入 對於專注於文字處理的服務非常方便
// 實際用法 由平台 adapter 繼承本類 並覆寫 connect() 建立監聽物件
