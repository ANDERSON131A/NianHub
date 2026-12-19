// pollute.mjs — 交握完成後把一般文字寫進 stdout:核心端的解幀器應以 BAD_FRAME 結案
import { serve } from './_worker-lib.mjs';

await serve({ serviceId: 'pollute' });
process.stdout.write('這是一般文字,不是 ANCP 幀\n');
