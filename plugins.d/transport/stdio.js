// stdio.js — stdio 子進程傳輸:把一個本機子進程的 stdin / stdout 接成 ANCP 的位元組流
// 契約:plugins.d/transport/contract.js —— factory 交出 { label, start(): Promise<Duplex>, stop() }。
// 子進程一律 spawn(command, args, { shell: false }):不經 shell,信任邊界見 docs/ancp.md §8.6。
//
// 串流是一個自訂 Duplex,背壓完全如實傳遞(因此不用 Duplex.from({ writable, readable }) ——
// 它不會把底層的 false 傳上來、也從不發 drain):
//   可寫側 → child.stdin :_write 把 cb 交給 stdin.write;stdin 在資料真正排出管道後才呼叫 cb —— 這是背壓的來源
//   可讀側 ← child.stdout:第一次 _read() 才掛 data 監聽(push 回 false 就暫停,再次 _read 恢復);stdout 'end' → push(null)
//
// 進程的生命週期由這裡監督:
//   spawn 失敗(指令不存在)→ start() 以含 command 的 Error 拒絕;
//   非零結束或被信號終止 → 以 Error destroy 串流(訊息含結束碼),串流發 'error' + 'close';
//   正常結束(exit 0)→ 不額外作聲,可讀側隨 stdout 的 'end' 自然結束。
// child.stderr 逐行交給 logger —— 絕不寫入本行程的 process.stdout / process.stderr,
// 子進程的輸出不可以污染內核自己的主控台。

import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';

// _destroy 給子進程的退場寬限:kill() 之後至多等這麼久,逾時改送 SIGKILL 並照樣收尾
const KILL_GRACE_MS = 2000;
// stdin 已 EOF(串流的寫入側被消費端收尾)後,子進程自行退場的寬限:
// 乖的 worker 讀到 EOF、吐完最後的輸出就退場(exit 0,自然結束);不理 EOF 的,寬限一到即終止。
// 沒有這道看門狗,「關閉寫入側」不會觸發 auto-destroy(可讀側還在等 stdout 的 EOF),子進程會漏殺
const EOF_GRACE_MS = 1500;
// 關閉時給「已經看到 stdin EOF」的子進程自行退場的寬限:寬限內沒退場才終止(見 _destroy)
const EXIT_GRACE_MS = 800;
// 寫入與讀取的水位:大幀(數百 KB)能在數次寫入內觸發背壓,又不至於太小讓心跳都寫不進去
const HIGH_WATER_BYTES = 64 * 1024;

const noop = () => {};
// logger 各方法都是可選;缺的補無操作。bind 保留呼叫端的 this
function normalizeLogger(logger) {
    const src = logger !== null && typeof logger === 'object' ? logger : {};
    const pick = key => (typeof src[key] === 'function' ? src[key].bind(src) : noop);
    return { debug: pick('debug'), info: pick('info'), warn: pick('warn'), error: pick('error') };
}

// 一條「子進程 ↔ 串流」的接線。每個實例恰好對應一個子進程;串流關閉即透過 onGone 回報 factory 清點
class WorkerStream extends Duplex {
    constructor({ name, label, command, args, cwd, env, log, onGone }) {
        super({ highWaterMark: HIGH_WATER_BYTES });
        this._name = name;
        this._log = log;
        this._onGone = onGone;
        // _destroying = 本端主導的關閉已在進行(exit 交給 _destroy 收尾,不再另發錯誤)
        // _gone = 子進程已結束(自發或被殺);_fullyClosed = 串流的 'close' 已發出
        this._destroying = false;
        this._gone = false;
        this._fullyClosed = false;
        this._outHooked = false;      // stdout 的 data 監聽是否已掛(第一次 _read 才掛)
        this._outEnded = false;
        this._eofPending = false;     // stdout 已 EOF,但子進程的退場判定還沒到:結束先扣住
        this._eofWatchdog = null;     // stdin EOF 後的退場看門狗
        this._errBuf = '';            // stderr 的行組裝緩衝(一行結束才交給 logger)

        // spawn 的裁決:'spawn' 事件 = 已成功拉起;在此之前收到 'error' = spawn 失敗
        // (ENOENT 類的失敗是非同步回報的,start() 必須等這個結果才能定案)
        let settleSpawn = null;
        this._spawned = new Promise((resolve, reject) => { settleSpawn = { resolve, reject }; });

        let child;
        try {
            child = spawn(command, args, {
                shell: false, cwd, env,
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true         // 不為子進程彈出主控台視窗
            });
        } catch (err) {
            // spawn 同步拋出(引數不合等):與非同步失敗走同一條回報路徑
            settleSpawn.reject(new Error(`${label}:無法啟動子進程(command: ${command}):${err.message}`));
            queueMicrotask(() => this.destroy());
            return;
        }
        this._child = child;

        // 兜底:消費端(AncpSession)掛上自己的 'error' 監聽之前,錯誤不得炸掉本行程
        this.on('error', () => {});

        child.once('spawn', () => {
            log.debug(`${label}:子進程已啟動 pid=${child.pid}(command: ${command})`);
            settleSpawn.resolve();
            settleSpawn = null;
        });
        child.on('error', err => {
            if (settleSpawn) {
                // spawn 失敗:錯誤經由 start() 的拒絕回報給監督者;串流安靜收掉
                const { reject } = settleSpawn;
                settleSpawn = null;
                reject(new Error(`${label}:無法啟動子進程(command: ${command}):${err.message}`));
                this.destroy();
            } else if (!this._destroying && !this._gone) {
                // 已成功 spawn 後才發生的錯誤(如進程無法被殺):以錯誤結束串流
                this.destroy(new Error(`worker ${name} 發生錯誤:${err.message}`));
            }
        });
        child.on('exit', (code, signal) => this._onExit(code, signal));

        // stdin:可寫側的出口。子進程消失後的殘餘寫入(EPIPE)不搶在 exit 之前定案敘事 ——
        // 讓 exit 處理器帶出結束碼,stdin 的錯誤只在「子進程還在」時才成立
        this._stdin = child.stdin;
        this._stdin.on('error', err => {
            setImmediate(() => {
                if (this._gone || this._destroying || this.destroyed) return;
                this.destroy(new Error(`${label}:worker ${name} 的 stdin 寫入失敗:${err.message}`));
            });
        });

        // stderr:逐行交給 logger;絕不轉發到本行程的 stdout / stderr
        const errOut = child.stderr;
        if (errOut) {
            errOut.setEncoding('utf8');
            errOut.on('data', chunk => { this._errBuf += chunk; this._flushErrLines(); });
            errOut.on('end', () => this._flushErrLines(true));
            errOut.on('error', () => { /* stderr 的收尾錯誤不影響資料面 */ });
        }

        this.once('close', () => {
            this._fullyClosed = true;
            this._onGone?.();
        });
    }

    // start() 等待的 spawn 結果;resolve 前串流不外流
    get spawned() { return this._spawned; }

    // 子進程自己結束(不是被本端 _destroy 殺掉):
    //   exit 0 → 不額外作聲,可讀側隨 stdout 的 'end' 自然結束;
    //   非零 / 信號 → 以含結束碼的 Error destroy 串流(串流因此發 'error' + 'close')
    _onExit(code, signal) {
        this._gone = true;
        clearTimeout(this._eofWatchdog);
        this._eofWatchdog = null;
        this._log.debug(`stdio:${this._name}:子進程已結束 code=${code ?? 'null'} signal=${signal ?? 'null'}`);
        this._flushErrLines(true);
        if (this._destroying) return;
        if ((code === 0 || code === null) && !signal) {
            // 正常結束:stdout 尚未 EOF 時資料還在流,讓 'end' 到來時自然收尾(那時 _gone 已成立);
            // 已扣住的 EOF 就在此刻放行 —— 兩個事件的先後不影響結局
            if (this._eofPending) this.push(null);
            return;
        }
        const why = signal ? `signal ${signal}` : `exit code ${code}`;
        this.destroy(new Error(`worker ${this._name} 已結束(${why})`));
    }

    // 把緩衝裡的完整行交給 logger;final = 來源已關,剩餘的殘行(無換行)也一併交出
    _flushErrLines(final = false) {
        let idx;
        while ((idx = this._errBuf.indexOf('\n')) >= 0) {
            const line = this._errBuf.slice(0, idx).replace(/\r$/, '');
            this._errBuf = this._errBuf.slice(idx + 1);
            if (line.length > 0) this._log.info(`[worker ${this._name}] ${line}`);
        }
        if (final) {
            const rest = this._errBuf.replace(/\r$/, '');
            this._errBuf = '';
            if (rest.length > 0) this._log.info(`[worker ${this._name}] ${rest}`);
        }
    }

    // ── Duplex:可寫側 → child.stdin ─────────────────────────
    // cb 交給 stdin.write:stdin 在資料真正排進管道後才呼叫它 —— 底層積壓時 cb 懸著,
    // Duplex 的寫入緩衝因此漲過水位,write() 回傳 false、之後發 'drain'(背壓的如實傳遞)
    _write(chunk, encoding, cb) {
        const stdin = this._stdin;
        if (this._gone || !stdin || stdin.destroyed || stdin.writableEnded) {
            cb(new Error(`stdio:${this._name}:worker ${this._name} 已結束,stdin 無法再收資料`));
            return;
        }
        stdin.write(chunk, encoding, cb);
    }

    // 優雅收尾:結束 stdin,讓子進程看到 EOF。
    // Windows 的管道 shutdown 要等對端讀了才完成 —— stdin.end() 的 callback 在子進程存活且
    // 不讀的情況下會無限期懸著(實測),因此這裡不等 stdin 的 finish:只等寫入佇列清空
    // (資料已交給 libuv 排入 OS),至多 1 秒,讓串流的 'finish' / 'close' 一定落地。
    // 寫入側收尾後武裝退場看門狗:子進程該在寬限內自行退場,否則終止(見 EOF_GRACE_MS)
    _final(cb) {
        const stdin = this._stdin;
        if (!stdin || stdin.destroyed || stdin.writableEnded) return cb();
        stdin.end();
        const t0 = Date.now();
        const poll = () => {
            if (stdin.destroyed || stdin.writableLength === 0 || Date.now() - t0 >= 1000) {
                this._armEofWatchdog();
                return cb();
            }
            const timer = setTimeout(poll, 10);
            timer.unref?.();
        };
        poll();
    }

    // stdin EOF 的退場看門狗:乖的 worker 早已退場(_gone),忽略 EOF 的在寬限到時被終止 ——
    // 串流的 'close' 於是無論如何都會到來,子進程不會漏殺
    _armEofWatchdog() {
        if (this._eofWatchdog || this._gone || this._destroying) return;
        this._eofWatchdog = setTimeout(() => {
            this._eofWatchdog = null;
            if (this._gone || this._destroying) return;
            this._log.debug(`stdio:${this._name}:子進程在 stdin EOF 後 ${EOF_GRACE_MS}ms 內未退場,終止它`);
            this.destroy();
        }, EOF_GRACE_MS);
        this._eofWatchdog.unref?.();
    }

    // ── Duplex:可讀側 ← child.stdout ────────────────────────
    // 第一次 _read() 才讓 stdout 流動:消費端沒接手前,子進程的輸出留在管道裡
    _read() {
        if (this._outEnded) return;
        const out = this._child?.stdout;
        if (!out) return;
        if (!this._outHooked) {
            this._outHooked = true;
            out.on('data', chunk => {
                if (!this.push(chunk)) out.pause();   // 消費端跟不上:暫停,等下一次 _read 再恢復
            });
            out.once('end', () => {
                this._outEnded = true;
                // EOF 到了,但子進程的退場還沒判定:結束先扣住。
                // 「非零結束 → ERROR」與「stdout 先 EOF → CLOSED」不搶跑 —— 先後都由 exit 裁決
                if (this._gone) this.push(null);
                else this._eofPending = true;
            });
            out.on('error', err => {
                if (!this._destroying && !this._gone) {
                    this.destroy(new Error(`stdio:${this._name}:worker ${this._name} 的 stdout 讀取失敗:${err.message}`));
                }
            });
        } else {
            out.resume();
        }
    }

    // ── Duplex:關閉 ─────────────────────────────────────────
    // 結束子進程並等它退場,之後才讓串流的 'close' 落地。
    // stdin 已 EOF(連線階段優雅收線之後)的 worker 通常讀到 EOF 就自行退場:給它 EXIT_GRACE_MS 的寬限,
    // 寬限內沒退場才終止 —— 關閉流程因此看得到 worker 自己的離開碼(exit 0),而不是一律被終止。
    // 寫入側還沒結束的(直接 stop()),立刻終止;kill 之後至多再等 KILL_GRACE_MS,逾時改送 SIGKILL
    _destroy(err, cb) {
        this._destroying = true;
        clearTimeout(this._eofWatchdog);
        this._eofWatchdog = null;
        let done = false;
        const timers = [];
        const arm = (ms, fn) => { const t = setTimeout(fn, ms); t.unref?.(); timers.push(t); return t; };
        const finish = () => {
            if (done) return;
            done = true;
            for (const t of timers) clearTimeout(t);
            this._releaseChild();
            cb(err);
        };
        const child = this._child;
        if (!child) return finish();
        // 進程已不存在(自發結束 / 早被殺):不必殺,直接收 stdio 收尾
        if (child.pid == null || child.exitCode !== null || child.signalCode !== null) return finish();

        const terminate = () => {
            try { child.kill(); } catch { /* 已退場:exit 早已排定 */ }
            arm(KILL_GRACE_MS, () => { try { child.kill('SIGKILL'); } catch { /* 已退場:exit 早已排定 */ } });
            // kill 與 exit 事件之間的縫隙:exitCode 已同步更新者立即收尾
            if (child.exitCode !== null || child.signalCode !== null) finish();
        };
        arm(this._stdin?.writableEnded === true ? EXIT_GRACE_MS : 0, terminate);
        child.once('exit', finish);
        child.once('error', finish);                 // kill 失敗也不卡死關閉
    }

    // 釋放 stdio 管道:子進程退場後這些 socket 已無用處,明確摧毀以免遺留 handle
    _releaseChild() {
        const child = this._child;
        if (!child) return;
        for (const s of [child.stdin, child.stdout, child.stderr]) {
            try { s?.destroy(); } catch { /* 早已關閉 */ }
        }
    }

    // stop() 用:摧毀串流(_destroy 會殺子進程並等 exit),串流 'close' 後才 resolve
    terminate() {
        if (this._fullyClosed) return Promise.resolve();
        return new Promise(resolve => {
            this.once('close', () => resolve());
            this.destroy();
        });
    }
}

// stdio 傳輸 factory。spec = { name, command, args = [], cwd?, env? }:
//   name    必填,非空字串 —— label 為 `stdio:<name>`;
//   command 必填,非空字串;args 預設 [](字串陣列);
//   cwd     選填,子進程的工作目錄;env 選填,以 process.env 為底層合併
//           (整份換掉會遺失 Windows 啟動進程所需的系統變數);
//   logger  選填,具備 debug / info / warn / error,缺的補無操作。
// spec 不合格同步 throw TypeError;spawn 失敗則 start() 以含 command 的 Error 拒絕。
export function createStdioTransport(spec, { logger } = {}) {
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
        throw new TypeError('stdio 傳輸:spec 必須是物件({ name, command, args?, cwd?, env? })');
    }
    const { name, command, args = [], cwd, env } = spec;
    if (typeof name !== 'string' || name.length === 0) {
        throw new TypeError('stdio 傳輸:spec.name 必須是非空字串');
    }
    if (typeof command !== 'string' || command.length === 0) {
        throw new TypeError('stdio 傳輸:spec.command 必須是非空字串');
    }
    if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) {
        throw new TypeError('stdio 傳輸:spec.args 必須是字串陣列');
    }
    const label = `stdio:${name}`;
    const log = normalizeLogger(logger);
    // 這個 transport 開出的串流(各掛一個子進程)。正常情況同一時間只有一個,
    // 但以集合管理:監督者重連逐次呼叫 start(),stop() 一次收拾全部
    const streams = new Set();

    const start = () => {
        const stream = new WorkerStream({
            name, label, command, args, cwd,
            env: env === undefined ? undefined : { ...process.env, ...env },
            log,
            onGone: () => streams.delete(stream)
        });
        streams.add(stream);
        // spawn 成功才交付串流;失敗則清掉串流、以含 command 的錯誤拒絕(監督者記錄後退避重試)。
        // spawn 完成前就叫了 stop():串流已被收掉,依契約以錯誤作廢這一次 start()(監督者的關機靠它收尾)
        return stream.spawned.then(() => {
            if (stream.destroyed) throw new Error(`${label}:傳輸已停止,未完成的 start() 作廢`);
            return stream;
        }, err => {
            stream.destroy();
            throw err;
        });
    };

    const stop = async () => {
        const list = [...streams];
        log.debug(`${label}:stop() 結束 ${list.length} 個子進程`);
        await Promise.all(list.map(s => s.terminate()));
        log.debug(`${label}:stop() 完成,所有子進程已退場`);
    };

    return { label, start, stop };
}

export default createStdioTransport;
