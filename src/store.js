// 持久化：单个 JSON 文件 + 防抖原子写。零依赖（Node 22 没有稳定 node:sqlite）。
import fs from 'node:fs';
import path from 'node:path';
import { dayKey, now, uuid, jwtExp, maskToken, sha256, randomToken } from './util.js';

const SCHEMA = 3;

const DEFAULT_SETTINGS = {
  freepiBaseUrl: 'https://api.freepi.ai',
  clientVersion: null, // 从 /client-version 学
  consentVersion: '4',
  defaultModel: 'particle',
  // 未知模型一律拒绝：上游遇到不认识的 model 会静默回落到 particle，放行等于让用户以为在跑别的模型
  allowUnknownModels: false,
  // 模型开放策略：free_only（默认，只放免费档）| all | none（仅手动勾选）
  modelPolicy: 'free_only',
  modelOverrides: {}, // { [modelId]: true | false }
  // 给 AI / 运维脚本调 /api/ai/* 用的诊断 Token（首次启动自动生成）
  aiToken: null,
  poolStrategy: 'lru', // lru | rr | priority
  adImpressionTtlSec: 900,
  requestTimeoutMs: 240000,
  poolWaitMs: 25000,
  // 排队上限：0 = 自动（账号数 ×12，最少 32）。超过就立刻 429，不让客户端干等
  poolMaxQueue: 0,
  // 一次请求跨重试的总等待预算：0 = 等于 poolWaitMs（旧行为会把 poolWaitMs 乘上 maxAttempts）
  retryBudgetMs: 0,
  // 会话亲和：同一条对话钉在同一台账号上。关掉会退回「每轮可能换号」，
  // 上游就会回 "This conversation belongs to another free-pi account"。
  conversationAffinity: true,
  affinityTtlMin: 120, // 一条对话闲置多久后不再占用亲和
  affinityMax: 5000, // 亲和表上限（LRU）
  maxAttempts: 3,
  captureStreamUsage: true,
  // 拟人化：让号池在上游眼里不像同一个程序。详见 src/stealth.js。
  stealth: {
    enabled: true,
    cooldownJitter: 0.3, // 冷却时间上下浮动 30%
    adsTtlJitter: 0.25, // 广告曝光 TTL 上下浮动 25%
    dailyRequestCap: 40, // 单号每天最多 40 次（0 = 不限）
    requestGapMs: 0, // 同号最短间隔，0 = 不限（号少时开了会明显降吞吐）
  },
  sessionTtlHours: 72 * 7,
  // mihomo（Clash.Meta）联动：把订阅展开成「每号一个出口」。
  // 详见 src/mihomo.js。apiUrl 指向 external-controller。
  mihomo: {
    enabled: false,
    apiUrl: 'http://127.0.0.1:9090',
    secret: '',
    subscriptionUrl: '',
    basePort: 20001,
    mixedPort: 7890,
    // listeners 在 mihomo 那台机器上；本进程连它用的地址（docker 里常常要填 host.docker.internal）
    proxyHost: '127.0.0.1',
    delayTestUrl: 'http://www.gstatic.com/generate_204',
    delayTimeoutMs: 3000,
    topN: 0, // 0 = 跟启用账号数走
    providerName: 'freepi-sub',
    // 生成的配置额外落到这个文件；空 = 只走内存态（PUT /configs），重启即丢。
    // 容器里由 MIHOMO_CONFIG_PATH 打底成 /data/mihomo/config.yaml。
    configPath: '',
    lastSyncAt: 0,
    lastSyncSummary: null,
    lastError: null,
  },
  statsDays: 90,
  requestRetention: 500,
  logRetention: 600,
  cooldown: {
    concurrent: 1500,
    concurrent_session: 2000,
    hourly_ceiling: 300000,
    daily_cap: 3600000,
    global_cap: 900000,
    credits_exhausted: 6 * 3600 * 1000,
    ads_required: 2000,
    unauthorized: 0,
    server: 8000,
    timeout: 6000,
  },
};

function blankData() {
  return {
    schema: SCHEMA,
    createdAt: now(),
    admin: { password: null, mustSetPassword: true, createdAt: null },
    settings: structuredClone(DEFAULT_SETTINGS),
    accounts: [],
    keys: [],
    stats: { since: now(), totals: emptyAgg(), byDay: {}, byModel: {}, byAccount: {}, byKey: {} },
    requests: [],
    audit: [],
  };
}

function emptyAgg() {
  return { requests: 0, ok: 0, errors: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 };
}

function ensureAgg(bucket) {
  if (!bucket) bucket = emptyAgg();
  for (const k of Object.keys(emptyAgg())) if (typeof bucket[k] !== 'number') bucket[k] = 0;
  return bucket;
}

export class Store {
  constructor(file) {
    this.file = file;
    // 请求明细单独走 append-only 日志：它占了 store.json 的 64%，
    // 每条请求都要落盘的全量写里没必要带上它。
    this.reqFile = path.join(path.dirname(file), 'requests.jsonl');
    this.data = blankData();
    this._timer = null;
    this._dirty = false;
    this._writing = false;
    this._seq = 0; // 快照版本号：旧的异步写不能覆盖新的
    this._doneSeq = 0;
    this._reqDirty = false;
    this._reqTimer = null;
    this._reqLines = 0;
    this._closed = false;
  }

  load() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    let legacyRequests = [];
    let rawSchema = null;
    if (fs.existsSync(this.file)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        rawSchema = raw.schema || 1;
        this.data = { ...blankData(), ...raw };
        this.data.settings = { ...structuredClone(DEFAULT_SETTINGS), ...(raw.settings || {}) };
        this.data.settings.cooldown = { ...DEFAULT_SETTINGS.cooldown, ...(raw.settings?.cooldown || {}) };
        this.data.stats = raw.stats || blankData().stats;
        for (const k of ['accounts', 'keys', 'requests', 'audit']) if (!Array.isArray(this.data[k])) this.data[k] = [];
        // v2 及以前请求明细是存在 store.json 里的，搬进 requests.jsonl 后就不再写回去了
        if (this.data.requests.length) legacyRequests = this.data.requests.splice(0);
        // v1 → v2：未知模型从「静默放行」改成「明确拒绝」（上游会悄悄回落到 particle，放行等于骗自己）
        if ((raw.schema || 1) < 2) {
          this.data.settings.allowUnknownModels = false;
          if (!this.data.settings.modelPolicy) this.data.settings.modelPolicy = 'free_only';
          if (!this.data.settings.poolMaxQueue) this.data.settings.poolMaxQueue = 0;
          this._migrated = true;
        }
        if ((raw.schema || 1) < SCHEMA) this.data.schema = SCHEMA;
      } catch (e) {
        const bak = `${this.file}.broken-${Date.now()}`;
        fs.copyFileSync(this.file, bak);
        this.data = blankData();
        this.data._loadError = e.message;
      }
    }
    this._loadRequestLog(legacyRequests);
    // 迁移过（挪走 requests / 升 schema）就得把主文件重写一遍，
    // 否则磁盘上还留着老格式，下次启动又"迁移"一次。
    // 用 save() 而不是直接置 _dirty：只有 save() 会排上写盘定时器。
    if (legacyRequests.length || rawSchema === null || rawSchema < SCHEMA) this.save();
    return this;
  }

  // 请求日志：启动时读尾部，老数据（存在 store.json 里的）顺手迁移过来
  _loadRequestLog(legacy = []) {
    const keep = Math.max(50, this.data.settings.requestRetention || 500);
    let lines = [];
    if (fs.existsSync(this.reqFile)) {
      try {
        const st = fs.statSync(this.reqFile);
        const cap = 8 * 1024 * 1024;
        let text;
        if (st.size > cap) {
          // 只读尾部，别为了 500 条记录把上百 MB 读进内存
          const fd = fs.openSync(this.reqFile, 'r');
          const buf = Buffer.alloc(cap);
          const read = fs.readSync(fd, buf, 0, cap, st.size - cap);
          fs.closeSync(fd);
          text = buf.toString('utf8', 0, read);
          text = text.slice(text.indexOf('\n') + 1); // 丢掉被截断的首行
        } else {
          text = fs.readFileSync(this.reqFile, 'utf8');
        }
        for (const line of text.split('\n')) {
          const t = line.trim();
          if (!t) continue;
          try {
            lines.push(JSON.parse(t));
          } catch {
            /* 半行/损坏行直接丢 */
          }
        }
      } catch {
        lines = [];
      }
    }
    if (legacy.length) {
      lines = lines.concat(legacy);
      this._reqRewrite(lines.slice(-keep));
    }
    this.data.requests = lines.slice(-keep);
    this._reqLines = this.data.requests.length;
  }

  get settings() {
    return this.data.settings;
  }
  get accounts() {
    return this.data.accounts;
  }
  get keys() {
    return this.data.keys;
  }
  get stats() {
    return this.data.stats;
  }

  save() {
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._write();
    }, 400);
    if (this._timer.unref) this._timer.unref();
  }

  // 序列化：请求明细不进主文件（JSON.stringify 会把 undefined 的键省掉）
  _snapshot(pretty) {
    const { requests, _loadError, ...rest } = this.data;
    return JSON.stringify(rest, null, pretty ? 2 : 0);
  }

  // 异步写：把 5ms 的同步落盘从事件循环上摘掉。
  // 300KB 时 stringify 0.9ms + writeFile 3ms + rename 1ms，同步做就是每 400ms 卡 5ms。
  async _write() {
    if (this._closed) return;
    if (this._writing) return; // 正在写，写完自会再检查一次 _dirty
    if (!this._dirty) return;
    this._dirty = false;
    this._writing = true;
    const seq = ++this._seq;
    const tmp = `${this.file}.tmp`;
    try {
      // 小文件留缩进方便手工看，大文件紧凑
      const body = this._snapshot((this.data.accounts.length + this.data.audit.length) < 60);
      await fs.promises.writeFile(tmp, body);
      if (this._closed || seq < this._doneSeq) {
        await fs.promises.unlink(tmp).catch(() => {});
      } else {
        await fs.promises.rename(tmp, this.file);
        this._doneSeq = seq;
        try {
          await fs.promises.chmod(this.file, 0o600);
        } catch {
          /* windows 上无所谓 */
        }
      }
    } catch (e) {
      this._dirty = true; // 写失败：留着下次重试
      this._writeError = e.message;
    } finally {
      this._writing = false;
      if (this._dirty && !this._closed) this.save();
    }
  }

  // 同步刷盘：只给关机和测试用，保证进程退出前数据一定在盘上。
  // 不关闭异步写（中途调用 flush 不该让 store 变成只读）。
  flush() {
    if (this._dirty) {
      this._dirty = false;
      const tmp = `${this.file}.tmp`;
      const seq = ++this._seq;
      fs.writeFileSync(tmp, this._snapshot((this.data.accounts.length + this.data.audit.length) < 60));
      if (seq >= this._doneSeq) {
        fs.renameSync(tmp, this.file);
        this._doneSeq = seq;
        try {
          fs.chmodSync(this.file, 0o600);
        } catch {
          /* windows 上无所谓 */
        }
      }
    }
    this._flushRequests();
  }

  // 关机用：停掉后续的异步写，再同步落一次盘
  close() {
    this._closed = true;
    if (this._reqTimer) {
      clearTimeout(this._reqTimer);
      this._reqTimer = null;
    }
    this.flush();
  }


  // ── 审计 ────────────────────────────────────────────────
  audit(action, detail = {}, ip = '') {
    this.data.audit.push({ ts: now(), action, ip, ...detail });
    if (this.data.audit.length > 500) this.data.audit.shift();
    this.save();
  }

  // ── 账号 ────────────────────────────────────────────────
  addAccount({ token, label, sessionId, note = '', enabled = true, source = 'device' }) {
    const fp = sha256(token);
    const dup = this.data.accounts.find((a) => a.fingerprint === fp);
    if (dup) return { account: dup, duplicate: true };
    const account = {
      id: uuid(),
      label: label || `账号 ${this.data.accounts.length + 1}`,
      token,
      fingerprint: fp,
      tokenMasked: maskToken(token),
      expiresAt: jwtExp(token),
      sessionId: sessionId || uuid(),
      enabled,
      note,
      source,
      createdAt: now(),
      updatedAt: now(),
      lastUsedAt: 0,
      cooldownUntil: 0,
      lastLimit: null,
      lastError: null,
      lastOkAt: 0,
      failCount: 0,
      adsAt: 0,
      me: null,
      lastMeAt: 0,
      creditsToday: null,
      tier: null,
      guest: false,
    };
    this.data.accounts.push(account);
    this.save();
    return { account, duplicate: false };
  }

  findAccount(id) {
    return this.data.accounts.find((a) => a.id === id);
  }

  removeAccount(id) {
    const i = this.data.accounts.findIndex((a) => a.id === id);
    if (i < 0) return false;
    this.data.accounts.splice(i, 1);
    this.save();
    return true;
  }

  // ── 客户端 API Key ──────────────────────────────────────
  createKey({ name, allowedModels = [], rpm = 0, dailyTokenQuota = 0, maxConcurrency = 0 }) {
    const secret = `fp-${randomToken(28)}`;
    const key = {
      id: uuid(),
      name: name || 'default',
      prefix: secret.slice(0, 10),
      hash: sha256(secret),
      enabled: true,
      allowedModels,
      rpm,
      dailyTokenQuota,
      // 单 key 并发上限（0 = 不限制）：防止一个客户端把号池吃干
      maxConcurrency: Number(maxConcurrency) || 0,
      createdAt: now(),
      lastUsedAt: 0,
      tokensDay: dayKey(),
      tokensToday: 0,
      totalTokens: 0,
      totalRequests: 0,
    };
    this.data.keys.push(key);
    this.save();
    return { key, secret };
  }

  findKeyBySecret(secret) {
    const h = sha256(secret);
    return this.data.keys.find((k) => k.hash === h);
  }

  // ── 请求明细日志（append-only，独立于 store.json） ──────────
  _appendRequest(rec) {
    (this._reqBuf || (this._reqBuf = [])).push(JSON.stringify(rec));
    this._reqLines += 1;
    if (this._reqBuf.length >= 64) return this._flushRequests();
    if (this._reqTimer) return;
    this._reqTimer = setTimeout(() => {
      this._reqTimer = null;
      this._flushRequests();
    }, 1000);
    if (this._reqTimer.unref) this._reqTimer.unref();
  }

  _flushRequests() {
    if (!this._reqBuf?.length) return;
    const chunk = `${this._reqBuf.join('\n')}\n`;
    this._reqBuf = [];
    try {
      fs.appendFileSync(this.reqFile, chunk);
    } catch {
      /* 明细写失败不影响主流程：统计数字在 store.json 里，这里只是调试用 */
      return;
    }
    const keep = Math.max(50, this.data.settings.requestRetention || 500);
    if (this._reqLines > keep * 4) this._reqRewrite(this.data.requests.slice(-keep));
  }

  _reqRewrite(list) {
    try {
      fs.writeFileSync(this.reqFile, list.map((r) => `${JSON.stringify(r)}\n`).join(''));
      this._reqLines = list.length;
    } catch {
      /* ignore */
    }
  }

  // ── 统计 ────────────────────────────────────────────────
  recordRequest(rec) {
    const s = this.data.stats;
    const dk = dayKey(rec.ts);
    const bump = (bucket) => {
      bucket.requests += 1;
      if (rec.ok) bucket.ok += 1;
      else bucket.errors += 1;
      bucket.promptTokens += rec.promptTokens || 0;
      bucket.completionTokens += rec.completionTokens || 0;
      bucket.costUsd = +((bucket.costUsd || 0) + (rec.costUsd || 0)).toFixed(8);
    };
    bump(ensureAgg(s.totals));
    s.byDay[dk] = ensureAgg(s.byDay[dk]);
    bump(s.byDay[dk]);
    const mk = rec.model || 'unknown';
    s.byModel[mk] = ensureAgg(s.byModel[mk]);
    bump(s.byModel[mk]);
    if (rec.accountId) {
      s.byAccount[rec.accountId] = ensureAgg(s.byAccount[rec.accountId]);
      bump(s.byAccount[rec.accountId]);
    }
    if (rec.keyId) {
      s.byKey[rec.keyId] = ensureAgg(s.byKey[rec.keyId]);
      bump(s.byKey[rec.keyId]);
    }

    this.data.requests.push(rec);
    const keep = Math.max(50, this.data.settings.requestRetention || 500);
    if (this.data.requests.length > keep) this.data.requests.splice(0, this.data.requests.length - keep);
    this._appendRequest(rec);

    // 清理过老的日桶
    const maxDays = Math.max(7, this.data.settings.statsDays || 90);
    const cutoff = dayKey(now() - maxDays * 86400000);
    for (const d of Object.keys(s.byDay)) if (d < cutoff) delete s.byDay[d];

    this.save();
  }

  resetStats() {
    this.data.stats = { since: now(), totals: emptyAgg(), byDay: {}, byModel: {}, byAccount: {}, byKey: {} };
    this.data.requests = [];
    this._reqBuf = [];
    this._reqRewrite([]);
    this.save();
  }
}