// registry.js — ANCP 4CC 的唯一登記表(roadmap 4.7(b)):名稱、所屬版次、可否略過、一句話的定位。
// 版次:1 = 2026-12-13 之前的原始格式;2 = 2026-12-16 的版面去 JSON(entry:TMDH 去內容 + TEXT +
// 各選填箱;幀:FIXD 固定版面 + OPTX + 每幀 CHKS)。
// 原則:名稱一旦用過就不回收再用;新的箱一律 skippable(讀取端不認得就略過)。
// 其他常數表(BOX_TYPE、FRAME)是工作用的子集,測試釘住它們與本表一致;
// 參考 worker(workers/echo.mjs、echo.py)手寫的編解碼以本表與 docs/ancp.md 為準,測試釘住跨語言逐位元組相同。

export const LAYOUT_VERSION = 2;            // 現行寫入版次(HELO 宣告、依對端決定寫哪一種)
export const LEGACY_LAYOUT_VERSION = 1;     // 版面去 JSON 之前的格式(仍然會讀)

export const BOX_REGISTRY = Object.freeze({
    // ── 檔案層(§1)──
    CBOX: { skippable: false, since: 1, what: '根容器:一個頻道的話題容器檔' },
    META: { skippable: false, since: 1, what: '頻道的中繼資料(JSON 中繼 + 頻道 id)' },
    TMSG: { skippable: true, since: 1, what: '一則 entry(容器)' },
    TOPC: { skippable: true, since: 1, what: '一個話題(容器;TINF + TMSG*)' },
    TINF: { skippable: true, since: 1, what: '話題的資訊(topicId、層級、父子、時間)' },
    CHKS: { skippable: true, since: 1, what: 'CRC-32 總和檢查(涵蓋它之前的全部位元組)' },
    // ── entry 的子箱(§3)──
    TMDH: { skippable: false, since: 1, what: 'entry 的表頭:時間戳、角色、作者;版次 1 內容也在這裡,版次 2 起 content 移到 TEXT' },
    TMDT: { skippable: true, since: 1, what: '版次 1 的擴充欄位(JSON;版次 2 起只讀不寫)' },
    TEXT: { skippable: false, since: 2, what: 'entry 的內容(最大、最可變:靠表頭就能跳過)' },
    MSID: { skippable: true, since: 2, what: 'entry 的 id(UTF-8 字串)' },
    RETO: { skippable: true, since: 2, what: '回覆對象的 id(UTF-8 字串)' },
    AEND: { skippable: true, since: 2, what: '作者端點標記(UTF-8 字串)' },
    ORGN: { skippable: true, since: 2, what: 'origin(JSON;核心原樣攜帶、不看內容)' },
    ACTV: { skippable: true, since: 2, what: '活動事件:動詞與對象(出現即 kind = activity)' },
    PMET: { skippable: true, since: 2, what: '插件自帶的 meta(JSON;核心原樣攜帶、不看內容)' },
    AUDI: { skippable: true, since: 2, what: '受眾:收件端點的完整 id 清單(出現時匯流排只派給名單上的端點;K-c)' },
    // ── 控制幀層(§8)──
    JSON: { skippable: true, since: 1, what: '版次 1 幀的中繼資料 leaf(JSON;版次 2 起只讀不寫)' },
    FIXD: { skippable: false, since: 2, what: '版次 2 幀的固定版面欄位(該幀必填的欄位,依形狀表順序)' },
    OPTX: { skippable: true, since: 2, what: '版次 2 幀的選填欄位(JSON;可有可無的欄位集合)' },
    HELO: { skippable: true, since: 1, what: '交握:宣告角色、版次、心跳' },
    REGP: { skippable: true, since: 1, what: '服務 → 核心:註冊遠端端點' },
    UNRG: { skippable: true, since: 1, what: '服務 → 核心:註銷遠端端點' },
    DLVR: { skippable: true, since: 1, what: '核心 → 服務:派發' },
    ACKN: { skippable: true, since: 1, what: '服務 → 核心:派發回執' },
    INGT: { skippable: true, since: 1, what: '服務 → 核心:遠端平台的入向訊息' },
    APND: { skippable: true, since: 1, what: '服務 → 核心:遠端端點寫回話題' },
    RPLY: { skippable: true, since: 1, what: '服務 → 核心:直接回覆平台' },
    GATE: { skippable: true, since: 1, what: '核心 → 閘門:歸檔前的詢問' },
    GDEC: { skippable: true, since: 1, what: '閘門 → 核心:裁決' },
    QURY: { skippable: true, since: 1, what: '話題查詢' },
    QRES: { skippable: true, since: 1, what: '話題查詢結果' },
    PING: { skippable: true, since: 1, what: '心跳:核心端定期送出' },
    PONG: { skippable: true, since: 1, what: '心跳回應:收到的端自動回' },
    SHUT: { skippable: true, since: 1, what: '優雅關閉' },
    IMPX: { skippable: true, since: 1, what: '增量回補的游標:服務端重連後自報,核心以 DLVR 分批回補(4.8)' }
});

// 檢查一個 4CC 是否在登記表上
export const isRegistered = name => Object.hasOwn(BOX_REGISTRY, name);
export const isSkippable = name => isRegistered(name) && BOX_REGISTRY[name].skippable === true;
export default { LAYOUT_VERSION, LEGACY_LAYOUT_VERSION, BOX_REGISTRY, isRegistered, isSkippable };
