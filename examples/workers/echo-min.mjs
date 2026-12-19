// echo-min.mjs — 最小的 stdio worker(交握 + 註冊 + echo)。完整的參考實作在 workers/echo.mjs。
// 用法:node examples/workers/echo-min.mjs(由核心的傳輸層撥號或以子進程拉起)
// wire 的規格:docs/ancp.md §1–§3(entry)與 §8(控制幀);協議函式庫:src/core/transport/index.js
import { Duplex } from 'node:stream';
import { AncpSession, FRAME } from '../../src/core/transport/index.js';

class StdioStream extends Duplex {
    _write(chunk, _, cb) { process.stdout.write(chunk, cb); }
    _final(cb) { cb(); }
    _read() {}
}
const session = new AncpSession({
    stream: new StdioStream(), role: 'service', serviceId: 'echo-min',
    instanceId: `echo-min-${process.pid}`, ancp: '1.x', heartbeatMs: 0
});
session.on('frame', async frame => {
    if (frame.type !== FRAME.DLVR) return;
    const humans = frame.entries.filter(e => e.authorEndpoint === undefined && e.kind !== 'activity');
    for (const e of humans) {
        await session.notify(FRAME.APND, { endpointId: 'main', channelId: frame.json.channelId, topicId: frame.json.topicId }, {
            entries: [{ id: `echo:${e.id}`, authorId: 'echo-min', content: `echo: ${e.content}`, timestamp: e.timestamp + 1, replyToId: e.id, origin: e.origin ?? null }]
        });
    }
    await session.ack(frame.json.correlationId);
});
session.open({ initiate: false })
    .then(() => session.notify(FRAME.REGP, { endpointId: 'main', kind: 'echo-min' }))
    .catch(() => process.exit(1));
