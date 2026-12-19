//_synthetic.js — 合成語料產生器:固定種子 → 可重現的頻道訊息序列
// 詞庫皆為人工編寫,不含任何真實文字。內容經過設計,可達的六種路由判定(new / join /
// spawn-child / reply / tag / answer)、階層拆分、歸檔、活動事件、端點回覆與重複 id 都會出現
// —— 由 test/replay.test.js 斷言。entry 的形狀同 .cbox 裡的 TMDT(見 box/entryFields.js)
// (`join-child` 分支在現行實作走不到:覆蓋率的 argmax 本來就涵蓋子話題,同樣的測試一併斷言)
// 用途:重放工具的回歸釘值、分群實作重構前後的差分比對

const T0 = 1_700_000_000_000;

// 話題詞庫:每個話題一套專屬詞(彼此不重疊、不在停用詞表內)
const BANKS = [
    ['薄荷', '陽台', '陽光', '澆水', '土壤', '肥料'],
    ['無人機', '圖傳', '訊號', '斷線', '遙控', '螺旋槳'],
    ['蛋餅', '三明治', '豆漿', '燒餅', '燕麥', '粥品'],
    ['部署', '伺服器', '容器', '叢集', '監控', '負載'],
    ['帳篷', '睡袋', '爐具', '營地', '登山', '繩索'],
    ['鋼琴', '琴鍵', '音階', '指法', '節拍器', '練習曲']
];
// 拆分用的詞群:以回覆鏈落進既有話題,尾窗湊滿即誕生子話題
const SPLIT = ['衛星', '軌道', '望遠鏡', '星系'];
// 長文的鋪陳:與其餘詞庫零重疊
const FILLER = '午餐 公車 捷運 便當 咖啡 牛奶 麵包 水果 蘋果 香蕉 高麗菜 番茄 雞蛋 米飯 麵條 餃子 火鍋 燒烤 沙拉 餅乾 蛋糕 紅茶 綠茶 果汁 冰塊 雨傘 外套 口罩 錢包 鑰匙 筆記本 書桌 椅子 檯燈 窗戶 公園 操場 河濱 海邊 山上 溫泉 自行車 游泳 音樂 電影 小說 漫畫 棋盤 照片 明信片 郵票 行李 車站 船班 星期 假日 加班 簡報 報表 鉛筆 背包 帽子 圍巾 手套 鞋子 襪子'.split(' ');
// 全新詞的來源:天干地支的雙字組合(用盡後改用英數 token)
const STEM = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥';
const REGULARS = ['alice', 'bob', 'carol'];

// 固定種子的亂數(mulberry32):同一個種子永遠產生同一份語料
function rng(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function syntheticEntries(seed, { count = 360 } = {}) {
    const rand = rng(seed);
    const pick = list => list[Math.floor(rand() * list.length)];
    const shuffle = list => {
        const a = [...list];
        for (let i = a.length - 1; i > 0; i--) {
            const j = Math.floor(rand() * (i + 1));
            [a[i], a[j]] = [a[j], a[i]];
        }
        return a;
    };
    const entries = [];
    let clock = T0, seq = 0, freshN = 0, openerN = 0, opened = 0;
    const tick = () => { clock += (1 + Math.floor(rand() * 60)) * 1000; };
    const emit = (e, { advance = true } = {}) => {
        if (advance) tick();
        const entry = { id: `s${seed}-${++seq}`, timestamp: clock, ...e };
        entries.push(entry);
        return entry;
    };

    // 全新詞:從未出現、也不在任何詞庫裡 —— 零重疊的訊息(開題、回答、回覆都用它)
    const fresh = () => {
        if (freshN < (STEM.length - 1) * STEM.length) {
            const i = Math.floor(freshN / STEM.length), j = freshN % STEM.length;
            freshN++;
            return i === j ? fresh() : STEM[i] + STEM[j];
        }
        return 'z' + (freshN++).toString(36);
    };

    const spoken = new Set();                 // 說過話的固定成員(問答鏈與 tag 信號的依據)
    const regular = () => { const a = pick(REGULARS); spoken.add(a); return a; };
    const veteran = () => pick(REGULARS.filter(a => spoken.has(a)));
    const humans = [];                        // 人類話語(回覆與活動指向的對象)
    const openers = new Map();                // 話題序號 → 開題訊息(永遠留在頂層話題)
    const weakOf = new Map();                 // 話題序號 → { bank, fresh }:弱重疊訊息(子話題的專屬詞)
    const splitDone = new Set();              // 已做過拆分的話題
    const bank = k => BANKS[k % BANKS.length];
    const words = (k, n) => shuffle(bank(k)).slice(0, n);
    const say = (authorId, content, extra = {}) => {
        const e = emit({ authorId, content, replyToId: null, origin: null, ...extra });
        humans.push(e);
        return e;
    };

    // 開新話題:新成員的首訊(沒有發言紀錄 → 問答鏈接不住它)說出一套專屬詞
    const open = () => {
        const k = opened++;
        const e = say(`p${++openerN}`, words(k, 3).join('，'));
        openers.set(k, e);
        return e;
    };
    const join = k => say(regular(), words(k, 2 + Math.floor(rand() * 2)).join('，'));
    // 弱重疊:大量全新詞裡只有一個話題詞 → 覆蓋率低於細分門檻 → 誕生子話題
    const weak = k => {
        const [word] = words(k, 1);
        const f = Array.from({ length: 12 }, fresh);
        weakOf.set(k, { bank: word, fresh: f });
        return say(regular(), [...f, word].join('。'));
    };
    // 同時帶父話題的詞與子話題的專屬詞 → 子話題覆蓋更高 → 落進子話題
    const joinChild = k => {
        const w = weakOf.get(k);
        return say(regular(), [w.bank, ...w.fresh.slice(0, 3)].join('，'));
    };
    // 長文:鋪陳裡包一段關鍵詞(詞數少時覆蓋率被攤薄 → 落到子話題)
    const long = (k, keyWords = 4) => {
        const body = n => { let s = ''; while (s.length < n) s += pick(FILLER); return s.slice(0, n); };
        return say(regular(), body(520) + words(k, keyWords).join('') + body(520));
    };
    const reply = () => say(regular(), `${fresh()}。${fresh()}`, { replyToId: pick(humans).id });
    const mention = () => say(regular(), `@${veteran()} ${fresh()}。${fresh()}`);
    const question = k => say(regular(), `${words(k, 2).join('，')}嗎?`);
    const answer = () => say(veteran(), `${fresh()}。${fresh()}`);
    const followup = () => say(veteran(), `那${fresh()}呢?`);
    // 問句之後的三種走向:直接回答 / 接續型追問 / 有人插話後才回答(鏈已斷 → 開新話題)
    const qa = () => {
        const k = Math.floor(rand() * opened);
        question(k);
        const r = rand();
        if (r < 0.5) answer();
        else if (r < 0.75) followup();
        else { join((k + 1 + Math.floor(rand() * (opened - 1))) % opened); answer(); }
    };
    // 拆分:數則帶全新詞群的訊息以回覆鏈落進同一個頂層話題
    const splitSeq = k => {
        splitDone.add(k);
        for (let i = 0; i < 3; i++) say(regular(), SPLIT.join('，'), { replyToId: openers.get(k).id });
    };
    // 端點的回覆:帶作者端點與來源(線上的形狀)
    const endpointReply = () => emit({
        authorId: 'echo', authorEndpoint: 'echo:main', content: `回聲:${fresh()}`,
        replyToId: pick(humans).id, origin: { platform: 'mock', channelId: 'synthetic' }
    });
    const activity = () => emit({
        authorId: 'system', content: null, kind: 'activity',
        activity: pick(['join', 'pin']), target: pick(humans).id
    });
    const dup = () => { entries.push({ ...pick(humans) }); };     // 同 id 重送
    const gap = () => { clock += 20 * 60 * 1000; };                // 閒置超過歸檔 TTL

    // ── 固定劇情:依序保證每一種判定都出現 ──
    open();                                   // new
    join(0);                                  // join
    question(0); answer();                    // 問句歸屬;下一則為 answer
    followup();                               // 接續型追問 → answer
    open();                                   // new
    join(1);
    reply(); mention();                       // reply、tag
    weak(1);                                  // spawn-child
    joinChild(1);                             // 落進子話題(子話題覆蓋最高)
    splitSeq(0);                              // 回覆鏈落進頂層話題 → 尾窗新詞群 → 拆分
    long(1);                                  // 長文 + 關鍵詞 → 覆蓋率窗口 → join
    endpointReply();                          // 端點的回覆(human 模式略過)
    activity();                               // 活動事件
    dup();                                    // 同 id 重送 → dedup
    gap(); reply();                           // 全部歸檔;回覆喚醒被回覆的話題
    long(1, 1);                               // 關鍵詞只有一個 → 覆蓋率被攤薄

    // ── 隨機尾段:加權抽樣,同樣由種子決定 ──
    const freshTopics = pred => [...openers.keys()].filter(k => pred(k));
    const steps = [
        [6, () => true, () => join(Math.floor(rand() * opened))],
        [4, () => true, reply],
        [2, () => spoken.size > 0, mention],
        [3, () => true, qa],
        [2, () => freshTopics(k => !weakOf.has(k) && !splitDone.has(k)).length > 0, () => {
            const k = pick(freshTopics(k => !weakOf.has(k) && !splitDone.has(k)));
            weak(k);
            if (rand() < 0.6) joinChild(k);
        }],
        [2, () => freshTopics(k => !weakOf.has(k) && !splitDone.has(k)).length > 0, () => splitSeq(pick(freshTopics(k => !weakOf.has(k) && !splitDone.has(k))))],
        [2, () => opened < BANKS.length, open],
        [2, () => true, () => long(Math.floor(rand() * opened), 4)],
        [1, () => true, () => long(Math.floor(rand() * opened), 1)],
        [1, () => true, endpointReply],
        [2, () => true, activity],
        [1, () => true, dup],
        [1, () => true, gap]
    ];
    while (entries.length < count) {
        const ready = steps.filter(([, ok]) => ok());
        let r = rand() * ready.reduce((sum, [w]) => sum + w, 0);
        for (const [w, , fn] of ready) {
            r -= w;
            if (r < 0) { fn(); break; }
        }
    }
    return entries;
}
