// deadline.js — 期限競速的小工具:寫法同 GateRegistry._within 與 EndpointsHub._run(那兩處有變異檢查釘著,不重構)。
// raceDeadline(work, timeoutMs, makeError):在 timeoutMs 內等 work 完成(work 是函式或 Promise);
//   timeoutMs === Infinity → 不限時,直接等;其餘(含 0)→ 期限到就以 makeError() 拒絕。
//   逾時之後 work 才拒絕或完成都由這裡吸收 —— 不會成為無人處理的拒絕。
// startDeadline(totalMs):總期限的計時;totalMs > 0 才有界,remaining() 是剩餘毫秒(不限時是 Infinity)。
// CALLBACK_CAP_MS:收尾回呼(teardown / onTeardown / onStopping / 服務 dispose)各自的期限上限

export const CALLBACK_CAP_MS = 1000;

export function raceDeadline(work, timeoutMs, makeError) {
    const promise = Promise.resolve().then(typeof work === 'function' ? work : () => work);
    if (timeoutMs === Infinity) return promise;
    let timer = null;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => {
                try { reject(makeError()); } catch (error) { reject(error); }
            }, timeoutMs > 0 ? timeoutMs : 0);
        })
    ]).finally(() => {
        if (timer !== null) clearTimeout(timer);
    });
}

export function startDeadline(totalMs) {
    const bounded = typeof totalMs === 'number' && totalMs > 0;
    const began = Date.now();
    return {
        bounded,
        elapsed: () => Date.now() - began,
        remaining: () => (bounded ? Math.max(0, totalMs - (Date.now() - began)) : Infinity)
    };
}
