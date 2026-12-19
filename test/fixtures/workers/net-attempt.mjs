// net-attempt.mjs — 試圖連網的 worker:守衛(_guard-child)應立即攔下 → stderr 一行 + exit 3
import { connect } from 'node:net';

connect({ port: 1, host: '127.0.0.1' });
// 走到這裡代表守衛失效:測試會因結束碼不是 3 而失敗
console.error('[net-attempt] 守衛沒攔下 net.connect');
