// echo.mjs — 標準回聲服務:交握、註冊端點 main、對 DLVR 回 ACKN 並以 APND 寫回一則回聲 entry
import { FRAME } from '../../../src/core/transport/index.js';
import { serve } from './_worker-lib.mjs';

console.error('[stderr] echo worker 已啟動');   // 測試用:驗證 child.stderr 逐行交給 logger、不落地本行程

await serve({
    serviceId: 'echo',
    endpoints: ['main'],
    onFrame: async (session, frame) => {
        if (frame.type !== FRAME.DLVR) return;
        await session.ack(frame.json.correlationId);
        const [entry] = frame.entries;
        const { endpointId, channelId, topicId } = frame.json;
        if (typeof topicId !== 'string') return;   // 直接回覆(topicId 為 null)不寫回話題
        await session.notify(FRAME.APND, { endpointId, channelId, topicId }, {
            entries: [{
                ...entry,
                id: `echo-${Date.now()}-${process.pid}`,
                authorId: 'echo-bot',
                authorEndpoint: 'echo-bot',
                content: `回聲:${entry.content}`,
                timestamp: Date.now()
            }]
        });
    }
});
