// crash.mjs — 收到第一個幀就崩潰(exit 1):核心端的 session 應以 ERROR 結案且訊息含結束碼
import { serve } from './_worker-lib.mjs';

await serve({
    serviceId: 'crash',
    onFrame: async () => process.exit(1)
});
