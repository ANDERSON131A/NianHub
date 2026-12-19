// contract.js — 傳輸層與連線監督者之間的唯一介面
//
// 每種傳輸(stdio / socket / HTTP 橋)都是一個 factory:
//
//   createXxxTransport(spec, { logger, token }) → transport
//
//   transport = {
//     label: string,                // 診斷用名稱,例如 "stdio:echo"、"tcp:127.0.0.1:7000"
//     start(): Promise<Duplex>,     // 建立一條新的位元組流,交給 AncpSession
//     stop(): Promise<void>         // 停止:關閉這個 transport 開出的所有串流、釋放資源
//   }
//
// 監督者(supervisor)只消費這個介面:重連時再度 start(),關閉或卸載時 stop()。
// 交握、心跳、請求配對全在 AncpSession —— transport 只負責「給我一條 Duplex」。
//
// 串流契約(Node 標準 Duplex):
//   - start() 回傳時串流尚未開始讀取;AncpSession 以 'data' 事件消費
//   - 背壓必須如實傳遞:write() 回傳 false 之後,可寫時發 'drain'
//     (Duplex.from({ writable, readable }) 不符合這一點 —— 請以自訂 Duplex 實作 _write / _read)
//   - 對端結束或出錯:發 'end' / 'close' / 'error',AncpSession 據此結束連線
//   - start() 失敗:以 Error 拒絕,監督者記錄後退避重試
//   - 橋接到行程層級的 stdio(process.stdout)時,end() 只結束寫入佇列 ——
//     不要轉呼 process.stdout.end()(行程層級的 stdio 無法關閉,會以串流錯誤收場)
//   - 可讀側的 'end' 原樣轉發即可:連線階段會先讓同一批輸入的回應寫出,再結束連線
//   - 監聽模式:每次 start() 等待並回傳「下一條」連線的串流;同一時間只服務一條
//   - stop() 之後,尚未完成的 start()(例如監聽模式還在等連線)必須以 Error 拒絕 ——
//     監督者的關機靠它收尾
//   - 乾跑(UP70_DRY_RUN=1)由插件入口統一把關,factory 不必自行判斷
//
// 信任:token 只在 AncpSession 的交握裡比對;HTTP 橋另以 Authorization 標頭攜帶同一個 token

import { Duplex } from 'node:stream';

// 檢查一個物件是否符合 transport 契約;不合格即拋 TypeError
export function assertTransport(transport, what = 'transport') {
    const ok = transport !== null && typeof transport === 'object'
        && typeof transport.label === 'string' && transport.label.length > 0
        && typeof transport.start === 'function' && typeof transport.stop === 'function';
    if (!ok) {
        throw new TypeError(`${what} 必須提供 { label, start(): Promise<Duplex>, stop(): Promise<void> }`);
    }
    return transport;
}

// 檢查 start() 的回傳值是 Duplex
export function assertStream(stream, label = 'transport') {
    if (!(stream instanceof Duplex)) {
        throw new TypeError(`${label}: start() 必須回傳 Duplex(收到 ${stream?.constructor?.name ?? typeof stream})`);
    }
    return stream;
}
