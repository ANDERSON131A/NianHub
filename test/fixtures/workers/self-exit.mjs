// self-exit.mjs — 交握完成後自願正常退場(exit 0):
// 核心端的串流應隨 stdout 的 'end' 自然結束,session 以 CLOSED 結案(而非 ERROR)
import { serve } from './_worker-lib.mjs';

await serve({ serviceId: 'self-exit' });
setTimeout(() => process.exit(0), 60);
