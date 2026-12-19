// commands.mjs — 模擬台的指令語言(終端機體驗台與網頁儀表板共用同一套)
//
// 指令是「模擬台的事」:調時間、換身分、切換模型的行為、倒人群、看判定與話題。
// 它們不進內核 —— 內核只收到一般訊息。輸入以 / 開頭而且是指令表上有的,才在這裡處理;
// 其餘原樣交給接入層(/join、/pin、/quit 是終端機接入層自己的指令)

import { formatTime, parseDuration } from './clock.mjs';
import { BEHAVIORS, BEHAVIOR_NOTES } from './sim-model.mjs';
import { CROWDS, crowd } from './crowd.mjs';
import { topicToMarkdown } from '../../src/core/context/topicQuery.js';

const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

export const HELP = [
    '模擬台的指令(其餘輸入原樣進入內核):',
    '  /as <名字>          之後以這個身分發言(預設 owner,是助手的擁有者)',
    '  /time <多久>        推進模擬時間,例:/time +30m、/time 1h(先等管線閒置,再推進)',
    `  /model <行為> [毫秒]  模擬模型的行為:${BEHAVIORS.join(' / ')}`,
    `  /crowd <人群> [則數]  倒入一群人的對話:${Object.keys(CROWDS).join(' / ')}`,
    '  /trace [n]          最近 n 則訊息的前處理判定(預設 8)',
    '  /topics [頻道|*]    話題容器森林(預設目前頻道)',
    '  /channels           頻道清單(已載入的,與儲存層看得到而還沒載入的)',
    '  /find <關鍵字…>      搜尋話題:每個關鍵字都要出現在同一則裡;@名字 限定作者',
    '  /export <話題> [頻道]  話題的逐字稿(Markdown;預設目前頻道)',
    '  /move <#序號|id> <話題> [頻道]  把一則訊息搬到另一個話題(序號見 /trace;手動歸屬修正)',
    '  /stats              匯流排、閘門、助手與模型的計數',
    '  /log [n]            管線日誌的最後 n 行(預設 12)',
    '  /corelog on|off     顯示或隱藏核心的逐則追蹤(debug 等級;終端機體驗台)',
    '  /help               這份清單'
];

// '/as alice' → { name: 'as', args: ['alice'] };不是這種形狀 → null
export function parseCommand(line) {
    const m = /^\/([a-z]+)(?:\s+(.*?))?\s*$/.exec(String(line ?? '').trim());
    return m ? { name: m[1], args: m[2] ? m[2].split(/\s+/) : [] } : null;
}

const clip = (text, max) => {
    const chars = [...String(text)];
    return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
};
const count = (text, fallback, max) => {
    const n = Number(text);
    return text === undefined ? fallback : (Number.isInteger(n) && n >= 1 && n <= max ? n : null);
};

// 一則 entry 的一行摘要(搜尋結果用):活動是「〔活動〕動詞 對象」,訊息是「作者:「內容」」。
// 內容壓成單行(換行與連續空白併成一個空格):摘要就是一行,多行的回覆不該把版面撐開
const snippet = e => clip(String(e.kind === 'activity'
    ? `〔活動〕${e.activity}${e.target != null ? ` ${e.target}` : ''}`
    : `${e.authorId}:「${e.content ?? ''}」`).replace(/\s+/g, ' '), 64);

// 覆蓋率條:█ 一步 10%
const bar = coverage => '█'.repeat(Math.round(coverage * 10)).padEnd(10, '░');

// 判定的文字呈現:誰說了什麼、落在哪個話題、憑什麼(覆蓋率的前三名)
export function formatTrace(decisions) {
    if (decisions.length === 0) return ['(還沒有任何判定)'];
    return decisions.flatMap(e => {
        const head = `  #${e.seq} ${e.author}:「${clip(e.content, 16)}」→ ${e.decision} ${e.topicId}`;
        const scores = e.scores.filter(s => s.coverage > 0).sort((a, b) => b.coverage - a.coverage).slice(0, 3);
        return scores.length
            ? [head, `        ${scores.map(s => `${s.topicId} ${bar(s.coverage)} ${Math.round(s.coverage * 100)}%`).join('   ')}`]
            : [head];
    });
}

// 話題容器森林:頂層話題依建立順序,子話題緊跟其父(內核的 listTopics 就是這個順序)。
// 話題的高頻詞當標籤(內核推導的 tags;還沒有重複出現的詞就不標)
export function formatTopics(bench, channel = 'general') {
    const topics = bench.kernel.demuxer.listTopics(channel);
    if (topics.length === 0) return [`#${channel}:還沒有話題`];
    return [
        `#${channel}:${topics.length} 個話題`,
        ...topics.map(t => `  ${'  '.repeat(t.depth)}${t.depth ? '└ ' : '■ '}${t.topicId}  ${t.msgCount} 則${t.tags.length ? ` · ${t.tags.join('、')}` : ''} · ${t.participants.join('、')}${t.archived ? ' · 已歸檔' : ''}`)
    ];
}

export function formatStats(snap) {
    const hub = snap.counters.hub;
    const gates = snap.counters.gates;
    const agent = snap.agent;
    return [
        `模擬時間  ${formatTime(snap.now)}`,
        `匯流排    送達 ${hub.delivered} · 略過 ${hub.dropped} · 逾時 ${hub.timedOut} · 熔斷 ${hub.circuitBroken} · 錯誤 ${hub.errors}`,
        `閘門      詢問 ${gates.asked} · 認領 ${gates.claimed} · 逾時 ${gates.timedOut}`,
        `助手      ${agent
            ? `任務 ${agent.tasks}(完成 ${agent.done}) · 拒絕 ${agent.denied} · 逾時 ${agent.timeouts} · 失敗 ${agent.failures} · 停止 ${agent.stopped}${agent.busy ? ' · 進行中' : ''}`
            : '(停用)'}`,
        `判定      ${Object.entries(snap.tally).map(([kind, n]) => `${kind} ${n}`).join(' · ') || '(無)'}`,
        `模型      ${snap.model.behavior} · 呼叫 ${snap.model.calls} 次`
    ];
}

// 執行一個指令,回傳要顯示的文字行。不是指令表上有的 → null(呼叫端交給接入層)
//   speaker / setSpeaker:目前要以誰的身分發言(各前端自己記)
//   channel:倒人群的目標頻道
//   coreLog:{ get, set } —— 核心的逐則追蹤(debug)要不要印出來的開關(沒有這個開關的介面就不支援 /corelog)
export async function runCommand(bench, { name, args }, { speaker, setSpeaker, channel = 'general', coreLog = null } = {}) {
    switch (name) {
        case 'help':
            return HELP;
        case 'as': {
            const who = args[0];
            if (args.length !== 1 || !NAME_RE.test(who)) return ['用法:/as <名字>(1~32 個英數字元、底線或連字號)'];
            setSpeaker(who);
            return [`之後以 ${who} 的身分發言${who === 'owner' ? '(助手的擁有者)' : ''}`];
        }
        case 'time': {
            if (args.length === 0) return [`現在的模擬時間:${formatTime(bench.clock.now())}`];
            const ms = parseDuration(args[0]);
            if (ms === null) return [`看不懂的時間長度:${args[0]}(例:+30m、1h、90s)`];
            return [`時間推進 ${args[0]} → ${formatTime(await bench.advance(ms))}`];
        }
        case 'model': {
            const behavior = args[0];
            if (!BEHAVIORS.includes(behavior)) return [`行為須為 ${BEHAVIORS.join(' / ')}`];
            const delayMs = args[1] === undefined ? null : Number(args[1]);
            if (delayMs !== null && !(Number.isFinite(delayMs) && delayMs >= 0)) return ['思考時間要是不小於 0 的毫秒數'];
            await bench.idle();                     // 進行中的任務照舊,新的行為從下一個任務開始
            bench.model.set(behavior, { delayMs });
            return [`模擬模型:${behavior} —— ${BEHAVIOR_NOTES[behavior]}${behavior === 'slow' ? `(思考時間 ${delayMs ?? bench.model.delay()} 毫秒;任務期限 ${bench.config.AGENT_DEADLINE_MS} 毫秒)` : ''}`];
        }
        case 'crowd': {
            const crowdName = args[0] ?? 'mix';
            if (!Object.hasOwn(CROWDS, crowdName)) return [`人群:${Object.keys(CROWDS).join(' / ')}`];
            const many = count(args[1], 8, 200);
            if (many === null) return ['則數須是 1~200 的整數'];
            const lines = crowd(crowdName, many);
            for (const line of lines) await bench.say(line.content, { who: line.who, channel });
            return [`倒入 ${many} 則對話:${CROWDS[crowdName].note}`];
        }
        case 'trace': {
            const many = count(args[0], 8, 200);
            return many === null ? ['則數須是 1~200 的整數'] : formatTrace(bench.observer.of('decision').slice(-many));
        }
        case 'topics': {
            const target = args[0] ?? channel;
            if (target === '*') {
                const names = [...new Set(bench.observer.events.map(e => e.channelId).filter(Boolean))];
                return names.length ? names.flatMap(name => formatTopics(bench, name)) : ['(還沒有任何頻道)'];
            }
            return formatTopics(bench, target);
        }
        case 'channels': {
            if (args.length > 0) return ['用法:/channels'];
            const list = await bench.kernel.demuxer.listChannels();
            if (list.length === 0) return ['(還沒有任何頻道)'];
            return list.map(({ channelId, loaded }) => `  #${channelId}${loaded ? '' : '(還沒載入)'}`);
        }
        case 'find': {
            // @名字 → 作者;其餘每一個都是關鍵字(全部都要出現在同一則裡)
            const author = args.filter(a => a.startsWith('@') && a.length > 1).map(a => a.slice(1));
            const keyword = args.filter(a => !a.startsWith('@'));
            if (author.length === 0 && keyword.length === 0) return ['用法:/find <關鍵字…>(@名字 限定作者)'];
            const hits = bench.kernel.demuxer.searchTopics({
                ...(keyword.length > 0 ? { keyword } : {}),
                ...(author.length > 0 ? { author } : {}),
                limit: 3
            });
            if (hits.length === 0) return ['(沒有符合的話題)'];
            return hits.flatMap(h => [
                `  #${h.channelId} ${h.topicId}  命中 ${h.matched} / ${h.msgCount} 則 · 最後活動 ${formatTime(h.lastActiveAt)}`,
                ...h.entries.map(e => `      ${clip(snippet(e), 64)}`)
            ]);
        }
        case 'export': {
            if (args.length === 0 || args.length > 2) return ['用法:/export <話題> [頻道]'];
            const [topicId, target = channel] = args;
            const tree = bench.kernel.demuxer.readTopic(target, topicId);
            if (!tree) return [`找不到話題 ${topicId}(頻道 ${target})`];
            return topicToMarkdown(tree).trimEnd().split('\n');
        }
        case 'move': {
            // 手動歸屬修正:#序號 是 /trace 裡的序號,其餘當作訊息 id
            if (args.length < 2 || args.length > 3) return ['用法:/move <#序號|id> <話題> [頻道]'];
            const [which, topicId, target = channel] = args;
            let entryId = which;
            if (/^#\d+$/.test(which)) {
                const seq = Number(which.slice(1));
                const found = bench.observer.of('decision').find(e => e.seq === seq);
                if (!found?.id) return [`第 ${seq} 號不是一則訊息(序號見 /trace)`];
                entryId = String(found.id);
            }
            let moved;
            try {
                moved = await bench.kernel.demuxer.moveEntry(target, entryId, topicId);
            } catch (error) {
                if (error instanceof TypeError) return [`不能搬:${error.message.replace(/^moveEntry: /, '')}`];
                throw error;
            }
            if (!moved) return [`找不到要搬的訊息或目標話題(頻道 ${target})`];
            return [moved.from === moved.to ? `本來就在 ${moved.to}` : `已搬移:${moved.from} → ${moved.to}`];
        }
        case 'stats':
            return formatStats(await bench.snapshot());
        case 'log': {
            const many = count(args[0], 12, 200);
            if (many === null) return ['則數須是 1~200 的整數'];
            return bench.observer.logs.slice(-many).map(l => `  [${l.level}] ${clip(l.line, 110)}`);
        }
        case 'corelog': {
            const want = args[0];
            if (args.length !== 1 || (want !== 'on' && want !== 'off')) return ['用法:/corelog on|off'];
            if (!coreLog) return ['這個介面沒有核心訊息的開關'];
            coreLog.set(want === 'on');
            return [`核心訊息:${want === 'on' ? '顯示' : '隱藏'}`];
        }
        default:
            return null;
    }
}
