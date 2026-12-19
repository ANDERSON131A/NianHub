//envBootstrap.js — .env 載入入口(side-effect 模組)
// 呼叫端把本檔排在使用端模組的第一個 import:ESM 的 import 依宣告順序求值,
// 本檔求值完畢時 .env 已套用 —— dataDir.js 之類「模組求值時讀環境變數」的
// 檔案因此拿到設定後的值,載入順序與設定就緒的因果關係在 import 列表上可見
import { loadEnvFile } from './envFile.js';
import { createLogger } from './Logger.js';

// 這裡還沒有內核,.env 的狀態自行記一行:與核心日誌同一個格式(等級、時間戳),輸出到 stderr。
// 日誌器在 .env 套用之後才建,等級才跟得上設定
let logger = null;
const log = () => (logger ??= createLogger({ prefix: 'env' }));

try {
    const status = loadEnvFile();
    if (status.status === 'created') {
        log().info('首次啟動:已建立 .env 範本,內核以預設值運行;需要自訂時開啟 .env 填寫');
    } else if (status.status === 'repaired') {
        // 修復之後插件的金鑰要重填:這是警告,不是例行通知
        log().warn(`設定檔內容損壞:已備份為 ${status.backup} 並重建範本;內核以預設值運行,插件金鑰請重填`);
    }
} catch (error) {
    // 環境問題(權限、磁碟):設定檔內容完好,任何修復動作都屬於越權 ——
    // 依進程壽命契約 exit 1,交給監督器決定重啟
    log().error(`讀取 .env 失敗(${error.code ?? error.name})`, error);
    process.exit(1);
}
