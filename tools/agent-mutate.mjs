// agent-mutate.mjs — 第一方助手插件的變異檢查(開發工具;不進 bundle、不部署)
// 每一項:備份 → 字串替換(要改的字串必須恰好出現一次)→ node --check(變異體須語法合法)
//        → 跑指定的測試檔(有逾時)→ 還原 → 逐位元組比對。任何情況下都會還原。
// 引擎在 tools/mutate-lib.mjs(與 core-mutate.mjs 共用)。
// 用法:node tools/agent-mutate.mjs              全部(27 項,約 1.5 分鐘)
//       node tools/agent-mutate.mjs M03 M14     只跑編號開頭符合的項目
//       node tools/agent-mutate.mjs --dry-run   只確認每一項都改得到,不跑測試
// 變異體存活 = 那一行沒有測試把關:補測試,或者把那一行刪掉。
// 改了 plugins.d/agent.mjs 之後跑一次;拿掉或改寫了某一個防線,對應的項目要跟著退場。

import path from 'node:path';
import { DEFAULT_SWEEP_PREFIXES, isMain, parseArgs, REPO_ROOT, runMutations, summary } from './mutate-lib.mjs';

const AGENT = path.join(REPO_ROOT, 'plugins.d', 'agent', 'Runtime.js');
const T = name => path.join(REPO_ROOT, 'test', `agent-${name}.test.js`);

export const MUTATIONS = [
    { id: 'M01 拿掉作者過濾', file: AGENT,
        old: '    if (!entry || entry.authorEndpoint !== undefined) return null;',
        new: '    if (!entry) return null;',
        tests: [T('config'), T('trigger')] },
    { id: 'M02 拿掉點名判斷', file: AGENT,
        old: '.find(e => parseTrigger(e, cfg.name) || repliesToAgent(e, context, state.endpointId));',
        new: '.find(e => e.authorEndpoint === undefined);',
        tests: [T('trigger')] },
    { id: 'M03 拿掉期限', file: AGENT,
        old: "        const timer = setTimeout(() => finish(new AgentError('timeout')), Math.max(0, ms));",
        new: '        const timer = setTimeout(() => {}, 0);',
        tests: [T('limits'), T('e2e')] },
    { id: 'M04 拿掉每小時額度', file: AGENT,
        old: '        if (state.callTimes.length >= cfg.maxCallsPerHour) return false;',
        new: '        if (state.callTimes.length < 0) return false;',
        tests: [T('limits')] },
    { id: 'M05 拿掉每話題任務上限', file: AGENT,
        old: '        if (list.length >= cfg.maxTasksPerTopic) return false;',
        new: '        if (list.length < 0) return false;',
        tests: [T('limits')] },
    { id: 'M07 拿掉工具參數驗證', file: AGENT,
        old: '        const checked = validateArgs(found.schema, args);',
        new: '        const checked = { ok: true, value: args };',
        tests: [T('limits')] },
    { id: 'M07b 欄位檢查改回沿原型鏈找', file: AGENT,
        old: '        if (!Object.hasOwn(schema, key)) return { ok: false, reason:',
        new: '        if (!(key in schema)) return { ok: false, reason:',
        tests: [T('config')] },
    { id: 'M08 讓 stop 失效', file: AGENT,
        old: '            current.controller.abort();\n            stats.stopped++;',
        new: '            stats.stopped++;',
        tests: [T('control')] },
    { id: 'M09 日誌帶上訊息內容', file: AGENT,
        old: 'ctx.log(`任務結束:${outcome.reason}(步數',
        new: 'ctx.log(`任務結束:${outcome.reason}:${task.trigger.content}(步數',
        tests: [T('lifecycle')] },
    { id: 'M10 拿掉擁有者檢查', file: AGENT,
        old: 'if (!isOwner(trigger.authorId)) { stats.denied++; return; }',
        new: 'if (!isOwner(trigger.authorId)) { stats.denied++; }',
        tests: [T('trigger')] },
    { id: 'M11 拿掉已涵蓋的點名', file: AGENT,
        old: '            markHandled(task, task.context ?? []);',
        new: '            markHandled(task, []);',
        tests: [T('trigger')] },
    { id: 'M12 第三人訊息一律送模型', file: AGENT,
        old: '            if (!isOwner(entry.authorId) && !cfg.thirdPartyContext && entry.id !== task.trigger.id) continue;',
        new: '            if (false) continue;',
        tests: [T('trigger')] },
    { id: 'M13 拿掉失敗通知的節流', file: AGENT,
        old: '        if ((state.lastNotice.get(key) ?? 0) > Date.now() - NOTICE_GAP_MS) return;',
        new: '        if (false) return;',
        tests: [T('limits')] },
    { id: 'M14 拿掉收尾時的中止', file: AGENT,
        old: '            controller.abort();',
        new: '            void controller;',
        tests: [T('limits'), T('control')] },
    { id: 'M15 沒有 id 的訊息一律視為同一句', file: AGENT,
        old: ': `fp:${entry.timestamp}:${entry.content}`;',
        new: ': `id:null`;',
        tests: [T('trigger')] },
    { id: 'M19 拿掉中斷復原的計數', file: AGENT,
        old: "                kept.push(JSON.stringify({ t: 'interrupted', id: rec.id, at: Date.now() }));\n                interrupted++;",
        new: "                kept.push(JSON.stringify({ t: 'interrupted', id: rec.id, at: Date.now() }));",
        tests: [T('lifecycle')] },
    { id: 'M20 拿掉重複工具呼叫的偵測', file: AGENT,
        old: "                if (seenCalls.has(key)) throw new AgentError('repeat');",
        new: '                seenCalls.add(key);',
        tests: [T('limits')] },
    { id: 'M21 收手時不中止任務', file: AGENT,
        old: '        state.current?.controller.abort();\n    }\n\n    // 關機預告(內核的 K-a)',
        new: '    }\n\n    // 關機預告(內核的 K-a)',
        tests: [T('lifecycle')] },
    { id: 'M30 不接關機預告', file: AGENT,
        old: "            if (typeof ctx.onStopping === 'function') ctx.onStopping(stopping);\n",
        new: '',
        tests: [T('lifecycle'), T('e2e')] },
    { id: 'M31 寬限結束不收手', file: AGENT,
        old: '        state.stopTimer = setTimeout(halt, STOP_GRACE_MS);',
        new: '        state.stopTimer = setTimeout(() => {}, STOP_GRACE_MS);',
        tests: [T('lifecycle'), T('e2e')] },
    // 寬限本身要有測試把關:一收到預告就停,會讓關機瞬間還在管線裡的訊息被默默丟掉
    { id: 'M32 預告一到就收手(沒有寬限)', file: AGENT,
        old: '        state.stopTimer = setTimeout(halt, STOP_GRACE_MS);',
        new: '        halt();',
        tests: [T('lifecycle'), T('e2e')] },
    { id: 'M22 回覆不帶原平台的 origin', file: AGENT,
        old: '                origin: task.trigger.origin ?? null,',
        new: '                origin: null,',
        tests: [T('trigger')] },
    { id: 'M23 控制詞不檢查擁有者', file: AGENT,
        old: "        if (!isOwner(message.author?.id)) { stats.denied++; return; }",
        new: '        void 0;',
        tests: [T('control')] },
    // 預期存活:明寫的作者標記拿掉之後,deliver 內的自動標記仍讓回覆帶著標記(兩道保險的後果)
    { id: 'M24 拿掉明寫的作者標記(預期存活)', file: AGENT, expect: 'survive',
        old: '                authorEndpoint: state.endpointId,\n                meta: first ? {',
        new: '                meta: first ? {',
        tests: [T('trigger'), T('lifecycle')] },
    { id: 'M26 介面卡載不進來仍照樣註冊', file: AGENT,
        old: "助手維持停用`, 'error');\n                    return;",
        new: "助手維持停用`, 'error');",
        tests: [T('module')] },
    { id: 'M28 介面卡沒有 complete 也接受', file: AGENT,
        old: "    if (!adapter || typeof adapter.complete !== 'function') throw invalid();",
        new: '    void adapter;',
        tests: [T('module')] },
    { id: 'M29 日誌帶上介面卡的錯誤訊息', file: AGENT,
        old: 'ctx.log(`介面卡模組無法載入(${error.code ?? error.name}),助手維持停用`, \'error\');',
        new: 'ctx.log(`介面卡模組無法載入(${error.code ?? error.name}:${error.message}),助手維持停用`, \'error\');',
        tests: [T('module')] }
];

// 直接執行時才跑(測試會 import 上面的表,核對每一項都還改得到)
// 直接執行時才跑(測試會 import 上面的表,核對每一項都還改得到)
if (isMain(import.meta.url)) {
    const { dryRun, only } = parseArgs(process.argv.slice(2));
    const result = await runMutations(MUTATIONS, { only, dryRun, sweepPrefixes: DEFAULT_SWEEP_PREFIXES });
    console.log(summary(result, dryRun));
    process.exitCode = result.invalid > 0 || result.unrestored > 0 ? 2 : 0;
}
