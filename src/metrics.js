// 运行时指标：内存滚动窗口，重启归零。
// store.js 里的日桶只有「总量」，给不了延迟分位、错误码分布、分钟级时间线 ——
// 而排查「为什么刚才那批请求慢了/挂了」正好需要这三样，所以单独攒一份。
import { now } from './util.js';

const MIN = 60_000;

/** 分位（输入必须已升序） */
export function pct(sorted, p) {
  if (!sorted || !sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

const emptyMinute = (t) => ({
  t,
  requests: 0,
  ok: 0,
  errors: 0,
  preflight: 0,
  promptTokens: 0,
  completionTokens: 0,
  costUsd: 0,
  msSum: 0,
  msMax: 0,
});

export class Metrics {
  constructor({ windowMs = 6 * 3600_000, maxSamples = 2000, maxLogs = 300 } = {}) {
    this.windowMs = windowMs;
    this.maxSamples = maxSamples;
    this.maxLogs = maxLogs;
    this.startedAt = now();

    this.minutes = new Map(); // minuteTs -> bucket
    this.samples = []; // 延迟环形缓冲（全部请求）
    this.okSamples = [];
    this.errors = new Map(); // code -> { code, count, lastAt, lastMessage, lastStatus, lastReqId, lastModel, lastAccount, source }
    this.statuses = new Map(); // status -> count
    this.models = new Map(); // model -> 聚合
    this.logCounts = new Map(); // `${level}|${msg}` -> { level, msg, count, lastAt }
    this.logs = []; // warn/error 环形缓冲
    this.total = 0;
    this.ok = 0;
    this.preflight = 0;
  }

  _push(arr, v) {
    arr.push(v);
    if (arr.length > this.maxSamples) arr.splice(0, arr.length - this.maxSamples);
  }

  /** 吃一条请求记录（openai.js 的 record() 产出） */
  record(rec) {
    const ts = rec.ts || now();
    // 预检/调度失败（拿错 key、模型没开放、号池空）不是上游故障，单独计数，
    // 否则一个客户端配错 key 就能把「服务健康度」刷成 50% 错误率。
    const isPreflight = rec.phase === 'preflight' || rec.phase === 'scheduling';
    this.total += 1;
    if (rec.ok) this.ok += 1;
    if (isPreflight) this.preflight += 1;

    if (rec.ms > 0) {
      this._push(this.samples, rec.ms);
      if (rec.ok) this._push(this.okSamples, rec.ms);
    }

    const t = Math.floor(ts / MIN) * MIN;
    let b = this.minutes.get(t);
    if (!b) {
      b = emptyMinute(t);
      this.minutes.set(t, b);
    }
    b.requests += 1;
    if (rec.ok) b.ok += 1;
    else b.errors += 1;
    if (isPreflight) b.preflight += 1;
    b.promptTokens += Number(rec.promptTokens) || 0;
    b.completionTokens += Number(rec.completionTokens) || 0;
    b.costUsd = +(b.costUsd + (Number(rec.costUsd) || 0)).toFixed(8);
    if (rec.ms > 0) {
      b.msSum += rec.ms;
      b.msMax = Math.max(b.msMax, rec.ms);
    }

    const status = Number(rec.status) || 0;
    if (status) this.statuses.set(status, (this.statuses.get(status) || 0) + 1);

    const model = rec.model || 'unknown';
    let m = this.models.get(model);
    if (!m) {
      m = { model, requests: 0, errors: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, msSum: 0, msMax: 0 };
      this.models.set(model, m);
    }
    m.requests += 1;
    if (!rec.ok) m.errors += 1;
    m.promptTokens += Number(rec.promptTokens) || 0;
    m.completionTokens += Number(rec.completionTokens) || 0;
    m.costUsd = +(m.costUsd + (Number(rec.costUsd) || 0)).toFixed(8);
    if (rec.ms > 0) {
      m.msSum += rec.ms;
      m.msMax = Math.max(m.msMax, rec.ms);
    }

    if (!rec.ok) {
      this.bumpError(rec.error || (status ? `http_${status}` : 'unknown_error'), {
        at: ts,
        status,
        message: rec.errorMessage || '',
        reqId: rec.reqId || null,
        model,
        account: rec.accountLabel || null,
        source: rec.phase || 'chat',
      });
    }
    this.prune();
    return this;
  }

  bumpError(code, { at = now(), status = 0, message = '', reqId = null, model = null, account = null, source = 'chat' } = {}) {
    let e = this.errors.get(code);
    if (!e) {
      e = { code, count: 0, firstAt: at, lastAt: 0, lastStatus: 0, lastMessage: '', lastReqId: null, lastModel: null, lastAccount: null, source, statuses: {} };
      this.errors.set(code, e);
    }
    e.count += 1;
    e.lastAt = at;
    if (status) {
      e.lastStatus = status;
      e.statuses[status] = (e.statuses[status] || 0) + 1;
    }
    if (message) e.lastMessage = String(message).slice(0, 300);
    if (reqId) e.lastReqId = reqId;
    if (model) e.lastModel = model;
    if (account) e.lastAccount = account;
    e.source = source;
    return e;
  }

  /** 只攒 warn/error，info 太多会把有用的淹掉 */
  fromLog(entry) {
    if (!entry || entry.level === 'info') return;
    const k = `${entry.level}|${entry.msg}`;
    let c = this.logCounts.get(k);
    if (!c) {
      c = { level: entry.level, msg: entry.msg, count: 0, lastAt: 0 };
      this.logCounts.set(k, c);
    }
    c.count += 1;
    c.lastAt = entry.ts;
    this.logs.push({ seq: entry.seq, ts: entry.ts, level: entry.level, msg: entry.msg, meta: entry.meta || null });
    if (this.logs.length > this.maxLogs) this.logs.splice(0, this.logs.length - this.maxLogs);
  }

  prune(t = now()) {
    const cutoff = t - this.windowMs;
    for (const k of this.minutes.keys()) if (k < cutoff) this.minutes.delete(k);
    const lcut = t - 24 * 3600_000;
    for (const [code, e] of this.errors) if (e.lastAt < lcut) this.errors.delete(code);
  }

  latencyStats() {
    const all = [...this.samples].sort((a, b) => a - b);
    const good = [...this.okSamples].sort((a, b) => a - b);
    const sum = all.reduce((a, b) => a + b, 0);
    return {
      count: all.length,
      avgMs: all.length ? Math.round(sum / all.length) : 0,
      p50: pct(all, 50),
      p90: pct(all, 90),
      p95: pct(all, 95),
      p99: pct(all, 99),
      maxMs: all.length ? all[all.length - 1] : 0,
      okCount: good.length,
      okP95: pct(good, 95),
    };
  }

  minutesList(n = 60) {
    this.prune();
    const t = Math.floor(now() / MIN) * MIN;
    const out = [];
    for (let i = n - 1; i >= 0; i--) {
      const k = t - i * MIN;
      const b = this.minutes.get(k);
      out.push(
        b
          ? { ...b, avgMs: b.requests ? Math.round(b.msSum / Math.max(1, b.requests)) : 0 }
          : { ...emptyMinute(k), avgMs: 0, empty: true },
      );
    }
    return out;
  }

  errorsTop(n = 10, sinceMs = 0) {
    const cutoff = sinceMs ? now() - sinceMs : 0;
    return [...this.errors.values()]
      .filter((e) => e.lastAt >= cutoff)
      .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
      .slice(0, n)
      .map((e) => ({ ...e }));
  }

  statusStats() {
    return [...this.statuses.entries()].sort((a, b) => b[1] - a[1]).map(([status, count]) => ({ status: Number(status), count }));
  }

  modelStats() {
    return [...this.models.values()]
      .sort((a, b) => b.requests - a.requests)
      .map((m) => ({ ...m, avgMs: m.requests ? Math.round(m.msSum / m.requests) : 0, errorRate: m.requests ? +(m.errors / m.requests).toFixed(4) : 0 }));
  }

  logTop(n = 10) {
    return [...this.logCounts.values()].sort((a, b) => b.count - a.count).slice(0, n);
  }

  /** 最近窗口内的错误率（诊断用）；chatErrorRate 才是「服务健康度」 */
  recent(windowMs = 15 * 60_000) {
    const cutoff = now() - windowMs;
    let requests = 0;
    let ok = 0;
    let errors = 0;
    let preflight = 0;
    for (const b of this.minutes.values()) {
      if (b.t < Math.floor(cutoff / MIN) * MIN) continue;
      requests += b.requests;
      ok += b.ok;
      errors += b.errors;
      preflight += b.preflight || 0;
    }
    const chatRequests = requests - preflight;
    const chatErrors = errors - preflight;
    return {
      windowMs,
      requests,
      ok,
      errors,
      preflight,
      errorRate: requests ? +(errors / requests).toFixed(4) : 0,
      chatRequests,
      chatErrors,
      chatErrorRate: chatRequests ? +(chatErrors / chatRequests).toFixed(4) : 0,
    };
  }

  snapshot() {
    return {
      startedAt: this.startedAt,
      windowMs: this.windowMs,
      total: this.total,
      ok: this.ok,
      preflight: this.preflight,
      errorRate: this.total ? +((this.total - this.ok) / this.total).toFixed(4) : 0,
      latency: this.latencyStats(),
      recent: this.recent(),
      statuses: this.statusStats(),
      errors: this.errorsTop(20),
      models: this.modelStats(),
      logTop: this.logTop(10),
    };
  }
}
