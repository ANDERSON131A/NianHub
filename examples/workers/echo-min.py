#!/usr/bin/env python3
# echo-min.py — 最小的 stdio worker(交握 + 註冊 + echo);純標準庫。
# 完整的參考實作在 workers/echo.py。wire 的規格:docs/ancp.md §1–§3 與 §8。
import json, os, struct, sys, time

SERVICE_ID = 'echo-min'
MAX_JSON = 64 * 1024
MAX_FRAME = 16 * 1024 * 1024

def read_frame():
    head = sys.stdin.buffer.read(8)
    if len(head) < 8: raise EOFError
    size = struct.unpack('>I', head[:4])[0]
    ftype = head[4:8].decode('ascii')
    if size > MAX_FRAME or size < 8: raise FrameError('幀長度不合格')
    return ftype, head + sys.stdin.buffer.read(size - 8)

def box(t, con): return struct.pack('>I', 8 + len(con)) + t.encode('ascii') + con
def jbytes(o): return json.dumps(o, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
def u64(n): return struct.pack('>Q', n)
def fstr(t):
    r = t.encode('utf-8'); return struct.pack('>H', len(r)) + r
def fnull(): return b'\x00'

def encode_entry(entry):
    speaker = entry['authorId'].encode('utf-8')
    content = entry['content'].encode('utf-8')
    tmdh = box('TMDH', struct.pack('>QBH', entry['timestamp'], 0, len(speaker)) + speaker)
    text = box('TEXT', content)
    msid = box('MSID', entry['id'].encode('utf-8')) if entry.get('id') is not None else b''
    reto = box('RETO', str(entry['replyToId']).encode('utf-8')) if entry.get('replyToId') is not None else b''
    orgn = box('ORGN', json_bytes(entry['origin'])) if entry.get('origin') else b''
    return box('TMSG', tmdh + text + msid + reto + orgn)

def decode_entry(con):
    head, text, mid, reto, orgn = None, None, None, None, None
    p = 0
    while p + 8 <= len(con):
        size = struct.unpack('>I', con[p:p+4])[0]
        t = con[p+4:p+8].decode('ascii')
        body = con[p+8:p+size]
        if t == 'TMDH':
            ts, role, slen = struct.unpack('>QBH', body[:11])
            head = {'timestamp': ts, 'speaker': body[11:11+slen].decode('utf-8')}
        elif t == 'TEXT': text = body.decode('utf-8')
        elif t == 'MSID': mid = body.decode('utf-8')
        elif t == 'RETO': reto = body.decode('utf-8')
        elif t == 'ORGN': orgn = json.loads(body.decode('utf-8'))
        p += size
    return {'id': mid, 'authorId': head['speaker'] if head else '?', 'content': text or '', 'timestamp': head['timestamp'] if head else 0, 'replyToId': reto, 'origin': orgn}

def decode_frame(ftype, con):
    fixd, entries, p = {}, [], 0
    while p + 8 <= len(con):
        size = struct.unpack('>I', con[p:p+4])[0]
        t = con[p+4:p+8].decode('ascii')
        body = con[p+8:p+size]
        if t == 'FIXD':
            q = 0
            if ftype == 'DLVR':
                for key in ['correlationId', 'endpointId', 'channelId']:
                    ln = struct.unpack('>H', body[q:q+2])[0]; q += 2
                    fixd[key] = body[q:q+ln].decode('utf-8'); q += ln
                fixd['topicId'] = body[q:q+1] == b'\x01' and (lambda b: b.decode('utf-8'))(body[q+1:q+1+struct.unpack('>H', body[q+1:q+3])[0]]) or None
        elif t == 'TMSG':
            entries.append(decode_entry(body))
        p += size
    return ftype, fixd, entries

class FrameError(Exception): pass

# ── 主循環 ──
try:
    while True:
        ftype, raw = read_frame()
        con = raw[8:]
        if ftype == 'HELO':
            sys.stdout.buffer.write(box('HELO', box('FIXD',
                fstr('service') + fstr(SERVICE_ID) + fstr('1.x') + fstr('echo-min-%d' % os.getpid()) + u64(0)
            ) + box('OPTX', jbytes({'layout': 2}))))
        elif ftype == 'REGP' or ftype == 'IMPX' or ftype == 'PING' or ftype == 'SHUT':
            pass  # 這個最小範例不處理回補與查詢;REGP 已在 HELO 後送出
        elif ftype == 'DLVR':
            _, j, entries = decode_frame(ftype, con)
            for e in entries:
                if e.get('authorEndpoint') is not None: continue
                reply = {'id': 'echo:' + (e.get('id') or ''), 'authorId': SERVICE_ID, 'content': 'echo: ' + (e.get('content') or ''), 'timestamp': (e.get('timestamp') or 0) + 1, 'replyToId': e.get('id'), 'origin': e.get('origin')}
                sys.stdout.buffer.write(box('APND', box('FIXD', fstr(SERVICE_ID) + fstr(j.get('channelId') or '') + fstr(j.get('topicId') or '')) + encode_entry(reply)))
        sys.stdout.buffer.flush()
except (EOFError, KeyboardInterrupt):
    pass
