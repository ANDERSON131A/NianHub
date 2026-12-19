//BoxReader.js
// 移植自 BoxReader 概念:在 RandomReader 來源上做 box 樹導航
// scanLevel(平掃一層)/ enter(進入子層)/ findPath(BFS 路徑搜尋)
// 本專案服務 tempjson/{channelId}.cbox 上下文檔的讀取

import HeaderParser from './HeaderParser.js';

export class BoxReader {
    constructor(reader, filePath) {
        this.reader = reader;
        this.filePath = filePath;
        this.fileSize = reader.size;
    }

    // 以隨機讀取器建構;本專案用 FdRandomReader,測試可用 BufferRandomReader
    static fromReader(reader, filePath = '<buffer>') {
        return new BoxReader(reader, filePath);
    }

    // 平掃一層:回傳這一層讀得到的所有 box。損壞防禦 = 即停,回傳已解析的部分(不猜測、不重新對齊)。
    // report(可選)是給呼叫端的回報物件:提前停止時寫入 report.stop = { offset, reason, detail };
    // 掃到範圍結尾才停是正常結束,不寫入。寫入端不補 padding,所以完好的檔案會剛好掃到結尾。
    //   reason = 'header'   表頭讀不出來(表頭不完整、不合法的 4CC 或長度、結尾超出檔案);detail 帶表頭解析器的說明
    //          | 'boundary' 子 box 的結尾落在父容器的範圍之外
    //          | 'size'     box 長度不是正數
    async scanLevel(startOffset = 0, endOffset, report = null) {
        const boxes = [];
        const end = endOffset ?? this.fileSize;
        let currentPtr = startOffset;
        const stop = (offset, reason, detail) => { if (report) report.stop = { offset, reason, detail }; };

        const walk = async () => {
            while (currentPtr < end) {
                const at = currentPtr;
                try {
                    const box = await HeaderParser.fromReader(this.reader, at);
                    // 父容器邊界防禦:子 box 結尾必須落在父容器範圍內(ancp.md §1)
                    if (box.nextHeader > end) {
                        stop(at, 'boundary', `box ${box.boxType} 的結尾超出這一層的範圍`);
                        break;
                    }
                    boxes.push(box);

                    // 指針直接移動到下一個 Box 的起始位置
                    currentPtr = box.nextHeader;

                    if (box.boxSize <= 0) {
                        stop(at, 'size', `box ${box.boxType} 的長度是 ${box.boxSize}`);
                        break;
                    }
                } catch (e) {
                    // 表頭讀不出來:這裡沒有完整的 box。停下並回報位置與原因,其後的內容不猜
                    stop(at, 'header', e.message);
                    break;
                }
            }
            return boxes;
        };

        return walk();
    }

    async enter(parent, report = null) {
        // 掃描從內容起始點到 Box 邊界之間的區域
        return this.scanLevel(parent.contentOffset, parent.nextHeader, report);
    }

    async findPath(parent, path, findAll = false) {
        // 邊界條件:空路徑直接返回父級
        if (path.length === 0) {
            return findAll ? [parent] : parent;
        }

        // 使用隊列實現廣度優先搜索(BFS)
        // 隊列元素結構:[當前父級 Box, 路徑索引]
        const queue = [[parent, 0]];
        const results = [];

        while (queue.length > 0) {
            const [currentParent, pathIndex] = queue.shift();

            // 檢查是否已到達路徑末尾
            if (pathIndex >= path.length) {
                results.push(currentParent);

                // 如果只需要第一個匹配,立即返回
                if (!findAll) {
                    return currentParent;
                }

                continue;
            }

            const targetType = path[pathIndex];
            const children = await this.enter(currentParent);
            const matchingChildren = children.filter(b => b.boxType === targetType);

            // 如果沒有匹配的子級,跳過此分支
            if (matchingChildren.length === 0) {
                continue;
            }

            // 將匹配的子級加入隊列,繼續搜索下一層
            for (const child of matchingChildren) {
                queue.push([child, pathIndex + 1]);
            }
        }

        // 根據查找模式返回適當的結果
        if (findAll) {
            return results.length > 0 ? results : [];
        } else {
            return results.length > 0 ? results[0] : null;
        }
    }

    read(offset, length) {
        return this.reader.read(offset, length);
    }

    close() {
        this.reader.close();
    }
}

export default BoxReader;
