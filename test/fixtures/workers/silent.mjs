// silent.mjs — 完全不說話的 worker:不交握、不輸出任何位元組
// 核心端的交握會逾時(TIMEOUT),串流結束後由傳輸層的 kill 收拾這個進程
setInterval(() => {}, 1 << 30);   // 保持存活,直到被終止
