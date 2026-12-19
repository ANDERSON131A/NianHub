// slow-exit.mjs — 連線結束後慢半拍才退場的 worker(收尾要花時間的服務):
// 與 echo 相同,但串流關閉之後 300ms 才 exit 0 —— 核心端的傳輸層應該等它,而不是立刻終止它
import { FRAME } from '../../../src/core/transport/index.js';
import { serve } from './_worker-lib.mjs';

await serve({
    serviceId: 'slow-exit',
    endpoints: ['main'],
    exitDelayMs: 300,
    onFrame: async (session, frame) => {
        if (frame.type !== FRAME.DLVR) return;
        await session.ack(frame.json.correlationId);
    }
});
