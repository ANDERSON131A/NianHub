// 能力註冊表：版本綁定、熱替換、拔除防呆與事件通知。
// 每個實例獨立；只負責註冊契約，不涉及 provider 執行、AbortSignal 或期限。
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class CapabilityRegistry {
  // 單一 Map：name → 凍結描述。get() 直接回傳該物件，保證穩定引用。
  #providers = new Map();
  #listeners = new Set();

  register(name, spec) {
    const desc = this.#build(name, spec);
    if (this.#providers.has(name)) throw new Error('註冊失敗：同名提供者已存在，請改用 replace');
    this.#providers.set(name, desc);
    this.#emit(name, 'register');
    return this.#makeUnsubscribe(desc);
  }

  replace(name, spec) {
    const prev = this.#providers.get(name);
    if (!prev) throw new Error('替換失敗：目標提供者不存在');
    const desc = this.#build(name, spec);
    if (desc.version === prev.version) throw new Error('替換失敗：版本必須與現行版本不同');
    this.#providers.set(name, desc);
    this.#emit(name, 'replace');
    return this.#makeUnsubscribe(desc);
  }

  get(name) {
    return this.#providers.get(name);
  }

  list() {
    return [...this.#providers.values()].map(({ name, version, retrySafe }) => ({ name, version, retrySafe }));
  }

  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('訂閱失敗：監聽器必須為函式');
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #build(name, spec) {
    if (typeof name !== 'string' || !TOKEN_RE.test(name)) throw new TypeError('設定失敗：名稱格式不合法');
    if (spec === null || typeof spec !== 'object') throw new TypeError('設定失敗：設定必須為物件');
    const { version, run, retrySafe = false } = spec;
    if (typeof version !== 'string' || !TOKEN_RE.test(version)) throw new TypeError('設定失敗：版本必須為符合格式的字串');
    if (typeof run !== 'function') throw new TypeError('設定失敗：run 必須為函式');
    if (typeof retrySafe !== 'boolean') throw new TypeError('設定失敗：retrySafe 必須為布林值');
    return Object.freeze({ name, version, run, retrySafe });
  }

  // 解除函式以描述物件作所有權憑證：熱替換後舊憑證比對失敗，不會拔除新提供者。
  #makeUnsubscribe(desc) {
    return () => {
      if (this.#providers.get(desc.name) !== desc) return false;
      this.#providers.delete(desc.name);
      this.#emit(desc.name, 'remove');
      return true;
    };
  }

  // 以快照迭代監聽器；同步與非同步（回傳 Promise 的 rejection）例外皆隔離。
  #emit(name, type) {
    for (const listener of [...this.#listeners]) {
      try {
        const result = listener({ name, type });
        if (result?.catch) result.catch(() => {});
      } catch {
        // 隔離監聽器異常，不中斷註冊流程或其他監聽器。
      }
    }
  }
}
