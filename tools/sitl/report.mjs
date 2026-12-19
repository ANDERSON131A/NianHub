// report.mjs — 情境的報表與基線
//
// 報表給人看:每一項檢查的結果、每個頻道的話題形狀、各種計數。
// 基線給機器比對:每個頻道的結構摘要與計數,存在 baselines/<情境>.json。
// 同一份劇本在同一套內核行為之下,基線永遠相同;內核的行為變了(或情境改了),--check 就轉紅。

import { formatTime } from './clock.mjs';

const AGENT_FIELDS = ['tasks', 'done', 'denied', 'timeouts', 'stopped', 'failures', 'calls'];

// 從一份全貌抽出基線:只留「行為的指紋」,不留內容
export function baselineOf(snap) {
    const channels = {};
    for (const [id, channel] of Object.entries(snap.channels)) {
        const topics = channel.structure.topics;
        channels[id] = {
            digest: channel.digest,
            topics: topics.length,
            child: topics.filter(t => t.depth > 0).length,
            archived: topics.filter(t => t.archived).length,
            entries: topics.reduce((n, t) => n + t.msgIds.length, 0)
        };
    }
    return {
        channels,
        tally: snap.tally,
        counters: snap.counters,
        agent: snap.agent ? Object.fromEntries(AGENT_FIELDS.map(key => [key, snap.agent[key]])) : null,
        model: snap.model
    };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const show = value => (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value));

// 期望是否全部成立(不看基線):沒有任何檢查項,也算未通過
export const passed = result => result.failures.length === 0 && result.checks.length > 0 && result.checks.every(check => check.ok);

// 比對兩份基線:回傳所有的差異(空的 = 相同)
export function compareBaselines(current, recorded) {
    const differences = [];
    if (!recorded) return { identical: false, differences: ['尚未建立基線'], missing: true };
    const names = [...new Set([...Object.keys(current.channels), ...Object.keys(recorded.channels)])].sort();
    for (const name of names) {
        const a = current.channels[name];
        const b = recorded.channels[name];
        if (!a) differences.push(`頻道 ${name}:基線有、這一次沒有`);
        else if (!b) differences.push(`頻道 ${name}:這一次有、基線沒有`);
        else if (a.digest !== b.digest) differences.push(`頻道 ${name}:話題結構不同(${b.topics} 個話題 → ${a.topics} 個)`);
        else if (a.archived !== b.archived) differences.push(`頻道 ${name}:歸檔數 ${b.archived} → ${a.archived}`);
    }
    for (const key of ['tally', 'counters', 'agent', 'model']) {
        if (!same(current[key], recorded[key])) differences.push(`${key} 不同:${show(recorded[key])} → ${show(current[key])}`);
    }
    return { identical: differences.length === 0, differences, missing: false };
}

// 一個情境的報表(文字)
export function renderReport({ scenario, result }) {
    const { checks, failures, snap, baseline, comparison, ms } = result;
    const hub = snap?.counters.hub;
    const gates = snap?.counters.gates;
    const agent = snap?.agent;
    const passedCount = checks.filter(check => check.ok).length;
    const lines = [
        `◆ ${scenario.title}(${scenario.id})—— ${scenario.description}`,
        ...checks.map(check => `  ${check.ok ? '✓' : '✗'} ${check.note}${check.ok ? '' : `:${check.detail}`}`)
    ];
    for (const failure of failures) lines.push(`  ✗ 執行中出錯:${failure}`);
    if (snap) {
        for (const [name, channel] of Object.entries(snap.channels)) {
            const topics = channel.structure.topics;
            const entries = topics.reduce((n, t) => n + t.msgIds.length, 0);
            lines.push(`  頻道 ${name}:${topics.length} 個話題(子話題 ${topics.filter(t => t.depth > 0).length}、已歸檔 ${topics.filter(t => t.archived).length})、${entries} 則;摘要 ${channel.digest.slice(0, 16)}`);
        }
        lines.push(`  判定:${Object.entries(snap.tally).map(([kind, n]) => `${kind} ${n}`).join(' · ') || '(無)'}`);
        lines.push(`  匯流排:送達 ${hub.delivered} · 熔斷 ${hub.circuitBroken} · 錯誤 ${hub.errors}   閘門:詢問 ${gates.asked} · 認領 ${gates.claimed}`);
        lines.push(agent
            ? `  助手:任務 ${agent.tasks}(完成 ${agent.done}) · 拒絕 ${agent.denied} · 逾時 ${agent.timeouts} · 失敗 ${agent.failures}   模型:${snap.model.behavior} · 呼叫 ${snap.model.calls} 次`
            : `  助手:(停用)   模型:呼叫 ${snap.model.calls} 次`);
        lines.push(`  模擬時間走到:${formatTime(snap.now)}`);
    }
    lines.push(`  基線:${comparison.status === 'same' ? '相同' : comparison.status === 'adhoc' ? '(臨時的資料情境,不比對)' : comparison.status === 'missing' ? '尚未建立(用 --update 建立)' : `不同 —— ${comparison.differences.join(';')}`}`);
    lines.push(`  結果:${passed(result) ? '通過' : '未通過'}(${passedCount}/${checks.length} 項檢查) · ${ms} 毫秒`);
    return lines.join('\n');
}

// 全部情境的總結(文字)
export function renderSummary(results) {
    const failed = results.filter(result => !passed(result));
    const count = status => results.filter(result => result.comparison.status === status).length;
    const baseline = [
        ['same', '個相同'], ['updated', '個更新'], ['differs', '個不同'], ['missing', '個尚未建立']
    ].filter(([status]) => count(status) > 0).map(([status, label]) => `${count(status)} ${label}`).join('、');
    return [
        `情境 ${results.length} 個:${results.length - failed.length} 個通過${failed.length ? `,${failed.length} 個未通過(${failed.map(result => result.scenario.id).join('、')})` : ''}`,
        `基線:${baseline}`
    ].join('\n');
}
