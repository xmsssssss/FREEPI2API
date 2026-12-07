// 号池调度：每号严格 1 并发（上游硬约束），出错按类型冷却，LRU/轮询挑号，排队等号。
//
// 并发设计三条底线：
//   1. 一个账号同一时刻只允许 1 个上游请求（activeSince / busy 锁）——上游会给
//      concurrent_session 拒掉，这是硬约束，不能靠重试绕过。
//   2. 排队必须有准入控制：排到队尾也来不及在 poolWaitMs 内被服务的请求，
//      立刻给 429 + retry-after，而不是干等 25s 再给一个 503。
//   3. 排队必须严格 FIFO，且不能有队首阻塞：某个 waiter 的 exclude 集覆盖了
//      全部账号时，它后面的 waiter 照样要能被服务（历史 bug：这里用 break）。
import { now } from './util.js';
import { jitter, localDayKey, DEFAULTS as STEALTH_DEFAULTS } from './stealth.js';

export class NoAccountError extends Error {
  constructor(message = '号池里没有可用账号') {
    super(message);
    this.code = 'no_account';
  }
}

export class PoolTimeoutError extends Error {
  constructor(message = '等待可用账号超时') {
    super(message);
    this.code = 'pool_timeout';
  }
}

// 来不及服务：明确告诉客户端多久后再来，而不是让它先等一轮再失败
export class PoolBusyError extends Error {
  constructor(message, { retryAfterMs = 5000, queue = 0, capacity = 0 } = {}) {
    super(message);
    this.code = 'queue_full';
    this.retryAfterMs = retryAfterMs;
    this.queue = queue;
    this.capacity = capacity;
  }
}

export class Pool {
  constructor({ store, freepi, log, metrics }) {
    this.store = store;
    this.freepi = freepi;
    this.log = log;
    this.metrics = metrics;
    this.busy = new Set();
    this.waiters = [];
    this.rr = 0;
    // 账号被占用时长的 EWMA，用来估算队列排完要多久（不依赖外部指标，自给自足）
    this.avgLeaseMs = 2000;
    this._leaseSamples = 0;
    this._timer = setInterval(() => this.pump(), 1000);
    if (this._timer.unref) this._timer.unref();
  }

  close() {
    clearInterval(this._timer);
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.settled = true;
      w.reject(new NoAccountError('服务关闭'));
    }
  }

  isExpired(account) {
    return Boolean(account.expiresAt && account.expiresAt - 60_000 < now());
  }

  // ── 拟人化 ────────────────────────────────────────────
  stealth() {
    return { ...STEALTH_DEFAULTS, ...(this.store.settings.stealth || {}) };
  }

  // 日键按分钟缓存：available() 每次 acquire 会对每个号调一次，95 个号
  // 每次都拼一遍日期字符串没必要
  dayKeyAt(t) {
    const m = Math.floor(t / 60_000);
    if (this._dkAt !== m) {
      this._dk = localDayKey(t);
      this._dkAt = m;
    }
    return this._dk;
  }

  // 记一次「这个号今天被用了」。窗口按本地日切，跨日自动归零。
  bumpDay(account, t = now()) {
    const d = this.dayKeyAt(t);
    if (account.dayKey !== d) {
      account.dayKey = d;
      account.dayCount = 0;
    }
    account.dayCount = (account.dayCount || 0) + 1;
  }

  // t 由调用方传进来：200 个号时每次 available() 都调一次 now() 是 200 次 Date.now()
  available(account, exclude, t = now()) {
    if (!account) return false;
    if (exclude && exclude.has(account.id)) return false;
    if (!account.enabled) return false;
    if (this.busy.has(account.id)) return false;
    if (this.isExpired(account)) return false;
    if (account.cooldownUntil && account.cooldownUntil > t) return false;

    const st = this.stealth();
    if (st.enabled) {
      // 单号日上限：把长尾摊平。95 个号、单号 24 次/天，是上游最容易
      // 盯上的「非个人用量」特征
      const cap = Number(st.dailyRequestCap) || 0;
      if (cap > 0 && account.dayKey === this.dayKeyAt(t) && (account.dayCount || 0) >= cap) return false;
      // 同号最短间隔：挡住「失败后 1 毫秒内立刻重试」这种程序味
      const gap = Number(st.requestGapMs) || 0;
      if (gap > 0 && account.lastUsedAt && t - account.lastUsedAt < gap) return false;
    }
    return true;
  }

  pick({ exclude, accountId } = {}) {
    const t = now();
    let list = this.store.accounts.filter((a) => this.available(a, exclude, t));
    if (accountId) list = list.filter((a) => a.id === accountId);
    if (!list.length) return null;
    const strategy = this.store.settings.poolStrategy || 'lru';
    if (strategy === 'rr') {
      // 按 id 稳定排序再取模，否则列表长度一变（有号在冷却）就会跳号
      list.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      this.rr = (this.rr + 1) % 1_000_000;
      return list[this.rr % list.length];
    }
    if (strategy === 'priority') {
      list.sort((a, b) => (b.priority || 0) - (a.priority || 0) || (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
      return list[0];
    }
    // lru：最久没用过的先上，天然摊平各账号消耗
    list.sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0) || (b.priority || 0) - (a.priority || 0));
    return list[0];
  }

  lock(account) {
    this.busy.add(account.id);
    account.lastUsedAt = now();
    account.activeSince = account.lastUsedAt;
    this.bumpDay(account);
    return this.lease(account);
  }

  lease(account) {
    let released = false;
    const startedAt = now();
    return {
      account,
      startedAt,
      release: (info = {}) => {
        if (released) return;
        released = true;
        const held = now() - startedAt;
        // 太短的样本（立刻失败）会把 ETA 拉低，剪掉
        if (held >= 50) {
          this._leaseSamples += 1;
          const w = this._leaseSamples <= 5 ? 0.4 : 0.25;
          this.avgLeaseMs = Math.round(this.avgLeaseMs * (1 - w) + held * w);
        }
        this.busy.delete(account.id);
        account.activeSince = 0;
        account.lastUsedAt = now();
        if (info.ok) {
          account.lastOkAt = now();
          account.failCount = 0;
          account.lastError = null;
          account.cooldownUntil = 0;
          account.lastLimit = null;
        } else if (info.cooldownMs || info.disable) {
          if (info.disable) {
            account.enabled = false;
            account.disabledReason = info.reason || '自动停用';
          }
          if (info.cooldownMs > 0) {
            // 冷却时间加抖动：固定 1.5s / 2s / 8s 的退避是最好认的机器人指纹，
            // 每个号节奏都一样等于告诉上游「这是同一个调度器」
            const st = this.stealth();
            account.cooldownUntil = now() + (st.enabled ? jitter(info.cooldownMs, st.cooldownJitter) : info.cooldownMs);
          }
          account.lastLimit = info.limit || info.code || null;
          account.lastError = {
            code: info.code || 'error',
            message: (info.reason || info.message || '').slice(0, 300),
            at: now(),
          };
          if (!info.disable) account.failCount = (account.failCount || 0) + 1;
        }
        this.store.save();
        this.pump();
      },
    };
  }

  // ── 队列容量估算 ──────────────────────────────────────
  // 还能干活的账号数（冷却中的也算，它们会回来；只是「不会再来」的才排除）
  capacity() {
    return this.store.accounts.filter((a) => a.enabled && !this.isExpired(a)).length;
  }

  queueDepth() {
    return this.waiters.length;
  }

  // 现在排到队尾（extra 个之后）大概多久能被服务。
  // 注意「全都在冷却」时不能只按队列深度算：号池此刻一个都不在跑，光是排队
  // 长度会算出 0，把请求骗进队列然后干等到超时。这时必须加上最快的号解冻时间。
  etaMs(extra = 0) {
    const cap = Math.max(1, this.capacity());
    const t = now();
    const queuePart = Math.ceil(((this.waiters.length + extra) / cap) * this.avgLeaseMs);
    const usable = this.store.accounts.filter(
      (a) => a.enabled && !this.isExpired(a) && !this.busy.has(a.id) && !((a.cooldownUntil || 0) > t),
    ).length;
    if (usable > 0 || this.busy.size > 0) return queuePart;
    const cooling = this.store.accounts
      .filter((a) => a.enabled && !this.isExpired(a) && (a.cooldownUntil || 0) > t)
      .map((a) => a.cooldownUntil - t);
    if (!cooling.length) return queuePart;
    return queuePart + Math.min(...cooling);
  }

  maxQueue() {
    const set = Number(this.store.settings.poolMaxQueue) || 0;
    if (set > 0) return set;
    // 自动值：每号 12 个位子。上限 1024——200 个号的话 12×200=2400 个挂起连接太重
    return Math.min(1024, Math.max(64, this.capacity() * 12));
  }

  async acquire({ exclude, accountId, timeoutMs, deadline } = {}) {
    // 队里有人的时候不要插队，否则新请求会抢走刚要释放的号，老 waiter 饿死
    if (!this.waiters.length) {
      const direct = this.pick({ exclude, accountId });
      if (direct) return this.lock(direct);
    }

    // 没有「将来可能可用」的账号就别干等了（比如全被停用/过期/排除）
    const candidates = this.store.accounts.filter(
      (a) => a.enabled && !this.isExpired(a) && !(exclude && exclude.has(a.id)) && (!accountId || a.id === accountId),
    );
    if (!candidates.length) {
      throw new NoAccountError('号池里没有已启用且未过期的账号，去后台「账号池」用 GitHub 登录添加');
    }

    const budget = Math.max(1000, timeoutMs ?? this.store.settings.poolWaitMs ?? 25000);
    const maxWait = deadline ? Math.max(0, Math.min(budget, deadline - now())) : budget;
    if (maxWait <= 0) throw new PoolTimeoutError('重试的总等待预算已经用完');

    // 准入控制：按当前队列深度和平均占用时长，这个请求还来得及吗
    const eta = this.etaMs(1);
    const queue = this.waiters.length;
    const cap = this.capacity();
    if (queue >= this.maxQueue()) {
      throw new PoolBusyError(`排队已满（${queue} 个在等，${cap} 个账号在轮转），请 ${Math.ceil(eta / 1000)}s 后重试`, {
        retryAfterMs: eta,
        queue,
        capacity: cap,
      });
    }
    if (eta > maxWait) {
      throw new PoolBusyError(
        `排到你这个位置预估要 ${Math.ceil(eta / 1000)}s，超过单次等待上限 ${Math.ceil(maxWait / 1000)}s，先拒掉让客户端稍后重试`,
        { retryAfterMs: eta, queue, capacity: cap },
      );
    }

    return new Promise((resolve, reject) => {
      const waiter = { exclude, accountId, resolve, reject, settled: false, enqueuedAt: now() };
      waiter.timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new PoolTimeoutError(`所有账号都在冷却/占用中，等了 ${Math.ceil(maxWait / 1000)}s 仍排不上`));
      }, maxWait);
      if (waiter.timer.unref) waiter.timer.unref();
      this.waiters.push(waiter);
      this.pump();
    });
  }

  // 当前可用的号，按策略排好序。pump() 每轮只算一次，
  // 以前是「每个 waiter 各自过一遍全部账号」——200 个号 × 2000 个 waiter
  // 就是每次账号释放要做 40 万次比较，直接卡死事件循环。
  candidates(t) {
    const list = [];
    for (const a of this.store.accounts) {
      if (!a.enabled) continue;
      if (this.busy.has(a.id)) continue;
      if (this.isExpired(a)) continue;
      if ((a.cooldownUntil || 0) > t) continue;
      list.push(a);
    }
    const strategy = this.store.settings.poolStrategy || 'lru';
    if (strategy === 'priority') {
      list.sort((a, b) => (b.priority || 0) - (a.priority || 0) || (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
    } else if (strategy === 'rr') {
      list.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      if (list.length > 1) {
        const off = this.rr % list.length;
        this.rr = (this.rr + 1) % 1_000_000;
        return list.slice(off).concat(list.slice(0, off));
      }
    } else {
      list.sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0) || (b.priority || 0) - (a.priority || 0));
    }
    return list;
  }

  pump() {
    if (!this.waiters.length) return;
    const list = this.candidates(now());
    if (!list.length) return;
    let idx = 0;
    let guard = 0;
    while (idx < this.waiters.length && list.length) {
      if (guard++ > 20000) break; // 防御：正常不会走到
      const waiter = this.waiters[idx];
      if (waiter.settled) {
        this.waiters.splice(idx, 1);
        continue;
      }
      // 给这个 waiter 找一个它没排除过的号
      let k = -1;
      for (let j = 0; j < list.length; j++) {
        const a = list[j];
        if (waiter.accountId && a.id !== waiter.accountId) continue;
        if (waiter.exclude && waiter.exclude.has(a.id)) continue;
        k = j;
        break;
      }
      // 队首挑不到就跳过它，别 break —— 它后面的人可能刚好能用
      if (k < 0) {
        idx += 1;
        continue;
      }
      const account = list.splice(k, 1)[0];
      waiter.settled = true;
      this.waiters.splice(idx, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(this.lock(account));
      // idx 不前进：后面的 waiter 顶到同一位置接着配
    }
  }

  // 立刻冷却某号（外部触发的场景，例如手动操作或 401）
  cooldown(account, ms, info = {}) {
    account.cooldownUntil = now() + ms;
    account.lastLimit = info.limit || null;
    account.lastError = { code: info.code || 'manual', message: info.reason || '', at: now() };
    this.store.save();
  }

  status() {
    const t = now();
    return this.store.accounts.map((a) => ({
      id: a.id,
      label: a.label,
      enabled: a.enabled,
      busy: this.busy.has(a.id),
      cooldownLeftMs: Math.max(0, (a.cooldownUntil || 0) - t),
      cooldownUntil: a.cooldownUntil || 0,
      lastLimit: a.lastLimit || null,
      lastError: a.lastError || null,
      lastUsedAt: a.lastUsedAt || 0,
      lastOkAt: a.lastOkAt || 0,
      failCount: a.failCount || 0,
      expiresAt: a.expiresAt || null,
      expired: this.isExpired(a),
      masked: a.tokenMasked,
      credits: a.me?.remaining_credits_today ?? a.me?.credits_remaining ?? null,
      allowance: a.me?.allowance ?? a.me?.daily_allowance ?? null,
      tier: a.me?.tier || a.tier || null,
      guest: Boolean(a.me?.guest ?? a.guest),
      note: a.note || '',
      priority: a.priority || 0,
      dayCount: a.dayKey === this.dayKeyAt(t) ? a.dayCount || 0 : 0,
      os: this.freepi?.clientShape ? this.freepi.clientShape(a).os : null,
      state: this.stateOf(a, t),
    }));
  }

  // 队列整体视图（给 /api/overview 和诊断用）
  queueInfo() {
    return {
      depth: this.waiters.length,
      max: this.maxQueue(),
      capacity: this.capacity(),
      inFlight: this.busy.size,
      avgLeaseMs: this.avgLeaseMs,
      etaMs: this.etaMs(0),
    };
  }

  stateOf(a, t) {
    if (!a.enabled) return 'disabled';
    if (this.isExpired(a)) return 'expired';
    if (this.busy.has(a.id)) return 'busy';
    if ((a.cooldownUntil || 0) > t) return 'cooling';
    return 'ready';
  }
}
