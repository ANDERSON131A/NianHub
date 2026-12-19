// settings.test.js — 核心設定的唯一來源(src/core/settings.js):每個設定都有預設、都能以環境變數覆寫、
// 明確的選項優先、設錯就擋在啟動之前;demuxer.configure() 以同一張表驗證
import './_no-net.js';        // 離線守衛
import './_env.js';           // 資料目錄隔離
import { test } from './_default-timeout.js';
import assert from 'node:assert/strict';
import path from 'node:path';

import { createKernel } from '../src/core/Kernel.js';
import { MemoryTopicStore } from '../src/core/context/TopicStore.js';
import TopicDemuxer from '../src/core/context/TopicDemuxer.js';
import { DefaultRoutingStrategy, ROUTING_DEFAULTS } from '../src/core/context/RoutingStrategy.js';
import { resolveDataDir } from '../src/core/dataDir.js';
import { SETTINGS, SETTING_GROUPS, DEFAULTS, settingsTemplateLines } from '../src/core/settings.js';

const T0 = 1_700_000_000_000;
const ADJUSTABLE = SETTINGS.filter(s => s.via !== 'external');       // createKernel 讀取的設定
const QUIET = { store: new MemoryTopicStore(), logLevel: 'silent' };

// 建一顆不碰磁碟的內核,交給 fn 之後隨即關閉。不呼叫 start(),所以插件目錄不會被掃描;
// config 預設是空物件:不受測試環境的變數影響
async function withKernel(options, fn) {
    const kernel = createKernel({ ...QUIET, config: {}, ...options });
    try { return await fn(kernel); } finally { await kernel.stop(); }
}

// 各服務上「同一個設定的落點」:證明值真的送到服務手上,而不是只記在 settings 快照裡
const PROBES = {
    logLevel: k => k.logger.level,
    gateTimeoutMs: k => k.gates.timeoutMs,
    gatePeekTimeoutMs: k => k.gates.peekTimeoutMs,
    gateHandleTimeoutMs: k => k.gates.handleTimeoutMs,
    deliverTimeoutMs: k => k.hub.deliverTimeoutMs,
    maxQueueDepth: k => k.hub.maxQueueDepth,
    breakerLimit: k => k.hub.breakerLimit,
    breakerWindowMs: k => k.hub.breakerWindowMs,
    firstPartyDir: k => k.plugins.pluginsDirs[0],
    pluginsDir: k => k.plugins.pluginsDirs[1],
    stopTimeoutMs: k => k.settings.stopTimeoutMs          // 關機時 Kernel.stop 直接讀這份快照(不是另一個服務的建構參數)
};
const landsAt = (kernel, option) => (option in PROBES ? PROBES[option](kernel) : kernel.demuxer.settings()[option]);

// 一個合格、而且不同於預設的樣本值
function sampleOf(s) {
    if (s.kind === 'level') return s.def === 'warn' ? 'error' : 'warn';
    if (s.kind === 'path') return './somewhere-else';
    if (s.def === null) return s.min + 3;
    if (s.kind === 'int') return s.def === s.max ? s.min : s.def + 1;
    return s.def === s.max ? s.min : Math.min(s.max, s.def + 0.25);
}

test('設定表:每個設定都有分組、型別、預設與說明;環境變數名不重複、都是 UP70_ 開頭', () => {
    const groups = new Set(SETTING_GROUPS.map(([id]) => id));
    const keys = new Set();
    for (const s of SETTINGS) {
        assert.ok(groups.has(s.group), `${s.option} 的分組(${s.group})不在清單裡`);
        assert.ok(['kernel', 'demuxer', 'external'].includes(s.via), `${s.option} 的 via`);
        assert.ok(['int', 'number', 'level', 'path'].includes(s.kind), `${s.option} 的型別`);
        assert.ok(typeof s.about === 'string' && s.about.length > 0, `${s.option} 缺說明`);
        assert.match(s.key, /^UP70_[A-Z0-9_]+$/, `${s.option} 的環境變數名`);
        assert.ok(!keys.has(s.key), `環境變數名重複:${s.key}`);
        keys.add(s.key);
        assert.ok(Object.hasOwn(DEFAULTS, s.option), `${s.option} 沒有預設值`);
    }
    for (const [id] of SETTING_GROUPS) {
        assert.ok(SETTINGS.some(s => s.group === id), `分群 ${id} 沒有任何設定`);
    }
});

test('預設值只有一份:各服務的預設、路由參數的預設都等於設定表的預設', async () => {
    assert.deepEqual({ ...ROUTING_DEFAULTS }, Object.fromEntries(Object.keys(ROUTING_DEFAULTS).map(name => [name, DEFAULTS[name]])));
    await withKernel({ logLevel: undefined }, kernel => {
        for (const s of ADJUSTABLE) {
            assert.equal(kernel.settings[s.option], s.def, `${s.option} 的預設`);
            assert.equal(landsAt(kernel, s.option), s.def, `${s.option} 送達服務的預設`);
        }
        assert.equal(landsAt(kernel, 'gateTimeoutMs'), null, '單一旋鈕沒設就是沒設');
    });
    // 直接建構的服務(未經 createKernel)用的也是同一份預設
    assert.equal(new DefaultRoutingStrategy().params.spawnThreshold, DEFAULTS.spawnThreshold);
});

test('環境變數:每個設定都能覆寫(值以字串給),服務拿到的就是那個值', async () => {
    for (const s of ADJUSTABLE) {
        const sample = sampleOf(s);
        await withKernel({ config: { [s.key]: String(sample) }, logLevel: undefined }, kernel => {
            assert.equal(kernel.settings[s.option], sample, `${s.key} → settings`);
            assert.equal(landsAt(kernel, s.option), sample, `${s.key} → 服務`);
        });
    }
    // 空字串與全空白 = 未設;大小寫對日誌等級不敏感
    await withKernel({ config: { UP70_BREAKER_LIMIT: '   ', UP70_LOG_LEVEL: ' WARN ' }, logLevel: undefined }, kernel => {
        assert.equal(kernel.hub.breakerLimit, DEFAULTS.breakerLimit);
        assert.equal(kernel.logger.level, 'warn');
    });
});

test('優先序:明確的選項 > 環境變數 > 預設;明確給 0 也算有值;單一旋鈕帶動沒自設的那一段', async () => {
    await withKernel({
        config: { UP70_BREAKER_LIMIT: '9', UP70_JOIN_THRESHOLD: '0.9', UP70_GATE_PEEK_TIMEOUT_MS: '1500' },
        breakerLimit: 7,
        gateTimeoutMs: 0,                                               // 明確給 0 也算有值(兩段都不限時)
        demuxerOptions: { joinThreshold: 0.2, onDecision() {} }          // 非設定的鍵原樣傳遞
    }, kernel => {
        assert.equal(kernel.hub.breakerLimit, 7, '選項蓋過環境變數');
        assert.equal(kernel.demuxer.settings().joinThreshold, 0.2);
        assert.equal(typeof kernel.demuxer.onDecision, 'function', 'demuxerOptions 的其餘鍵不被設定表吃掉');
        // peek 有自己的環境變數 → 用它;handle 沒有自己的值 → 跟著單一旋鈕(0 = 不限時)
        assert.deepEqual([kernel.gates.timeoutMs, kernel.gates.peekTimeoutMs, kernel.gates.handleTimeoutMs], [0, 1500, 0]);
    });
    await withKernel({ gateTimeoutMs: 20, gatePeekTimeoutMs: 1500 }, kernel => {
        assert.deepEqual([kernel.gates.peekTimeoutMs, kernel.gates.handleTimeoutMs], [1500, 20], '單獨設定優先於單一旋鈕');
    });
});

test('設錯就擋:一次列出所有問題;訊息只有名稱與規則、不含值;不會建出半套設定的內核', () => {
    const RAW = 'S3cr3t-looking-value';                          // 不該出現在任何訊息裡的值
    assert.throws(() => createKernel({
        ...QUIET,
        logLevel: undefined,
        config: {
            UP70_JOIN_THRESHOLD: RAW,
            UP70_BREAKER_LIMIT: '-1',
            UP70_REPLAY_DEPTH: '1.5',
            UP70_LOG_LEVEL: 'loud',
            UP70_GATE_PEEK_TIMEOUT_MS: 'abc'
        }
    }), error => {
        assert.equal(error.code, 'ERR_UP70_SETTINGS');
        assert.deepEqual(error.problems.map(p => p.key), [
            'UP70_LOG_LEVEL', 'UP70_GATE_PEEK_TIMEOUT_MS', 'UP70_BREAKER_LIMIT', 'UP70_REPLAY_DEPTH', 'UP70_JOIN_THRESHOLD'
        ]);
        assert.match(error.problems.find(p => p.key === 'UP70_JOIN_THRESHOLD').message, /0 到 1 之間的數字/);
        assert.equal(error.message.includes(RAW), false, '訊息不含值');
        assert.equal(error.message.includes('loud'), false);
        return true;
    });

    // 明確的選項同樣驗證(以選項名回報)
    assert.throws(() => createKernel({ ...QUIET, demuxerOptions: { maxDepth: 0, splitWindow: 2.5 } }), error => {
        assert.equal(error.code, 'ERR_UP70_SETTINGS');
        assert.deepEqual(error.problems.map(p => p.key), ['maxDepth', 'splitWindow']);
        return true;
    });
});

test('demuxer.configure:路由參數寫進策略、其餘寫進狀態機;回傳目前的有效值', async () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), persistDelayMs: 70 });
    const before = demuxer.settings();
    const after = demuxer.configure({ joinThreshold: 0.5, archiveTtlMs: 1234, persistDelayMs: 55, replayDepth: 7 });
    assert.deepEqual(after, { ...before, joinThreshold: 0.5, archiveTtlMs: 1234, persistDelayMs: 55, replayDepth: 7 });
    assert.equal(demuxer.strategy.params.joinThreshold, 0.5, '路由參數在策略上');
    assert.equal(demuxer.strategy.params.archiveTtlMs, 1234);
    assert.equal(demuxer.cfg.persistDelayMs, 55, '狀態機參數在 cfg 上');
    assert.equal(demuxer.cfg.replayDepth, 7);
    assert.equal(Object.keys(after).length, ADJUSTABLE.filter(s => s.via === 'demuxer').length, '只有設定表上的鍵,不夾帶其他選項');
});

test('demuxer.configure:只影響之後的判定', () => {
    const run = threshold => {
        const seen = [];
        const demuxer = new TopicDemuxer({
            botId: 'ancraftbot', store: new MemoryTopicStore(),
            onDecision: ({ msg, decision }) => { if (msg.id === 'm3') seen.push(decision); }
        });
        const msg = (id, content) => ({ id, authorId: 'alice', content, timestamp: T0 + Number(id.slice(1)) * 1000, replyToId: null });
        const first = demuxer.route('c', msg('m1', '薄荷陽台陽光澆水'));
        const second = demuxer.route('c', msg('m2', '薄荷需要多少陽光嗎'));
        const changed = demuxer.configure({ joinThreshold: threshold });
        const third = demuxer.route('c', msg('m3', '薄荷。甲乙。丙丁。戊己'));
        return Promise.all([first, second, third]).then(() => ({ decision: seen[0], changed }));
    };
    return run(0.5).then(({ decision }) => assert.equal(decision, 'answer', '門檻 0.5:問答鏈接手'))
        .then(() => run(0.2)).then(({ decision }) => assert.equal(decision, 'join', '門檻 0.2:以詞彙為準'));
});

test('demuxer.configure:不認得的鍵、超出範圍的值一律擋下,而且不套用一半', () => {
    const demuxer = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore() });
    const before = demuxer.settings();
    assert.throws(() => demuxer.configure({ spawnThreshold: 2, nope: 1, persistDelayMs: 55 }), error => {
        assert.equal(error.code, 'ERR_UP70_SETTINGS');
        assert.deepEqual(error.problems.map(p => p.key), ['spawnThreshold', 'nope']);
        return true;
    });
    assert.deepEqual(demuxer.settings(), before, '有錯就整批不套用');
    assert.throws(() => demuxer.configure(null), TypeError);
    // 策略沒有 params 時,路由參數調不了;狀態機參數照樣可以
    const bare = new TopicDemuxer({ botId: 'ancraftbot', store: new MemoryTopicStore(), strategy: { params: null, coverage: () => 0, planSplit: () => [], decide: () => ({ kind: 'new' }) } });
    assert.throws(() => bare.configure({ maxDepth: 1 }), /沒有 params/);
    assert.equal(bare.configure({ contextLimit: 3 }).contextLimit, 3);
});

test('範本:由設定表產生的每一行都是註解,每個設定恰好出現一次', () => {
    const lines = settingsTemplateLines();
    const names = lines.flatMap(line => line.match(/\bUP70_[A-Z0-9_]+\b/g) ?? []);
    assert.deepEqual([...names].sort(), SETTINGS.map(s => s.key).sort());
    assert.ok(lines.every(line => line.startsWith('# ')), '範本裡只有註解:要改才取消註解');
    assert.ok(lines.some(line => line.includes('預設 500')), '說明帶著預設值');
});

test('資料目錄的預設:設定表與 dataDir.js 是同一個值(外部讀取的那一個設定)', () => {
    const saved = process.env.UP70_DATA_DIR;
    delete process.env.UP70_DATA_DIR;
    try {
        assert.equal(path.basename(resolveDataDir()), path.basename(DEFAULTS.dataDir));
    } finally {
        if (saved !== undefined) process.env.UP70_DATA_DIR = saved;
    }
});
