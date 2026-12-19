// commands.mjs — 第一方指令插件:以閘門把指令分流政策搬回來(ANCP §4.2 的 GATE / GDEC)
//
// 定位與邊界:
//   - 這是一支第一方插件(進版控、隨內核發布)。內核本身不含任何分流政策:
//     Gateway._process 只依序做 isBot 過濾、空內容略過、詢問閘門,沒有人認領才歸檔。
//     「指令前綴開頭是一般指令、管理前綴開頭是管理指令」這條規則由本插件以
//     ctx.registerGate 登記,內核對規則內容零認知。
//   - 前綴可由環境變數設定:UP70_COMMAND_PREFIX(預設 '!')與 UP70_ADMIN_PREFIX(預設 ';')。
//     前綴在 setup 時讀取一次,peek 與 handle 共用同一份值;peek 之後不再讀環境變數。
//   - peek 必須是純函數:冷啟動重播時,核心也會拿頻道歷史組成的訊息呼叫 peek(但不呼叫
//     handle),據此把「線上會被認領」的舊內容排除在話題之外。歷史訊息沒有權限等平台
//     細節,因此 peek 只做字串判斷、無任何副作用,回傳值只表達「要不要認領、以哪種身分」。
//   - purge 以活動事件(kind = 'activity')表達:內核不認識「刪除」這個概念,訊息是純資料,
//     頻道上沒有刪除閉包。插件發出 purge 活動、帶上該平台的 origin 與 meta.count,
//     平台端點認領自己平台的活動後,交給自己的 send 執行實際的刪除動作。
//
// 指令查找重現原版行為:精確比對(name 或任一 alias)→ 依表序模糊比對(子字串或拼音聲母)
// → 權限檢查 → 執行。未命中回「❌ 系統錯誤」;執行拋錯回「⚠️ 指令執行錯誤」。
// 管理指令(sudo)具備 5 秒冷卻(以作者為鍵)與 50 筆上限的稽核日誌。

// 一般指令表(模組常量,依序):精確與模糊比對都依此順序取第一個命中者
const COMMANDS = [
    { name: 'ping', aliases: [], permissions: [], reply: '🏓 Pong!' },
    { name: 'hello', aliases: ['hi', '你好'], permissions: [], reply: '👋 你好!' },
    { name: 'kiss', aliases: ['kissme', '親親'], permissions: [], reply: '💋' },
    {
        // 別名兩種寫法都接受(平台上的輸入法繁簡並存)。原版的路徑查詢依賴對外網路,
        // 插件運行在離線守衛之下,一律回報未實作
        name: 'tracert', aliases: ['路由追蹤', '路由追踪', 'traceroute'], permissions: ['ADMINISTRATOR'],
        reply: '🔍 路由追蹤功能未實作'
    }
];

const COOLDOWN_MS = 5000;   // 管理指令的冷卻時間(毫秒)
const AUDIT_LIMIT = 50;     // 稽核日誌上限(超出從最舊的開始移除)

// 模組內狀態:前綴在 setup 決定;冷卻與稽核屬同一份模組實例(每次載入皆為全新狀態)
let commandPrefix = '!';
let adminPrefix = ';';
const adminCooldowns = new Map();   // 作者 id → 上次成功執行的毫秒時間戳
const auditLog = [];                // 管理指令稽核日誌(上限 AUDIT_LIMIT 筆)

// 環境變數值必須是非空字串才採用,其餘(含空字串)回到預設前綴
function prefixFrom(value, fallback) {
    return typeof value === 'string' && value.length > 0 ? value : fallback;
}

// 拼音聲母比對(原樣移植):把 name 中的帶調字母折成對應聲母後,判斷是否以 input 開頭。
// name 不含帶調字母時,initials 與原名相同,等效於普通的前綴比對
export function checkPinyinInitials(name, input) {
    const pinyinMap = {
        'a': 'āáǎà', 'o': 'ōóǒò', 'e': 'ēéěè',
        'i': 'īíǐì', 'u': 'ūúǔù', 'v': 'ǖǘǚǜ'
    };
    const initials = name.split('').map(char => {
        for (const [initial, variants] of Object.entries(pinyinMap)) {
            if (variants.includes(char)) return initial;
        }
        return char[0];
    }).join('');
    return initials.toLowerCase().startsWith(input.toLowerCase());
}

// 指令查找(重現原版行為):先精確(name 或任一 alias),未中才依表序模糊
// (子字串或拼音聲母)。input 與 name / aliases 都先 toLowerCase
function findCommand(input) {
    const needle = input.toLowerCase();
    const exact = COMMANDS.find(c =>
        c.name.toLowerCase() === needle
        || c.aliases.some(a => a.toLowerCase() === needle)
    );
    if (exact) return exact;
    return COMMANDS.find(c =>
        c.name.toLowerCase().includes(needle)
        || c.aliases.some(a => a.toLowerCase().includes(needle))
        || checkPinyinInitials(c.name, needle)
    ) ?? null;
}

// 從未使用回 null(豁免);使用中回經過毫秒 —— 0 毫秒(同一毫秒內連發)也算冷卻中,
// 堵住時間戳粒度的競態(原樣保留的細節)
function checkCooldown(userId) {
    const lastUsed = adminCooldowns.get(userId);
    return lastUsed === undefined ? null : Date.now() - lastUsed;
}

// 執行後記錄冷卻時間並寫入稽核日誌(上限 AUDIT_LIMIT 筆,超出從最舊的開始移除)
function recordUsage(userId) {
    adminCooldowns.set(userId, Date.now());
    auditLog.push({ userId, command: 'sudo', timestamp: new Date().toISOString() });
    if (auditLog.length > AUDIT_LIMIT) auditLog.shift();
}

// 一般指令:剝掉前綴 → 查表 → 權限 → 執行(回覆文字與成功日誌重現原版)。
// input 是使用者輸入的名稱(剝前綴後的第一個 token,已 toLowerCase),日誌記它、
// 不記比對到的指令名;其餘 tokens 是 args(目前的指令表都不吃參數)。
// 以 trim 後的文字剝前綴,與 peek 的判斷同一份字串 —— peek 認領的,handle 一定解析得出指令名
async function runCommand(ctx, message) {
    const tokens = String(message.content ?? '').trim().slice(commandPrefix.length).trim().split(/ +/);
    const input = tokens.shift().toLowerCase();

    const command = findCommand(input);
    if (!command) {
        await ctx.reply(message, '❌ 系統錯誤');   // 原版行為:精確與模糊都沒中,回系統錯誤
        return;
    }
    const permissions = command.permissions ?? [];
    if (permissions.length > 0 && !permissions.every(p => message.hasPermission(p))) {
        await ctx.reply(message, '❌ 權限不足');
        return;
    }
    await ctx.reply(message, command.reply);
    // 成功日誌記的是使用者打的字:只在 debug 等級寫出(預設不印),不進一般的診斷日誌
    ctx.log('[執行成功] ' + input, 'debug');
}

// sudo 的子命令:exec(系統指令回報)與 purge(以活動事件表達的清除)
async function runSudo(ctx, message, args) {
    const [subcmd, ...rest] = args;
    if (subcmd === 'exec') {
        await ctx.reply(message, '✅ 已執行系統指令: ' + rest.join(' '));
        return;
    }
    if (subcmd === 'purge') {
        // 數量收斂在 1~100:非數字回 10、超過 100 收斂到 100
        const count = Math.min(parseInt(rest[0]) || 10, 100);
        // 內核不認識「刪除」:以 purge 活動事件表達。target 帶觸發指令的這則訊息 id,
        // 供活動落地到話題時定位;平台端點只讀 meta.count 與 origin,據此執行實際刪除
        await ctx.emitActivity(message.channel.id, {
            activity: 'purge',
            target: message.id,
            origin: { platform: message.platform, channelId: message.channel.id },
            meta: { count }
        });
        await ctx.reply(message, '🗑️ 已清除 ' + count + ' 條訊息');
        return;
    }
    await ctx.reply(message, '🛑 無效的子指令');
}

// 管理指令:剝掉管理前綴 → 子指令查找 → 權限 → 冷卻 → 執行 → 記錄(重現原版順序)。
// 權限不足不執行、不計冷卻、不留稽核;被冷卻擋下同樣不重複記錄
async function runAdmin(ctx, message) {
    const tokens = String(message.content ?? '').trim().slice(adminPrefix.length).trim().split(/ +/);
    const name = tokens.shift().toLowerCase();
    const args = tokens;

    // 目前只有 sudo 一個管理指令;其餘一律無效
    if (name !== 'sudo') {
        await ctx.reply(message, '🛑 無效的子指令');
        return;
    }
    if (!message.hasPermission('ADMINISTRATOR')) {
        await ctx.reply(message, '❌ 需要管理員權限');
        return;
    }
    const elapsed = checkCooldown(message.author.id);
    if (elapsed !== null && elapsed < COOLDOWN_MS) {
        await ctx.reply(message, `⏳ 指令冷卻中 (剩餘 ${Math.ceil((COOLDOWN_MS - elapsed) / 1000)} 秒)`);
        return;
    }
    await runSudo(ctx, message, args);
    // 稽核記作者 id(冷卻與稽核日誌同一個鍵),不記顯示名稱
    ctx.log(`[管理指令] ${message.author.id} 執行了 sudo`);
    recordUsage(message.author.id);
}

export default {
    id: 'commands',
    ancp: '1.0',
    version: '1.0.0',
    description: '第一方指令插件:! 與 ; 前綴的指令以閘門表達(ping、hello、你好、purge)',
    capabilities: ['gates', 'reply', 'activity'],
    async setup(ctx) {
        // 前綴在 setup 決定一次:peek 是純函數,不能在裡面讀環境變數
        commandPrefix = prefixFrom(ctx.config.UP70_COMMAND_PREFIX, '!');
        adminPrefix = prefixFrom(ctx.config.UP70_ADMIN_PREFIX, ';');

        // 純函數:只看內容字串,回傳認領標記('command' / 'admin'),不做任何副作用
        const peek = message => {
            const text = String(message.content ?? '').trim();
            if (text.startsWith(commandPrefix)) return 'command';
            if (text.startsWith(adminPrefix)) return 'admin';
            return false;
        };

        // 認領後的執行。任何拋錯在此收斂:記錄後回對應的錯誤回覆,錯誤不外溢到內核
        const handle = async (message, kind) => {
            try {
                if (kind === 'admin') await runAdmin(ctx, message);
                else await runCommand(ctx, message);
            } catch (error) {
                // 經插件的日誌出口(ctx.log):同一個等級設定與輸出串流,不直接寫主控台
                ctx.log(`[commands] ${kind === 'admin' ? '管理指令' : '指令'}執行錯誤: ${error?.message ?? error}`, 'error');
                await ctx.reply(message, kind === 'admin' ? '⚠️ 管理指令執行失敗' : '⚠️ 指令執行錯誤');
            }
        };

        ctx.registerGate({ id: 'gate', peek, handle });

        // 測試掛鉤:只在明確設置環境變數時暴露內部狀態,正式環境不留痕跡
        if (ctx.config.UP70_COMMANDS_TEST_HOOKS === '1') {
            globalThis.__up70CommandsPlugin = { auditLog, cooldowns: adminCooldowns };
        }
    }
};
