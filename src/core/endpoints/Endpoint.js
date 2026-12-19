//Endpoint.js — 對等端點契約(ANCP §5)
// 端點是外部參與者:人所在的平台、回應式服務、微服務、另一個 up70 實例……
// 內核不區分它們是誰 —— 一律實作本契約,由 EndpointsHub 平等派發
// 內核對端點的內部行為零認知、零依賴

export const ANCP_VERSION = '1.0';

export class Endpoint {
    /**
     * @param {string} id    端點唯一 ID(遞迴防護以此比對 entry.authorEndpoint)
     * @param {string} kind  端點種類標籤(由插件自定,僅供識別與面板顯示;內核不解讀其語義)
     * @param {object} [opts]
     * @param {boolean} [opts.activities]  是否訂閱活動事件(kind = 'activity');預設不訂閱 ——
     *        只回應人類話語的端點(摘要、對話)不被加入、釘選這類事件打擾
     * @param {boolean} [opts.direct]      是否接受直接回覆(EndpointsHub.deliverDirect);預設否 ——
     *        平台端點開啟,其餘端點不經此途徑收到任何內容
     */
    constructor(id, kind = 'generic', { activities = false, direct = false } = {}) {
        if (!id || typeof id !== 'string') throw new Error('Endpoint 必須提供字串 id');
        this.id = id;
        this.kind = kind;
        this.activities = activities === true;
        this.direct = direct === true;
    }

    /**
     * 話題有新 entry 時被呼叫。
     * @param {string} channelId
     * @param {string} topicId
     * @param {Array} entries ANCP §3 entry 陣列(未訂閱活動的端點不會收到活動事件)
     * @returns {Promise<void>|void}
     */
    async deliver(channelId, topicId, entries) {
        throw new Error(`Endpoint "${this.id}" 必須覆寫 deliver()`);
    }

    // 註銷時的清理機會(可選覆寫)
    async dispose() {}
}

export default Endpoint;
