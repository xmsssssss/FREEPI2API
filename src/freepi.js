// free-pi 上游客户端。协议依据：free-pi-cli@0.6.30 反解（见 MATERIALS.md 第 1 节）。
import { maskToken, now, sleep } from './util.js';
import { personaFor, jitter, randBetween, DEFAULTS as STEALTH_DEFAULTS } from './stealth.js';
import { proxyFetch } from './netproxy.js';

const IMP_HOST_OK = /(^|\.)trygravity\.(ai|com)$/;

export class FreepiError extends Error {
  constructor(message, { status = 0, code = 'upstream_error', body = null, retryAfter = 0 } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

export class Freepi {
  constructor({ store, log }) {
    this.store = store;
    this.log = log;
    this._catalog = null;
    this._catalogAt = 0;
  }

  get baseUrl() {
    return (this.store.settings.freepiBaseUrl || 'https://api.freepi.ai').replace(/\/+$/, '');
  }

  url(path) {
    return this.baseUrl + path;
  }

  // ── 版本 / 模型目录 ─────────────────────────────────────
  async catalog({ force = false } = {}) {
    const ttl = 5 * 60 * 1000;
    if (!force && this._catalog && now() - this._catalogAt < ttl) return this._catalog;
    const res = await fetch(this.url('/client-version'), {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      if (this._catalog) return this._catalog; // 网络抖动时用旧缓存
      throw new FreepiError(`client-version ${res.status}`, { status: res.status, code: 'catalog_failed' });
    }
    const json = await res.json();
    this._catalog = json;
    this._catalogAt = now();
    const s = this.store.settings;
    if (json.latest && s.clientVersion !== json.latest) {
      s.clientVersion = json.latest;
      this.store.save();
    }
    if (json.min && s.clientVersionLearned) {
      const cmp = (a, b) => {
        const pa = String(a).split('.').map(Number);
        const pb = String(b).split('.').map(Number);
        for (let i = 0; i < 3; i++) {
          if ((pa[i] || 0) > (pb[i] || 0)) return 1;
          if ((pa[i] || 0) < (pb[i] || 0)) return -1;
        }
        return 0;
      };
      if (cmp(s.clientVersion, json.min) < 0) {
        this.log.warn('上游要求更高的 client-version，已跟随', { min: json.min, ours: s.clientVersion });
        s.clientVersion = json.latest || json.min;
        this.store.save();
      }
    }
    s.clientVersionLearned = true;
    return this._catalog;
  }

  async models() {
    const cat = await this.catalog();
    const list = Array.isArray(cat.models) ? cat.models : [];
    // unavailable 的（参考实现会过滤）不对外暴露
    return list.filter((m) => m && m.id && !m.unavailable);
  }

  clientVersionHeader() {
    return this.store.settings.clientVersion || '0.6.29';
  }

  // ── 登录：GitHub device flow ────────────────────────────
  async startDevice() {
    const res = await fetch(this.url('/auth/github/device'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ poll_secret: true }),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* ignore */
    }
    if (!res.ok || !json?.session_id) {
      throw new FreepiError(`device start 失败 HTTP ${res.status}`, { status: res.status, code: 'device_failed', body: text.slice(0, 400) });
    }
    return json;
  }

  async submitConsent(sessionId) {
    const res = await fetch(this.url('/auth/consent'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId, consent_version: this.store.settings.consentVersion || '4' }),
      signal: AbortSignal.timeout(20000),
    });
    return { ok: res.ok, status: res.status, text: (await res.text()).slice(0, 300) };
  }

  // 轮询换取 JWT：{token} | {pending:true}
  async pollToken(sessionId) {
    const s = this.store.settings;
    const res = await fetch(this.url('/auth/token'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session_id: sessionId,
        timezone: s.timezone || 'Asia/Shanghai',
        locale: s.locale || 'zh-CN',
      }),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* ignore */
    }
    if (json?.token) return { token: json.token, raw: json };
    if (json?.code === 'consent_required') {
      const c = await this.submitConsent(sessionId);
      this.log.info('补交同意书', { ok: c.ok, status: c.status });
      return { pending: true, consent: true };
    }
    if (res.status === 429 || json?.code === 'authorization_pending' || json?.error === 'authorization_pending') {
      return { pending: true };
    }
    if (!res.ok) {
      if (json?.error === 'slow_down') return { pending: true, slowDown: true };
      throw new FreepiError(json?.message || `token 轮询 HTTP ${res.status}`, {
        status: res.status,
        code: json?.code || 'token_failed',
        body: text.slice(0, 400),
      });
    }
    return { pending: true };
  }

  // ── 登录：浏览器连接（用已登录 freepi.ai 的浏览器一键授权）──
  // 比 device flow 省事：不用在 GitHub 再输设备码，浏览器里点一下授权即可。
  // POST /auth/connect/start → {session_id, poll_secret, confirm_code, connect_url, expires_in, interval}
  async startConnect() {
    const s = this.store.settings;
    const res = await fetch(this.url('/auth/connect/start'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client-version': this.clientVersionHeader() },
      body: JSON.stringify({
        consent_version: s.consentVersion || '4',
        client: { os: 'win32', cli_version: this.clientVersionHeader() },
      }),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* ignore */
    }
    if (!res.ok || !json?.session_id || !json?.poll_secret) {
      throw new FreepiError(`connect start 失败 HTTP ${res.status}`, {
        status: res.status,
        code: 'connect_failed',
        body: text.slice(0, 400),
      });
    }
    return json;
  }

  // POST /auth/connect/poll {session_id, poll_secret} → {status:"pending"} | {token}
  async pollConnect(sessionId, pollSecret) {
    const res = await fetch(this.url('/auth/connect/poll'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client-version': this.clientVersionHeader() },
      body: JSON.stringify({ session_id: sessionId, poll_secret: pollSecret }),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* ignore */
    }
    if (json?.token) return { token: json.token, raw: json };
    if (json?.status === 'pending' || json?.pending === true) {
      return { pending: true, opened: json.opened === true };
    }
    if (json?.code === 'consent_required') {
      const c = await this.submitConsent(sessionId);
      this.log.info('补交同意书', { ok: c.ok, status: c.status });
      return { pending: true, consent: true };
    }
    if (json?.code === 'denied' || res.status === 403) {
      throw new FreepiError('浏览器端拒绝了这次授权', { status: res.status, code: 'denied', body: text.slice(0, 300) });
    }
    if (json?.code === 'expired' || res.status === 410) {
      throw new FreepiError('连接会话已过期，请重新生成', { status: res.status, code: 'expired', body: text.slice(0, 300) });
    }
    if (json?.code === 'already_used' || res.status === 409) {
      throw new FreepiError('这个连接会话已被用过（JWT 一次性发放），请重新生成', {
        status: res.status,
        code: 'already_used',
        body: text.slice(0, 300),
      });
    }
    if (!res.ok) {
      throw new FreepiError(json?.message || `connect poll HTTP ${res.status}`, {
        status: res.status,
        code: json?.code || 'connect_poll_failed',
        body: text.slice(0, 400),
      });
    }
    return { pending: true };
  }

  // ── 账号信息 ────────────────────────────────────────────
  async me(account) {
    const res = await this.authed(account, '/me', { method: 'GET' });
    if (!res.ok) throw await this.toError(res, 'me');
    return res.json();
  }

  async resetSession(account) {
    try {
      const res = await this.authed(account, '/session/reset', { method: 'POST', body: '{}' });
      const text = await res.text();
      return { ok: res.ok, status: res.status, text: text.slice(0, 300) };
    } catch (e) {
      return { ok: false, status: 0, text: e.message };
    }
  }

  // ── 广告曝光（不曝光会被 403 ads_required 停掉免费额度）────
  async ensureAds(account, { force = false } = {}) {
    const base = Math.max(60, this.store.settings.adImpressionTtlSec || 900) * 1000;
    const st = this.stealthOpts();
    // TTL 按号自己的节奏浮动。整齐地每 900s 打一次曝光，等于给上游一条
    // 完全对齐的心跳线——95 个号还都对齐，一眼就是同一个调度器。
    const ttl = st.enabled ? jitter(base, st.adsTtlJitter) : base;
    if (!force && account.adsAt && now() - account.adsAt < ttl) return true;
    const ok = await this.warmAds(account);
    if (ok) {
      account.adsAt = now();
      this.store.save();
    }
    return ok;
  }

  async warmAds(account) {
    try {
      const ad = await this.adsNext(account, 'banner');
      if (!ad) {
        // 204 / 无广告位也算曝光链路健康
        account.adsAt = now();
        return true;
      }
      const impFired = await this.fireImpUrl(ad.imp_url, account);
      await this.postImpression(account, ad, impFired);
      // 固定 350ms 再发 chat 也是规律：让它在一个区间里随机
      const st = this.stealthOpts();
      await sleep(st.enabled ? randBetween(220, 900) : 350);
      return true;
    } catch (e) {
      this.log.warn('广告曝光失败', { account: account.label, err: e.message });
      return false;
    }
  }

  async adsNext(account, slot = 'banner') {
    // 每个号一套固定的 os/arch 人格。容器里 process.platform 恒为 linux，
    // 95 个号全报 linux/x64 —— 这本身就是"同一台机器在跑"的明牌。
    const p = this.clientShape(account);
    const res = await this.authed(account, `/ads/next?slot=${encodeURIComponent(slot)}`, {
      method: 'GET',
      headers: {
        'x-client-os': p.os,
        'x-client-arch': p.arch,
        'x-ad-layout': '2',
        'x-client-timezone': this.store.settings.timezone || 'Asia/Shanghai',
        'x-client-locale': this.store.settings.locale || 'zh-CN',
      },
      ads: true,
    });
    if (res.status === 204) return null;
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    return json && json.ad_id ? json : null;
  }

  async postImpression(account, ad, impFired) {
    const body = JSON.stringify({ ad_id: ad.ad_id, click_token: ad.click_token, ...(impFired ? { imp_fired: true } : {}) });
    const res = await this.authed(account, '/ads/impression', { method: 'POST', body, ads: true }).catch(() => null);
    if (res && !res.ok) this.log.warn('impression 上报失败', { status: res.status });
    return res?.ok ?? false;
  }

  async fireImpUrl(url, account) {
    if (!url) return false;
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:' || !IMP_HOST_OK.test(u.hostname)) return false;
      const port = Number(account?.proxyPort) || 0;
      const opts = { method: 'GET', signal: AbortSignal.timeout(3000) };
      // 曝光回连也走这个号的出口：同一个号的 chat 和曝光来自不同 IP，反而更可疑
      const host = this.store.settings.mihomo?.proxyHost || '127.0.0.1';
      const p = port > 0 ? proxyFetch(url, opts, { host, port }) : fetch(url, opts);
      p.catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  // ── 聊天 ────────────────────────────────────────────────
  chat(account, payload, { signal } = {}) {
    const timeout = AbortSignal.timeout(this.store.settings.requestTimeoutMs || 240000);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return this.authed(
      account,
      '/v1/chat/completions',
      { method: 'POST', body: JSON.stringify(payload), signal: sig },
      { raw: true },
    );
  }

  // ── 拟人化 ──────────────────────────────────────────────
  stealthOpts() {
    return { ...STEALTH_DEFAULTS, ...(this.store.settings.stealth || {}) };
  }

  // 这个号「看起来像」什么机器。同一个 accountId 永远同一套，重启不变。
  clientShape(account) {
    if (!this.stealthOpts().enabled) return { os: process.platform, arch: process.arch };
    return personaFor(account?.id);
  }

  // ── 底层请求 ────────────────────────────────────────────
  authed(account, path, init = {}, { raw = false } = {}) {
    const headers = {
      authorization: `Bearer ${account.token}`,
      'content-type': 'application/json',
      'x-session-id': account.sessionId,
      'x-client-version': this.clientVersionHeader(),
      ...(init.headers || {}),
    };
    const opts = { ...init, headers, signal: init.signal || AbortSignal.timeout(30000) };
    // 这个号绑了 mihomo 的本地端口就走那个出口，否则直连
    const port = Number(account?.proxyPort) || 0;
    if (port > 0) {
      const host = this.store.settings.mihomo?.proxyHost || '127.0.0.1';
      return proxyFetch(this.url(path), opts, { host, port });
    }
    return fetch(this.url(path), opts);
  }

  async toError(res, label) {
    const text = await res.text().catch(() => '');
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* ignore */
    }
    const code = json?.code || json?.error?.code || `http_${res.status}`;
    const retryAfter = Number(res.headers.get('retry-after') || 0) * 1000;
    return new FreepiError(json?.message || `${label} HTTP ${res.status}`, {
      status: res.status,
      code,
      body: text.slice(0, 600),
      retryAfter,
    });
  }

  // 上游错误 → 冷却策略
  classify(err) {
    const cd = this.store.settings.cooldown || {};
    const code = err.code || '';
    const status = err.status || 0;
    // retryable：换个账号还可能成功；fatal：换号也没用，直接把上游的结论告诉客户端
    const base = { code, status, retryable: true, fatal: false, cooldownMs: cd.server || 8000, disable: false, warm: false, limit: null };

    if (status === 401 || code === 'unauthorized' || code === 'invalid_token') {
      return { ...base, retryable: false, disable: true, cooldownMs: 0, reason: 'token 失效，需要重新登录' };
    }

    // 业务级拒绝：账号没毛病，是这个模型/这条路走不通，重试只会把好号全拖进冷却
    if (code === 'model_requires_credits') {
      return {
        ...base,
        fatal: true,
        retryable: false,
        cooldownMs: 0,
        status: 402,
        reason: '该模型需要付费额度（premium credits），号池里的免费号用不了',
      };
    }
    if (code === 'model_not_found' || code === 'invalid_model' || code === 'unknown_model') {
      return { ...base, fatal: true, retryable: false, cooldownMs: 0, status: 400, reason: '上游不认识这个模型' };
    }
    if (code === 'context_length_exceeded' || code === 'context_too_long' || status === 413) {
      return { ...base, fatal: true, retryable: false, cooldownMs: 0, status: 400, reason: '上下文超过模型上限' };
    }

    // 账号被上游拉去审查：账号级问题，不是请求级。必须把这个号摘出池子，
    // 否则会被当作"无罪"放回 ready，客户端每次重试都撞同一个 403。
    // 放在广告闸之前：403 但文案明确说 under review 时，别误判成广告曝光不足。
    if (code === 'account_review' || code === 'account_under_review' || /account is under review/i.test(err.message || '')) {
      return {
        ...base,
        cooldownMs: cd.account_review || 24 * 3600 * 1000,
        limit: 'account_review',
        disable: true,
        reason: '账号被上游拉去审查（account under review），需人工处理后重新启用',
      };
    }

    // 广告闸：只有明确是 ads 相关，或者 403 没有更具体的 code 时才算
    if (code === 'ads_required' || code === 'ads_paused' || (status === 403 && !code)) {
      return { ...base, cooldownMs: cd.ads_required || 2000, warm: true, limit: 'ads_required', reason: '广告曝光不足，重新打曝光后重试' };
    }
    if (code === 'concurrent') {
      return { ...base, cooldownMs: cd.concurrent || 1500, limit: 'concurrent', reason: '账号单并发占用' };
    }
    if (code === 'concurrent_session') {
      return { ...base, cooldownMs: cd.concurrent_session || 2000, limit: 'concurrent_session', reason: '会话坑占满' };
    }
    if (code === 'hourly_ceiling') {
      return { ...base, cooldownMs: err.retryAfter || cd.hourly_ceiling || 300000, limit: 'hourly_ceiling', reason: '小时上限' };
    }
    if (code === 'daily_cap' || code === 'global_cap' || code === 'rolling_cap') {
      return { ...base, cooldownMs: err.retryAfter || cd[code] || 3600000, limit: code, reason: '额度上限' };
    }
    if (code === 'credits_exhausted') {
      return { ...base, cooldownMs: cd.credits_exhausted || 6 * 3600 * 1000, limit: 'credits_exhausted', reason: '额度耗尽' };
    }
    if (code === 'guest_allowance') {
      return { ...base, cooldownMs: 3600000, limit: 'guest_allowance', reason: '游客试用用尽' };
    }
    if (code === 'consent_required') {
      return { ...base, cooldownMs: 0, warm: true, limit: 'consent', reason: '需要重新接受同意书' };
    }
    if (status === 429) {
      return { ...base, cooldownMs: err.retryAfter || cd.hourly_ceiling || 300000, limit: 'queue_wait', reason: '上游限流' };
    }
    if (status === 402) {
      return { ...base, fatal: true, retryable: false, cooldownMs: 0, reason: '需要付费额度' };
    }
    if (status >= 500) {
      return { ...base, cooldownMs: cd.server || 8000, limit: 'server', reason: '上游 5xx' };
    }
    if (status === 0 || err.name === 'TimeoutError' || /aborted|timeout/i.test(err.message || '')) {
      return { ...base, cooldownMs: cd.timeout || 6000, limit: 'timeout', reason: '请求超时' };
    }
    if (status >= 400 && status < 500) {
      // 其余 4xx 是客户端的问题（参数/格式/内容审查），换号重试无意义
      return { ...base, fatal: true, retryable: false, cooldownMs: 0, reason: err.message || `上游 ${status}` };
    }
    return { ...base, cooldownMs: 3000, reason: err.message || '未知错误' };
  }
}

// 判断「假 200」：上游额度被广告闸住时会返回 200 + 空 content + prompt_tokens 0
export function looksFake200(json) {
  if (!json || typeof json !== 'object') return false;
  const u = json.usage || {};
  const choice = json.choices?.[0] || {};
  const msg = choice.message || {};
  const content = typeof msg.content === 'string' ? msg.content : '';
  const reasoning = msg.reasoning_content || '';
  return Number(u.prompt_tokens || 0) === 0 && Number(u.completion_tokens || 0) === 0 && !content && !reasoning;
}
