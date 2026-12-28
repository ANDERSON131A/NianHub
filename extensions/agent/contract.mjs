// 協作層的契約，不是新的 ANCP 幀。任務快照是私有資料；只公開不含正文的事件。
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { jsonCopy } from './store.mjs';

const terminal = new Set(['completed', 'failed', 'cancelled', 'denied', 'expired', 'exhausted']);
export const isTerminal = state => terminal.has(state);
// 最後的事件須與快照狀態相符，不能把已執行的動作當成 ready 再派一次。
const lastTypes = {
    ready: ['submitted', 'waiting', 'ready'], proposed: ['proposed', 'approved', 'retryScheduled'],
    approval: ['approval'], running: ['running'], evaluating: ['observed', 'reconciled'],
    uncertain: ['uncertain', 'cancelRequested'], cancelled: ['cancelRequested', 'cancelReconciled'],
    failed: ['failed', 'unavailable', 'notApplied'], denied: ['denied'],
    expired: ['expired'], exhausted: ['exhausted'], completed: ['completed']
};
const uuid = value => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(value);
export const token = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value);
export const count = n => Number.isSafeInteger(n) && n >= 0;
export const text = (s, limit) => typeof s === 'string' && s.trim().length > 0 && s.length <= limit;

export function check(ok, code = 'INVALID') {
    if (!ok) throw Object.assign(new Error(`協作契約不符：${code}`), { code: `ERR_AGENT_${code}` });
}

export function boundedData(value) {
    const data = jsonCopy(value, 48); // 保留空間給任務、快照與呼叫參數的外層結構
    check(Buffer.byteLength(JSON.stringify(data)) <= 8192, 'SIZE');
    return data;
}

export function requestOf({ requestId, principal, source, goal, delayMs = 0 }) {
    check(text(requestId, 512) && text(principal, 128) && token(source) && count(delayMs));
    return { requestId, principal, source, goal: boundedData(goal), delayMs };
}

export function sameRequest(task, request) {
    const same = task.source === request.source && task.principal === request.principal && task.requestId === request.requestId;
    if (same) check(isDeepStrictEqual(task.goal, request.goal) && task.delayMs === request.delayMs, 'IDEMPOTENCY');
    return same;
}

export function newTask(agentId, request, now, limits) {
    check(request.delayMs < limits.ttlMs && count(now + limits.ttlMs));
    return {
        schema: 1, agentId, id: randomUUID(), correlationId: randomUUID(), ...request,
        deadline: now + limits.ttlMs, due: now + request.delayMs, step: 0, attempt: 0,
        maxSteps: limits.maxSteps, maxAttempts: limits.maxAttempts,
        state: 'ready', action: null, observations: [], events: [], result: null
    };
}

export function eventFor(task, type, source, at) {
    return Object.freeze({
        schema: 1, id: randomUUID(), agentId: task.agentId, taskId: task.id,
        correlationId: task.correlationId, causationId: task.events.at(-1)?.id ?? null,
        type, source, at, step: task.step, attempt: task.attempt,
        deadline: task.deadline, ttl: task.maxSteps - task.step
    });
}

// 自訂後端也要過這一關；資料不合格不把空狀態寫回原處。
export function restore(agentId, snapshot) {
    const { revision, tasks } = jsonCopy(snapshot);
    check(count(revision) && Array.isArray(tasks), 'SNAPSHOT');
    const requests = new Set();
    const byId = new Map();
    for (const t of tasks) {
        const request = requestOf(t);
        const key = JSON.stringify([request.source, request.principal, request.requestId]);
        check(!requests.has(key) && !byId.has(t.id) && t.schema === 1 && t.agentId === agentId && uuid(t.id) &&
            uuid(t.correlationId) && typeof t.state === 'string' && Object.hasOwn(lastTypes, t.state) &&
            count(t.due) && count(t.deadline) && count(t.delayMs) &&
            count(t.maxSteps) && t.maxSteps > 0 && t.maxSteps <= 64 && count(t.step) && t.step <= t.maxSteps &&
            count(t.maxAttempts) && t.maxAttempts > 0 && t.maxAttempts <= 8 && count(t.attempt) && t.attempt <= t.maxAttempts &&
            Array.isArray(t.observations) && t.observations.length <= t.step && Array.isArray(t.events) && t.events.length, 'SNAPSHOT');
        const last = t.events.at(-1);
        check(t.events[0].type === 'submitted' && lastTypes[t.state].includes(last.type) &&
            last.step === t.step && last.attempt === t.attempt, 'SNAPSHOT');
        const seen = new Set();
        let cause = null, step = 0, observed = 0;
        for (const e of t.events) {
            check(e.schema === 1 && uuid(e.id) && !seen.has(e.id) && e.causationId === cause && e.taskId === t.id && e.agentId === agentId &&
                e.correlationId === t.correlationId && e.deadline === t.deadline && token(e.source) && token(e.type) &&
                count(e.at) && count(e.step) && e.step >= step && e.step <= step + 1 && count(e.attempt) &&
                e.attempt <= t.maxAttempts && count(e.ttl) && e.ttl === t.maxSteps - e.step && Object.keys(e).length === 13, 'SNAPSHOT');
            if (e.type === 'observed' || e.type === 'reconciled' || e.type === 'cancelReconciled') observed++;
            seen.add(e.id);
            cause = e.id;
            step = e.step;
        }
        check(observed === t.observations.length, 'SNAPSHOT');
        for (const item of t.observations) {
            check(uuid(item.id) && !seen.has(item.id) && token(item.name) && token(item.version), 'SNAPSHOT');
            seen.add(item.id);
            boundedData(item.value);
        }
        if (t.action !== null) {
            const a = t.action;
            check(a && uuid(a.id) && !seen.has(a.id) && token(a.name) && token(a.version) && typeof a.retrySafe === 'boolean' &&
                t.step > observed && t.state !== 'evaluating' && t.state !== 'ready', 'SNAPSHOT');
            boundedData(a.args);
        }
        if (['proposed', 'approval', 'running', 'uncertain'].includes(t.state)) {
            check(t.action !== null, 'SNAPSHOT');
            check(t.state === 'proposed' || t.state === 'approval' ? t.attempt < t.maxAttempts : t.attempt > 0, 'SNAPSHOT');
        }
        check(t.state !== 'evaluating' || t.observations.length > 0, 'SNAPSHOT');
        boundedData(t.result);
        requests.add(key);
        byId.set(t.id, t);
    }
    return { revision, byId };
}
