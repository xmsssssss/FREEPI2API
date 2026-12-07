// 管理后台 API。所有 /api/* 都要求 admin 会话（除 setup/login/health）。
import {
  createRouter,
  sendJson,
  sendError,
  sendText,
  readJson,
  parseCookies,
  setCookie,
  clearCookie,
  hashPassword,
  verifyPassword,
  randomToken,
  clientIp,
  now,
  dayKey,
  uuid,
} from './util.js';
import { classifyCredential, splitCandidates } from './token.js';
import { annotate, MODEL_POLICIES, normalizePolicy } from './models.js';
import { DEFAULTS as STEALTH_DEFAULTS } from './stealth.js';
import { MIHOMO_DEFAULTS } from './mihomo.js';

const COOKIE = 'fp2a_session';

function sanitizeAccount(a) {
  return {
    id: a.id,
    label: a.label,
    enabled: a.enabled,
    masked: a.tokenMasked,
    fingerprint: a.fingerprint,
    sessionIdMasked: a.sessionId ? a.sessionId.slice(0, 8) + '…' : null,
    note: a.note || '',
    priority: a.priority || 0,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    expiresAt: a.expiresAt,
    expired: Boolean(a.expiresAt && a.expiresAt - 60_000 < now()),
    lastUsedAt: a.lastUsedAt || 0,
    lastOkAt: a.lastOkAt || 0,
    lastLimit: a.lastLimit || null,
    lastError: a.lastError || null,
    failCount: a.failCount || 0,
    cooldownUntil: a.cooldownUntil || 0,
    disabledReason: a.disabledReason || '',
    dayKey: a.dayKey || null,
    dayCount: a.dayCount || 0,
    proxyPort: Number(a.proxyPort) || 0,
    proxyNode: a.proxyNode || null,
    me: a.me || null,
    lastMeAt: a.lastMeAt || 0,
    source: a.source || 'device',
  };
}

/** 拒绝原因里回显用的安全摘要：cookie 串只显示字段名，JWT 只显示头部。 */
function previewOf(input) {
  const s = String(input ?? '').trim();
  if (s.includes('=') && s.includes(';')) {
    const keys = s
      .split(';')
      .map((p) => p.split('=')[0].trim())
      .filter(Boolean);
    return `cookie[${keys.slice(0, 6).join(', ')}${keys.length > 6 ? `, +${keys.length - 6}` : ''}]`;
  }
  if (s.length > 28) return `${s.slice(0, 20)}…(${s.length} 字符)`;
  return s;
}

export function buildAdminApi(ctx) {
  const { store, freepi, pool, log, sessions, loginGuard } = ctx;
  const r = createRouter();

  const settingsSafe = () => {
    const s = store.settings;
    return {
      freepiBaseUrl: s.freepiBaseUrl,
      clientVersion: s.clientVersion,
      defaultModel: s.defaultModel,
      allowUnknownModels: s.allowUnknownModels,
      modelPolicy: normalizePolicy(s.modelPolicy),
      modelOverrides: s.modelOverrides || {},
      poolStrategy: s.poolStrategy,
      adImpressionTtlSec: s.adImpressionTtlSec,
      requestTimeoutMs: s.requestTimeoutMs,
      poolWaitMs: s.poolWaitMs,
      poolMaxQueue: s.poolMaxQueue || 0,
      retryBudgetMs: s.retryBudgetMs || 0,
      maxAttempts: s.maxAttempts,
      captureStreamUsage: s.captureStreamUsage,
      conversationAffinity: s.conversationAffinity !== false,
      affinityTtlMin: s.affinityTtlMin || 120,
      affinityMax: s.affinityMax || 5000,
      sessionTtlHours: s.sessionTtlHours,
      statsDays: s.statsDays,
      requestRetention: s.requestRetention,
      cooldown: s.cooldown,
      stealth: { ...STEALTH_DEFAULTS, ...(s.stealth || {}) },
      mihomo: { ...MIHOMO_DEFAULTS, ...(s.mihomo || {}) },
      timezone: s.timezone || 'Asia/Shanghai',
      locale: s.locale || 'zh-CN',
    };
  };

  function auth(req) {
    const token = parseCookies(req)[COOKIE];
    if (!token) return null;
    const s = sessions.get(token);
    if (!s) return null;
    if (s.expiresAt < now()) {
      sessions.delete(token);
      return null;
    }
    return s;
  }

  function requireAdmin(req, res) {
    const s = auth(req);
    if (!s) {
      sendError(res, 401, '未登录或会话已过期', 'unauthorized');
      return null;
    }
    return s;
  }

  const need = (fn) => async (req, res, params) => {
    try {
      await fn(req, res, params);
    } catch (e) {
      const status = e.statusCode || e.status || 500;
      if (status >= 500) log.error('API 异常', { err: e.message, path: req.url });
      sendError(res, status, e.message || '内部错误', e.code || null);
    }
  };

  // ── 认证 ────────────────────────────────────────────────
  r.get('/healthz', need(async (req, res) => {
    sendJson(res, 200, { ok: true, uptime: Math.floor(process.uptime()), accounts: store.accounts.length });
  }));

  r.post('/api/auth/setup', need(async (req, res) => {
    if (store.data.admin.password) return sendError(res, 409, '管理员密码已设置', 'already_setup');
    const { password } = await readJson(req);
    if (!password || String(password).length < 6) return sendError(res, 400, '密码至少 6 位', 'weak_password');
    store.data.admin.password = hashPassword(password);
    store.data.admin.mustSetPassword = false;
    store.data.admin.createdAt = now();
    store.save();
    store.audit('admin.setup', { ip: clientIp(req) }, clientIp(req));
    sendJson(res, 200, { ok: true });
  }));

  r.post('/api/auth/login', need(async (req, res) => {
    const ip = clientIp(req);
    const guard = loginGuard.get(ip) || { fails: 0, until: 0 };
    if (guard.until > now()) return sendError(res, 429, `尝试过多，请 ${Math.ceil((guard.until - now()) / 1000)}s 后再试`, 'too_many_attempts');

    const { password } = await readJson(req);
    if (!store.data.admin.password) return sendError(res, 428, '还没有设置管理员密码', 'setup_required');
    if (!verifyPassword(password, store.data.admin.password)) {
      guard.fails += 1;
      if (guard.fails >= 5) {
        guard.until = now() + 60_000;
        guard.fails = 0;
      }
      loginGuard.set(ip, guard);
      store.audit('admin.login_fail', { ip }, ip);
      return sendError(res, 401, '密码不正确', 'bad_password');
    }
    loginGuard.delete(ip);
    const token = randomToken(32);
    const ttl = (store.settings.sessionTtlHours || 168) * 3600 * 1000;
    sessions.set(token, { createdAt: now(), expiresAt: now() + ttl, ip });
    setCookie(res, COOKIE, token, { maxAge: ttl / 1000 });
    store.audit('admin.login', { ip }, ip);
    sendJson(res, 200, { ok: true });
  }));

  r.post('/api/auth/logout', need(async (req, res) => {
    const token = parseCookies(req)[COOKIE];
    if (token) sessions.delete(token);
    clearCookie(res, COOKIE);
    sendJson(res, 200, { ok: true });
  }));

  r.get('/api/auth/me', need(async (req, res) => {
    const s = auth(req);
    if (!s) return sendError(res, 401, '未登录', 'unauthorized');
    sendJson(res, 200, { ok: true, expiresAt: s.expiresAt, needsSetup: !store.data.admin.password });
  }));

  r.post('/api/auth/password', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const { current, next } = await readJson(req);
    if (!verifyPassword(current, store.data.admin.password)) return sendError(res, 400, '当前密码不正确', 'bad_password');
    if (!next || String(next).length < 6) return sendError(res, 400, '新密码至少 6 位', 'weak_password');
    store.data.admin.password = hashPassword(next);
    sessions.clear();
    clearCookie(res, COOKIE);
    store.save();
    sendJson(res, 200, { ok: true, relogin: true });
  }));

  // ── 概览 ────────────────────────────────────────────────
  r.get('/api/overview', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const st = store.stats;
    const today = st.byDay[dayKey()] || { requests: 0, ok: 0, errors: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 };
    const poolStatus = pool.status();
    sendJson(res, 200, {
      ok: true,
      now: now(),
      uptime: Math.floor(process.uptime()),
      accounts: {
        total: store.accounts.length,
        enabled: store.accounts.filter((a) => a.enabled).length,
        ready: poolStatus.filter((a) => a.state === 'ready').length,
        cooling: poolStatus.filter((a) => a.state === 'cooling').length,
        busy: poolStatus.filter((a) => a.state === 'busy').length,
        disabled: poolStatus.filter((a) => a.state === 'disabled').length,
        expired: poolStatus.filter((a) => a.state === 'expired').length,
        // 队列看着像 0 的话其实后台在偷偷排队，前端要能看到
        queue: pool.queueDepth(),
        pool: poolStatus,
      },
      concurrency: pool.queueInfo(),
      // 会话亲和命中率：偏低说明总在换号，迟早撞「对话属于另一个账号」
      affinity: ctx.affinity?.stats?.() || null,
      keys: store.keys.length,
      today,
      totals: st.totals,
      waiting: pool.waiters.length,
      catalog: {
        clientVersion: store.settings.clientVersion,
        latest: freepi._catalog?.latest || null,
        min: freepi._catalog?.min || null,
        models: Array.isArray(freepi._catalog?.models) ? freepi._catalog.models.length : 0,
        enabled: annotate(freepi._catalog?.models || [], store.settings).filter((m) => m.enabled).length,
        policy: normalizePolicy(store.settings.modelPolicy),
        defaultModel: freepi._catalog?.default_model || store.settings.defaultModel,
      },
      settings: settingsSafe(),
    });
  }));

  // ── 账号 ────────────────────────────────────────────────
  r.get('/api/accounts', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    sendJson(res, 200, { ok: true, accounts: store.accounts.map(sanitizeAccount), pool: pool.status() });
  }));

  r.post('/api/accounts/device/start', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const dev = await freepi.startDevice();
    store.audit('account.device_start', { sessionId: String(dev.session_id).slice(0, 8) }, clientIp(req));
    sendJson(res, 200, {
      ok: true,
      sessionId: dev.session_id,
      userCode: dev.user_code,
      verificationUri: dev.verification_uri,
      verificationUriComplete: dev.verification_uri_complete,
      interval: dev.interval || 5,
      expiresIn: dev.expires_in || 900,
    });
  }));

  r.post('/api/accounts/device/poll', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const { sessionId, label, note } = await readJson(req);
    if (!sessionId) return sendError(res, 400, '缺少 sessionId', 'bad_request');
    const result = await freepi.pollToken(sessionId);
    if (!result.token) return sendJson(res, 200, { ok: true, pending: true, consent: Boolean(result.consent) });

    const { account, duplicate } = store.addAccount({ token: result.token, label, note, source: 'device' });
    try {
      const me = await freepi.me(account);
      account.me = me;
      account.lastMeAt = now();
      account.guest = Boolean(me?.guest);
      account.tier = me?.tier || null;
      store.save();
    } catch (e) {
      log.warn('登录后拉 /me 失败', { err: e.message });
    }
    store.audit('account.add', { id: account.id, duplicate }, clientIp(req));
    sendJson(res, 200, { ok: true, token: account.tokenMasked, account: sanitizeAccount(account), duplicate });
  }));

  r.post('/api/accounts/import', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    // 前端既可能发 {payload:"..."}（原始文本）也可能发数组/对象
    const raw = body?.payload !== undefined ? body.payload : body;
    const candidates = splitCandidates(raw);
    if (!candidates.length) {
      return sendError(res, 400, '没解析出任何候选凭证（支持 JSON 数组、{"tokens":[...]}、每行一个、或整串 cookie）', 'bad_request');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const added = [];
    const skipped = [];
    const rejected = [];
    let i = store.accounts.length;
    for (const c of candidates) {
      const v = classifyCredential(c, { nowSec });
      if (!v.ok) {
        rejected.push({ kind: v.kind, reason: v.reason, preview: previewOf(c) });
        continue;
      }
      i += 1;
      const { account, duplicate } = store.addAccount({
        token: v.value,
        label: `导入账号 ${i}`,
        note: v.note || '',
        source: 'import',
      });
      if (duplicate) skipped.push(account.id);
      else added.push(sanitizeAccount(account));
    }
    store.audit('account.import', { added: added.length, skipped: skipped.length, rejected: rejected.length }, clientIp(req));
    sendJson(res, 200, { ok: true, added: added.length, skipped: skipped.length, rejected, accounts: added });
  }));

  // ── 浏览器连接：用已登录 freepi.ai 的浏览器换长效 JWT ──────
  r.post('/api/accounts/connect/start', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const c = await freepi.startConnect();
    store.audit('account.connect_start', { sessionId: String(c.session_id).slice(0, 8) }, clientIp(req));
    sendJson(res, 200, {
      ok: true,
      sessionId: c.session_id,
      pollSecret: c.poll_secret,
      confirmCode: c.confirm_code,
      connectUrl: c.connect_url,
      expiresIn: c.expires_in || 1800,
      interval: c.interval || 2,
    });
  }));

  r.post('/api/accounts/connect/poll', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const { sessionId, pollSecret, label, note } = await readJson(req);
    if (!sessionId || !pollSecret) return sendError(res, 400, '缺少 sessionId / pollSecret', 'bad_request');
    const result = await freepi.pollConnect(sessionId, pollSecret);
    if (!result.token) {
      return sendJson(res, 200, { ok: true, pending: true, consent: Boolean(result.consent), opened: Boolean(result.opened) });
    }

    const { account, duplicate } = store.addAccount({ token: result.token, label, note, source: 'connect' });
    try {
      const me = await freepi.me(account);
      account.me = me;
      account.lastMeAt = now();
      account.guest = Boolean(me?.guest);
      account.tier = me?.tier || null;
      store.save();
    } catch (e) {
      log.warn('连接后拉 /me 失败', { err: e.message });
    }
    store.audit('account.add', { id: account.id, duplicate, via: 'connect' }, clientIp(req));
    sendJson(res, 200, { ok: true, token: account.tokenMasked, account: sanitizeAccount(account), duplicate });
  }));

  r.get('/api/accounts/export', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const url = new URL(req.url, 'http://x');
    const secrets = url.searchParams.get('secrets') === '1';
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      accounts: store.accounts.map((a) => ({
        label: a.label,
        note: a.note || '',
        enabled: a.enabled,
        priority: a.priority || 0,
        sessionId: a.sessionId,
        fingerprint: a.fingerprint,
        ...(secrets ? { token: a.token } : {}),
      })),
    };
    const body = JSON.stringify(payload, null, 2);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="freepi2api-accounts-${dayKey()}.json"`,
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  }));

  r.patch('/api/accounts/:id', need(async (req, res, params) => {
    if (!requireAdmin(req, res)) return;
    const acc = store.findAccount(params.id);
    if (!acc) return sendError(res, 404, '账号不存在', 'not_found');
    const body = await readJson(req);
    if (typeof body.label === 'string' && body.label.trim()) acc.label = body.label.trim().slice(0, 60);
    if (typeof body.enabled === 'boolean') {
      acc.enabled = body.enabled;
      if (body.enabled) {
        acc.cooldownUntil = 0;
        acc.disabledReason = '';
      }
    }
    if (typeof body.note === 'string') acc.note = body.note.slice(0, 300);
    if (typeof body.priority === 'number') acc.priority = body.priority;
    acc.updatedAt = now();
    store.save();
    store.audit('account.update', { id: acc.id }, clientIp(req));
    sendJson(res, 200, { ok: true, account: sanitizeAccount(acc) });
  }));

  r.delete('/api/accounts/:id', need(async (req, res, params) => {
    if (!requireAdmin(req, res)) return;
    const acc = store.findAccount(params.id);
    if (!acc) return sendError(res, 404, '账号不存在', 'not_found');
    pool.busy.delete(acc.id);
    store.removeAccount(acc.id);
    store.audit('account.delete', { id: params.id }, clientIp(req));
    sendJson(res, 200, { ok: true });
  }));

  r.post('/api/accounts/bulk', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const { action, ids } = await readJson(req);
    if (!Array.isArray(ids) || !ids.length) return sendError(res, 400, '缺少 ids', 'bad_request');
    let affected = 0;
    for (const id of ids) {
      const acc = store.findAccount(id);
      if (!acc) continue;
      if (action === 'enable') {
        acc.enabled = true;
        acc.cooldownUntil = 0;
        acc.disabledReason = '';
      } else if (action === 'disable') {
        acc.enabled = false;
      } else if (action === 'delete') {
        pool.busy.delete(id);
        store.removeAccount(id);
      } else if (action === 'clear-cooldown') {
        acc.cooldownUntil = 0;
      } else {
        continue; // 未知动作不计数
      }
      affected += 1;
    }
    store.save();
    sendJson(res, 200, { ok: true, affected });
  }));

  r.post('/api/accounts/:id/test', need(async (req, res, params) => {
    if (!requireAdmin(req, res)) return;
    const acc = store.findAccount(params.id);
    if (!acc) return sendError(res, 404, '账号不存在', 'not_found');
    const url = new URL(req.url, 'http://x');
    // ?chat=1 才会真发一次最小 chat。/me 全绿的号也可能被上游风控拦住
    // （application `account_review` —— 403 只出现在 chat 上），所以只看 /me 会漏判。
    const withChat = url.searchParams.get('chat') === '1';
    const model = String(url.searchParams.get('model') || '').trim() || store.settings.defaultModel;
    const t0 = now();
    const out = { ok: true, ms: 0, me: null, chat: null, disabled: false };

    try {
      const me = await freepi.me(acc);
      acc.me = me;
      acc.lastMeAt = now();
      acc.lastOkAt = now();
      acc.guest = Boolean(me?.guest);
      acc.tier = me?.tier || null;
      out.me = me;
    } catch (e) {
      const cls = freepi.classify(e);
      out.ok = false;
      out.error = { code: cls.code, message: cls.reason || e.message, status: cls.status };
      acc.lastError = { code: cls.code, message: cls.reason || e.message, at: now() };
      if (cls.disable) {
        acc.enabled = false;
        acc.disabledReason = cls.reason || '自动停用';
        out.disabled = true;
      }
    }

    if (withChat && out.ok) {
      const c0 = now();
      try {
        await freepi.ensureAds(acc, { force: true });
        const up = await freepi.chat(
          acc,
          { model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, stream: false },
          {},
        );
        if (up.ok) {
          const json = await up.json().catch(() => null);
          out.chat = {
            ok: true,
            ms: now() - c0,
            model: json?.model || model,
            content: String(json?.choices?.[0]?.message?.content || '').slice(0, 120),
            usage: json?.usage || null,
          };
          acc.lastOkAt = now();
          acc.lastError = null;
          acc.failCount = 0;
        } else {
          const err = await freepi.toError(up, 'account-test');
          const cls = freepi.classify(err);
          out.ok = false;
          out.chat = { ok: false, ms: now() - c0, code: cls.code, message: err.message, status: cls.status };
          acc.lastError = { code: cls.code, message: (cls.reason || err.message || '').slice(0, 300), at: now() };
          acc.lastLimit = cls.limit || cls.code || null;
          if (cls.disable) {
            acc.enabled = false;
            acc.disabledReason = cls.reason || '自动停用';
            out.disabled = true;
          }
        }
      } catch (e) {
        const cls = freepi.classify(e);
        out.ok = false;
        out.chat = { ok: false, ms: now() - c0, code: cls.code, message: String(e.message || e).slice(0, 300) };
        acc.lastError = { code: cls.code, message: (cls.reason || e.message || '').slice(0, 300), at: now() };
        if (cls.disable) {
          acc.enabled = false;
          acc.disabledReason = cls.reason || '自动停用';
          out.disabled = true;
        }
      }
    }

    out.ms = now() - t0;
    store.save();
    sendJson(res, 200, out);
  }));

  r.post('/api/accounts/:id/reset-session', need(async (req, res, params) => {
    if (!requireAdmin(req, res)) return;
    const acc = store.findAccount(params.id);
    if (!acc) return sendError(res, 404, '账号不存在', 'not_found');
    const upstream = await freepi.resetSession(acc);
    acc.sessionId = uuid(); // 换新会话坑
    acc.cooldownUntil = 0;
    acc.adsAt = 0;
    store.save();
    sendJson(res, 200, { ok: true, upstream });
  }));

  // ── API Keys ────────────────────────────────────────────
  const sanitizeKey = (k) => ({
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    enabled: k.enabled,
    allowedModels: k.allowedModels || [],
    rpm: k.rpm || 0,
    dailyTokenQuota: k.dailyTokenQuota || 0,
    maxConcurrency: k.maxConcurrency || 0,
    inflight: ctx.keyInflight?.get(k.id) || 0,
    createdAt: k.createdAt,
    lastUsedAt: k.lastUsedAt || 0,
    tokensToday: k.tokensDay === dayKey() ? k.tokensToday || 0 : 0,
    totalTokens: k.totalTokens || 0,
    totalRequests: k.totalRequests || 0,
  });

  r.get('/api/keys', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    sendJson(res, 200, { ok: true, keys: store.keys.map(sanitizeKey) });
  }));

  r.post('/api/keys', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const { key, secret } = store.createKey({
      name: body.name,
      allowedModels: Array.isArray(body.allowedModels) ? body.allowedModels : [],
      rpm: Number(body.rpm) || 0,
      dailyTokenQuota: Number(body.dailyTokenQuota) || 0,
      maxConcurrency: Number(body.maxConcurrency) || 0,
    });
    store.audit('key.create', { id: key.id, name: key.name }, clientIp(req));
    sendJson(res, 200, { ok: true, key: sanitizeKey(key), secret });
  }));

  r.patch('/api/keys/:id', need(async (req, res, params) => {
    if (!requireAdmin(req, res)) return;
    const k = store.keys.find((x) => x.id === params.id);
    if (!k) return sendError(res, 404, 'Key 不存在', 'not_found');
    const body = await readJson(req);
    if (typeof body.name === 'string') k.name = body.name.slice(0, 60);
    if (typeof body.enabled === 'boolean') k.enabled = body.enabled;
    if (Array.isArray(body.allowedModels)) k.allowedModels = body.allowedModels;
    if (body.rpm != null) k.rpm = Number(body.rpm) || 0;
    if (body.dailyTokenQuota != null) k.dailyTokenQuota = Number(body.dailyTokenQuota) || 0;
    if (body.maxConcurrency != null) k.maxConcurrency = Math.max(0, Number(body.maxConcurrency) || 0);
    store.save();
    sendJson(res, 200, { ok: true, key: sanitizeKey(k) });
  }));

  r.delete('/api/keys/:id', need(async (req, res, params) => {
    if (!requireAdmin(req, res)) return;
    const i = store.keys.findIndex((x) => x.id === params.id);
    if (i < 0) return sendError(res, 404, 'Key 不存在', 'not_found');
    store.keys.splice(i, 1);
    store.save();
    store.audit('key.delete', { id: params.id }, clientIp(req));
    sendJson(res, 200, { ok: true });
  }));

  // ── 模型 ────────────────────────────────────────────────
  r.get('/api/models', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    let models = [];
    let error = null;
    try {
      // 后台要看全量（含 unavailable），所以走 catalog 原始目录
      const cat = await freepi.catalog();
      models = Array.isArray(cat?.models) ? cat.models : [];
    } catch (e) {
      error = e.message;
    }
    const def = freepi._catalog?.default_model || store.settings.defaultModel;
    const annotated = annotate(models, store.settings);
    const policy = normalizePolicy(store.settings.modelPolicy);
    sendJson(res, 200, {
      ok: true,
      error,
      policy,
      policies: MODEL_POLICIES,
      overrides: store.settings.modelOverrides || {},
      defaultModel: def,
      clientVersion: store.settings.clientVersion,
      fusion: freepi._catalog?.fusion || null,
      counts: {
        total: annotated.length,
        enabled: annotated.filter((m) => m.enabled).length,
        free: annotated.filter((m) => m.free).length,
        premium: annotated.filter((m) => m.access === 'premium_only').length,
      },
      models: annotated.map((m) => ({
        ...m,
        displayName: models.find((x) => x.id === m.id)?.display_name || m.name,
        usageX: m.usage_x ?? null,
        note: models.find((x) => x.id === m.id)?.note || null,
        statsId: m.stats_id || null,
      })),
    });
  }));

  // 切换开放策略：free_only（默认）| all | none
  r.patch('/api/models/policy', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const { policy } = await readJson(req);
    if (!MODEL_POLICIES.includes(policy)) return sendError(res, 400, `policy 只能是 ${MODEL_POLICIES.join(' / ')}`, 'bad_request');
    store.settings.modelPolicy = policy;
    store.save();
    store.audit('models.policy', { policy }, clientIp(req));
    sendJson(res, 200, { ok: true, policy, settings: settingsSafe() });
  }));

  // 单模型开关：enabled=true/false 写覆盖，null 清除覆盖（回到策略）
  r.patch('/api/models/:id', need(async (req, res, params) => {
    if (!requireAdmin(req, res)) return;
    const id = decodeURIComponent(params.id);
    const body = await readJson(req);
    const ov = store.settings.modelOverrides || (store.settings.modelOverrides = {});
    if (body.enabled === null || body.enabled === undefined) delete ov[id];
    else ov[id] = Boolean(body.enabled);
    store.save();
    store.audit('models.toggle', { id, enabled: body.enabled ?? null }, clientIp(req));
    sendJson(res, 200, { ok: true, id, override: ov[id] ?? null });
  }));

  // 批量：enable | disable | reset（清除覆盖）
  r.post('/api/models/bulk', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const { action, ids } = await readJson(req);
    if (!['enable', 'disable', 'reset'].includes(action)) return sendError(res, 400, 'action 只能是 enable / disable / reset', 'bad_request');
    if (!Array.isArray(ids) || !ids.length) return sendError(res, 400, '缺少 ids', 'bad_request');
    const ov = store.settings.modelOverrides || (store.settings.modelOverrides = {});
    let affected = 0;
    for (const raw of ids) {
      const id = decodeURIComponent(String(raw));
      if (action === 'reset') delete ov[id];
      else ov[id] = action === 'enable';
      affected += 1;
    }
    store.save();
    store.audit('models.bulk', { action, affected }, clientIp(req));
    sendJson(res, 200, { ok: true, affected, overrides: ov });
  }));

  // 统计
  // ── 统计 ────────────────────────────────────────────────
  r.get('/api/stats', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const url = new URL(req.url, 'http://x');
    const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days')) || 7));
    const st = store.stats;
    const series = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = dayKey(now() - i * 86400000);
      series.push({ day: d, ...(st.byDay[d] || { requests: 0, ok: 0, errors: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 }) });
    }
    const keyName = (id) => store.keys.find((k) => k.id === id)?.name || id.slice(0, 6);
    const accName = (id) => store.findAccount(id)?.label || id.slice(0, 6);
    sendJson(res, 200, {
      ok: true,
      since: st.since,
      totals: st.totals,
      series,
      byModel: Object.entries(st.byModel).map(([k, v]) => ({ model: k, ...v })).sort((a, b) => b.requests - a.requests),
      byAccount: Object.entries(st.byAccount).map(([k, v]) => ({ accountId: k, label: accName(k), ...v })),
      byKey: Object.entries(st.byKey).map(([k, v]) => ({ keyId: k, name: keyName(k), ...v })),
    });
  }));

  r.post('/api/stats/reset', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    store.resetStats();
    store.audit('stats.reset', {}, clientIp(req));
    sendJson(res, 200, { ok: true });
  }));

  r.get('/api/requests', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const url = new URL(req.url, 'http://x');
    const limit = Math.min(500, Number(url.searchParams.get('limit')) || 100);
    sendJson(res, 200, { ok: true, requests: store.data.requests.slice(-limit).reverse() });
  }));

  // ── 日志 ────────────────────────────────────────────────
  r.get('/api/logs', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const url = new URL(req.url, 'http://x');
    sendJson(res, 200, { ok: true, lines: log.tail(Math.min(600, Number(url.searchParams.get('limit')) || 200)) });
  }));

  r.get('/api/logs/stream', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    for (const line of log.tail(100)) res.write(`data: ${JSON.stringify(line)}\n\n`);
    const off = log.subscribe((entry) => {
      try {
        res.write(`data: ${JSON.stringify(entry)}\n\n`);
      } catch {
        /* ignore */
      }
    });
    const keep = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 15000);
    req.on('close', () => {
      off();
      clearInterval(keep);
    });
  }));

  // ── 设置 ────────────────────────────────────────────────
  r.get('/api/settings', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    sendJson(res, 200, { ok: true, settings: settingsSafe(), dataFile: store.file, accounts: store.accounts.length });
  }));

  const NUMERIC_SETTINGS = new Set([
    'adImpressionTtlSec',
    'requestTimeoutMs',
    'poolWaitMs',
    'poolMaxQueue',
    'retryBudgetMs',
    'maxAttempts',
    'affinityTtlMin',
    'affinityMax',
    'sessionTtlHours',
    'statsDays',
    'requestRetention',
  ]);
  const BOOL_SETTINGS = new Set(['allowUnknownModels', 'captureStreamUsage', 'conversationAffinity']);

  r.patch('/api/settings', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const s = store.settings;
    const touched = [];
    for (const [k, v] of Object.entries(body)) {
      if (k === 'cooldown' && v && typeof v === 'object') {
        for (const [ck, cv] of Object.entries(v)) {
          if (typeof s.cooldown[ck] === 'number' && Number.isFinite(Number(cv))) {
            s.cooldown[ck] = Number(cv);
            touched.push(`cooldown.${ck}`);
          }
        }
        continue;
      }
      if (k === 'stealth' && v && typeof v === 'object') {
        const cur = (s.stealth = s.stealth || {});
        for (const [sk, sv] of Object.entries(v)) {
          if (!(sk in STEALTH_DEFAULTS)) continue;
          if (sk === 'enabled') {
            cur.enabled = Boolean(sv);
            touched.push('stealth.enabled');
            continue;
          }
          if (typeof STEALTH_DEFAULTS[sk] !== 'number') continue;
          const n = Number(sv);
          if (!Number.isFinite(n) || n < 0) continue;
          // 两个 jitter 是比例，上限 1（浮动到 ±100%）
          cur[sk] = sk.endsWith('Jitter') ? Math.min(1, n) : Math.max(0, Math.round(n));
          touched.push(`stealth.${sk}`);
        }
        continue;
      }
      if (k === 'mihomo' && v && typeof v === 'object') {
        const cur = (s.mihomo = s.mihomo || {});
        for (const [mk, mv] of Object.entries(v)) {
          if (!(mk in MIHOMO_DEFAULTS)) continue;
          const def = MIHOMO_DEFAULTS[mk];
          if (typeof def === 'boolean') {
            cur[mk] = Boolean(mv);
            touched.push(`mihomo.${mk}`);
            continue;
          }
          if (typeof def === 'number') {
            const n = Number(mv);
            if (Number.isFinite(n) && n >= 0) {
              cur[mk] = Math.round(n);
              touched.push(`mihomo.${mk}`);
            }
            continue;
          }
          if (typeof def === 'string' && typeof mv === 'string') {
            cur[mk] = mv.trim();
            touched.push(`mihomo.${mk}`);
          }
        }
        // 用户在后台亲手改过这三项之后，环境变量的默认值就不再覆盖它们
        if (v.apiUrl !== undefined) cur.apiUrlTouched = true;
        if (v.proxyHost !== undefined) cur.proxyHostTouched = true;
        if (v.configPath !== undefined) cur.configPathTouched = true;
        continue;
      }
      if (NUMERIC_SETTINGS.has(k)) {
        s[k] = Math.max(0, Number(v) || 0);
        touched.push(k);
        continue;
      }
      if (BOOL_SETTINGS.has(k)) {
        s[k] = Boolean(v);
        touched.push(k);
        continue;
      }
      if (k === 'defaultModel' && typeof v === 'string' && v.trim()) {
        s.defaultModel = v.trim();
        touched.push(k);
        continue;
      }
      if (k === 'poolStrategy' && ['lru', 'rr', 'priority'].includes(v)) {
        s.poolStrategy = v;
        touched.push(k);
        continue;
      }
      if (k === 'modelPolicy' && MODEL_POLICIES.includes(v)) {
        s.modelPolicy = v;
        touched.push(k);
        continue;
      }
      if (k === 'freepiBaseUrl' && typeof v === 'string' && /^https?:\/\//.test(v)) {
        s.freepiBaseUrl = v.replace(/\/+$/, '');
        freepi._catalog = null;
        touched.push(k);
        continue;
      }
      if ((k === 'timezone' || k === 'locale') && typeof v === 'string') {
        s[k] = v.trim();
        touched.push(k);
      }
    }
    store.save();
    store.audit('settings.update', { touched }, clientIp(req));
    sendJson(res, 200, { ok: true, settings: settingsSafe(), touched });
  }));

  // ── mihomo：把订阅展开成「每号一个出口」─────────────────
  // 顺序按 id 稳定排序，否则账号列表一抖动，端口分配就会整体错位，
  // 一条对话换出口 IP 比完全不换更容易被上游盯上。
  function assignPorts(picked) {
    const enabled = store.accounts
      .filter((a) => a.enabled)
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const out = [];
    for (let i = 0; i < enabled.length; i++) {
      const a = enabled[i];
      const p = picked[i];
      if (p) {
        a.proxyPort = Number(p.port) || 0;
        a.proxyNode = p.node || null;
        out.push({ id: a.id, label: a.label, port: a.proxyPort, node: a.proxyNode });
      } else {
        a.proxyPort = 0;
        a.proxyNode = null;
      }
    }
    // 没启用的号清掉，免得重新启用时带着一个别人用过的端口
    for (const a of store.accounts) {
      if (!a.enabled) {
        a.proxyPort = 0;
        a.proxyNode = null;
      }
    }
    store.save();
    return out;
  }

  async function mihomoStatus() {
    const s = store.settings.mihomo || {};
    const enabled = store.accounts.filter((a) => a.enabled);
    // 探一下到底活着没有：内置那份是 entrypoint 拉起来的，起不来时最直观的信号就是这里
    const ver = await ctx.mihomo.ping();
    return {
      settings: { ...MIHOMO_DEFAULTS, ...s },
      // 自带的那份（FP2A_MIHOMO=0 时关掉了）
      builtin: process.env.FP2A_MIHOMO !== '0',
      alive: Boolean(ver),
      version: ver?.version || null,
      meta: Boolean(ver?.meta),
      hint: ver
        ? null
        : '连不上 mihomo 的 external-controller。容器里自带的那份应该在启动时由 entrypoint 拉起——先看 docker logs 里有没有 mihomo 的报错',
      assigned: store.accounts
        .filter((a) => Number(a.proxyPort) > 0)
        .map((a) => ({
          id: a.id,
          label: a.label,
          port: Number(a.proxyPort),
          node: a.proxyNode || null,
          enabled: a.enabled,
        })),
      accounts: store.accounts.length,
      enabledAccounts: enabled.length,
      unassigned: enabled.filter((a) => !(Number(a.proxyPort) > 0)).length,
    };
  }

  r.get('/api/mihomo', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    sendJson(res, 200, await mihomoStatus());
  }));

  r.post('/api/mihomo/sync', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req).catch(() => ({}));
    const probeAfter = body?.probe !== false;
    if (body?.mihomo && typeof body.mihomo === 'object') {
      const cur = (store.settings.mihomo = store.settings.mihomo || {});
      for (const [mk, mv] of Object.entries(body.mihomo)) {
        if (!(mk in MIHOMO_DEFAULTS)) continue;
        const def = MIHOMO_DEFAULTS[mk];
        if (typeof def === 'boolean') cur[mk] = Boolean(mv);
        else if (typeof def === 'number' && Number.isFinite(Number(mv))) cur[mk] = Math.round(Number(mv));
        else if (typeof def === 'string' && typeof mv === 'string') cur[mk] = mv.trim();
      }
      store.save();
    }

    const enabled = store.accounts.filter((a) => a.enabled);
    const t0 = now();
    try {
      const r2 = await ctx.mihomo.sync({ accountCount: enabled.length });
      const assigned = assignPorts(r2.picked);
      const ports = r2.picked.map((p) => ({ port: p.port, node: p.node }));
      const probed = probeAfter ? await ctx.mihomo.probePorts(ports) : [];
      const bad = probed.filter((x) => x.ok === false);
      store.audit('mihomo.sync', { nodes: r2.nodes, alive: r2.alive, picked: r2.picked.length }, clientIp(req));
      sendJson(res, 200, {
        ok: true,
        ms: now() - t0,
        nodes: r2.nodes,
        alive: r2.alive,
        picked: r2.picked,
        short: r2.short,
        assigned: assigned.length,
        probed,
        deadPorts: bad.length,
        warning: r2.short > 0 ? `订阅可用节点不够：${r2.short} 个号没有分到端口，仍然直连` : null,
      });
    } catch (e) {
      store.settings.mihomo = {
        ...(store.settings.mihomo || {}),
        lastError: { at: now(), code: e.code || 'mihomo_error', message: String(e.message || e).slice(0, 300) },
      };
      store.save();
      sendError(res, 502, e.message || '同步失败', e.code || 'mihomo_error');
    }
  }));

  r.post('/api/mihomo/assign', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const sum = store.settings.mihomo?.lastSyncSummary;
    if (!sum?.picked?.length) return sendError(res, 400, '还没同步过节点，先点「同步节点」', 'mihomo_not_synced');
    const assigned = assignPorts(sum.picked);
    store.audit('mihomo.assign', { assigned: assigned.length }, clientIp(req));
    sendJson(res, 200, { ok: true, assigned });
  }));

  r.post('/api/mihomo/probe', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const ports = store.accounts
      .filter((a) => Number(a.proxyPort) > 0)
      .map((a) => ({ port: Number(a.proxyPort), node: a.proxyNode || null, label: a.label }));
    if (!ports.length) return sendJson(res, 200, { ok: true, probed: [], note: '还没有分配端口' });
    const probed = await ctx.mihomo.probePorts(ports);
    sendJson(res, 200, { ok: true, probed, deadPorts: probed.filter((x) => !x.ok).length });
  }));

  r.delete('/api/mihomo/assign', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    let n = 0;
    for (const a of store.accounts) {
      if (Number(a.proxyPort) > 0) n++;
      a.proxyPort = 0;
      a.proxyNode = null;
    }
    store.save();
    store.audit('mihomo.unassign', { cleared: n }, clientIp(req));
    sendJson(res, 200, { ok: true, cleared: n });
  }));

  // ── 调试：管理员直接打一发 ───────────────────────────────
  r.post('/api/debug/chat', need(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const { model, prompt, maxTokens } = await readJson(req);
    const useModel = model || store.settings.defaultModel;
    const t0 = now();
    let lease = null;
    try {
      lease = await pool.acquire({ timeoutMs: 20000 });
      const account = lease.account;
      await freepi.ensureAds(account);
      const upstream = await freepi.chat(account, {
        model: useModel,
        messages: [{ role: 'user', content: String(prompt || 'ping，用一句话回答') }],
        max_tokens: Number(maxTokens) || 64,
        stream: false,
      });
      const text = await upstream.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* ignore */
      }
      lease.release({ ok: upstream.ok });
      sendJson(res, 200, {
        ok: upstream.ok,
        ms: now() - t0,
        account: account.label,
        model: json?.model || useModel,
        usage: json?.usage || null,
        content: json?.choices?.[0]?.message?.content || null,
        raw: upstream.ok ? undefined : text.slice(0, 800),
      });
    } catch (e) {
      lease?.release({ ok: false, cooldownMs: 2000, code: e.code || 'error', reason: e.message });
      sendJson(res, 200, { ok: false, ms: now() - t0, error: { code: e.code || 'error', message: e.message } });
    }
  }));

  return r;
}