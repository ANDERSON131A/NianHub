// 選配 Agent 狀態儲存（單寫入者模型）— 零依賴、Node >= 20、純 ESM。
//
// 契約：
//   - load(agentId) -> { revision, tasks }；無快照回 { revision: 0, tasks: [] }。
//   - save(agentId, expectedRevision, tasks) -> 新 revision；CAS 不符丟 'ERR_AGENT_CONFLICT'。
//   - 驗證/損毀錯誤 code 'ERR_INVALID_TASKS'，訊息不含資料正文與檔名。
//   - 快照隔離：讀寫皆深拷貝。
//
// 併發：同一 Node 行程內以行程內鎖序列化寫入；跨行程需宿主保證單寫入者。

import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const ERR_AGENT_CONFLICT = 'ERR_AGENT_CONFLICT';
const ERR_INVALID_TASKS = 'ERR_INVALID_TASKS';

function conflictError(msg) {
  const err = new Error(msg);
  err.code = ERR_AGENT_CONFLICT;
  return err;
}

function invalidError(msg) {
  const err = new Error(msg);
  err.code = ERR_INVALID_TASKS;
  return err;
}

// 遞迴嚴格 JSON 檢查：僅允許 null / boolean / finite number / string /
// 普通 object / array；undefined、函式、symbol、BigInt、non-finite 皆拒絕。
function assertStrictJson(value, remaining) {
  if (remaining < 0) throw invalidError('資料巢狀層數過多或循環引用');
  if (value === null) return;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return;
  if (type === 'number') {
    if (Number.isFinite(value)) return;
    throw invalidError('數字必須有限');
  }
  if (type !== 'object') throw invalidError('不是 JSON 值');
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) {
    throw invalidError('只接受普通物件與陣列');
  }
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) throw invalidError('不是密集陣列');
  for (const key of keys) {
    if (array && key === 'length') continue;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !desc.enumerable || !Object.hasOwn(desc, 'value') ||
        (array && (String(Number(key)) !== key || !Number.isInteger(+key) || +key < 0 || +key >= value.length))) {
      throw invalidError('不是純資料欄位');
    }
    assertStrictJson(desc.value, remaining - 1);
  }
}

/**
 * 深拷貝純 JSON 值；含 undefined/函式/non-finite 等非 JSON 內容時丟
 * ERR_INVALID_TASKS（不會靜默消失或變 null）。供其他模組共用。
 */
export function jsonCopy(value, maxDepth = 64) {
  if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 64) throw invalidError('invalid JSON depth');
  assertStrictJson(value, maxDepth);
  return JSON.parse(JSON.stringify(value));
}

// 驗證任務陣列：普通 JSON 物件陣列，每項含非空字串 id、無重複 id。
function validateTasks(tasks) {
  if (!Array.isArray(tasks)) throw invalidError('tasks must be an array');
  const seen = new Set();
  tasks.forEach((t, i) => {
    if (t === null || typeof t !== 'object' || Array.isArray(t)) {
      throw invalidError(`tasks[${i}] must be a plain JSON object`);
    }
    if (typeof t.id !== 'string' || t.id.length === 0) {
      throw invalidError(`tasks[${i}] must have a non-empty string "id"`);
    }
    if (seen.has(t.id)) throw invalidError(`duplicate task id at tasks[${i}]`);
    seen.add(t.id);
  });
}

// 快照校驗含 agentId 與 revision；只偵測意外毀損，不驗證寫入者。
function snapshotChecksum(agentId, revision, tasks) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ agentId, revision, tasks }), 'utf8')
    .digest('hex');
}

function checkAgentId(agentId) {
  if (typeof agentId !== 'string' || agentId.length === 0) {
    throw invalidError('agentId must be a non-empty string');
  }
}

// 行程內鎖：key -> 尾端鏈結；鏈尾沉降且仍是現值時移除，避免 Map 無限成長。
const processLocks = new Map();

function withProcessLock(key, fn) {
  const prev = processLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  processLocks.set(key, tail);
  tail.then(() => {
    if (processLocks.get(key) === tail) processLocks.delete(key);
  });
  return run;
}

/** 記憶體後端：適合測試或無持久化需求場景。 */
export class MemoryTaskStore {
  #snapshots = new Map(); // agentId -> { revision, tasks }

  async load(agentId) {
    checkAgentId(agentId);
    const snap = this.#snapshots.get(agentId);
    return snap ? { revision: snap.revision, tasks: jsonCopy(snap.tasks) } : { revision: 0, tasks: [] };
  }

  async save(agentId, expectedRevision, tasks) {
    checkAgentId(agentId);
    const copy = jsonCopy(tasks); // 嚴格驗證 + 深拷貝固定快照
    validateTasks(copy);
    const current = this.#snapshots.get(agentId)?.revision ?? 0;
    if (current !== expectedRevision) {
      throw conflictError('revision conflict');
    }
    this.#snapshots.set(agentId, { revision: current + 1, tasks: copy });
    return current + 1;
  }
}

/** 檔案後端：每 agentId 一份 JSON 快照檔；暫存 wx+fsync+rename 原子替換。 */
export class FileTaskStore {
  /** @param {string} directory 快照根目錄 */
  constructor(directory) {
    if (typeof directory !== 'string' || directory.length === 0) {
      throw invalidError('directory must be a non-empty string');
    }
    this.#dir = path.resolve(directory);
    this.#lockKey = process.platform === 'win32' ? this.#dir.toLowerCase() : this.#dir;
  }

  async load(agentId) {
    let text;
    try {
      text = await fsp.readFile(this.#fileFor(agentId), 'utf8');
    } catch (e) {
      if (e?.code === 'ENOENT') return { revision: 0, tasks: [] };
      throw e;
    }
    const snap = this.#parseSnapshot(text, agentId);
    return { revision: snap.revision, tasks: jsonCopy(snap.tasks) };
  }

  async save(agentId, expectedRevision, tasks) {
    const file = this.#fileFor(agentId);
    const copy = jsonCopy(tasks); // 進鎖前先驗證並固定快照
    validateTasks(copy);
    return withProcessLock(this.#lockKey, async () => {
      await fsp.mkdir(this.#dir, { recursive: true, mode: 0o700 });
      let current = 0;
      try {
        current = this.#parseSnapshot(await fsp.readFile(file, 'utf8'), agentId).revision;
      } catch (e) {
        if (e?.code !== 'ENOENT') throw e;
      }
      if (current !== expectedRevision) {
        throw conflictError('revision conflict');
      }
      const nextRevision = current + 1;
      if (!Number.isSafeInteger(nextRevision)) throw invalidError('revision overflow');
      const payload = {
        format: 'agent-tasks-snapshot',
        version: 1,
        agentId,
        revision: nextRevision,
        checksum: snapshotChecksum(agentId, nextRevision, copy),
        tasks: copy,
      };
      const tmp = path.join(this.#dir, `.${crypto.randomUUID()}.tmp`);
      // 'wx' 確保不覆蓋任何既有檔；0600 限制權限。
      const handle = await fsp.open(tmp, 'wx', 0o600);
      try {
        try {
          await handle.writeFile(JSON.stringify(payload), 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fsp.rename(tmp, file);
      } catch (e) {
        await fsp.rm(tmp, { force: true }); // 失敗清掉自己建立的暫存
        throw e;
      }
      return nextRevision;
    });
  }

  // 解析並驗證快照；任何損毀/不符丟 ERR_INVALID_TASKS，訊息不含資料正文與檔名。
  #parseSnapshot(text, agentId) {
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw invalidError('corrupted snapshot: invalid JSON');
    }
    if (
      payload === null ||
      typeof payload !== 'object' ||
      payload.format !== 'agent-tasks-snapshot' ||
      payload.version !== 1 ||
      !Number.isSafeInteger(payload.revision) ||
      payload.revision < 0 ||
      payload.agentId !== agentId ||
      typeof payload.checksum !== 'string' ||
      !Array.isArray(payload.tasks)
    ) {
      throw invalidError('malformed snapshot structure');
    }
    if (snapshotChecksum(payload.agentId, payload.revision, payload.tasks) !== payload.checksum) {
      throw invalidError('snapshot checksum mismatch');
    }
    try {
      validateTasks(payload.tasks);
    } catch (e) {
      throw invalidError(`invalid snapshot tasks: ${e.message}`);
    }
    return payload;
  }

  #fileFor(agentId) {
    checkAgentId(agentId);
    // UTF-8 hex，僅 [0-9a-f]，不會引入路徑分隔符。
    const safeId = Buffer.from(agentId, 'utf8').toString('hex');
    return path.join(this.#dir, `agent-${safeId}.json`);
  }

  #dir;
  #lockKey;
}
