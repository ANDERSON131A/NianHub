// 選配的協作執行期。只有這裡能提交任務狀態；各能力只接收資料副本及中止訊號。
import { randomUUID } from 'node:crypto';
import { MemoryTaskStore, jsonCopy } from './store.mjs';
import { CapabilityRegistry } from './registry.mjs';
import { RetryableError, exponentialBackoff, lastResult, systemClock } from './components.mjs';
import { boundedData, check, count, eventFor, isTerminal, newTask, requestOf, restore, sameRequest, token } from './contract.mjs';

const defaults = Object.freeze({
    ttlMs: 60000, callMs: 5000, maxSteps: 8, maxAttempts: 1,
    retryMs: 250, concurrency: 2, capacity: 256
});
const ceiling = { ttlMs: 2592000000, callMs: 600000, maxSteps: 64, maxAttempts: 8,
    retryMs: 3600000, concurrency: 64, capacity: 10000 };

function optionsOf({ agentId, plan, authorize = () => 'deny', recall = () => null, evaluate = lastResult,
    store = new MemoryTaskStore(), registry = new CapabilityRegistry(), clock = systemClock,
    retry = exponentialBackoff, limits = {}, onEvent = () => {} }) {
    check(token(agentId) && [plan, authorize, recall, evaluate, retry, onEvent, store?.load, store?.save,
        clock?.now, clock?.schedule, registry?.get, registry?.list].every(fn => typeof fn === 'function'));
    const bounds = { ...defaults, ...limits };
    for (const [key, value] of Object.entries(bounds)) {
        check(Object.hasOwn(ceiling, key) && count(value) && value > 0 && value <= ceiling[key], 'LIMIT');
    }
    return { agentId, plan, authorize, recall, evaluate, retry, store, registry, clock, limits: bounds, onEvent };
}

// 逾時只保證不再等，也不採納遲到的結果。實際取消由提供者處理。
async function invoke(fn, input, parent, timeoutMs, meta) {
    check(!parent.aborted && timeoutMs > 0, 'INTERRUPTED');
    const child = new AbortController();
    const abort = () => child.abort();
    const timer = setTimeout(abort, timeoutMs);
    parent.addEventListener('abort', abort, { once: true });
    try {
        const interrupted = new Promise((_, reject) => child.signal.addEventListener('abort', () =>
            reject(new Error('能力已中止')), { once: true }));
        const operation = Promise.resolve().then(() => {
            check(!child.signal.aborted, 'INTERRUPTED');
            return fn(jsonCopy(input), { ...meta, signal: child.signal, timeoutMs });
        });
        const result = await Promise.race([interrupted, operation]);
        check(!child.signal.aborted, 'INTERRUPTED');
        return result;
    } finally {
        clearTimeout(timer);
        parent.removeEventListener('abort', abort);
    }
}

export async function openAgent(options, { deferStart = false } = {}) {
    const config = optionsOf(options);
    const snapshot = restore(config.agentId, await config.store.load(config.agentId));
    const agent = new Agent(config, snapshot);
    await agent.recover();
    if (!deferStart) agent.start();
    return agent;
}

class Agent {
    #config;
    #tasks;
    #revision;
    #writes = Promise.resolve();
    #active = new Map();
    #consent = new Map();
    #pendingProviders = new Map();
    #listeners = new Set();
    #phase = 'opening';
    #unschedule;
    #closing;
    #observerErrors = 0;

    constructor(config, { byId, revision }) {
        this.#config = config;
        this.#tasks = byId;
        this.#revision = revision;
        this.#listeners.add(config.onEvent);
    }

    async recover() {
        check(this.#phase === 'opening', 'CLOSED');
        this.#now();
        // 已交付工具但尚未記下結果：不論是否宣稱可重試，一律要求宿主先對帳。
        for (const task of this.#tasks.values()) {
            if (task.state === 'running') await this.#commit(task, 'uncertain', 'recovery');
            if (task.state === 'approval') this.#pendingProviders.set(task.id, this.#provider(task));
        }
        this.#phase = 'prepared';
    }

    // 同一插件的收件匣全數裝妥後才放行。準備階段不啟動鬧鐘或工具。
    start() {
        check(this.#phase === 'prepared', 'CLOSED');
        this.#phase = 'running';
        this.#pump();
    }

    get(id) {
        const task = this.#tasks.get(id);
        return task ? jsonCopy(task) : null;
    }

    list() {
        return [...this.#tasks.values()].map(({ id, state, deadline }) => ({ id, state, deadline }));
    }

    status() {
        const counts = {};
        for (const { state } of this.#tasks.values()) counts[state] = (counts[state] ?? 0) + 1;
        return { agentId: this.#config.agentId, phase: this.#phase, active: this.#active.size, counts, observerErrors: this.#observerErrors };
    }

    subscribe(listener) {
        this.#requireOpen();
        check(typeof listener === 'function');
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    #requireOpen() { check(this.#phase === 'running', 'CLOSED'); }

    #now() {
        try {
            const now = this.#config.clock.now();
            if (count(now)) return now;
        } catch { /* 時鐘異常時不可繼續派發 */ }
        this.#halt('faulted');
        check(false, 'CLOCK');
    }

    #queue(fn) {
        const next = this.#writes.then(() => { this.#requireOpen(); return fn(); });
        this.#writes = next.catch(() => {});
        return next;
    }

    // 只序列化提交；不在鎖內等模型、工具或人工批准。寫失敗即停派，不靠記憶體繼續推進。
    async #save(proposed) {
        try {
            // 即使換成會就地加工資料的後端，也不能改到執行期持有的任務或動作。
            const snapshot = structuredClone([...proposed.values()]);
            const revision = await this.#config.store.save(this.#config.agentId, this.#revision, snapshot);
            check(count(revision) && revision === this.#revision + 1, 'REVISION');
            this.#revision = revision;
        } catch {
            this.#halt('faulted');
            check(false, 'STORE');
        }
        this.#tasks = proposed;
    }

    async #commit(task, state, source, patch = {}, type = state) {
        const next = { ...task, ...patch, state };
        const event = eventFor(next, type, source, this.#now());
        next.events = [...task.events, event];
        await this.#save(new Map(this.#tasks).set(task.id, next));
        this.#consent.delete(task.id);
        if (state !== 'approval') this.#pendingProviders.delete(task.id);
        for (const listener of [...this.#listeners]) {
            try { Promise.resolve(listener(event)).catch(() => { this.#observerErrors++; }); }
            catch { this.#observerErrors++; }
        }
        return next;
    }

    #transition(task, ...args) {
        return this.#queue(() => {
            check(this.#tasks.get(task.id) === task, 'STALE');
            return this.#commit(task, ...args);
        });
    }

    // 成功回傳表示委託已保存，不表示任務已完成。相同事件重送只回傳原本的任務 ID。
    async submit(input) {
        const request = requestOf(input);
        const id = await this.#queue(async () => {
            for (const task of this.#tasks.values()) if (sameRequest(task, request)) return task.id;
            const { agentId, limits } = this.#config;
            check(this.#tasks.size < limits.capacity, 'CAPACITY');
            const task = newTask(agentId, request, this.#now(), limits);
            await this.#commit(task, 'ready', task.source, {}, 'submitted');
            return task.id;
        });
        this.#pump();
        return id;
    }

    // 權限介面只給宿主持有，核准的是眼前這一筆提案、這一次嘗試，非整個任務。
    async review(id, eventId, approve) {
        await this.#queue(async () => {
            const task = this.#tasks.get(id);
            check(typeof approve === 'boolean' && task?.state === 'approval' && task.events.at(-1).id === eventId, 'STALE');
            if (this.#now() >= task.deadline) return this.#commit(task, 'expired', 'clock');
            if (!approve) return this.#commit(task, 'denied', 'reviewer');
            const provider = this.#provider(task);
            if (!provider || this.#pendingProviders.get(id) !== provider) {
                return this.#commit(task, 'failed', 'registry', {}, 'unavailable');
            }
            const next = await this.#commit(task, 'proposed', 'reviewer', {}, 'approved');
            if (this.#phase === 'running') this.#consent.set(id, { task: next, provider });
        });
        this.#pump();
    }

    async reconcile(id, actionId, outcome) {
        const receipt = boundedData(outcome);
        await this.#queue(() => {
            const task = this.#tasks.get(id);
            check(task?.state === 'uncertain' && actionId === task.action.id, 'STALE');
            check(receipt?.applied === true || receipt?.applied === false);
            if (!receipt.applied) return this.#commit(task, 'failed', 'reviewer', {}, 'notApplied');
            const patch = this.#record(task, boundedData(receipt.value));
            // 對帳只確認已生效的那一步，不應替取消中的任務恢復下一步。
            if (task.events.at(-1).type === 'cancelRequested') return this.#commit(task, 'cancelled', 'reviewer', patch, 'cancelReconciled');
            return this.#commit(task, 'evaluating', 'reviewer', patch, 'reconciled');
        });
        this.#pump();
    }

    async cancel(id) {
        await this.#queue(async () => {
            const task = this.#tasks.get(id);
            check(task && !isTerminal(task.state) && task.state !== 'uncertain', 'STALE');
            const state = task.state === 'running' ? 'uncertain' : 'cancelled';
            await this.#commit(task, state, 'owner', {}, 'cancelRequested');
            this.#active.get(id)?.controller.abort();
        });
        this.#pump();
    }

    // 保留去重鍵直到宿主明確回收終態，滿載時拒絕而非偷偷丟棄。
    async forget(id) {
        await this.#queue(async () => {
            check(isTerminal(this.#tasks.get(id)?.state), 'STALE');
            const next = new Map(this.#tasks);
            next.delete(id);
            await this.#save(next);
        });
    }

    #provider(task) {
        const { name, version, retrySafe } = task.action;
        const entry = this.#config.registry.get(name);
        return entry?.version === version && entry.retrySafe === retrySafe ? entry : null;
    }

    #record(task, value) {
        const { id, name, version } = task.action;
        return { observations: [...task.observations, { id, name, version, value }], action: null };
    }

    #call(task, fn, input, signal) {
        const timeout = Math.min(this.#config.limits.callMs, task.deadline - this.#now());
        return invoke(fn, input, signal, timeout, {
            agentId: task.agentId, taskId: task.id, correlationId: task.correlationId,
            idempotencyKey: task.action?.id ?? null, attempt: task.attempt, deadline: task.deadline
        });
    }

    async #plan(task, signal) {
        const { agentId, principal, source, goal, observations } = task;
        const context = { agentId, principal, source, goal, observations, step: task.step, ttl: task.maxSteps - task.step };
        const { recall, plan, evaluate, registry } = this.#config;
        const evaluating = task.state === 'evaluating';
        if (!evaluating) {
            context.memory = boundedData(await this.#call(task, recall, context, signal));
            context.capabilities = registry.list();
        }
        const actor = evaluating ? 'evaluator' : 'planner';
        const choice = boundedData(await this.#call(task, evaluating ? evaluate : plan, context, signal));
        if (this.#now() >= task.deadline) return this.#transition(task, 'expired', 'clock');
        if (choice.kind === 'finish') return this.#transition(task, 'completed', actor, { result: boundedData(choice.value) });
        if (choice.kind === 'fail') return this.#transition(task, 'failed', actor);
        if (evaluating) {
            check(choice.kind === 'continue');
            return this.#transition(task, 'ready', actor, { attempt: 0 });
        }
        // 只有動作和等待消耗步數；最後一步後仍允許規劃器回傳 finish / fail。
        if (task.step >= task.maxSteps) return this.#transition(task, 'exhausted', 'budget');
        const step = task.step + 1;
        if (choice.kind === 'wait') {
            const due = this.#now() + choice.ms;
            check(count(choice.ms) && choice.ms > 0 && count(due));
            return this.#transition(task, 'ready', actor, { step, due }, 'waiting');
        }
        check(choice.kind === 'call' && token(choice.name));
        const provider = registry.get(choice.name);
        if (!provider) return this.#transition(task, 'failed', 'registry', {}, 'unavailable');
        const action = { id: randomUUID(), name: provider.name, version: provider.version,
            retrySafe: provider.retrySafe, args: boundedData(choice.args ?? null) };
        return this.#transition(task, 'proposed', actor, { action, step, attempt: 0 });
    }

    async #execute(task, signal) {
        const provider = this.#provider(task);
        if (!provider) return this.#transition(task, 'failed', 'registry', {}, 'unavailable');
        const { agentId, source, principal, action } = task;
        const { authorize } = this.#config;
        const consent = this.#consent.get(task.id);
        const verdict = await this.#call(task, authorize, { agentId, source, principal, action }, signal);
        if (this.#now() >= task.deadline) return this.#transition(task, 'expired', 'clock');
        if (verdict !== 'allow' && verdict !== 'approve') return this.#transition(task, 'denied', 'policy');
        if (provider !== this.#provider(task) || (consent && (consent.task !== task || consent.provider !== provider))) {
            return this.#transition(task, 'failed', 'registry', {}, 'unavailable');
        }
        if (verdict === 'approve' && !consent) {
            return this.#queue(() => {
                check(this.#tasks.get(task.id) === task, 'STALE');
                this.#pendingProviders.set(task.id, provider);
                return this.#commit(task, 'approval', 'policy');
            });
        }
        const running = await this.#transition(task, 'running', 'policy', { attempt: task.attempt + 1 });
        // 切點：外部副作用之前已記意圖。任何等待期間的卸載、過期、替換都要再確認。
        if (signal.aborted || this.#phase !== 'running') return;
        if (this.#provider(running) !== provider) return this.#transition(running, 'failed', 'registry', {}, 'unavailable');
        if (this.#now() >= running.deadline) return this.#transition(running, 'expired', 'clock');
        let result;
        try {
            const execute = (args, control) => {
                check(this.#provider(running) === provider && this.#now() < running.deadline, 'INTERRUPTED');
                return provider.run(args, control);
            };
            result = boundedData(await this.#call(running, execute, action.args, signal));
        } catch (error) {
            if (signal.aborted) return;
            if (error instanceof RetryableError) return this.#retry(running, signal);
            // 逾時、回執無效、斷線都不能證明「沒做」；同一個動作 ID 不自動補送。
            return this.#transition(running, 'uncertain', provider.name);
        }
        return this.#transition(running, 'evaluating', provider.name, this.#record(running, result), 'observed');
    }

    async #retry(task, signal) {
        const { action, attempt, maxAttempts, deadline } = task;
        const { retry, limits } = this.#config;
        // 策略只能縮減機會或調整退避，不能繞過冪等宣告、次數和期限。
        if (action.retrySafe && attempt < maxAttempts && this.#now() < deadline) {
            let delay;
            try { delay = await this.#call(task, retry, { action, attempt, maxAttempts, retryMs: limits.retryMs }, signal); }
            catch { /* 沒有明確退避決定就不重送 */ }
            if (signal.aborted) return;
            if (count(delay) && delay > 0) {
                const due = this.#now() + delay;
                if (due < deadline) return this.#transition(task, 'proposed', action.name, { due }, 'retryScheduled');
            }
        }
        return this.#transition(task, 'failed', action.name);
    }

    async #drive(id, signal) {
        while (!signal.aborted && this.#phase === 'running') {
            const task = this.#tasks.get(id);
            if (!task || isTerminal(task.state) || task.state === 'uncertain') return;
            if (task.deadline <= this.#now()) return this.#transition(task, 'expired', 'clock');
            if (task.state === 'approval' || task.due > this.#now()) return;
            if (task.state === 'proposed') await this.#execute(task, signal);
            else await this.#plan(task, signal);
        }
    }

    #pump() {
        if (this.#phase !== 'running') return;
        try { this.#dispatch(); }
        catch { this.#halt('faulted'); } // 排程器異常不讓 timer / finally 留下未處理拒絕
    }

    #dispatch() {
        this.#unschedule?.();
        this.#unschedule = null;
        const { clock, limits } = this.#config;
        const now = this.#now();
        let wake = Infinity;
        for (const { id, state, deadline, due } of this.#tasks.values()) {
            if (isTerminal(state) || state === 'uncertain' || this.#active.has(id)) continue;
            const when = state === 'approval' ? deadline : Math.min(due, deadline);
            if (when > now) { wake = Math.min(wake, when); continue; }
            if (this.#active.size >= limits.concurrency) break;
            const controller = new AbortController();
            const run = Promise.resolve().then(() => this.#drive(id, controller.signal)).catch(async () => {
                if (this.#phase !== 'running' || controller.signal.aborted) return;
                const task = this.#tasks.get(id);
                if (!task || isTerminal(task.state) || task.state === 'uncertain') return;
                const state = task.state === 'running' ? 'uncertain' : this.#now() >= task.deadline ? 'expired' : 'failed';
                await this.#transition(task, state, 'runtime');
            }).catch(() => {}).finally(() => {
                this.#active.delete(id);
                this.#pump();
            });
            this.#active.set(id, { run, controller });
        }
        if (wake !== Infinity) {
            this.#unschedule = clock.schedule(wake, () => this.#pump());
            check(typeof this.#unschedule === 'function', 'CLOCK');
        }
    }

    // 只等眼前可執行的工作；待核准、待對帳與未到期的鬧鐘不占工作槽。
    async idle() {
        for (;;) {
            const pending = this.#writes;
            await pending;
            if (!this.#active.size && pending === this.#writes) return;
            await Promise.all([...this.#active.values()].map(slot => slot.run));
        }
    }

    #halt(phase) {
        this.#phase = phase;
        try { this.#unschedule?.(); } catch { /* 不讓故障的排程器擋住其他清理 */ }
        this.#unschedule = null;
        this.#consent.clear();
        this.#pendingProviders.clear();
        this.#listeners.clear();
        for (const { controller } of this.#active.values()) controller.abort();
    }

    close() {
        if (!this.#closing) {
            this.#halt('closed');
            this.#closing = this.idle();
        }
        return this.#closing;
    }
}
