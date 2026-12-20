import fs from 'fs';
import path from 'path';
import DATA_DIR from './dataDir.js';
import atomicWrite from './box/atomicWrite.js';
import { fallbackLogger } from './Logger.js';

const DEFAULT_DATA_PATH = path.join(DATA_DIR, 'userlist.json');

export default class UserService {
    // logger:由組裝端注入(與內核共用等級與輸出串流);單獨建構時用預設日誌器
    constructor(dataPath = DEFAULT_DATA_PATH, { logger = null } = {}) {
        this.dataPath = dataPath;
        this.logger = logger ?? fallbackLogger('user');
        this.userData = { users: {} };
        this._saveChain = Promise.resolve();     // 統計寫入序列鏈:併發更新依序原子落盤
        this._busy = 0;                          // 在途的統計更新數(whenIdle 的靜止依據)
        this.workCount = 0;                      // 受理的工作總數(admission counter,關機 drain 用)
        this._saveError = null;                  // 最近一次落盤失敗;whenIdle 時重拋讓關機失敗可見
        // 啟動載入就緒信號:任何寫入先等待初次載入完成,避免新記錄被遲到的載入結果覆蓋
        this.ready = this.loadUserData().then(data => {
            this.userData = data;
        }).catch(err => {
            this.logger.error('初始化載入使用者統計失敗', err);
        });
    }

    // 异步加载用户数据
    async loadUserData() {
        try {
            const exists = await fs.promises.access(this.dataPath).then(() => true).catch(() => false);
            if (exists) {
                const data = await fs.promises.readFile(this.dataPath, 'utf8');
                return JSON.parse(data);
            }
            return { users: {} };
        } catch (err) {
            this.logger.error('載入使用者統計失敗', err);
            return { users: {} };
        }
    }

    // 异步保存用户数据(排隊序列 + 原子替換:每次落盤都序列化最新記憶體快照)
    saveUserData() {
        this.workCount++;
        const next = this._saveChain.then(async () => {
            await atomicWrite(
                this.dataPath,
                JSON.stringify(this.userData, null, 2),
                { encoding: 'utf8' }
            );
            this._saveError = null;
        }).catch(err => {
            this._saveError = err;
            this.logger.error('儲存使用者統計失敗');
        });
        this._saveChain = next;
        return next;
    }

    // 异步更新用户记录
    async updateUserRecord(message) {
        this.workCount++;
        this._busy++;
        try {
            await this.ready;
            const userId = message.author.id;
            const userTag = message.author.tag;
            const roles = message.author?.roles || [];
            const contentLength = message.content.length;

            if (!this.userData.users[userId]) {
                this.userData.users[userId] = {
                    tag: userTag,
                    roles: roles,
                    count: 0,
                    totalLength: 0,
                    lastSeen: new Date().toISOString()
                };
            }

            // 更新用户数据
            const user = this.userData.users[userId];
            user.count += 1;
            user.totalLength += contentLength;
            user.lastSeen = new Date().toISOString();
            user.roles = roles; // 更新身份组

            // 异步保存更新
            await this.saveUserData();
        } finally {
            this._busy--;
        }
    }

    // 統計寫入靜止信號(關機流程用):先等初次載入完成,再讓出一次事件迴圈,讓已完成
    // 分類的呼叫端先進到 updateUserRecord;最後等在途更新與寫入序列鏈收尾
    async whenIdle() {
        await this.ready;
        do {
            await new Promise(resolve => setImmediate(resolve));
        } while (this._busy > 0);
        await this._saveChain;
        if (this._saveError) throw this._saveError;
    }

    // 获取用户数据
    getUserData() {
        return this.userData;
    }
}
