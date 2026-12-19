# echo.py — up70 的 ANCP 參考 worker(Python 標準庫實作)
# 職責:證明「任何語言只靠 docs/ancp.md 也能接入」—— 本檔只用標準庫(sys / struct / json /
# os / time)自行實作 §1 的 box 表頭與 §2 / §3 的 TMSG(TMDH + TMDT)編解碼,以及 §8 的
# HELO / REGP / DLVR / ACKN / APND / PING / PONG / QURY / QRES / GATE / GDEC / SHUT。
# 行為與 Node 版(workers/echo.mjs)完全一致:兩支在 wire 上逐位元組相同
# (由 test/transport-workers.test.js 凍結)。
#
# 用法:python -I workers/echo.py [--token <t>]
#   token 進 HELO(§8.2);stdio 依 §8.6 視為受信任,token 可省略。
# 診斷一律走 stderr;stdout 上只有幀。離開碼:0 = 正常(SHUT / EOF)、1 = 協議錯誤、2 = 用法錯誤。

import json
import os
import struct
import sys
import zlib
import time

# ── §8.1 的上限 ────────────────────────────────────────────
MAX_FRAME_BYTES = 16 * 1024 * 1024   # 單幀上限 16 MiB(沿用串流解幀器的上限)
MAX_JSON_BYTES = 64 * 1024           # OPTX(版次 2)/ JSON leaf(版次 1)的上限

SERVICE_ID = 'echo'


class FrameError(Exception):
    """幀結構或欄位不合格(§8.3 的 BAD_FRAME):一個壞幀只使它自己被拒。"""


# ── §1 wire format:box = [4B size BE][4B type][con] ────────
def _read_exact(n):
    """從 stdin 的位元組流讀滿 n 位元組;來源結尾先到 → EOFError(對端關線)。"""
    buf = sys.stdin.buffer
    out = bytearray()
    while len(out) < n:
        piece = buf.read(n - len(out))
        if not piece:
            raise EOFError()
        out += piece
    return bytes(out)


def _is_fourcc(raw):
    """§1:type 為 4 個可列印 ASCII 字元(0x20–0x7E),剛好 4 bytes,大小寫敏感。"""
    return len(raw) == 4 and all(0x20 <= b <= 0x7e for b in raw)


def read_frame():
    """讀一個完整 box。防禦規則(§1):size 小於表頭、4CC 非法一律拒絕;
    連續串流只接受明確長度(size 不可為 0,size32 == 1 為 64-bit extended)。"""
    head = _read_exact(8)
    size32 = struct.unpack('>I', head[0:4])[0]
    if not _is_fourcc(head[4:8]):
        raise FrameError('幀 4CC 非法: hex=' + head[4:8].hex())
    ftype = head[4:8].decode('ascii')
    if size32 == 1:
        # 64-bit extended:下一個 8B 為真實 size
        size = struct.unpack('>Q', _read_exact(8))[0]
        header = 16
        if size > MAX_FRAME_BYTES or size < header:
            raise FrameError('非法 64-bit 幀長度: %d' % size)
        return ftype, _read_exact(size - header)
    if size32 < 8:
        raise FrameError('非法 32-bit 幀長度(小於 8B 表頭): %d' % size32)
    if size32 > MAX_FRAME_BYTES:
        raise FrameError('幀長度 %d 超過上限 %d' % (size32, MAX_FRAME_BYTES))
    return ftype, _read_exact(size32 - 8)


def child_boxes(con):
    """依 §1 逐個交出父容器內的子 box:(4CC, 內容)。
    防禦:表頭截斷、64-bit 表頭截斷、size < 表頭長度、子箱越過父容器邊界一律拒絕。"""
    ptr = 0
    while ptr < len(con):
        if len(con) - ptr < 8:
            raise FrameError('子箱表頭截斷')
        size32 = struct.unpack('>I', con[ptr:ptr + 4])[0]
        raw_type = con[ptr + 4:ptr + 8]
        if not _is_fourcc(raw_type):
            raise FrameError('子箱 4CC 非法: hex=' + raw_type.hex())
        header = 8
        size = size32
        if size32 == 1:
            if len(con) - ptr < 16:
                raise FrameError('64-bit 子箱表頭截斷')
            size = struct.unpack('>Q', con[ptr + 8:ptr + 16])[0]
            header = 16
        if size < header or ptr + size > len(con):
            raise FrameError('子箱長度 %d 越出父容器' % size)
        yield raw_type.decode('ascii'), con[ptr + header:ptr + size]
        ptr += size


# ── §2 / §3:TMSG(版次 2:TMDH 去內容 + TEXT + 選填箱;版次 1 仍讀)──
def decode_tmdh(body):
    """TMDH leaf:[8B timestamp BE][1B roleCode(0=user,1=assistant,2=system)]
    [2B speakerLen][speaker UTF-8][content UTF-8 餘下全部](§2)。"""
    if len(body) < 11:
        raise FrameError('TMDH 過短')
    timestamp = struct.unpack('>Q', body[0:8])[0]
    speaker_len = struct.unpack('>H', body[9:11])[0]
    speaker = body[11:11 + speaker_len].decode('utf-8')
    content = body[11 + speaker_len:].decode('utf-8')
    return {'timestamp': timestamp, 'roleCode': body[8], 'speaker': speaker, 'content': content}


def decode_tmdh_slim(body):
    """版次 2 的 TMDH leaf:[8B timestamp BE][1B roleCode][2B speakerLen][speaker](沒有內容)。"""
    if len(body) < 11:
        raise FrameError('TMDH 過短')
    timestamp = struct.unpack('>Q', body[0:8])[0]
    speaker_len = struct.unpack('>H', body[9:11])[0]
    speaker = body[11:11 + speaker_len].decode('utf-8')
    return {'timestamp': timestamp, 'roleCode': body[8], 'speaker': speaker}


def decode_actv(body):
    """ACTV 箱:[1B activityLen][activity][1B hasTarget][2B targetLen][target]。
    形狀不合格(動詞空白、過長)回 None —— 該則視為一般訊息(§3 的入向規則)。"""
    try:
        p = 0
        act_len = body[p]; p += 1
        activity = body[p:p + act_len].decode('utf-8'); p += act_len
        has_target = body[p] == 1; p += 1
        target = None
        if has_target:
            target_len = struct.unpack('>H', body[p:p + 2])[0]; p += 2
            target = body[p:p + target_len].decode('utf-8')
        if not activity.strip() or len(activity) > 64:
            return None
        if target is not None and len(target) > 256:
            return None
        return {'activity': activity, 'target': target}
    except Exception:
        return None


def decode_entry(con):
    """TMSG 容器 → entry(§3 的形狀)。三種格式都讀(§8.1 的前向相容):
    版次 2:TMDH(去內容)+ TEXT(+ MSID / RETO / AEND / ORGN / ACTV / PMET)
    版次 1:TMDH(內容在這裡)+ TMDT(JSON)
    平面:TMSG 本身就是 TMDH 佈局(第一個子箱不可能結構合法)。"""
    slim = None
    legacy = None
    text = None
    boxes = {}
    for box_type, body in child_boxes(con):
        if box_type == 'TMDH':
            slim = decode_tmdh_slim(body)
            legacy = decode_tmdh(body)
        elif box_type == 'TEXT':
            text = body.decode('utf-8')
        else:
            boxes[box_type] = body
    if text is not None and slim is not None:
        origin = None
        if 'ORGN' in boxes:
            origin = json.loads(boxes['ORGN'].decode('utf-8'))
        meta = None
        if 'PMET' in boxes:
            meta = json.loads(boxes['PMET'].decode('utf-8'))
        entry = {
            'id': boxes['MSID'].decode('utf-8') if 'MSID' in boxes else None,
            'authorId': slim['speaker'],
            'content': text,
            'timestamp': slim['timestamp'],
            'replyToId': boxes['RETO'].decode('utf-8') if 'RETO' in boxes else None,
            'origin': origin,
            'authorEndpoint': boxes['AEND'].decode('utf-8') if 'AEND' in boxes else None,
            'kind': None, 'activity': None, 'target': None, 'meta': meta,
        }
        if 'ACTV' in boxes:
            act = decode_actv(boxes['ACTV'])
            if act is not None:
                entry['kind'] = 'activity'
                entry['activity'] = act['activity']
                entry['target'] = act['target']
        return entry
    if legacy is not None:
        tmdt = {}
        if 'TMDT' in boxes:
            tmdt = json.loads(boxes['TMDT'].decode('utf-8'))
        return {
            'id': tmdt.get('id'),
            'authorId': legacy['speaker'],
            'content': legacy['content'],
            'timestamp': legacy['timestamp'],
            'replyToId': tmdt.get('replyToId'),
            'origin': tmdt.get('origin'),
            'authorEndpoint': tmdt.get('authorEndpoint'),
            'kind': tmdt.get('kind'),
            'activity': tmdt.get('activity'),
            'target': tmdt.get('target'),
            'meta': tmdt.get('meta'),
        }
    raise FrameError('TMSG 缺少可解讀的 TMDH')


def encode_tmdh(timestamp, role_code, speaker):
    """版次 2 的 TMDH leaf 內容:時間戳、角色、作者 —— 內容有自己的箱(TEXT)。"""
    speaker_bytes = speaker.encode('utf-8')
    return struct.pack('>QBH', timestamp, role_code, len(speaker_bytes)) + speaker_bytes


def encode_entry(entry):
    """entry → 單一 TMSG box(§3 的版次 2):TMDH + TEXT(+ MSID / RETO / ORGN / PMET)。
    ORGN 與 PMET 內部是 JSON(核心原樣攜帶);兩支 worker 的 APND 幀才能逐位元組相同。
    roleCode:活動事件為 2;其餘視 authorEndpoint 存在與否為 1 或 0(§2 的寫入規則)。"""
    if entry.get('kind') == 'activity':
        role_code = 2
    elif entry.get('authorEndpoint') is not None:
        role_code = 1
    else:
        role_code = 0
    children = box('TMDH', encode_tmdh(entry['timestamp'], role_code, entry['authorId']))
    children += box('TEXT', entry['content'].encode('utf-8'))
    if entry.get('id') is not None:
        children += box('MSID', str(entry['id']).encode('utf-8'))
    if entry.get('replyToId') is not None:
        children += box('RETO', str(entry['replyToId']).encode('utf-8'))
    if entry.get('authorEndpoint') is not None:
        children += box('AEND', str(entry['authorEndpoint']).encode('utf-8'))
    if entry.get('origin'):
        children += box('ORGN', json_bytes(entry['origin']))
    if entry.get('meta') is not None:
        children += box('PMET', json_bytes(entry['meta']))
    return box('TMSG', children)


def json_bytes(obj):
    """JSON leaf 的位元組:與 Node 的 JSON.stringify 同形 —— 緊湊(無空白)、
    非 ASCII 原樣輸出(UTF-8)。鍵序取 dict 的插入序,兩端以相同順序建 dict。"""
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def box(ftype, con):
    """§1 的單一 box:[4B size BE(含表頭)][4B type][con]。"""
    return struct.pack('>I', 8 + len(con)) + ftype.encode('ascii') + con


# ── 版次 2 的幀版面(§8):FIXD(必填欄位,依形狀表順序)+ OPTX(選填,JSON,有才出現)──
#    + 資料箱 + CHKS(CRC-32,涵蓋幀內 CHKS 之前的全部位元組)。版次 1(JSON leaf)仍然會讀。

def _u64(n):
    return struct.pack('>Q', n)

def _fstr(text):
    raw = text.encode('utf-8')
    return struct.pack('>H', len(raw)) + raw

def _fid_or_null(value):
    if value is None:
        return b'\x00'
    raw = str(value).encode('utf-8')
    return b'\x01' + struct.pack('>H', len(raw)) + raw

def _fbool(flag):
    return b'\x01' if flag is True else b'\x00'

# 每種幀必填欄位的順序與編碼(與核心端 src/core/transport/protocol.js 的 SHAPES 同一張表)。
# 編碼:u64 = 必填欄位是數字;str = 字串;bool = 布林;idOrNull = 字串或 null。
FIXD_FIELDS = {
    'HELO': [('role', _fstr), ('serviceId', _fstr), ('ancp', _fstr), ('instanceId', _fstr), ('heartbeatMs', _u64)],
    'REGP': [('endpointId', _fstr)],
    'UNRG': [('endpointId', _fstr)],
    'DLVR': [('correlationId', _fstr), ('endpointId', _fstr), ('channelId', _fstr), ('topicId', _fid_or_null)],
    'ACKN': [('correlationId', _fstr)],
    'INGT': [],
    'APND': [('endpointId', _fstr), ('channelId', _fstr), ('topicId', _fstr)],
    'RPLY': [('platform', _fstr), ('channelId', _fstr), ('replyToId', _fid_or_null)],
    'GATE': [('correlationId', _fstr), ('gateId', _fstr), ('deadlineMs', _u64), ('replay', _fbool)],
    'GDEC': [('correlationId', _fstr), ('claimed', _fbool)],
    'QURY': [('correlationId', _fstr), ('op', _fstr), ('channelId', _fstr)],
    'QRES': [('correlationId', _fstr)],
    'PING': [('seq', _u64), ('sentAt', _u64)],
    'PONG': [('seq', _u64), ('sentAt', _u64)],
    'SHUT': [],
}

def _encode_fixd(ftype, json_obj):
    parts = b''
    for key, enc in FIXD_FIELDS[ftype]:
        value = (json_obj or {}).get(key)
        if value is None:
            raise FrameError('必填欄位缺失: %s' % key)
        parts += enc(value)
    return box('FIXD', parts)

def _decode_fixd(ftype, body):
    out = {}
    p = 0
    for key, enc in FIXD_FIELDS[ftype]:
        if enc is _u64:
            if p + 8 > len(body):
                raise FrameError('FIXD 的 %s 讀不出(內容 %d 位元組)' % (key, len(body)))
            out[key] = struct.unpack('>Q', body[p:p + 8])[0]; p += 8
        elif enc is _fstr:
            if p + 2 > len(body):
                raise FrameError('FIXD 的 %s 讀不出(內容 %d 位元組)' % (key, len(body)))
            ln = struct.unpack('>H', body[p:p + 2])[0]; p += 2
            if p + ln > len(body):
                raise FrameError('FIXD 的 %s 宣告 %d 位元組超出內容' % (key, ln))
            out[key] = body[p:p + ln].decode('utf-8'); p += ln
        elif enc is _fbool:
            if p + 1 > len(body):
                raise FrameError('FIXD 的 %s 讀不出(內容 %d 位元組)' % (key, len(body)))
            out[key] = body[p] == 1; p += 1
        elif enc is _fid_or_null:
            if p + 1 > len(body):
                raise FrameError('FIXD 的 %s 讀不出(內容 %d 位元組)' % (key, len(body)))
            present = body[p] == 1; p += 1
            if not present:
                out[key] = None
                continue
            if p + 2 > len(body):
                raise FrameError('FIXD 的 %s 讀不出(內容 %d 位元組)' % (key, len(body)))
            ln = struct.unpack('>H', body[p:p + 2])[0]; p += 2
            if p + ln > len(body):
                raise FrameError('FIXD 的 %s 宣告 %d 位元組超出內容' % (key, ln))
            out[key] = body[p:p + ln].decode('utf-8'); p += ln
    return out


def encode_frame(ftype, json_obj, entries=()):
    """控制幀(版次 2)= [4CC] + FIXD + OPTX(選填,JSON)+ 資料箱 + CHKS(§8)。"""
    required = {key for key, _enc in FIXD_FIELDS[ftype]}
    payload = _encode_fixd(ftype, json_obj)
    optional = {key: value for key, value in (json_obj or {}).items() if key not in required}
    if optional:
        leaf = json_bytes(optional)
        if len(leaf) > MAX_JSON_BYTES:
            raise FrameError('OPTX %d 位元組超過上限 %d' % (len(leaf), MAX_JSON_BYTES))
        payload += box('OPTX', leaf)
    for entry in entries:
        payload += encode_entry(entry)
    crc = zlib.crc32(payload) & 0xFFFFFFFF
    payload += box('CHKS', b'\x01' + struct.pack('>I', crc))
    frame = box(ftype, payload)
    if len(frame) > MAX_FRAME_BYTES:
        raise FrameError('幀長度 %d 超過上限 %d' % (len(frame), MAX_FRAME_BYTES))
    return frame


def decode_frame(ftype, con):
    """控制幀 → (型別, JSON, entries)。版次 2(FIXD/OPTX/CHKS)與版次 1(JSON leaf)都讀;
    有 CHKS 就必須驗得起來(涵蓋 CHKS 之前的全部位元組);缺少中繼資料 → FrameError。"""
    fixd = None
    optx = None
    json_obj = None
    chks = None
    entries = []
    boxes = list(child_boxes(con))
    for box_type, body in boxes:
        if box_type == 'FIXD':
            fixd = _decode_fixd(ftype, body)
        elif box_type == 'OPTX':
            if len(body) > MAX_JSON_BYTES:
                raise FrameError('OPTX %d 位元組超過上限 %d' % (len(body), MAX_JSON_BYTES))
            optx = json.loads(body.decode('utf-8'))
            if not isinstance(optx, dict):
                raise FrameError('OPTX 必須是物件')
        elif box_type == 'JSON':
            if len(body) > MAX_JSON_BYTES:
                raise FrameError('JSON leaf %d 位元組超過上限 %d' % (len(body), MAX_JSON_BYTES))
            json_obj = json.loads(body.decode('utf-8'))
            if not isinstance(json_obj, dict):
                raise FrameError('JSON leaf 必須是物件')
        elif box_type == 'TMSG':
            entries.append(decode_entry(body))
        elif box_type == 'CHKS':
            if len(body) != 5 or body[0] != 1:
                raise FrameError('CHKS 的內容不是 [1B alg=1][4B CRC]')
            chks = struct.unpack('>I', body[1:5])[0]
        # 其餘 4CC:略過(前向相容)
    if fixd is not None:
        json_obj = dict(fixd)
        if optx is not None:
            json_obj.update(optx)
        layout = 2
    elif json_obj is not None:
        layout = 1
    else:
        raise FrameError('缺少中繼資料(FIXD 或 JSON leaf)')
    if chks is not None and boxes:
        last = boxes[-1]
        # 涵蓋範圍 = 幀內容扣掉最後一個(CHKS)箱;以箱的長度回推
        chks_box_len = 8 + 5
        covered_len = len(con) - chks_box_len
        actual = zlib.crc32(con[:covered_len]) & 0xFFFFFFFF
        if actual != chks:
            raise FrameError('總和檢查不符(幀內記 %08x,實際算出 %08x)' % (chks, actual))
    return ftype, json_obj, entries


# ── §8.1 的欄位慣例:必填欄位缺失或型別不符 → BAD_FRAME ─────
def need(json_obj, key, types):
    value = json_obj.get(key)
    if isinstance(value, bool) and bool not in _as_tuple(types):
        raise FrameError('必填欄位型別不符: %s' % key)
    if not isinstance(value, _as_tuple(types)):
        raise FrameError('必填欄位缺失或型別不符: %s' % key)
    return value


def _as_tuple(types):
    return types if isinstance(types, tuple) else (types,)


def ancp_major(version):
    """版本字串('1.x'、'1.0')→ 主版本;讀不出數字即 None(§8.2 的 HELO.ancp)。"""
    text = str(version if version is not None else '').strip()
    digits = ''
    for ch in text:
        if ch.isdigit():
            digits += ch
        elif ch == '.' and digits:
            break
        else:
            break
    return int(digits) if digits else None


# ── worker 的行為(與 echo.mjs 逐欄位一致)─────────────────
def is_human(entry):
    """人類訊息:authorEndpoint 沒有值、且不是活動事件(§3 / §5 的遞迴防護依據)。"""
    return entry.get('authorEndpoint') is None and entry.get('kind') != 'activity'


def echo_reply(entry, via):
    """寫回的 entry 完全確定(§3):origin 缺值省略;authorEndpoint 不帶 —— 核心端記錄
    transport:<serviceId>/<endpointId> 為其值(§8.5 的遞迴防護)。"""
    orig_id = entry.get('id')
    return {
        'id': 'echo:anonymous' if orig_id is None else 'echo:%s' % orig_id,
        'authorId': SERVICE_ID,
        'content': 'echo: %s' % entry['content'],
        'timestamp': entry['timestamp'] + 1,
        'replyToId': orig_id,
        'origin': entry.get('origin'),
        'meta': {'via': via},
    }


def now_ms():
    return time.time_ns() // 1_000_000


def write_frame(frame):
    sys.stdout.buffer.write(frame)
    sys.stdout.buffer.flush()


def diag(text):
    sys.stderr.write('[echo] %s\n' % text)
    sys.stderr.flush()


def refuse(reason, note):
    """斷線前先告知對端原因(§8.4:SHUT 後停止寫入並關閉)。"""
    try:
        write_frame(encode_frame('SHUT', {'reason': reason}))
    except Exception:
        pass
    diag(note)
    return 1


# ── 交握(§8.4-1):服務端等核心端的 HELO,再回自己的 ────────
def handshake(token):
    ftype, con = read_frame()
    if ftype != 'HELO':
        raise FrameError('交握前收到的第一個幀不是 HELO(收到 %s)' % ftype)
    _, helo, _ = decode_frame(ftype, con)
    if ancp_major(helo.get('ancp')) != 1:
        return None, refuse('INCOMPAT', 'ANCP 主版本不符:對端 %r' % (helo.get('ancp'),))
    need(helo, 'role', str)
    need(helo, 'serviceId', str)
    need(helo, 'instanceId', str)
    heartbeat_ms = helo.get('heartbeatMs')
    if not isinstance(heartbeat_ms, int) or isinstance(heartbeat_ms, bool) or heartbeat_ms < 0:
        raise FrameError('heartbeatMs 必須是非負整數')
    reply = {
        'role': 'service',
        'serviceId': SERVICE_ID,
        'ancp': '1.x',
        'instanceId': 'echo-%d' % os.getpid(),
        'heartbeatMs': 0,
        'layout': 2,            # 之後的幀依這個版次寫(§8.2)
    }
    if token is not None:
        reply['token'] = token
    write_frame(encode_frame('HELO', reply))
    # 註冊(§8.4-2):宣告端點與活動訂閱
    write_frame(encode_frame('REGP', {'endpointId': SERVICE_ID, 'kind': 'echo', 'activities': False}))
    return helo, 0


def on_frame(ftype, json_obj, entries, via):
    """一幀一答(§8.2)。回傳 0 = 繼續服務;1 = 對端要關了(SHUT)。"""
    if ftype == 'DLVR':
        correlation_id = need(json_obj, 'correlationId', str)
        channel_id = need(json_obj, 'channelId', str)
        topic_id = json_obj.get('topicId')
        if topic_id is not None and not isinstance(topic_id, str):
            raise FrameError('topicId 必須是字串或 null')
        if not entries:
            raise FrameError('TMSG 數量須為 1 以上')
        # 直接回覆(topicId 為 null)只回 ACKN,不寫回(§8.2)
        if topic_id is not None:
            for entry in entries:
                if not is_human(entry):
                    continue
                apnd = {'endpointId': SERVICE_ID, 'channelId': channel_id, 'topicId': topic_id}
                write_frame(encode_frame('APND', apnd, [echo_reply(entry, via)]))
        write_frame(encode_frame('ACKN', {'correlationId': correlation_id}))
        return 0
    if ftype == 'PING':
        # §8.4-3 的心跳回應:回一樣的 seq,sentAt 用當前時間
        seq = need(json_obj, 'seq', int)
        need(json_obj, 'sentAt', int)
        write_frame(encode_frame('PONG', {'seq': seq, 'sentAt': now_ms()}))
        return 0
    if ftype == 'QURY':
        correlation_id = need(json_obj, 'correlationId', str)
        write_frame(encode_frame('QRES', {
            'correlationId': correlation_id,
            'error': {'code': 'INTERNAL', 'message': 'echo worker 不提供查詢'},
        }))
        return 0
    if ftype == 'GATE':
        # 本輪僅定義格式(§8.2):未提供閘門服務 → fail-open 不認領(與 Node 版 session 相同)
        correlation_id = need(json_obj, 'correlationId', str)
        write_frame(encode_frame('GDEC', {'correlationId': correlation_id, 'claimed': False}))
        return 0
    if ftype == 'SHUT':
        return 1
    # 其餘型別(REGP / UNRG / INGT / APND / RPLY / GDEC / QRES / PONG / 重複的 HELO /
    # 未定義的幀型別):worker 不預期收到 —— 依 §8.1 略過,連線不受影響
    return 0


def main(argv):
    token = None
    i = 0
    while i < len(argv):
        if argv[i] == '--token' and i + 1 < len(argv):
            token = argv[i + 1]
            i += 2
        else:
            sys.stderr.write('[echo] 不認得的參數:%s\n' % argv[i])
            sys.stderr.write('用法:python -I workers/echo.py [--token <t>]\n')
            return 2
    # token:旗標優先,退回環境變數(§8.6:stdio 子進程受信任,token 可省略)
    if token is None:
        token = os.environ.get('UP70_WORKER_TOKEN')
    diag('stdio 模式啟動(pid %d)' % os.getpid())
    via = 'stdio'
    try:
        _, code = handshake(token)
        if code != 0:
            return code
        while True:
            try:
                ftype, con = read_frame()
            except EOFError:
                diag('輸入串流結束(CLOSED)')
                return 0
            frame = decode_frame(ftype, con)
            if on_frame(ftype, frame[1], frame[2], via) != 0:
                diag('對端送出 SHUT')
                return 0
    except FrameError as err:
        return refuse('BAD_FRAME', '壞幀,以 BAD_FRAME 關閉:%s' % err)
    except Exception as err:  # noqa: BLE001 — 參考實作的最後一道防線:診斷後以非零離開
        return refuse('INTERNAL', '內部錯誤:%s' % err)


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
