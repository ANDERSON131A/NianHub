// host.mjs — 無頭宿主:背景服務的範例入口
//
// 終端機入口(index.js)在標準輸入結束時關機,沒有終端機的環境不能直接用:服務管理器底下的
// 標準輸入多半是關著的。這裡不讀標準輸入 —— 內核掛上「列通道」接入層(本機迴圈上的 TCP,
// 見 line-server.mjs),收到停止訊號才關機,而且等 kernel.stop() 走完才退出:
// 在途的訊息歸檔、落盤,插件卸載,最後一則一定在磁碟上。
//
// 用法:node examples/headless/host.mjs [選項]
//   --port <埠>               列通道的埠;預設 7788,0 = 系統挑一個
//   --require-plugin <id>     必要的插件;可多個(逗號分隔,或重複給)
//   --require-endpoint <id>   必要的端點(完整 id,例 transport:echo/echo);可多個
//   --ready-timeout <毫秒>    啟動後這段時間內必要項還沒就緒,就關機並以結束碼 1 結束;0 = 不限(預設)。沒有指定必要項時不作用
//   --status-file <路徑>      把狀態摘要(kernel.status(),JSON)寫到這個檔:原子寫入;內容變動時立刻寫,沒變動時每 5 秒寫一次
//                              (updatedAt 前進 = 行程還在跑);關機時留下最後的樣子 —— 正常是 phase: stopped,
//                              收尾失敗時停在 stopping,persist.dirty 是沒能落盤的頻道數
//   設定與 index.js 相同:工作目錄的 .env、UP70_* 環境變數(外部環境變數優先於 .env);資料目錄與兩個
//   插件目錄的預設都相對於工作目錄 —— 背景服務請以絕對路徑指定(UP70_DATA_DIR、UP70_PLUGINS_D_DIR、UP70_PLUGINS_DIR)。
//
// 就緒的判準是 stderr 的這一行(位址在埠為 0 時才會不同):
//   <時間戳> [INFO] [kernel] 列通道已就緒 | 位址: tcp://127.0.0.1:<埠>
// 有指定必要項時,另有兩種行(狀態變了才印):必要項都上線了是「必要項已就緒」,之後有必要的離線了是
//   「必要項離線」(連回來會再印一次已就緒;啟動時還沒就緒不印)。狀態摘要的欄位見 docs/deployment.md 的「健康狀態」一章。
//
// 停止:
//   SIGTERM、SIGINT(Ctrl+C)→ kernel.stop() 走完 → exit 0。服務管理器送來的停止訊號、
//     容器的 docker stop 都屬於這一類。
//   以 node 的 IPC 頻道拉起時(child_process 的 stdio: 'ipc'),收到訊息 "stop"、或頻道斷開,
//     同樣關機 —— 給測試與包一層的監督程式用。收到訊息 "reload" 則整批熱重載插件:全部卸載再全部
//     載入(含第一方);完成時 stderr 有「插件重載完成」那一行(docs/plugins.md §3)。
//     收到訊息 "status" 則把狀態摘要以一行 JSON 印到 stderr(「狀態摘要 | {…}」)。
// 結束碼契約與 index.js 相同:0 = 正常停止;1 = 非預期錯誤(環境問題、設定的值不合規、啟動失敗、
//   必要項逾時未就緒、關機失敗);2 = 用法錯誤。

import '../../src/core/envBootstrap.js';      // 第一個 import:.env 在任何內核模組求值前就緒(與 index.js 相同)
import path from 'node:path';
import { createKernel } from '../../src/core/Kernel.js';
import { createLogger } from '../../src/core/Logger.js';
import LineServerCatch from './line-server.mjs';
import { createStatusWriter } from './status-file.mjs';

const DEFAULT_PORT = 7788;
const WATCH_INTERVAL_MS = 300;                 // 檢查必要項與狀態檔的間隔
const USAGE = `用法: node examples/headless/host.mjs [--port 埠] [--require-plugin <id>] [--require-endpoint <id>] [--ready-timeout <毫秒>] [--status-file <路徑>]
  --port <埠>               列通道的埠(0~65535;0 = 系統挑一個);預設 ${DEFAULT_PORT}
  --require-plugin <id>     必要的插件;可多個(逗號分隔,或重複給)
  --require-endpoint <id>   必要的端點(完整 id,例 transport:echo/echo);可多個
  --ready-timeout <毫秒>    啟動後這段時間內必要項還沒就緒,就以結束碼 1 結束;0 = 不限(預設)。沒有指定必要項時不作用
  --status-file <路徑>      把狀態摘要(JSON)寫到這個檔:原子寫入;內容變動時立刻寫,沒變動時每 5 秒寫一次`;

// 內核還沒建立(或建立失敗)時的日誌器:與 index.js 相同 —— 等級固定 info,不被設定藏起來
const fatalLogger = () => createLogger({ prefix: 'kernel', level: 'info' });

const nonNegative = (value, name) => {
    if (value == null || !/^\d{1,9}$/.test(value)) throw Object.assign(new Error(USAGE), { usage: true });
    return Number(value);
};
const list = value => String(value ?? '').split(',').map(s => s.trim()).filter(Boolean);

// 選項:見 USAGE。必要的插件與端點可以逗號分隔、也可以重複給(累加)
function parseArgs(argv) {
    const out = { port: DEFAULT_PORT, requirePlugins: [], requireEndpoints: [], readyTimeout: 0, statusFile: null };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const valueOf = name => (arg === name ? argv[++i] : arg.startsWith(`${name}=`) ? arg.slice(name.length + 1) : null);
        const port = valueOf('--port');
        const plugin = valueOf('--require-plugin');
        const endpoint = valueOf('--require-endpoint');
        const timeout = valueOf('--ready-timeout');
        const statusFile = valueOf('--status-file');
        if (port !== null) out.port = Number(nonNegative(port, '--port'));
        else if (plugin !== null) out.requirePlugins.push(...list(plugin));
        else if (endpoint !== null) out.requireEndpoints.push(...list(endpoint));
        else if (timeout !== null) out.readyTimeout = nonNegative(timeout, '--ready-timeout');
        else if (statusFile !== null) { if (!statusFile) throw Object.assign(new Error(USAGE), { usage: true }); out.statusFile = path.resolve(statusFile); }
        else throw Object.assign(new Error(USAGE), { usage: true });
    }
    if (out.port > 65535) throw Object.assign(new Error(USAGE), { usage: true });
    out.requirePlugins = [...new Set(out.requirePlugins)];
    out.requireEndpoints = [...new Set(out.requireEndpoints)];
    return out;
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const adapter = new LineServerCatch({ port: opts.port });
    const kernel = createKernel({
        historyProvider: adapter.getHistoryProvider(),
        botId: adapter.botId
    });
    kernel.attachAdapter(adapter);

    const { plugins } = await kernel.start();
    try {
        await adapter.connect();
    } catch (error) {
        // 插件已經載入:依確定性的順序收掉內核再退出,不留計時器與子進程
        await kernel.stop('listen-failed').catch(() => {});
        throw error;
    }
    kernel.logger.info(`已載入 ${plugins.length} 個插件:${plugins.map(p => p.id).join(', ') || '(無 — 純結構化模式)'}`);
    kernel.logger.info(`列通道已就緒 | 位址: ${adapter.url}`);

    // ── 停止:訊號與 IPC 走同一個出口;防重入 ──
    let stopping = false;
    async function shutdown(reason, code = 0) {
        if (stopping) return;
        stopping = true;
        kernel.logger.info(`收到 ${reason},關閉中…`);
        try {
            await kernel.stop(reason);
            writeStatus(true);                  // 狀態檔留下最後的樣子(階段:stopped)
            process.exit(code);                 // 正常停止;必要項逾時未就緒時是 1
        } catch (error) {
            kernel.logger.error(`關機收尾失敗(${error.code ?? error.name})`);
            writeStatus(true);                  // 一樣留下最後的樣子:階段停在 stopping,persist.dirty 是沒能落盤的頻道數
            process.exit(1);                    // 落盤失敗屬於非預期
        }
    }
    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));

    // ── 健康狀態:必要項的就緒、狀態檔 ──
    // 必要項是部署端在這裡宣告的(內核不知道哪些插件與端點是必要的)。狀態變了才印:
    // 必要的插件都載入了、必要的端點都註冊了 → 「必要項已就緒」;之後有必要的離線 → 「必要項離線」。
    // 沒有指定必要項就不印這兩種行,就緒與否也不成立(狀態檔的 ready 是 null),--ready-timeout 也不作用
    const required = { plugins: opts.requirePlugins, endpoints: opts.requireEndpoints };
    const tracked = required.plugins.length > 0 || required.endpoints.length > 0;
    const startedAt = Date.now();
    let ready = null;
    const statusWriter = opts.statusFile
        ? createStatusWriter({ file: opts.statusFile, log: line => kernel.logger.error(line) })
        : null;
    function snapshot() {
        const summary = kernel.status();
        const missingPlugins = required.plugins.filter(id => !summary.plugins.loaded.includes(id));
        const registered = new Set(summary.endpoints?.items.map(e => e.id) ?? []);
        const missingEndpoints = required.endpoints.filter(id => !registered.has(id));
        return { summary, missingPlugins, missingEndpoints, ready: tracked ? missingPlugins.length === 0 && missingEndpoints.length === 0 : null };
    }
    const named = (label, ids) => (ids.length ? `${label}: ${ids.join(', ')}` : `${label}: (無)`);
    function writeStatus(final) {
        if (!statusWriter) return;
        const { summary, missingPlugins, missingEndpoints, ready: readyNow } = snapshot();
        statusWriter.write({ ...summary, ready: readyNow, required, missing: { plugins: missingPlugins, endpoints: missingEndpoints } }, { final });
    }
    const watch = setInterval(() => {
        if (stopping) return;
        const { ready: readyNow, missingPlugins, missingEndpoints } = snapshot();
        if (tracked && readyNow !== ready) {
            // 啟動時還沒就緒是常態,不印「離線」;只有曾經就緒、之後才有必要的項目掉掉時才印
            if (readyNow) kernel.logger.info(`必要項已就緒 | ${named('插件', required.plugins)} | ${named('端點', required.endpoints)}`);
            else if (ready === true) kernel.logger.warn(`必要項離線 | ${named('插件', missingPlugins)} | ${named('端點', missingEndpoints)}`);
            ready = readyNow;
        }
        if (tracked && readyNow === false && opts.readyTimeout > 0 && Date.now() - startedAt >= opts.readyTimeout) {
            kernel.logger.error(`必要項在 ${opts.readyTimeout} 毫秒內沒有就緒 | ${named('插件', missingPlugins)} | ${named('端點', missingEndpoints)}`);
            void shutdown('ready-timeout', 1);
            return;
        }
        writeStatus(false);
    }, WATCH_INTERVAL_MS);
    watch.unref?.();

    // ── 整批熱重載(IPC 訊息 "reload"):全部卸載再全部載入,含第一方插件 ──
    // 載入失敗的插件各自記一行錯誤、其餘照常(與啟動時相同);重載進行中再收到一次就略過
    let reloading = false;
    async function reload() {
        if (stopping || reloading) return;
        reloading = true;
        kernel.logger.info('收到 ipc:reload,重載插件…');
        const reloadedAt = Date.now();
        try {
            const plugins = await kernel.plugins.reload();
            const failed = kernel.plugins.errors.length;
            kernel.logger.info(`插件重載完成:${plugins.length} 個插件:${plugins.map(p => p.id).join(', ') || '(無 — 純結構化模式)'}${failed ? `;${failed} 個載入失敗` : ''}(${Date.now() - reloadedAt} 毫秒)`);
        } catch (error) {
            kernel.logger.error(`插件重載失敗(${error.code ?? error.name})`);
        } finally {
            reloading = false;
        }
    }

    if (process.channel) {
        process.on('message', message => {
            if (message === 'stop') void shutdown('ipc:stop');
            else if (message === 'reload') void reload();
            else if (message === 'status') kernel.logger.info(`狀態摘要 | ${JSON.stringify(snapshot().summary)}`);
        });
        process.on('disconnect', () => void shutdown('ipc:disconnect'));
    }
}

main().catch(error => {
    if (error.usage) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 2;
        return;
    }
    const logger = fatalLogger();
    // 設定值不合規:逐項指出「哪個變數、規則是什麼」—— 訊息本來就不含值,可以安全印出
    if (error.code === 'ERR_UP70_SETTINGS') {
        for (const { key, message } of error.problems ?? []) logger.error(`設定錯誤:${key} ${message}`);
    }
    // 錯誤物件可能攜帶機密(設定值、路徑細節),日誌只留類型碼
    logger.error(`啟動失敗(${error.code ?? error.name})`);
    process.exitCode = 1;
});
