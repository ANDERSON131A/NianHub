// index.js — 預設單機啟動殼(終端機接入 + 微內核)
// 核心組裝與生命週期收斂於 src/core/Kernel.js(createKernel),本檔僅負責:
//   1. 載入 .env 生命週期契約(envBootstrap)
//   2. 建立無頭微內核並掛載預設終端機接入層(MockCliCatch)
//   3. 綁定作業系統訊號與 /quit 至確定性關機與結束碼契約
//
// 進程壽命契約(監督器對照):
//   exit 0 = 正常停止(首次建立 .env 範本、設定修復完成時行程不結束:記一行日誌之後照常啟動)
//   exit 1 = 非預期錯誤(環境問題、啟動失敗、關機卡死保險絲)—— 監督器據此決定重啟
//            環境變數的值不合規屬於啟動失敗:逐項指出變數與規則(見 src/core/settings.js),修正後重啟
//   關閉流程具防重入保護:SIGINT 與 SIGTERM 導向同一個 shutdown,重複訊號只進一次

import './src/core/envBootstrap.js';      // 第一個 import:.env 在任何內核模組求值前就緒
import MockCliCatch from './src/adapters/mock-cli/MockCliCatch.js';
import { createKernel } from './src/core/Kernel.js';
import { createLogger } from './src/core/Logger.js';

// 內核還沒建立(或建立失敗)時的日誌器:與核心日誌同一個格式,輸出到 stderr。
// 等級固定為 info、不看 UP70_LOG_LEVEL —— 讓行程以結束碼 1 跳出的原因,不能被設成 silent 藏起來
const fatalLogger = () => createLogger({ prefix: 'kernel', level: 'info' });

async function main() {
    // ── 預設本機平台接入(終端機)────────────────────────────────
    const mockCli = new MockCliCatch();

    // ── 實用微內核(內核不含分流政策;指令由第一方插件 plugins.d/ 提供)──
    // 端點異常由內核的日誌器通報(預設行為),這裡不再另行覆寫
    const kernel = createKernel({
        historyProvider: mockCli.getHistoryProvider(),
        botId: mockCli.botId
    });
    kernel.attachAdapter(mockCli);

    const { plugins } = await kernel.start();
    await mockCli.connect();
    kernel.logger.info(`已載入 ${plugins.length} 個插件:${plugins.map(p => p.id).join(', ') || '(無 — 純結構化模式)'}`);

    // ── 優雅關閉(SIGINT / SIGTERM / /quit 同一出口;防重入)──────
    let stopping = false;
    async function shutdown(signal) {
        if (stopping) return;
        stopping = true;
        kernel.logger.info(`收到 ${signal},關閉中…`);
        try {
            await kernel.stop(signal);
            process.exit(0);                  // 正常停止;卡死由 mock-cli 的關閉保險絲接手(exit 1)
        } catch (error) {
            kernel.logger.error(`關機收尾失敗(${error.code ?? error.name})`);
            process.exit(1);                  // 落盤失敗屬於非預期,契約 exit 1
        }
    }
    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    mockCli.on('close', () => void shutdown('/quit'));   // /quit 與 stdin 結束 = 同一條優雅關機路
}

main().catch(error => {
    const logger = fatalLogger();
    // 設定值不合規:逐項指出「哪個變數、規則是什麼」—— 訊息本來就不含值,可以安全印出
    if (error.code === 'ERR_UP70_SETTINGS') {
        for (const { key, message } of error.problems ?? []) logger.error(`設定錯誤:${key} ${message}`);
    }
    // 錯誤物件可能攜帶機密(設定值、路徑細節),日誌只留類型碼
    logger.error(`啟動失敗(${error.code ?? error.name})`);
    process.exitCode = 1;
});
