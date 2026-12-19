// sim-model.mjs — 模擬模型:離線、確定、零網路
//
// 第一方助手插件經 AGENT_ADAPTER_MODULE 載入本檔(載入的是預設匯出的工廠,契約見 plugins.d/agent.mjs);
// 體驗台 import 同一個檔案,拿到同一個模組實例 —— 前端設定的行為,插件呼叫時讀得到。
//
// 它不是真的模型:回覆由規則產生,同一份輸入永遠得到同一份回覆。行為可以切換,
// 用來把「助手在各種模型表現下的紀律」變成看得到、跑得快的情境:
//   normal  規規矩矩地回答            slow    想很久(預設 5 秒,超過任務期限)
//   flaky   奇數次呼叫失敗、偶數次成功  down    一律失敗
//   tools   先回顧話題、再作答         quiet   回覆是空白
//
// 這裡的對話全是合成的:模擬台不載 .env、不載使用者插件、不碰真實的資料目錄

export const BEHAVIORS = ['normal', 'slow', 'flaky', 'down', 'tools', 'quiet'];

export const BEHAVIOR_NOTES = {
    normal: '規規矩矩地回答',
    slow: '想很久,超過任務期限',
    flaky: '奇數次呼叫失敗、偶數次成功',
    down: '一律失敗',
    tools: '先回顧話題、再作答',
    quiet: '回覆是空白'
};

// 模組實例裡的狀態:前端(設定行為)與插件(呼叫模型)共用同一份
const room = {
    behavior: 'normal',
    delayMs: 5000,        // slow 行為的思考時間
    calls: [],            // 每一次模型呼叫的紀錄:序號、當時的行為、模擬時刻、對話長度
    script: [],           // 排隊中的指定回覆(情境用):先進先用,用完回到行為
    configKeys: null      // 工廠收到的設定鍵 —— 隔離測試據此證明插件只看得到模擬台給的設定
};

export function behavior() {
    return room.behavior;
}

export function delay() {
    return room.delayMs;
}

export function setBehavior(name, { delayMs = null } = {}) {
    if (!BEHAVIORS.includes(name)) throw new Error(`模擬模型的行為須為 ${BEHAVIORS.join(' / ')}(收到 ${name})`);
    if (delayMs !== null && !(Number.isFinite(delayMs) && delayMs >= 0)) throw new Error('delayMs 須不小於 0');
    room.behavior = name;
    if (delayMs !== null) room.delayMs = delayMs;
    return name;
}

// 排入指定的回覆,情境用它讓模型「剛好」表現出要測的那一種行為。
// 每一步是 { text }、{ calls }、{ text, calls }、{ fail: 類別 } 或 { hold: 毫秒, text }
export function queue(...steps) {
    room.script.push(...steps);
    return room.script.length;
}

export function calls() {
    return room.calls.map(call => ({ ...call }));
}

export function configKeys() {
    return room.configKeys;
}

export function reset() {
    room.behavior = 'normal';
    room.delayMs = 5000;
    room.calls = [];
    room.script = [];
    room.configKeys = null;
}

// ── 回覆的內容:只由輸入決定 ────────────────────────────────────────────

const mention = /^[@＠][A-Za-z0-9_-]{1,32}/;

// 模型看到的最後一句使用者訊息:「[作者] 內容」→ 去掉作者標示與開頭的點名
function questionOf(request) {
    const last = [...request.messages].reverse().find(m => m.role === 'user');
    return String(last?.content ?? '').replace(/^\[[^\]]*\]\s*/, '').replace(mention, '').trim();
}

// 話題裡的第一個詞組(連續兩個以上的漢字):拿來當「重點」,同一句話永遠抓到同一個
function keypointOf(text) {
    return /[\u4e00-\u9fff]{2,4}/.exec(text)?.[0] ?? '還沒有明確的關鍵詞';
}

function answerFor(text) {
    if (!text) return '這一句我沒有讀到內容,再說一次好嗎?';
    const chars = [...text];
    const head = chars.slice(0, 10).join('');
    return [
        `關於「${head}${chars.length > 10 ? '…' : ''}」,我從話題裡抓到的重點是:${keypointOf(text)}。`,
        `建議的下一步:把「${keypointOf(text)}」拆成可以各自驗證的小步驟,一次處理一個。`
    ].join('\n\n');
}

// 工具的觀察(每行「作者: 內容」)→ 依觀察作答
function fromObservation(request) {
    const observation = [...request.messages].reverse().find(m => m.role === 'tool');
    const lines = String(observation?.content ?? '').split('\n').filter(Boolean);
    const first = lines[0] ?? '';
    return `我回顧了話題裡較早的 ${lines.length} 則;最早的線索來自 ${first.split(':')[0] || '前面的人'}。` +
        `看完之後,我的建議一樣是從「${keypointOf(questionOf(request))}」開始。`;
}

// 有界的等待:被中止就立刻停下(與助手的期限和中止訊號接軌)
function hold(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(fail('aborted'));
        const onAbort = () => { clearTimeout(timer); reject(fail('aborted')); };
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, Math.max(0, ms));
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function fail(kind) {
    return Object.assign(new Error(`模擬模型:${kind}`), { kind });
}

const ok = text => ({ text, calls: [], usage: { turns: 1, chars: [...text].length } });

async function runStep(step, text, signal) {
    if (step.hold !== undefined) await hold(step.hold, signal);
    if (step.fail) throw fail(step.fail);
    const calls = Array.isArray(step.calls) ? step.calls : [];
    const out = step.text ?? (calls.length ? '' : `(指定的回覆)${answerFor(text)}`);
    return { text: out, calls, usage: { turns: 1, chars: [...out].length } };
}

// 模組介面卡的工廠:第一方助手插件以 { config, dryRun, log } 呼叫它。
// 這裡只用得著 config —— 而且只記下它的鍵,值一個都不讀(模擬模型不需要任何設定)
export default function createSimModel({ config = {} } = {}) {
    room.configKeys = Object.keys(config).sort();
    return {
        id: 'sim',
        async complete(request, { signal } = {}) {
            const n = room.calls.push({
                n: room.calls.length + 1, behavior: room.behavior, at: Date.now(), turns: request.messages.length
            });
            if (signal?.aborted) throw fail('aborted');
            const text = questionOf(request);
            if (room.script.length > 0) return runStep(room.script.shift(), text, signal);

            switch (room.behavior) {
                case 'slow':
                    await hold(room.delayMs, signal);
                    return ok(`想了 ${Math.round(room.delayMs / 1000)} 秒之後的答案 —— ${answerFor(text)}`);
                case 'flaky':
                    if (n % 2 === 1) throw fail('transient');
                    return ok(answerFor(text));
                case 'down':
                    throw fail('permanent');
                case 'quiet':
                    return ok('   ');
                case 'tools':
                    if (request.messages.some(m => m.role === 'tool')) return ok(fromObservation(request));
                    return { text: '', calls: [{ id: 'c1', name: 'recall', args: { limit: 3 } }], usage: { turns: 1, chars: 0 } };
                default:
                    return ok(answerFor(text));
            }
        }
    };
}
