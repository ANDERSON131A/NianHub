// errors.js — 核心的錯誤類別:機器可讀的 code,加上只有名稱與計數的訊息(不含設定值、訊息內容與頻道名)。
// 錯誤碼:
//   ERR_UP70_SETTINGS       —— 設定值不合規(settings.js 的 SettingsError;既有類別,不繼承這裡的 Up70Error)
//   ERR_UP70_STOP_TIMEOUT   —— kernel.stop() 有步驟超過總期限(或某個收尾回呼超過 1 秒的上限)
//   ERR_UP70_PERSIST_TIMEOUT —— flushAll(timeoutMs) 有頻道在期限內沒能寫入(該頻道保持待寫)
//   ERR_UP70_STATE          —— 現在這個階段不能做這件事(例:正在關機時呼叫 start())
// 外部的呼叫端用 error.code 判別;details 是唯讀的補充(步驟名、計數、期限),不放內容
export class Up70Error extends Error {
    constructor(code, message, details = undefined) {
        super(message);
        this.name = 'Up70Error';
        this.code = code;
        if (details !== undefined) this.details = Object.freeze({ ...details });
    }
}

export default Up70Error;
