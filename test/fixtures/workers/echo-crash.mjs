// echo-crash.mjs — 會崩潰一次的回聲服務(端到端驗證連線監督者的重連):
// 收到內容為「crash」的訊息即 exit 1;其餘比照 echo —— 回 ACKN 並以 APND 寫回一則回聲 entry
import { FRAME } from '../../../src/core/transport/index.js';
import { serve } from './_worker-lib.mjs';

await serve({
    serviceId: 'echo',
    endpoints: ['main'],
    onFrame: async (session, frame) => {
        if (frame.type !== FRAME.DLVR) return;
        const [entry] = frame.entries;
        if (entry.content === 'crash') process.exit(1);
        await session.ack(frame.json.correlationId);
        const { endpointId, channelId, topicId } = frame.json;
        if (typeof topicId !== 'string') return;   // 直接回覆(topicId 為 null)不寫回話題
        await session.notify(FRAME.APND, { endpointId, channelId, topicId }, {
            entries: [{
                ...entry,
                id: `echo-${Date.now()}-${process.pid}`,
                authorId: 'echo-bot',
                content: `回聲:${entry.content}`,
                timestamp: Date.now()
            }]
        });
    }
});
