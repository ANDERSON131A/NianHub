// 把有管理權的宿主與只能交件的插件分開。沒有身分驗證與注意力策略就不接件。
import { fileURLToPath } from 'node:url';
import { openAgent } from './runtime.mjs';
import { check, text } from './contract.mjs';
import { MemoryTaskStore } from './store.mjs';

export const pluginDir = fileURLToPath(new URL('./plugin/', import.meta.url));

function decide(fn, input) {
    const value = fn(input);
    if (typeof value?.then === 'function') {
        Promise.resolve(value).catch(() => {});
        check(false, 'ASYNC_INPUT');
    }
    return value;
}

// identify、attention 只接受同步純函式，不在這裡做外部 I/O。服務物件不提供讀取任務、
// 核准、對帳或執行工具的能力。共享行程的插件仍必須是可信程式碼。
export function createAgentHost({ identify, attention, store = new MemoryTaskStore(), ...options }) {
    check(typeof identify === 'function' && typeof attention === 'function');
    let active = null;
    let connecting = false;
    const inbox = Object.freeze({
        async connect({ deferStart = false } = {}) {
            check(!active && !connecting, 'ATTACHED');
            connecting = true;
            try {
                active = await openAgent({ ...options, store }, { deferStart });
            } finally {
                connecting = false;
            }
            const runtime = active;
            let closed = false;
            let accepted = 0, rejected = 0;
            return Object.freeze({
                start: () => runtime.start(),
                async receive(channelId, topicId, entry) {
                    if (closed || !entry || entry.authorEndpoint != null || entry.kind != null ||
                        !text(entry.id, 128) || !text(channelId, 128) || !text(entry.authorId, 128)) return;
                    try {
                        // 不把自由文字或 meta 交給身分判定；平台/頻道/作者由受信任的接入層提供。
                        const origin = Object.freeze({ platform: entry.origin?.platform, channelId, authorId: entry.authorId });
                        if (!text(origin.platform, 64) || entry.origin?.channelId !== channelId) return;
                        const principal = decide(identify, origin);
                        if (!text(principal, 128)) return;
                        const goal = decide(attention, { principal, channelId, topicId, content: entry.content });
                        if (goal == null) return;
                        await runtime.submit({ source: 'inbox', principal, goal,
                            requestId: JSON.stringify([origin.platform, channelId, entry.authorId, entry.id]) });
                        accepted++;
                    } catch {
                        rejected++;
                    }
                },
                status: () => ({ ...runtime.status(), accepted, rejected }),
                async close() {
                    closed = true;
                    await runtime.close();
                    if (active === runtime) active = null;
                }
            });
        }
    });
    return Object.freeze({ inbox, get current() { return active; } });
}
