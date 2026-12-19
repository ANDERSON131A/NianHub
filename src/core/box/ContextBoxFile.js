//ContextBoxFile.js
// 上下文持久化:tempjson/{channelId}.cbox
// v1 檔案 = 單一根 CTX 容器 box,子 box:META + TMSG × N(平面)
// v2 檔案 = 話題容器:META(v2) + TOPC × N(話題容器,可嵌套)
//
//   [CBOX box](v1)
//   ├─ META box  con: [8B lastUpdated BE][2B channelIdLen][channelId UTF-8]
//   └─ TMSG box ×N con: [8B timestamp BE][1B roleCode(0=user,1=assistant,2=system)]
//                       [2B speakerLen][speaker UTF-8][content UTF-8 餘下全部]
//
//   [CBOX box](v2)
//   ├─ META box  con: [1B ver=2][8B lastUpdated BE][2B channelIdLen][channelId UTF-8]
//   └─ TOPC box ×N(話題容器,結構上允許 TOPC 內含 TOPC = 子話題嵌套)
//      ├─ TINF box con: [1B depth][8B createdAt][8B lastActiveAt][2B topicIdLen][topicId]
//      │                [2B parentIdLen][parentId][2B partsLen][participants 逗號串]
//      └─ TMSG box ×N(同上)
//
// 版本判別:舊 META 首 8B 是時間戳 big-endian,首位元組恆 0x00;v2 首位元組=0x02
// 讀取走 FdRandomReader → BoxReader(scanLevel → findPath)
// 寫入走 BoxWriter 全檔重寫
// 舊格式相容:{channelId}_cab.json 存在且 .cbox 不存在時回退讀取,舊檔不刪不覆寫
//
// 檔尾總和檢查(v2 落盤檔):根容器之後接一個 CHKS leaf,內容 [1B alg=1][4B CRC-32 BE],
// 涵蓋它之前的全部位元組(演算法見 checksum.js)。放在最上層,所以總和檢查 box 本身被改到也瞞不過:
// 型別變了就是「根容器之後多出位元組」,值變了就是「對不上」。
// 讀取:沒有 CHKS 的舊檔照常載入(integrity = 'unverified',不算損壞、不保留原檔,下一次落盤自動補上);
//       有 CHKS 而驗不起來就是損壞(記在 damage,integrity = 'mismatch'),原檔由儲存層保留
//
// 損壞處理:loadTopics 不拋錯、不靜默截斷 —— 讀得到的照常載入,讀不到的記在回傳值的 damage;
// 原檔先保留再寫新的,由儲存層負責(見 TopicStore.js 的 FileTopicStore)

import fs from 'fs';
import path from 'path';
import { FdRandomReader } from './RandomReader.js';
import BoxReader from './BoxReader.js';
import BoxWriter from './BoxWriter.js';
import atomicWrite from './atomicWrite.js';
import { crc32 } from './checksum.js';
import { ACTIVITY_KIND, activityShapeOk, audienceShapeOk, pickEntryExt, entryExtFromTmdt } from './entryFields.js';
import { resolveDataDir } from '../dataDir.js';
import { fallbackLogger } from '../Logger.js';

export const ROLE = { user: 0, assistant: 1, system: 2 };

// 4CC 型別常數(ISO-BMFF 規範:type 欄位固定 4 位元組,故一律 4 字元)
// 根容器 CBOX(context box)、META、TOPC(話題容器)、TINF(話題資訊)、TMSG(訊息)、CHKS(檔尾總和檢查)
export const BOX_TYPE = { ROOT: 'CBOX', META: 'META', MSG: 'TMSG', TOPC: 'TOPC', TINF: 'TINF', CHECKSUM: 'CHKS' };

// 總和檢查 box:演算法代號 1 = CRC-32,內容固定 [alg][CRC-32 BE];驗證時分段讀取,每段至多 1 MiB
const CHECKSUM_ALG_CRC32 = 1;
const CHECKSUM_BYTES = 5;
const CHECK_CHUNK = 1 << 20;
const hex8 = value => value.toString(16).toUpperCase().padStart(8, '0');

// 容器檔這一層的日誌:儲存層(FileTopicStore)注入的日誌器;單獨呼叫時用預設日誌器。
// 讀不到的內容一律記在回傳值的 damage(由分群器一行通報),這裡的日誌只補細節
const logOf = logger => logger ?? fallbackLogger('cbox');

export class ContextBoxFile {
    static filePath(channelId, dataDir) {
        return path.join(resolveDataDir(dataDir), `${channelId}.cbox`);
    }

    // 舊版 JSON 上下文檔路徑
    static legacyPath(channelId, dataDir) {
        return path.join(resolveDataDir(dataDir), `${channelId}_cab.json`);
    }

    // ---------- 寫入 ----------

    // msgs: [{ role, speaker, content, timestamp }]
    static async save(channelId, msgs, lastUpdated = Date.now(), opts = {}) {
        const metaCon = Buffer.alloc(8 + 2);
        metaCon.writeBigUInt64BE(BigInt(lastUpdated), 0);
        const channelIdBuf = Buffer.from(String(channelId), 'utf8');
        metaCon.writeUInt16BE(channelIdBuf.length, 8);

        const metaBox = BoxWriter.leaf(BOX_TYPE.META, Buffer.concat([metaCon, channelIdBuf]));

        const msgBoxes = msgs.map(msg => {
            const speakerBuf = Buffer.from(String(msg.speaker ?? ''), 'utf8');
            const contentBuf = Buffer.from(String(msg.content ?? ''), 'utf8');

            const con = Buffer.alloc(8 + 1 + 2);
            con.writeBigUInt64BE(BigInt(msg.timestamp ?? Date.now()), 0);
            con.writeUInt8(ROLE[msg.role] ?? ROLE.user, 8);
            con.writeUInt16BE(speakerBuf.length, 9);

            return BoxWriter.leaf(BOX_TYPE.MSG, Buffer.concat([con, speakerBuf, contentBuf]));
        });

        const root = BoxWriter.container(BOX_TYPE.ROOT, [metaBox, ...msgBoxes]);
        await atomicWrite(this.filePath(channelId, opts.dataDir), BoxWriter.encode(root));
    }

    // ---------- 讀取 ----------

    // 回傳:{ meta:{channelId,lastUpdated}|null, msgs:[{role,speaker,content,timestamp}], fromLegacy }
    static async load(channelId, opts = {}) {
        const logger = logOf(opts.logger);
        const cboxPath = this.filePath(channelId, opts.dataDir);

        // .cbox 不存在 → 嘗試舊 JSON 回退
        const cboxExists = await fs.promises.access(cboxPath).then(() => true).catch(() => false);
        if (!cboxExists) {
            return this.loadLegacy(channelId, opts);
        }

        const reader = await FdRandomReader.open(cboxPath);
        try {
            const boxReader = BoxReader.fromReader(reader, cboxPath);

            // 頂層掃描:應只有一個 CTX 根容器(比照原 scanLevel:損壞即停,取已解析部分)
            const topLevel = await boxReader.scanLevel();
            const ctx = topLevel.find(b => b.boxType === BOX_TYPE.ROOT);
            if (!ctx) {
                logger.error(`找不到 ${BOX_TYPE.ROOT} 根容器: ${cboxPath}`);
                return { meta: null, msgs: [], fromLegacy: false };
            }

            // 導航:enter 進子層,findPath 取 META 與全部 TMSG
            const metaBox = await boxReader.findPath(ctx, [BOX_TYPE.META], false);
            const tmsgBoxes = await boxReader.findPath(ctx, [BOX_TYPE.MSG], true);

            let meta = null;
            if (metaBox) {
                const con = await boxReader.read(metaBox.contentOffset, metaBox.boxSize - metaBox.headerSize);
                if (con.length >= 10) {
                    const channelIdLen = con.readUInt16BE(8);
                    meta = {
                        lastUpdated: Number(con.readBigUInt64BE(0)),
                        channelId: con.subarray(10, 10 + channelIdLen).toString('utf8'),
                    };
                }
            }

            const msgs = [];
            for (const box of tmsgBoxes) {
                const con = await boxReader.read(box.contentOffset, box.boxSize - box.headerSize);
                const msg = this.decodeTmsg(con, logger);
                if (msg) msgs.push(msg);
            }

            return { meta, msgs, fromLegacy: false };
        } finally {
            reader.close();
        }
    }

    // 解不出來(內容過短)回傳 null,並記一行 debug:失敗由呼叫端記帳 —— 檔案讀取記在 damage、
    // 傳輸幀整幀拒絕,所以這裡不逐 box 以 error 通報(一個壞掉的檔案可能有上千個 box)
    static decodeTmsg(con, logger = null) {
        // [8B timestamp][1B roleCode][2B speakerLen][speaker][content]
        if (con.length < 11) {
            logOf(logger).debug('TMSG 內容過短,略過');
            return null;
        }
        const timestamp = Number(con.readBigUInt64BE(0));
        const roleCode = con.readUInt8(8);
        const speakerLen = con.readUInt16BE(9);
        const speaker = con.subarray(11, 11 + speakerLen).toString('utf8');
        const content = con.subarray(11 + speakerLen).toString('utf8');
        const role = Object.entries(ROLE).find(([, code]) => code === roleCode)?.[0] ?? 'user';
        return { role, speaker, content, timestamp };
    }

    // ---------- ANCP entry 編解碼(wire format,§3)----------
    // 版次 2(2026-12-16 起,4.7(b)):TMSG 容器 = TMDH(時間戳、角色、作者;內容不再在這裡)
    //   + TEXT(內容,一定有)+ 有才出現的 MSID / RETO / AEND / ORGN / ACTV / PMET。
    //   需要單獨跳到或可有可無的部分才是箱;ORGN 與 PMET 內部維持 JSON(核心原樣攜帶、不看內容)。
    // 版次 1(仍然會讀):TMSG = TMDH(內容也在這裡)+ TMDT(其餘欄位的 JSON)。
    // 平面格式(升級之前):TMSG 本身就是 TMDH 佈局。
    // 未實作新箱的舊讀取端依「未知的 4CC 一律略過」原則,只丟失對應欄位,不會報錯。

    // entry → TMSG 容器的「描述物件」(給 BoxWriter 組裝容器用;非 bytes)
    static entryBox(entry) {
        const speakerBuf = Buffer.from(String(entry.authorId ?? ''), 'utf8');
        const contentBuf = Buffer.from(String(entry.content ?? ''), 'utf8');
        const head = Buffer.alloc(8 + 1 + 2);
        head.writeBigUInt64BE(BigInt(entry.timestamp ?? Date.now()), 0);
        // roleCode:活動事件為 system(2);其餘以「是否由端點產生」區分 assistant / user
        const roleCode = entry.kind === ACTIVITY_KIND ? ROLE.system
            : (entry.authorEndpoint ? ROLE.assistant : ROLE.user);
        head.writeUInt8(roleCode, 8);
        head.writeUInt16BE(speakerBuf.length, 9);
        const children = [BoxWriter.leaf('TMDH', Buffer.concat([head, speakerBuf]))];
        children.push(BoxWriter.leaf('TEXT', contentBuf));
        const opt = (type, value) => children.push(BoxWriter.leaf(type, value));
        if (entry.id != null) opt('MSID', Buffer.from(String(entry.id), 'utf8'));
        if (entry.replyToId != null) opt('RETO', Buffer.from(String(entry.replyToId), 'utf8'));
        if (entry.authorEndpoint != null) opt('AEND', Buffer.from(String(entry.authorEndpoint), 'utf8'));
        if (entry.origin) opt('ORGN', Buffer.from(JSON.stringify(entry.origin), 'utf8'));
        // 選填擴充欄位(白名單見 entryFields.js):活動是 ACTV 箱,meta 是 PMET 箱
        const ext = pickEntryExt(entry);
        if (ext.kind === ACTIVITY_KIND) {
            const actBuf = Buffer.from(String(ext.activity), 'utf8');
            const hasTarget = ext.target !== undefined && ext.target !== null;
            const targetBuf = hasTarget ? Buffer.from(String(ext.target), 'utf8') : null;
            const body = Buffer.alloc(1 + actBuf.length + 1 + (hasTarget ? 2 + targetBuf.length : 0));
            let p = 0;
            body.writeUInt8(actBuf.length, p); p += 1;
            actBuf.copy(body, p); p += actBuf.length;
            body.writeUInt8(hasTarget ? 1 : 0, p); p += 1;
            if (hasTarget) { body.writeUInt16BE(targetBuf.length, p); p += 2; targetBuf.copy(body, p); }
            opt('ACTV', body);
        }
        if (ext.meta && Object.keys(ext.meta).length > 0) opt('PMET', Buffer.from(JSON.stringify(ext.meta), 'utf8'));
        // 受眾(K-c):收件端點清單,[1B 個數][每個 2B 長 + UTF-8]
        if (ext.audience !== undefined && ext.audience !== null) {
            const names = ext.audience.map(a => Buffer.from(String(a), 'utf8'));
            const body = Buffer.alloc(1 + names.reduce((n, b) => n + 2 + b.length, 0));
            let p = 0;
            body.writeUInt8(names.length, p); p += 1;
            for (const b of names) { body.writeUInt16BE(b.length, p); p += 2; b.copy(body, p); p += b.length; }
            opt('AUDI', body);
        }
        return BoxWriter.container(BOX_TYPE.MSG, children);
    }

    // entry → 單一 TMSG box 的 ANCP bytes
    static encodeEntry(entry) {
        return BoxWriter.encode(this.entryBox(entry));
    }

    // 版次 2 的 TMDH:8B 時間戳 + 1B 角色 + 2B 作者長 + 作者(沒有內容)
    static decodeTmdhSlim(body, logger = null) {
        if (body.length < 11) return null;
        const timestamp = Number(body.readBigUInt64BE(0));
        const roleCode = body.readUInt8(8);
        const speakerLen = body.readUInt16BE(9);
        const speaker = body.subarray(11, 11 + speakerLen).toString('utf8');
        const role = Object.entries(ROLE).find(([, code]) => code === roleCode)?.[0] ?? 'user';
        return { role, speaker, timestamp };
    }

    // ACTV 箱的內容 → { activity, target }(target 一律字串;形狀不合格回 null —— 該則視為一般訊息)
    static decodeActv(body) {
        try {
            let p = 0;
            const actLen = body.readUInt8(p); p += 1;
            const activity = body.subarray(p, p + actLen).toString('utf8'); p += actLen;
            const hasTarget = body.readUInt8(p) === 1; p += 1;
            let target;
            if (hasTarget) {
                const targetLen = body.readUInt16BE(p); p += 2;
                target = body.subarray(p, p + targetLen).toString('utf8');
            }
            const candidate = { kind: ACTIVITY_KIND, activity, target };
            if (!activityShapeOk(candidate)) return null;
            return { activity, target };
        } catch { return null; }
    }

    static decodeEntry(con, logger = null) {
        // 三種格式,由子箱的形狀判別(不靠固定偏移嗅探):
        //   版次 2:TMDH + TEXT(+ 選填箱)
        //   版次 1:TMDH(內容也在這裡)+ TMDT
        //   平面:TMSG 本身就是 TMDH 佈局(第一個子 box 不可能結構合法)
        const firstSize = con.length >= 8 ? con.readUInt32BE(0) : 0;
        if (firstSize >= 8 && firstSize <= con.length) {
            let slim = null, legacy = null, text = null;
            const boxes = {};
            let ptr = 0;
            while (ptr + 8 <= con.length) {
                const size = con.readUInt32BE(ptr);
                const type = con.toString('ascii', ptr + 4, ptr + 8);
                if (size < 8 || ptr + size > con.length) break;       // 損壞即停
                const body = con.subarray(ptr + 8, ptr + size);
                if (type === 'TMDH') { slim = this.decodeTmdhSlim(body, logger); legacy = this.decodeTmsg(body, logger); }
                else if (type === 'TEXT') text = body.toString('utf8');
                else boxes[type] = body;
                ptr += size;
            }
            if (text !== null && slim) {
                // 版次 2:各箱各欄;TMDT 若同時出現(不該有)略過
                const parseJson = body => { try { const v = JSON.parse(body.toString('utf8')); return typeof v === 'object' && v !== null && !Array.isArray(v) ? v : undefined; } catch { return undefined; } };
                const meta = boxes.PMET !== undefined ? parseJson(boxes.PMET) : undefined;
                let activity, target;
                if (boxes.ACTV) {
                    const act = this.decodeActv(boxes.ACTV);
                    if (act) { activity = act.activity; target = act.target; }
                }
                const origin = boxes.ORGN !== undefined ? parseJson(boxes.ORGN) : undefined;
                // 受眾(AUDI):形狀不合格視為沒有受眾
                let audience;
                if (boxes.AUDI) {
                    try {
                        const names = [];
                        let ap = 0;
                        const count = boxes.AUDI.readUInt8(ap); ap += 1;
                        for (let i = 0; i < count; i++) {
                            const len = boxes.AUDI.readUInt16BE(ap); ap += 2;
                            names.push(boxes.AUDI.subarray(ap, ap + len).toString('utf8')); ap += len;
                        }
                        if (audienceShapeOk({ audience: names })) audience = names;
                    } catch { /* 形狀不合格:沒有受眾 */ }
                }
                return {
                    id: boxes.MSID !== undefined ? boxes.MSID.toString('utf8') : null,
                    authorId: slim.speaker,
                    content: text,
                    timestamp: slim.timestamp,
                    replyToId: boxes.RETO !== undefined ? boxes.RETO.toString('utf8') : null,
                    origin: origin ?? null,
                    authorEndpoint: boxes.AEND !== undefined ? boxes.AEND.toString('utf8') : undefined,
                    ...(audience !== undefined ? { audience } : {}),
                    ...(activity !== undefined ? { kind: ACTIVITY_KIND, activity, ...(target !== undefined ? { target } : {}) } : {}),
                    ...(meta !== undefined ? { meta } : {})
                };
            }
            if (legacy) {
                // 版次 1:TMDT 的內容必須是 JSON 物件;解析出 null 或其他型別當作沒有擴充欄位
                let meta = {};
                const tmdt = boxes.TMDT;
                if (tmdt) { try { meta = JSON.parse(tmdt.toString('utf8')); } catch { /* 略過 */ } }
                if (!meta || typeof meta !== 'object') meta = {};
                return {
                    id: meta.id ?? null,
                    authorId: legacy.speaker,
                    content: legacy.content,
                    timestamp: legacy.timestamp,
                    replyToId: meta.replyToId ?? null,
                    origin: meta.origin ?? null,
                    authorEndpoint: meta.authorEndpoint,
                    ...entryExtFromTmdt(meta)
                };
            }
            return null;
        }
        // 舊平面格式:直接以 TMDH 佈局解讀
        const flat = this.decodeTmsg(con, logger);
        if (!flat) return null;
        return {
            id: null, authorId: flat.speaker, content: flat.content, timestamp: flat.timestamp,
            replyToId: null, origin: null, authorEndpoint: undefined
        };
    }

    // ---------- v2:話題容器(TOPC/TINF)----------

    // 編碼 TINF con:[1B depth][8B createdAt][8B lastActiveAt][2B topicIdLen][topicId]
    //               [2B parentIdLen][parentId][2B partsLen][participants 逗號串]
    static encodeTinf(topic) {
        const idBuf = Buffer.from(String(topic.topicId ?? ''), 'utf8');
        const parentBuf = Buffer.from(String(topic.parentId ?? ''), 'utf8');
        const partsBuf = Buffer.from((topic.participants ?? []).join(','), 'utf8');
        const con = Buffer.alloc(1 + 8 + 8 + 2 + 2 + 2);
        con.writeUInt8(Math.min(topic.depth ?? 0, 255), 0);
        con.writeBigUInt64BE(BigInt(topic.createdAt ?? Date.now()), 1);
        con.writeBigUInt64BE(BigInt(topic.lastActiveAt ?? Date.now()), 9);
        con.writeUInt16BE(idBuf.length, 17);
        con.writeUInt16BE(parentBuf.length, 19);
        con.writeUInt16BE(partsBuf.length, 21);
        return Buffer.concat([con, idBuf, parentBuf, partsBuf]);
    }

    static decodeTinf(con, logger = null) {
        // [1B depth][8B createdAt][8B lastActiveAt][2B topicIdLen][2B parentIdLen][2B partsLen]
        // [topicId][parentId][participants] —— 三個長度在固定表頭,字串集中其後
        if (con.length < 23) {
            logOf(logger).debug('TINF 內容過短,略過');
            return null;
        }
        const depth = con.readUInt8(0);
        const createdAt = Number(con.readBigUInt64BE(1));
        const lastActiveAt = Number(con.readBigUInt64BE(9));
        const topicIdLen = con.readUInt16BE(17);
        const parentIdLen = con.readUInt16BE(19);
        const partsLen = con.readUInt16BE(21);
        // 三個字串都必須放得進內容:放不進就是讀壞了,不截短硬讀
        if (23 + topicIdLen + parentIdLen + partsLen > con.length) {
            logOf(logger).debug('TINF 宣告的長度超出內容,略過');
            return null;
        }
        const topicId = con.subarray(23, 23 + topicIdLen).toString('utf8');
        const parentId = con.subarray(23 + topicIdLen, 23 + topicIdLen + parentIdLen).toString('utf8');
        const participants = con.subarray(23 + topicIdLen + parentIdLen, 23 + topicIdLen + parentIdLen + partsLen)
            .toString('utf8').split(',').filter(Boolean);
        return { topicId, depth, parentId, createdAt, lastActiveAt, participants };
    }

    // v2 寫入:topics = [{ topicId, depth, parentId, createdAt, lastActiveAt, participants, msgs:[{role,speaker,content,timestamp}] }]
    static async saveTopics(channelId, topics, lastUpdated = Date.now(), opts = {}) {
        await atomicWrite(this.filePath(channelId, opts.dataDir), this.encodeTopics(channelId, topics, lastUpdated));
    }

    // v2 檔案的完整位元組:根容器 + 檔尾總和檢查(寫入與測試共用同一個來源)
    static encodeTopics(channelId, topics, lastUpdated = Date.now()) {
        const body = this._encodeRoot(channelId, topics, lastUpdated);
        return Buffer.concat([body, BoxWriter.encode(this._checksumBox(body))]);
    }

    // 檔尾總和檢查 box:內容 [alg=1][CRC-32 BE],CRC 涵蓋 body 的全部位元組
    static _checksumBox(body) {
        const con = Buffer.alloc(CHECKSUM_BYTES);
        con.writeUInt8(CHECKSUM_ALG_CRC32, 0);
        con.writeUInt32BE(crc32(body), 1);
        return BoxWriter.leaf(BOX_TYPE.CHECKSUM, con);
    }

    // 根容器(不含總和檢查)
    static _encodeRoot(channelId, topics, lastUpdated) {
        const metaCon = Buffer.alloc(1 + 8 + 2);
        metaCon.writeUInt8(2, 0);                                    // 版本標記
        metaCon.writeBigUInt64BE(BigInt(lastUpdated), 1);
        const chBuf = Buffer.from(String(channelId), 'utf8');
        metaCon.writeUInt16BE(chBuf.length, 9);

        const metaBox = BoxWriter.leaf(BOX_TYPE.META, Buffer.concat([metaCon, chBuf]));

        const topicBoxes = (topics ?? []).map(topic => {
            const tinfBox = BoxWriter.leaf(BOX_TYPE.TINF, this.encodeTinf(topic));
            // msgs 為 ANCP entry 形狀;相容舊呼叫端傳入的 {role, speaker} 形狀
            const msgBoxes = (topic.msgs ?? []).map(msg => this.entryBox({
                id: msg.id,
                authorId: msg.authorId ?? msg.speaker,
                content: msg.content,
                timestamp: msg.timestamp,
                replyToId: msg.replyToId,
                origin: msg.origin,
                authorEndpoint: msg.authorEndpoint,
                ...pickEntryExt(msg)
            }));
            return BoxWriter.container(BOX_TYPE.TOPC, [tinfBox, ...msgBoxes]);
        });

        const root = BoxWriter.container(BOX_TYPE.ROOT, [metaBox, ...topicBoxes]);
        return BoxWriter.encode(root);
    }

    // v2 讀取:回傳 { meta, topics, fromV1, integrity, damage }
    // integrity:檔尾總和檢查的結果 —— 'ok' 對得上、'unverified' 沒有總和檢查(舊檔)、'mismatch' 有卻驗不過
    // v1 檔案自動遷移:平面 TMSG → 單一 'general' 話題;舊 JSON 回退同樣包成 general 話題
    // damage:檔案有損壞時才會有(完好時是 null)——
    //   { issues: [說明], topicsLoaded, topicsSkipped, entriesDropped }
    // 讀取的原則:讀得到的照常載入,讀不到的逐項記下 —— 不拋錯、不靜默截斷。說明只有型別、位址與計數。
    // 原檔的保留由儲存層負責:FileTopicStore 在下一次寫入前,先把載入時有損壞的原檔改名(TopicStore.js)
    static async loadTopics(channelId, opts = {}) {
        const cboxPath = this.filePath(channelId, opts.dataDir);
        const cboxExists = await this._readable(cboxPath);
        if (!cboxExists) {
            const legacy = await this.loadLegacy(channelId, opts);
            if (legacy.meta) {
                return {
                    meta: legacy.meta,
                    topics: [{
                        topicId: 'general', depth: 0, parentId: '',
                        createdAt: legacy.meta.lastUpdated, lastActiveAt: legacy.meta.lastUpdated,
                        participants: [...new Set(legacy.msgs.map(m => m.speaker).filter(Boolean))],
                        msgs: legacy.msgs
                    }],
                    fromV1: true, fromLegacy: true, integrity: 'unverified', damage: null
                };
            }
            return { meta: null, topics: [], integrity: 'unverified', damage: null };
        }

        const reader = await FdRandomReader.open(cboxPath);
        try {
            return await this.readTopics(BoxReader.fromReader(reader, cboxPath), opts.logger);
        } finally {
            reader.close();
        }
    }

    // 讀取的主體:來源可以是檔案,也可以是記憶體(模糊測試直接餵位元組)。不拋錯,讀不到的記在 damage
    static async readTopics(boxReader, logger = null) {
        const log = logOf(logger);
        const reader = boxReader.reader;
        const damage = { issues: [], topicsLoaded: 0, topicsSkipped: 0, entriesDropped: 0 };

        // 頂層:一個 CBOX 根容器,後面接著檔尾總和檢查
        const top = {};
        const topLevel = await boxReader.scanLevel(0, undefined, top);
        if (top.stop) damage.issues.push(`頂層掃描在第 ${top.stop.offset} 個位元組提前停止(${top.stop.detail})`);
        const root = topLevel.find(b => b.boxType === BOX_TYPE.ROOT);
        if (!root) {
            damage.issues.push(reader.size === 0 ? '檔案是空的' : '找不到 CBOX 根容器');
            return { meta: null, topics: [], integrity: 'unverified', damage };
        }

        // 檔尾總和檢查。沒有 → 舊檔,未驗證;有 → 必須驗得起來,而且它的前後都不能多出位元組
        let integrity = 'unverified';
        let tailFrom = root.nextHeader;
        const checks = topLevel.filter(b => b.boxType === BOX_TYPE.CHECKSUM);
        if (checks.length > 1) damage.issues.push(`有 ${checks.length} 個總和檢查 box`);
        const check = checks[0];
        if (check && check.offset < root.nextHeader) {
            damage.issues.push('總和檢查 box 不在根容器之後');
        } else if (check) {
            tailFrom = check.nextHeader;
            if (check.offset > root.nextHeader) damage.issues.push(`根容器與總和檢查之間多了 ${check.offset - root.nextHeader} 個位元組`);
            if (check.nextHeader < reader.size) damage.issues.push(`總和檢查之後還有 ${reader.size - check.nextHeader} 個位元組`);
            const verdict = await this._verifyChecksum(boxReader, check);
            if (verdict === true) {
                integrity = 'ok';
            } else {
                integrity = 'mismatch';
                damage.issues.push(verdict);
            }
        }
        if (tailFrom < reader.size) damage.issues.push(`根容器之後還有 ${reader.size - tailFrom} 個位元組`);

        const kidReport = {};
        const children = await boxReader.enter(root, kidReport);
        if (kidReport.stop) damage.issues.push(`根容器的內容在第 ${kidReport.stop.offset} 個位元組提前停止(${kidReport.stop.detail})`);
        const metaBox = children.find(b => b.boxType === BOX_TYPE.META);

        let meta = null; let version = 1;
        if (!metaBox) {
            damage.issues.push('沒有 META');
        } else {
            const con = await boxReader.read(metaBox.contentOffset, metaBox.boxSize - metaBox.headerSize);
            if (con.length >= 1 && con[0] === 2) {
                version = 2;
                // v2:[1B 版本][8B lastUpdated][2B 頻道名長度][頻道名] —— 至少 11 個位元組
                if (con.length >= 11) {
                    const chLen = con.readUInt16BE(9);
                    meta = { lastUpdated: Number(con.readBigUInt64BE(1)), channelId: con.subarray(11, 11 + chLen).toString('utf8') };
                    if (11 + chLen > con.length) damage.issues.push(`META 宣告的頻道名長度超出內容(${chLen} > ${con.length - 11})`);
                } else {
                    damage.issues.push(`META 過短(${con.length} 個位元組,v2 至少 11)`);
                }
            } else if (con.length >= 10) {
                // v1:[8B lastUpdated][2B 頻道名長度][頻道名] —— 至少 10 個位元組
                const chLen = con.readUInt16BE(8);
                meta = { lastUpdated: Number(con.readBigUInt64BE(0)), channelId: con.subarray(10, 10 + chLen).toString('utf8') };
                if (10 + chLen > con.length) damage.issues.push(`META 宣告的頻道名長度超出內容(${chLen} > ${con.length - 10})`);
            } else {
                damage.issues.push(`META 過短(${con.length} 個位元組,v1 至少 10)`);
            }
        }

        const topicBoxes = children.filter(b => b.boxType === BOX_TYPE.TOPC);
        if (version !== 2) {
            if (topicBoxes.length > 0) damage.issues.push(`META 不是 v2,檔案裡卻有 ${topicBoxes.length} 個話題容器`);
            // v1 平面 TMSG → 遷移為單一 general 話題(decodeEntry 相容平面舊佈局)
            const msgs = [];
            let dropped = 0;
            for (const box of children.filter(b => b.boxType === BOX_TYPE.MSG)) {
                const con = await boxReader.read(box.contentOffset, box.boxSize - box.headerSize);
                const m = this.decodeEntry(con, log);
                if (m) msgs.push(m);
                else dropped++;
            }
            if (dropped > 0) {
                damage.entriesDropped = dropped;
                damage.issues.push(`有 ${dropped} 則訊息解不開,已放下`);
            }
            damage.topicsLoaded = 1;
            return {
                meta, fromV1: true, integrity,
                topics: [{
                    topicId: 'general', depth: 0, parentId: '',
                    createdAt: meta?.lastUpdated ?? 0, lastActiveAt: meta?.lastUpdated ?? 0,
                    participants: [...new Set(msgs.map(m => m.authorId).filter(Boolean))],
                    msgs
                }],
                damage: damage.issues.length > 0 ? damage : null
            };
        }

        const topics = [];
        for (let i = 0; i < topicBoxes.length; i++) {
            const tb = topicBoxes[i];
            const tReport = {};
            const tChildren = await boxReader.enter(tb, tReport);
            if (tReport.stop) damage.issues.push(`第 ${i + 1} 個話題容器的內容在第 ${tReport.stop.offset} 個位元組提前停止(${tReport.stop.detail})`);
            const tinfBox = tChildren.find(b => b.boxType === BOX_TYPE.TINF);
            if (!tinfBox) {
                damage.topicsSkipped++;
                damage.issues.push(`第 ${i + 1} 個話題容器沒有 TINF,已略過`);
                continue;
            }
            const tcon = await boxReader.read(tinfBox.contentOffset, tinfBox.boxSize - tinfBox.headerSize);
            const info = this.decodeTinf(tcon, log);
            if (!info) {
                damage.topicsSkipped++;
                damage.issues.push(`第 ${i + 1} 個話題容器的 TINF 讀不出來,已略過`);
                continue;
            }
            const msgs = [];
            let dropped = 0;
            for (const mb of tChildren.filter(b => b.boxType === BOX_TYPE.MSG)) {
                const con = await boxReader.read(mb.contentOffset, mb.boxSize - mb.headerSize);
                const m = this.decodeEntry(con, log);
                if (m) msgs.push(m);
                else dropped++;
            }
            if (dropped > 0) {
                damage.entriesDropped += dropped;
                damage.issues.push(`第 ${i + 1} 個話題容器有 ${dropped} 則訊息解不開,已放下`);
            }
            topics.push({ ...info, msgs });
        }
        damage.topicsLoaded = topics.length;
        return { meta, topics, fromV1: false, integrity, damage: damage.issues.length > 0 ? damage : null };
    }

    // 只讀指定話題的 entry(4.5 後半的延遲載入):歸檔話題的內容留在磁碟上,記憶體只留索引,
    // 需要時(喚醒、查詢、匯出、搬移、落盤)以這個方法讀回。找不到的話題不在回傳的 Map 裡。
    static async readTopicEntries(channelId, topicIds, opts = {}) {
        const cboxPath = this.filePath(channelId, opts.dataDir);
        const wanted = new Set([...topicIds].map(String));
        const out = new Map();
        const reader = await FdRandomReader.open(cboxPath);
        try {
            const boxReader = BoxReader.fromReader(reader, cboxPath);
            const log = logOf(opts.logger);
            const topLevel = await boxReader.scanLevel();
            const root = topLevel.find(b => b.boxType === BOX_TYPE.ROOT);
            if (!root) return out;
            const children = await boxReader.enter(root, {});
            for (const tb of children.filter(b => b.boxType === BOX_TYPE.TOPC)) {
                const tChildren = await boxReader.enter(tb, {});
                const tinfBox = tChildren.find(b => b.boxType === BOX_TYPE.TINF);
                if (!tinfBox) continue;
                const tcon = await boxReader.read(tinfBox.contentOffset, tinfBox.boxSize - tinfBox.headerSize);
                const info = this.decodeTinf(tcon, log);
                if (!info || !wanted.has(String(info.topicId))) continue;
                const msgs = [];
                for (const mb of tChildren.filter(b => b.boxType === BOX_TYPE.MSG)) {
                    const con = await boxReader.read(mb.contentOffset, mb.boxSize - mb.headerSize);
                    const m = this.decodeEntry(con, log);
                    if (m) msgs.push(m);
                }
                out.set(String(info.topicId), msgs);
            }
        } finally {
            reader.close();
        }
        return out;
    }

    // 驗檔尾的總和檢查:對得上回傳 true,否則回傳說明(只有型別與數值,不含內容)
    static async _verifyChecksum(boxReader, box) {
        // 內容固定 [alg][CRC-32 BE]:長度由表頭說了算 —— 多出或不足的總和檢查箱不是自家寫的,
        // 後面藏了什麼都算損壞(內容本體只需要讀 5 個位元組)
        const contentLen = box.boxSize - box.headerSize;
        if (contentLen !== CHECKSUM_BYTES) return `總和檢查的內容是 ${contentLen} 個位元組(應為 ${CHECKSUM_BYTES})`;
        const con = await boxReader.read(box.contentOffset, CHECKSUM_BYTES);
        if (con.length < CHECKSUM_BYTES) return `總和檢查的內容過短(${con.length} 個位元組)`;
        if (con[0] !== CHECKSUM_ALG_CRC32) return `總和檢查的演算法代號不認得(${con[0]})`;
        // 涵蓋範圍:這個 box 之前的全部位元組。分段讀、段與段之間把 CRC 接著算;
        // 一次 read 不保證讀滿(大檔尤其),所以以實際讀到的長度往前走
        let crc = 0;
        for (let at = 0; at < box.offset;) {
            const chunk = await boxReader.read(at, Math.min(CHECK_CHUNK, box.offset - at));
            if (chunk.length === 0) return `總和檢查涵蓋的範圍讀不到(第 ${at} 個位元組起)`;
            crc = crc32(chunk, crc);
            at += chunk.length;
        }
        const recorded = con.readUInt32BE(1);
        return recorded === crc ? true : `總和檢查不符(檔尾記 ${hex8(recorded)},實際算出 ${hex8(crc)})`;
    }

    // 檔案在不在:只有「不存在」回傳 false;讀不到(權限、被鎖住、I/O 錯誤)照實拋出 ——
    // 讀不到的檔案不能當成不存在,否則之後的寫入會把它覆蓋掉
    static async _readable(filePath) {
        return fs.promises.access(filePath).then(() => true, error => {
            if (error.code === 'ENOENT') return false;
            throw error;
        });
    }

    // ---------- 舊格式相容 ----------

    static async loadLegacy(channelId, opts = {}) {
        const legacyPath = this.legacyPath(channelId, opts.dataDir);
        const exists = await fs.promises.access(legacyPath).then(() => true).catch(() => false);
        if (!exists) {
            return { meta: null, msgs: [], fromLegacy: false };
        }

        try {
            const data = JSON.parse(await fs.promises.readFile(legacyPath, 'utf8'));
            // 舊格式:{ messages:[{role, content:"speaker:text"(user)/"text"(assistant), timestamp}], lastUpdated }
            const msgs = (data.messages ?? []).map(m => {
                let speaker = '';
                let content = String(m.content ?? '');
                if (m.role === 'user') {
                    const idx = content.indexOf(':');
                    if (idx > 0) {
                        speaker = content.slice(0, idx);
                        content = content.slice(idx + 1);
                    }
                }
                return { role: m.role === 'assistant' ? 'assistant' : (m.role === 'system' ? 'system' : 'user'), speaker, content, timestamp: m.timestamp };
            });
            return { meta: { channelId, lastUpdated: data.lastUpdated ?? 0 }, msgs, fromLegacy: true };
        } catch (error) {
            logOf(opts.logger).error('舊格式解析失敗', error);
            return { meta: null, msgs: [], fromLegacy: false };
        }
    }

    // ---------- 除錯:印 box 表(原 toLog 表格概念) ----------
    // 這是隨需呼叫的傾印,不是日誌:呼叫端就是要看這張表(型別、位址、大小,沒有內容),
    // 所以直接寫 stdout、不帶時間戳;過程中的診斷才走日誌器
    static async dumpBoxes(channelId, opts = {}) {
        const cboxPath = this.filePath(channelId, opts.dataDir);
        const reader = await FdRandomReader.open(cboxPath);
        try {
            const boxReader = BoxReader.fromReader(reader, cboxPath);
            const topLevel = await boxReader.scanLevel();
            console.log(`=== ${cboxPath} (size=${reader.size}) ===`);
            for (const box of topLevel) {
                console.log(box.toLog());
                if (box.boxType === BOX_TYPE.ROOT) {
                    const children = await boxReader.enter(box);
                    for (const child of children) {
                        console.log('  ' + child.toLog());
                        if (child.boxType === BOX_TYPE.TOPC) {
                            const msgs = await boxReader.enter(child);
                            for (const m of msgs) console.log('    ' + m.toLog());
                        }
                    }
                }
            }
        } finally {
            reader.close();
        }
    }
}

export default ContextBoxFile;
