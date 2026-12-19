// slow-reader.mjs — 故意延後才開始讀 stdin 的 worker:核心端先寫爆管道,開讀後背壓解除
// 不說 ANCP:delay 毫秒後把 stdin 清乾(讀了就丟),讀完看到 EOF 即正常退場(exit 0)
const delay = Number(process.argv[2] ?? '1500');

const keepAlive = setInterval(() => {}, 1 << 30);
setTimeout(() => {
    clearInterval(keepAlive);
    process.stdin.on('data', () => {});   // 讀了就丟:只為了讓管道可以繼續收
    process.stdin.on('end', () => process.exit(0));
    process.stdin.resume();
}, delay);
