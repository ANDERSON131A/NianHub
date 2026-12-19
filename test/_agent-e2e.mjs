// _agent-e2e.mjs — 第一方助手插件的端到端啟動器:與 index.js 同樣的接法(終端機接入 + 微內核 + 確定性關機)
// 差別只在兩件事:不載入 .env、資料目錄由參數指定。插件只載入 repo 的第一方目錄,其餘插件目錄不載入。
// 用途:端到端測試的子進程 —— 驗證的是「終端機裡真的看得到回覆、關機真的正常結束」
// 用法:node test/_agent-e2e.mjs <資料目錄>
// 結束碼與 index.js 同一條契約:0 = 正常停止,1 = 非預期錯誤
// 沒帶參數時安靜離開:單元套件整個目錄一起執行,順便掃到本檔時不啟動任何東西
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [dataDir] = process.argv.slice(2);
if (!dataDir) process.exit(0);

const [{ default: MockCliCatch }, { createKernel }] = await Promise.all([
    import('../src/adapters/mock-cli/MockCliCatch.js'),
    import('../src/core/Kernel.js')
]);
const firstPartyDir = fileURLToPath(new URL('../plugins.d', import.meta.url));

async function main() {
    const mockCli = new MockCliCatch();
    const kernel = createKernel({
        historyProvider: mockCli.getHistoryProvider(),
        botId: mockCli.botId,
        pluginsDirs: [firstPartyDir],
        dataDir
    });
    kernel.attachAdapter(mockCli);
    await kernel.start();
    await mockCli.connect();

    let stopping = false;
    async function shutdown(signal) {
        if (stopping) return;
        stopping = true;
        try {
            await kernel.stop(signal);
            process.exit(0);
        } catch {
            console.error('[_agent-e2e] 關機收尾失敗');
            process.exit(1);
        }
    }
    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    mockCli.on('close', () => void shutdown('/quit'));
}

main().catch(() => {
    console.error('[_agent-e2e] 啟動失敗');
    process.exitCode = 1;
});
