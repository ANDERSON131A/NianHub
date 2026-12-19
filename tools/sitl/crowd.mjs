// crowd.mjs — 人群腳本:固定種子產生的一群人的對話(全是合成的)
//
// 每一份人群由一到數個「主題」組成,每個主題有自己的詞庫、成員與句型。
// mix 把兩個主題交錯送出:內核得靠詞彙覆蓋率把它們分開 —— 這就是「信息機場」在做的事。
// 亂數只用固定種子的產生器(不用 Math.random):同一份人群永遠長得一樣

const THEMES = {
    garden: {
        people: ['alice', 'bob', 'carol'],
        words: ['薄荷', '陽台', '澆水', '土壤', '陽光', '花盆', '肥料', '排水'],
        lines: ['想在陽台種薄荷', '{w}要怎麼開始', '{w}需要注意什麼', '我家的{w}一直長不好', '{w}跟{w2}哪個重要', '每天觀察{w}的{w2}', '{w}的{w2}怎麼調']
    },
    drone: {
        people: ['dave', 'erin', 'frank'],
        words: ['無人機', '圖傳', '訊號', '斷線', '電池', '遙控', '雲台', '航拍'],
        lines: ['無人機圖傳訊號斷線', '{w}突然故障怎麼辦', '有人試過{w}嗎', '{w}的壽命大概多久', '{w}跟{w2}要怎麼搭配', '今天{w}又出狀況', '換了{w2}之後{w}正常了']
    },
    kitchen: {
        people: ['grace', 'henry', 'ivy'],
        words: ['便當', '食譜', '炒菜', '調味', '烤箱', '麵糰', '醬料', '火候'],
        lines: ['想找簡單的便當食譜', '{w}有哪些入門做法', '{w}最容易失敗的地方', '我的{w}總是差一點', '{w}跟{w2}的比例', '第一次做{w}就愛上', '{w}之後再加{w2}']
    },
    bus: {
        people: ['jack', 'kate', 'leo'],
        words: ['公車', '班次', '悠遊卡', '轉乘', '末班車', '站牌', '通勤', '票價'],
        lines: ['末班車公車幾點開', '{w}要去哪裡查', '{w}有沒有優惠', '每天{w}都要等很久', '{w}跟{w2}哪個划算', '靠{w}通勤的一年', '{w}之後再{w2}']
    }
};

// 具名的人群:主題的組合
export const CROWDS = {
    garden: { themes: ['garden'], note: '單一主題:陽台種薄荷' },
    drone: { themes: ['drone'], note: '單一主題:無人機圖傳' },
    mix: { themes: ['garden', 'drone'], note: '兩個主題交錯:種薄荷與無人機' },
    trio: { themes: ['garden', 'drone', 'kitchen'], note: '三個主題交錯' }
};

// 固定種子的亂數產生器(mulberry32):同一個種子永遠給出同一個序列
function rng(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// 產生一群人的對話:每一則 { who, content, theme, channel }。主題依序輪流,成員在主題內輪流
export function crowdLines({ themes = ['garden', 'drone'], count = 12, seed = 7, channel = 'general' } = {}) {
    for (const name of themes) {
        if (!Object.hasOwn(THEMES, name)) throw new Error(`沒有這個主題:${name}(有 ${Object.keys(THEMES).join(' / ')})`);
    }
    const random = rng(seed);
    const pick = list => list[Math.floor(random() * list.length)];
    const turnOf = new Map();
    const speakerOf = new Map();
    const lines = [];
    for (let i = 0; i < count; i++) {
        const theme = themes[i % themes.length];
        const spec = THEMES[theme];
        const turn = turnOf.get(theme) ?? 0;
        turnOf.set(theme, turn + 1);
        if (turn === 0) {
            // 每個主題的第一句固定用開場白:主題的詞都到齊,後面的對話才有得比對
            speakerOf.set(theme, 1);
            lines.push({ who: spec.people[0], content: spec.lines[0], theme, channel });
            continue;
        }
        const who = spec.people[speakerOf.get(theme) ?? 0];
        speakerOf.set(theme, ((speakerOf.get(theme) ?? 0) + 1) % spec.people.length);
        const w = pick(spec.words);
        const w2 = w === pick(spec.words) ? spec.words[(spec.words.indexOf(w) + 1) % spec.words.length] : pick(spec.words);
        const template = spec.lines[1 + Math.floor(random() * (spec.lines.length - 1))];
        lines.push({ who, content: template.replaceAll('{w}', w).replaceAll('{w2}', w2), theme, channel });
    }
    return lines;
}

export function crowd(name = 'mix', count = 12, { seed = 7, channel = 'general' } = {}) {
    const spec = Object.hasOwn(CROWDS, name) ? CROWDS[name] : null;
    if (!spec) throw new Error(`沒有這份人群:${name}(有 ${Object.keys(CROWDS).join(' / ')})`);
    return crowdLines({ themes: spec.themes, count, seed, channel });
}
