// 策略範例只看宿主給的身分與權限，不從目標、模型文字或工具輸出讀取授權。
import { check, token, text } from './contract.mjs';

export function allowList(rules) {
    const grants = new Map();
    for (const { principal, source, name, version, mode } of rules) {
        check(text(principal, 128) && token(source) && token(name) && token(version) && ['allow', 'approve'].includes(mode));
        const key = JSON.stringify([principal, source, name, version]);
        check(!grants.has(key));
        grants.set(key, mode);
    }
    return ({ principal, source, action }) =>
        grants.get(JSON.stringify([principal, source, action.name, action.version])) ?? 'deny';
}

// 純規則規劃器。步驟收到的都是快照，不持有執行工具的參照。
export function sequence(...steps) {
    check(steps.length > 0 && steps.every(step => typeof step === 'function'));
    return (context, control) => {
        const step = steps[context.observations.length];
        return step ? step(context, control) : { kind: 'finish', value: context.observations.at(-1).value };
    };
}

export const continuePlan = () => ({ kind: 'continue' });
export const lastResult = ({ observations }) => ({ kind: 'finish', value: observations.at(-1).value });

// 只有確定未生效的暫時性故障才能要求重試；還要加上提供者宣告 retrySafe。
export class RetryableError extends Error {}
export const exponentialBackoff = ({ attempt, retryMs }) => retryMs * 2 ** (attempt - 1);

// 每個 Agent 最多一個喚醒計時器。實際執行逾時另以真實時間限制，不受模擬時鐘影響。
export const systemClock = Object.freeze({
    now: Date.now,
    schedule(at, wake) {
        const timer = setTimeout(wake, Math.min(2147483647, Math.max(0, at - Date.now())));
        timer.unref();
        return () => clearTimeout(timer);
    }
});
