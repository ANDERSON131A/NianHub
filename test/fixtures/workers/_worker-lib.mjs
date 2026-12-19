// _worker-lib.mjs — fixture worker 共用的 stdio 雙工與 ANCP 服務端接線
// worker 一側同樣以自訂 Duplex 接 process.stdin / process.stdout(不用 Duplex.from):
//   可寫側 → process.stdout:_write 把 cb 交給 stdout.write,真正排出才回呼 —— 背壓與核心端對稱
//   可讀側 ← process.stdin:第一次 _read() 才讓 stdin 流動;push 回 false 就暫停,再次 _read 恢復
import { Duplex } from 'node:stream';
import { AncpSession, FRAME } from '../../../src/core/transport/index.js';

class StdioDuplex extends Duplex {
    constructor() {
        super({ highWaterMark: 64 * 1024 });
        this._inHooked = false;
    }

    _write(chunk, encoding, cb) {
        process.stdout.write(chunk, encoding, cb);
    }

    // process.stdout 不以 end() 關閉(契約):end() 之前所有寫入回呼都已完成 —— 最後的幀都已排進管道,
    // 寫入側的收尾交給行程結束時的常規沖刷
    _final(cb) {
        cb();
    }

    _read() {
        if (!this._inHooked) {
            this._inHooked = true;
            process.stdin.on('data', chunk => {
                if (!this.push(chunk)) process.stdin.pause();
            });
            process.stdin.on('end', () => this.push(null));
        } else {
            process.stdin.resume();
        }
    }
}

// 標準服務端:交握(對端先送 HELO)後,把其餘幀交給 onFrame(session, frame);
// endpoints 列出的端點以 REGP 註冊。串流關閉(核心端收線)時進程自願退場(exit 0),
// 讓核心端的傳輸層以「正常結束」結案,而不是靠 kill。
// exitDelayMs:串流關閉之後拖延多久才退場(模擬收尾要花時間的服務)
export async function serve({
    serviceId, instanceId = `pid-${process.pid}`, endpoints = [], heartbeatMs = 0, onFrame = null, exitDelayMs = 0
} = {}) {
    const stream = new StdioDuplex();
    const session = new AncpSession({ stream, role: 'service', serviceId, instanceId, heartbeatMs });
    session.on('frame', frame => {
        if (!onFrame) return;
        Promise.resolve(onFrame(session, frame)).catch(() => process.exit(1));   // fixture 的處理器出錯即崩潰
    });
    stream.on('close', () => setTimeout(() => process.exit(0), exitDelayMs));
    await session.open({ initiate: false });
    for (const endpointId of endpoints) await session.notify(FRAME.REGP, { endpointId });
    return session;
}
