// 面向 AI / 运维的诊断接口（/api/ai/*）。
//
// 与 /api/* 的区别：
//   1. 自描述：GET /api/ai 返回全部接口 + 参数，AI 不需要读源码就能用；
//   2. 认证不必用浏览器 cookie：支持 Authorization: Bearer <aiToken>（也接受 chat key，只读）；
//   3. 结论论而非原料：/api/ai/diagnose 直接给 findings + 修复建议，错误码带中文手册；
//   4. 主动探测：POST /api/ai/selftest 逐项打上游，用来回答「现在到底哪里坏了」。
import fs from 'node:fs';
import path from 'node:path';
import { createRouter, sendJson, sendError, readJson, parseCookies, now, dayKey, randomToken } from './util.js';
import { annotate, normalizePolicy } from './models.js';
import { pct } from './metrics.js';

const COOKIE = 'fp2a_session';

// ── 错误码手册：AI 读到 code 就能查到「是什么 / 为什么 / 怎么修」 ──────────
export const ERROR_PLAYBOOK = {
  // 号池 / 调度
  no_account: {
    level: 'critical',
    title: '号池里没有可用账号',
    cause: '一个号都没有，或者全部被停用 / JWT 过期。',
    fix: [
      '后台「账号池」→ ＋浏览器连接（或在已登录 freepi.ai 的浏览器里确认授权）',
      'GET /api/ai/health 看 accounts.enabled / accounts.expired 是否为 0',
      '被自动停用的号见 account.disabledReason，重新登录后再启用',
    ],
  },
  all_accounts_cooling: {
    level: 'warn',
    title: '所有账号都在冷却中',
    cause: '每个号都被上游限流，或单并发坑位被占满，代理按冷却策略退避。',
    fix: [
      'GET /api/ai/errors 看 dominant code：hourly_ceiling → 只能加号或等；concurrent → 降客户端并发',
      '多账号时确认 poolStrategy=lru 让消耗摊平',
      '冷却时长可在设置页调 settings.cooldown',
    ],
  },
  pool_timeout: {
    level: 'warn',
    title: '等待可用账号超时',
    cause: '所有号都在忙碌或冷却，poolWaitMs 内没等到。',
    fix: ['加大 poolWaitMs（默认 25s）或增加账号', '客户端降低并发（上游每号硬限制 1 并发）'],
  },
  queue_full: {
    level: 'warn',
    title: '排队来不及，被准入控制直接拒掉（429）',
    cause:
      '按当前队列深度和账号平均占用时长估算，这个请求排到队尾也来不及在 poolWaitMs 内被服务，'
      + '所以立刻回 429 + retry-after，而不是让它干等一轮再 503。',
    fix: [
      '按响应头 retry-after 的秒数重试即可，不是故障',
      '持续性 queue_full → 账号不够，加号比调 poolWaitMs 管用',
      'GET /api/overview 看 accounts.queue / concurrency.etaMs 判断积压',
    ],
  },
  key_concurrency_exceeded: {
    level: 'warn',
    title: '单个 API Key 的并发上限',
    cause: '该 key 的 maxConcurrency 已被占满（默认 0 = 不限制）。',
    fix: ['提高该 key 的 maxConcurrency，或让客户端排队', '多客户端场景给每个客户端单独发 key'],
  },
  conversation_owner_conflict: {
    level: 'error',
    title: '同一条对话被拆到了不同账号（上游拒绝）',
    cause:
      'freepi 把一条对话绑在首次服务它的账号上。上游不会给错误码，而是回 200 + '
      + 'usage 全零 + 一段 "This conversation belongs to another free-pi account" 文本，'
      + '看起来像模型说了句话。号池如果轮换到别的号继续这条对话就会这样。',
    fix: [
      '保持 settings.conversationAffinity = true（默认开启），同一条对话会钉在同一个号上',
      '偶发且只出现在重启后第一轮：亲和表正在重新学，下一轮会自愈',
      '持续出现：看 /api/overview 的 affinity.hitRate，偏低说明指纹没算出来（首条 user 消息为空）',
      '实在卡住就让客户端新建一条对话——上游的绑定是按对话内容算的，换开头即可',
    ],
  },

  // 账号凭证
  unauthorized: {
    level: 'critical',
    title: '账号 JWT 失效（401）',
    cause: 'token 过期或被上游作废；号已被代理自动停用，避免每次请求白试一次。',
    fix: ['后台重新「浏览器连接」绑定该账号', '确认服务器时间准确（JWT 对时间敏感）'],
  },

  // 广告闸
  ads_required: {
    level: 'warn',
    title: '广告曝光不足（广告闸）',
    cause: '上游用「看广告」挡免费额度：曝光不够时返回空内容 / 假 200。',
    fix: ['代理会自动重打一次曝光并重试，出现一两次属正常', '持续出现说明 imp_url 打不通：检查出网是否被墙（*.trygravity.ai/com）', 'settings.adImpressionTtlSec 默认 900s，可适当调小'],
  },

  // 并发 / 额度
  concurrent: {
    level: 'info',
    title: '账号单并发占用',
    cause: '上游每个账号同时只允许 1 个在途请求；代理换号重试。',
    fix: ['降低客户端并发到「账号数」以内', '增加账号数是最直接的办法'],
  },
  concurrent_session: {
    level: 'info',
    title: '会话坑位占满',
    cause: '每号最多 4 个 session 坑；代理会自动 reset 并换新 sessionId。',
    fix: ['一般自愈，无需处理', '频繁出现说明同一账号被多进程共用（别在两台机器跑同一个号）'],
  },
  hourly_ceiling: {
    level: 'warn',
    title: '上游小时上限',
    cause: '单账号每小时请求数封顶，只能等或换号。',
    fix: ['增加账号', '降低请求频率', '冷却时长由 settings.cooldown.hourly_ceiling 控制'],
  },
  daily_cap: { level: 'warn', title: '单账号日上限', cause: '单号当天请求量到顶。', fix: ['等 UTC 零点（北京时间 08:00）重置', '增加账号'] },
  global_cap: { level: 'warn', title: '全局上限', cause: '上游全局配额到顶。', fix: ['等待', '增加账号'] },
  rolling_cap: { level: 'warn', title: '滚动窗口上限', cause: '滚动时间窗内请求过多。', fix: ['降低频率', '增加账号'] },
  credits_exhausted: {
    level: 'warn',
    title: '当日免费额度耗尽',
    cause: "每天 4000 credits（≈$0.30）用完；免费无限档的三个模型不烧额度。",
    fix: ['等北京时间 08:00 重置', '改用 free_unlimited 档模型（particle / deepseek-v4.1-flash / glm-5.3-flash）', '增加账号'],
  },
  guest_allowance: { level: 'warn', title: '游客试用用尽', cause: '该号是游客身份，试用额度用完。', fix: ['用正式 GitHub 账号重新连接'] },
  consent_required: { level: 'info', title: '需要重新接受同意书', cause: '上游 consent_version 更新。', fix: ['代理会自动重提；仍失败就调 settings.consentVersion'] },
  account_review: {
    level: 'error',
    title: '账号被上游拉去审查（403 account under review）',
    cause: 'freepi 把某个号标记成 under review，该号的一切 chat 都回 403。这是账号级问题，跟模型、参数、对话内容都无关。',
    fix: [
      '代理会自动把该号停用（enabled=false，disabledReason=账号被上游拉去审查），并从亲和表里摘掉对应绑定',
      '后台「账号池」里筛 disabled 的号，人工去 freepi.ai 看该号是否要申诉/重连',
      '批量导入的号如果成片被审查，先降低单号使用密度（同一号连续请求太多容易被盯）',
      '确认号还能用后手动重新启用，或者重新跑一次登录拿新 token',
    ],
  },
  queue_wait: { level: 'warn', title: '上游限流（429）', cause: '上游排队/限流。', fix: ['按 retry-after 退避', '增加账号'] },

  // 模型
  model_requires_credits: {
    level: 'info',
    title: '该模型需要付费额度（402）',
    cause: 'premium_only 档模型要买 credits，免费号用不了；上游回 403 code=model_requires_credits。',
    fix: ['模型策略切回 free_only（默认就是）', '要真用付费模型得先充值，跟号多少无关'],
  },
  model_not_found: { level: 'warn', title: '上游不认识这个模型', cause: '模型 id 拼错或已下架。', fix: ['GET /v1/models 拿当前可用清单', 'settings.allowUnknownModels 默认 false，未知模型会直接 400'] },
  model_disabled: {
    level: 'info',
    title: '模型未对外开放',
    cause: '被本地模型策略挡住（free_only / none / 单个开关）。',
    fix: ['后台「模型」页把该模型打开，或把策略改成 all', 'GET /api/ai → 看 modelPolicy 说明'],
  },
  model_not_allowed: { level: 'info', title: '该 Key 不允许用这个模型', cause: 'Key 配了 allowedModels 白名单。', fix: ['改 Key 的模型白名单，或换用别的 Key'] },
  context_length_exceeded: { level: 'warn', title: '上下文超过模型上限', cause: 'prompt + max_tokens 超出模型窗口。', fix: ['精简历史消息', '调小 max_tokens'] },

  // 客户端侧
  invalid_api_key: { level: 'info', title: 'API Key 无效', cause: 'Authorization: Bearer 缺失或不是本机发出的 key。', fix: ['后台「API Keys」页复制正确 key', '注意别把 freepi 的 JWT 当成本服务的 key'] },
  key_disabled: { level: 'info', title: 'API Key 已停用', cause: '该 key 在后台被关掉了。', fix: ['后台重新启用'] },
  rate_limit_exceeded: { level: 'info', title: '超过 Key 的 RPM 上限', cause: '该 key 每分钟请求数超过配置。', fix: ['调大 key.rpm 或客户端降频'] },
  quota_exceeded: { level: 'info', title: 'Key 当日 token 配额用尽', cause: 'key.dailyTokenQuota 到顶。', fix: ['调大配额（0 = 不限）', '等 UTC 零点重置'] },
  invalid_json: { level: 'info', title: '请求体不是合法 JSON', cause: '客户端序列化错误。', fix: ['检查 content-type 与 body'] },
  invalid_messages: { level: 'info', title: 'messages 为空或格式不对', cause: '缺 messages 数组。', fix: ['按 OpenAI Chat Completions 格式构造 body'] },

  // 上游 / 网络
  server: { level: 'warn', title: '上游 5xx', cause: 'freepi 侧故障，跟本地无关。', fix: ['重试；持续则等上游恢复', '看 GET /api/ai/health → upstream'] },
  http_500: { level: 'warn', title: '上游 500', cause: '上游内部错误。', fix: ['重试'] },
  http_502: { level: 'warn', title: '上游 502', cause: '上游网关错误（常见于长请求被切断）。', fix: ['重试；可下调 settings.requestTimeoutMs 让卡死的请求早点失败'] },
  http_503: { level: 'warn', title: '上游 503', cause: '上游过载。', fix: ['退避重试'] },
  timeout: { level: 'warn', title: '请求超时', cause: '超过 settings.requestTimeoutMs（默认 240s）。', fix: ['下调超时或降低 prompt 长度', '流式请求更容易触发'] },
  upstream_error: { level: 'warn', title: '上游错误（未分类）', cause: '上游返回了非预期状态码或结构。', fix: ['看 items[].status 与 logs', 'POST /api/ai/selftest 定位是网络还是账号'] },
  upstream_unavailable: { level: 'critical', title: '上游不可用', cause: '连 api.freepi.ai 都打不通。', fix: ['检查出网 / DNS / 代理', 'GET /api/ai/health?probe=1 复测'] },
  catalog_failed: { level: 'warn', title: '模型目录拉取失败', cause: '/client-version 拿不到，代理沿用旧缓存。', fix: ['检查网络', '确认 freepiBaseUrl 正确'] },
  ads_paused: { level: 'warn', title: '广告投放被暂停', cause: '上游判定曝光无效。', fix: ['代理会重打曝光', '检查能否访问 imp_url 域名'] },
  no_upstream: { level: 'critical', title: '上游无响应', cause: 'fetch 直接失败（DNS/TLS/连接被重置）。', fix: ['检查出网', '确认本机时间正确'] },
};

const FALLBACK_PLAYBOOK = { level: 'info', title: '未收录的错误码', cause: '这个 code 还没写进手册，看 lastMessage 与 logs 里的原始报文。', fix: ['GET /api/ai/logs?level=error 看上下文', 'GET /api/ai/requests?ok=0 看请求明细'] };

export const playbookFor = (code) => ERROR_PLAYBOOK[code] || { ...FALLBACK_PLAYBOOK, code };

// ── 小工具 ────────────────────────────────────────────────
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const queryOf = (req) => new URL(req.url || '/', 'http://x').searchParams;
const boolOf = (v) => v === '1' || v === 'true' || v === 'yes';
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function aggRecords(list) {
  const ms = [];
  let promptTokens = 0;
  let completionTokens = 0;
  let costUsd = 0;
  let ok = 0;
  let errors = 0;
  for (const r of list) {
    if (r.ok) ok += 1;
    else errors += 1;
    promptTokens += num(r.promptTokens);
    completionTokens += num(r.completionTokens);
    costUsd += num(r.costUsd);
    if (num(r.ms) > 0) ms.push(num(r.ms));
  }
  ms.sort((a, b) => a - b);
  const sum = ms.reduce((a, b) => a + b, 0);
  return {
    requests: list.length,
    ok,
    errors,
    errorRate: list.length ? +(errors / list.length).toFixed(4) : 0,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    costUsd: +costUsd.toFixed(8),
    avgMs: ms.length ? Math.round(sum / ms.length) : 0,
    p50: pct(ms, 50),
    p95: pct(ms, 95),
    p99: pct(ms, 99),
    maxMs: ms.length ? ms[ms.length - 1] : 0,
  };
}

const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

// ── 认证 ──────────────────────────────────────────────────
// cookie / aiToken → admin（可写）；chat key → 只读。
function identity(req, ctx) {
  const c = parseCookies(req)[COOKIE];
  if (c) {
    const s = ctx.sessions.get(c);
    if (s && s.expiresAt >= now()) return { via: 'cookie', scope: 'admin', label: '后台会话' };
    if (s) ctx.sessions.delete(c);
  }
  const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || '').trim())?.[1]?.trim();
  const token = bearer || String(req.headers['x-ai-token'] || '').trim() || String(req.headers['x-ops-token'] || '').trim();
  if (!token) return null;
  const ai = ctx.store.settings.aiToken;
  if (ai && token === ai) return { via: 'ai-token', scope: 'admin', label: '诊断 Token' };
  const envToken = process.env.OPS_TOKEN;
  if (envToken && token === envToken) return { via: 'env-token', scope: 'admin', label: 'OPS_TOKEN' };
  const key = ctx.store.findKeyBySecret(token);
  if (key && key.enabled) return { via: 'chat-key', scope: 'read', label: `API Key ${key.name}`, keyId: key.id };
  return null;
}

// ── 自描述索引 ────────────────────────────────────────────
const ENDPOINTS = [
  { method: 'GET', path: '/api/ai', desc: '接口目录与认证方式（先调这个）', params: [] },
  { method: 'GET', path: '/api/ai/health', desc: '健康快照：进程 / 存储 / 号池 / 目录 / 上游', params: [{ name: 'probe', type: '1', desc: '强制实时探一次上游' }] },
  { method: 'GET', path: '/api/ai/diagnose', desc: '一键诊断，返回 level + findings + 修复建议', params: [] },
  { method: 'GET', path: '/api/ai/stats', desc: '统计：总量 / 日序列 / 分维聚合 / 延迟分位', params: [{ name: 'days', type: '1-90' }, { name: 'model' }, { name: 'account' }, { name: 'key' }, { name: 'ok', type: '0|1' }] },
  { method: 'GET', path: '/api/ai/errors', desc: '报错明细 + 按 code 聚合 + 手册', params: [{ name: 'since', type: 'ms 时间戳' }, { name: 'limit', type: '1-500' }, { name: 'code' }, { name: 'model' }, { name: 'account' }, { name: 'includePlaybook', type: '1' }] },
  { method: 'GET', path: '/api/ai/requests', desc: '请求明细（比 /api/requests 多过滤与分页）', params: [{ name: 'limit' }, { name: 'offset' }, { name: 'ok' }, { name: 'model' }, { name: 'account' }, { name: 'minMs' }, { name: 'q', desc: '匹配 reqId / model / error' }] },
  { method: 'GET', path: '/api/ai/requests/:reqId', desc: '单条请求（含 x-request-id 反查）', params: [] },
  { method: 'GET', path: '/api/ai/logs', desc: '结构化日志过滤', params: [{ name: 'level', type: 'info|warn|error' }, { name: 'since' }, { name: 'limit', type: '1-600' }, { name: 'q' }] },
  { method: 'GET', path: '/api/ai/playbook', desc: '错误码手册全文', params: [] },
  { method: 'GET', path: '/api/ai/dump', desc: '一次性打包（健康+诊断+统计+近期错误+日志），给 AI 单次 ingest', params: [] },
  { method: 'POST', path: '/api/ai/token', desc: '重置诊断 Token（旧 Token 立刻失效）', params: [] },
  { method: 'POST', path: '/api/ai/selftest', desc: '逐项主动探测（存储/目录/每号 /me/广告/真实 chat），需要 admin 身份', params: [{ name: 'accounts', type: '1-10', desc: '最多探几个号，默认 3' }, { name: 'chat', type: '0|1', desc: '是否真发一次 chat，默认 1（会耗额度）' }, { name: 'model' }, { name: 'stream', type: '0|1' }] },
];

export function buildAiApi(ctx) {
  const { store, freepi, pool, log, metrics } = ctx;
  const r = createRouter();

  const need = (fn) => async (req, res, params) => {
    try {
      await fn(req, res, params);
    } catch (e) {
      const status = e.statusCode || e.status || 500;
      if (status >= 500) log.error('AI 接口异常', { err: e.message, path: req.url });
      sendError(res, status, e.message || '内部错误', e.code || null);
    }
  };

  function requireAi(req, res, { write = false } = {}) {
    const id = identity(req, ctx);
    if (!id) {
      sendJson(res, 401, {
        error: {
          message: '需要认证：Cookie（后台登录）或 Authorization: Bearer <aiToken>（后台「AI 接口」页可复制）',
          type: 'authentication_error',
          code: 'unauthorized',
        },
      });
      return null;
    }
    if (write && id.scope !== 'admin') {
      sendJson(res, 403, { error: { message: '该接口需要 admin 身份（诊断 Token 或后台会话），chat key 只能读', type: 'permission_error', code: 'forbidden' } });
      return null;
    }
    return id;
  }

  // ── 目录 ────────────────────────────────────────────────
  r.get('/api/ai', need(async (req, res) => {
    const id = requireAi(req, res);
    if (!id) return;
    const aiToken = store.settings.aiToken || '';
    sendJson(res, 200, {
      ok: true,
      service: 'freepi2api',
      version: PKG_VERSION,
      now: now(),
      purpose: '给 AI / 运维脚本调用的诊断接口：统计、报错定位、主动探测。',
      identity: id,
      auth: {
        accepted: [
          'Cookie: fp2a_session=<后台会话>',
          'Authorization: Bearer <aiToken>',
          'X-AI-Token: <aiToken>',
          'Authorization: Bearer <后台创建的 chat key>（只读）',
        ],
        aiToken: id.via === 'cookie' || id.via === 'ai-token' ? aiToken : maskSecret(aiToken),
        hint: 'aiToken 可在后台「AI 接口」页复制或重置；环境变量 OPS_TOKEN 可覆盖（不落盘）',
      },
      endpoints: ENDPOINTS,
      errorCodes: Object.keys(ERROR_PLAYBOOK),
      conventions: {
        ok: 'true 表示接口本身执行成功；业务结论看 diagnose.level 与 health.issues',
        time: '所有时间字段是毫秒时间戳（UTC 绝对值），展示时按本地时区格式化',
        pagination: 'limit/offset，items 按时间倒序',
        requestId: '每个 /v1 响应带 x-request-id，可用 /api/ai/requests/:reqId 反查',
      },
    });
  }));

  // ── 健康 ────────────────────────────────────────────────
  r.get('/api/ai/health', need(async (req, res) => {
    const id = requireAi(req, res);
    if (!id) return;
    const q = queryOf(req);
    const body = await healthSnapshot(ctx, { probe: boolOf(q.get('probe')) });
    sendJson(res, 200, { ok: true, identity: id, ...body });
  }));

  // ── 诊断 ────────────────────────────────────────────────
  r.get('/api/ai/diagnose', need(async (req, res) => {
    const id = requireAi(req, res);
    if (!id) return;
    const health = await healthSnapshot(ctx, { probe: boolOf(queryOf(req).get('probe')) });
    const d = diagnose(ctx, health);
    sendJson(res, 200, { ok: true, identity: id, ...d, health });
  }));

  // ── 统计 ────────────────────────────────────────────────
  r.get('/api/ai/stats', need(async (req, res) => {
    const id = requireAi(req, res);
    if (!id) return;
    const q = queryOf(req);
    const days = clamp(num(q.get('days')) || 1, 1, 90);
    const filters = {
      model: q.get('model') || '',
      account: q.get('account') || '',
      key: q.get('key') || '',
      ok: q.get('ok') === null ? '' : q.get('ok'),
    };
    const filtered = Boolean(filters.model || filters.account || filters.key || filters.ok !== '');

    const st = store.stats;
    const series = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = dayKey(now() - i * 86400000);
      series.push({ day: d, ...(st.byDay[d] || { requests: 0, ok: 0, errors: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 }) });
    }
    const accName = (kid) => store.findAccount(kid)?.label || String(kid).slice(0, 6);
    const keyName = (kid) => store.keys.find((k) => k.id === kid)?.name || String(kid).slice(0, 6);

    const out = {
      ok: true,
      identity: id,
      range: { days, from: dayKey(now() - (days - 1) * 86400000), to: dayKey() },
      filters,
      totals: st.totals,
      today: st.byDay[dayKey()] || { requests: 0, ok: 0, errors: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 },
      series,
      byModel: Object.entries(st.byModel).map(([k, v]) => ({ model: k, ...v })).sort((a, b) => b.requests - a.requests),
      byAccount: Object.entries(st.byAccount).map(([k, v]) => ({ accountId: k, label: accName(k), ...v })),
      byKey: Object.entries(st.byKey).map(([k, v]) => ({ keyId: k, name: keyName(k), ...v })),
      runtime: {
        windowMs: metrics?.windowMs || 0,
        total: metrics?.total || 0,
        latency: metrics?.latencyStats() || null,
        recent15m: metrics?.recent(15 * 60_000) || null,
        statuses: metrics?.statusStats() || [],
        models: metrics?.modelStats() || [],
        errors: metrics?.errorsTop(10) || [],
        minutes: metrics?.minutesList(60) || [],
      },
      pool: pool.status(),
    };

    // 「按 model/account/key 过滤后的聚合」日桶算不了，只能在保留下来的明细上现算
    if (filtered) {
      const cutoff = now() - days * 86400000;
      const list = store.data.requests.filter((rec) => {
        if (rec.ts < cutoff) return false;
        if (filters.model && rec.model !== filters.model) return false;
        if (filters.account && rec.accountLabel !== filters.account && rec.accountId !== filters.account) return false;
        if (filters.key && rec.keyName !== filters.key && rec.keyId !== filters.key) return false;
        if (filters.ok !== '' && Boolean(rec.ok) !== boolOf(filters.ok)) return false;
        return true;
      });
      out.filtered = { source: `requests（仅最近 ${store.data.requests.length} 条明细）`, ...aggRecords(list) };
    }
    sendJson(res, 200, out);
  }));

  // ── 报错 ────────────────────────────────────────────────
  r.get('/api/ai/errors', need(async (req, res) => {
    const id = requireAi(req, res);
    if (!id) return;
    const q = queryOf(req);
    const limit = clamp(num(q.get('limit')) || 50, 1, 500);
    const since = num(q.get('since')) || now() - 24 * 3600_000;
    const code = q.get('code') || '';
    const model = q.get('model') || '';
    const account = q.get('account') || '';
    const withBook = boolOf(q.get('includePlaybook')) || Boolean(code);

    const all = store.data.requests.filter(
      (rec) =>
        !rec.ok &&
        rec.ts >= since &&
        (!code || rec.error === code) &&
        (!model || rec.model === model) &&
        (!account || rec.accountLabel === account || rec.accountId === account),
    );

    const counts = new Map();
    for (const rec of all) {
      const c = rec.error || `http_${rec.status}`;
      const g = counts.get(c) || { code: c, count: 0, firstAt: rec.ts, lastAt: 0, statuses: {}, models: {}, accounts: {} };
      g.count += 1;
      g.lastAt = Math.max(g.lastAt, rec.ts);
      g.firstAt = Math.min(g.firstAt, rec.ts);
      g.statuses[rec.status] = (g.statuses[rec.status] || 0) + 1;
      if (rec.model) g.models[rec.model] = (g.models[rec.model] || 0) + 1;
      if (rec.accountLabel) g.accounts[rec.accountLabel] = (g.accounts[rec.accountLabel] || 0) + 1;
      counts.set(c, g);
    }
    const groups = [...counts.values()]
      .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
      .map((g) => ({ ...g, playbook: playbookFor(g.code) }));

    const items = all
      .slice(-limit)
      .reverse()
      .map((rec) => ({
        ts: rec.ts,
        reqId: rec.reqId || null,
        code: rec.error || `http_${rec.status}`,
        status: rec.status,
        model: rec.model,
        account: rec.accountLabel,
        key: rec.keyName,
        ms: rec.ms,
        stream: rec.stream,
        phase: rec.phase || 'chat',
        message: rec.errorMessage || null,
        playbook: withBook ? playbookFor(rec.error || `http_${rec.status}`) : undefined,
      }));

    sendJson(res, 200, {
      ok: true,
      identity: id,
      since,
      window: { requests: all.length, limit },
      count: all.length,
      groups,
      items,
      runtime: metrics?.errorsTop(15) || [],
    });
  }));

  // ── 请求明细 ────────────────────────────────────────────
  r.get('/api/ai/requests', need(async (req, res) => {
    const id = requireAi(req, res);
    if (!id) return;
    const q = queryOf(req);
    const limit = clamp(num(q.get('limit')) || 100, 1, 500);
    const offset = Math.max(0, num(q.get('offset')));
    const okFilter = q.get('ok');
    const model = q.get('model') || '';
    const account = q.get('account') || '';
    const minMs = num(q.get('minMs'));
    const text = (q.get('q') || '').toLowerCase();

    let list = store.data.requests.slice().reverse();
    if (okFilter !== null && okFilter !== '') list = list.filter((rec) => Boolean(rec.ok) === boolOf(okFilter));
    if (model) list = list.filter((rec) => rec.model === model);
    if (account) list = list.filter((rec) => rec.accountLabel === account || rec.accountId === account);
    if (minMs) list = list.filter((rec) => num(rec.ms) >= minMs);
    if (text) {
      list = list.filter((rec) =>
        [rec.reqId, rec.model, rec.error, rec.accountLabel, rec.keyName].some((v) => String(v || '').toLowerCase().includes(text)),
      );
    }
    const total = list.length;
    const page = list.slice(offset, offset + limit);
    sendJson(res, 200, {
      ok: true,
      identity: id,
      total,
      offset,
      limit,
      nextOffset: offset + page.length < total ? offset + page.length : null,
      items: page,
    });
  }));

  r.get('/api/ai/requests/:reqId', need(async (req, res, params) => {
    const id = requireAi(req, res);
    if (!id) return;
    const rec = store.data.requests.find((x) => x.reqId === params.reqId);
    if (!rec) return sendError(res, 404, '找不到这条请求（只保留最近若干条明细）', 'request_not_found');
    const related = store.data.requests.filter((x) => x.reqId === params.reqId);
    sendJson(res, 200, { ok: true, identity: id, request: rec, related, playbook: rec.ok ? null : playbookFor(rec.error || `http_${rec.status}`) });
  }));

  // ── 日志 ────────────────────────────────────────────────
  r.get('/api/ai/logs', need(async (req, res) => {
    const id = requireAi(req, res);
    if (!id) return;
    const q = queryOf(req);
    const limit = clamp(num(q.get('limit')) || 200, 1, 600);
    const level = q.get('level') || '';
    const since = num(q.get('since'));
    const text = (q.get('q') || '').toLowerCase();
    let lines = log.tail(600);
    if (level) lines = lines.filter((l) => l.level === level);
    if (since) lines = lines.filter((l) => l.ts >= since);
    if (text) lines = lines.filter((l) => `${l.msg} ${JSON.stringify(l.meta || {})}`.toLowerCase().includes(text));
    sendJson(res, 200, { ok: true, identity: id, total: lines.length, lines: lines.slice(-limit) });
  }));

  // ── 手册 ────────────────────────────────────────────────
  r.get('/api/ai/playbook', need(async (req, res) => {
    const id = requireAi(req, res);
    if (!id) return;
    const q = queryOf(req);
    const code = q.get('code');
    if (code) return sendJson(res, 200, { ok: true, identity: id, code, playbook: playbookFor(code) });
    sendJson(res, 200, { ok: true, identity: id, count: Object.keys(ERROR_PLAYBOOK).length, playbook: ERROR_PLAYBOOK });
  }));

  // ── 一次性打包 ──────────────────────────────────────────
  r.get('/api/ai/dump', need(async (req, res) => {
    const id = requireAi(req, res);
    if (!id) return;
    const health = await healthSnapshot(ctx, { probe: false });
    const d = diagnose(ctx, health);
    const st = store.stats;
    sendJson(res, 200, {
      ok: true,
      generatedAt: now(),
      version: PKG_VERSION,
      identity: id,
      level: d.level,
      summary: d.summary,
      findings: d.findings,
      checks: d.checks,
      health,
      stats: {
        totals: st.totals,
        today: st.byDay[dayKey()] || null,
        last7d: Object.entries(st.byDay)
          .filter(([k]) => k >= dayKey(now() - 6 * 86400000))
          .map(([day, v]) => ({ day, ...v })),
        latency: metrics?.latencyStats() || null,
        recent15m: metrics?.recent(15 * 60_000) || null,
        topErrors: metrics?.errorsTop(10) || [],
        byModel: metrics?.modelStats() || [],
      },
      errors: store.data.requests
        .filter((rec) => !rec.ok)
        .slice(-20)
        .reverse()
        .map((rec) => ({ ts: rec.ts, code: rec.error, status: rec.status, model: rec.model, account: rec.accountLabel, ms: rec.ms, reqId: rec.reqId })),
      logs: (metrics?.logs || []).slice(-40),
      playbook: Object.fromEntries((metrics?.errorsTop(10) || []).map((e) => [e.code, playbookFor(e.code)])),
    });
  }));

  // ── 诊断 Token 管理 ─────────────────────────────────────
  r.post('/api/ai/token', need(async (req, res) => {
    const id = requireAi(req, res, { write: true });
    if (!id) return;
    store.settings.aiToken = `fpops-${randomToken(24)}`;
    store.save();
    store.audit('ai.token_reset', { via: id.via }, '');
    sendJson(res, 200, { ok: true, aiToken: store.settings.aiToken });
  }));

  // ── 主动探测 ────────────────────────────────────────────
  r.post('/api/ai/selftest', need(async (req, res) => {
    const id = requireAi(req, res, { write: true });
    if (!id) return;
    const body = await readJson(req).catch(() => ({}));
    const maxAccounts = clamp(num(body.accounts) || 3, 1, 10);
    const doChat = body.chat === undefined ? true : boolOf(body.chat === true ? '1' : String(body.chat));
    const wantStream = boolOf(body.stream === true ? '1' : String(body.stream || ''));
    const model = String(body.model || '').trim() || store.settings.defaultModel;
    const steps = [];
    const t0 = now();

    const step = async (name, fn, { critical = false } = {}) => {
      const at = now();
      try {
        const detail = await fn();
        steps.push({ step: name, ok: true, ms: now() - at, critical, detail });
        return detail;
      } catch (e) {
        steps.push({ step: name, ok: false, ms: now() - at, critical, error: { code: e.code || 'error', message: String(e.message || e).slice(0, 400), account: e.account || null } });
        return null;
      }
    };

    // 1) 存储可写
    await step('store:writable', () => {
      fs.accessSync(path.dirname(store.file), fs.constants.W_OK);
      const size = fs.statSync(store.file).size;
      return { file: store.file, sizeBytes: size, accounts: store.accounts.length, keys: store.keys.length };
    }, { critical: true });

    // 2) 上游目录
    const cat = await step('upstream:catalog', async () => {
      const c = await freepi.catalog({ force: true });
      return { models: Array.isArray(c.models) ? c.models.length : 0, latest: c.latest || null, min: c.min || null, clientVersion: store.settings.clientVersion };
    }, { critical: true });

    // 3) 每号 /me
    const accounts = store.accounts.filter((a) => a.enabled).slice(0, maxAccounts);
    for (const a of accounts) {
      await step(`account:${a.label}`, async () => {
        const me = await freepi.me(a);
        return {
          id: a.id,
          label: a.label,
          tier: me?.tier || null,
          guest: Boolean(me?.guest),
          credits: me?.remaining_credits_today ?? me?.credits_remaining ?? null,
          allowance: me?.allowance ?? me?.daily_allowance ?? null,
          expiresAt: a.expiresAt || null,
        };
      });
    }

    // 4) 广告曝光链路
    const ready = pool.status().find((a) => a.state === 'ready');
    if (ready) {
      await step('ads:impression', async () => {
        const acc = store.findAccount(ready.id);
        await freepi.ensureAds(acc, { force: true });
        return { account: ready.label, adsAt: acc.adsAt || 0 };
      });
    } else {
      steps.push({ step: 'ads:impression', ok: false, ms: 0, critical: false, error: { code: 'skipped', message: '没有 ready 状态的账号（都在冷却/停用/过期）' } });
    }

    // 5) 真发一次 chat
    if (doChat) {
      await step('chat:roundtrip', async () => {
        const lease = await pool.acquire({ timeoutMs: Math.min(20000, store.settings.poolWaitMs || 20000) });
        const account = lease.account;
        const at = now();
        let released = false;
        const release = (info) => {
          if (released) return;
          released = true;
          lease.release(info);
        };
        try {
          await freepi.ensureAds(account);
          const payload = {
            model,
            messages: [{ role: 'user', content: 'ping，只回一个 pong' }],
            max_tokens: 32,
            stream: wantStream,
          };
          const up = await freepi.chat(account, payload, {});
          if (!up.ok) {
            const err = await freepi.toError(up, 'selftest');
            const cls = freepi.classify(err);
            // 探出来的账号级故障要真的落在这个号上：disable 交给 pool 处理，
            // 否则 selftest 探出「账号被审查」却把它完好放回池子，白探一次
            release({ ok: false, cooldownMs: cls.cooldownMs, code: cls.code, reason: cls.reason, limit: cls.limit, disable: cls.disable });
            throw Object.assign(new Error(`${cls.code}: ${err.message}`), { code: cls.code, status: cls.status, account: account.label });
          }
          if (wantStream) {
            let text = '';
            for await (const chunk of up.body) text += Buffer.from(chunk).toString('utf8');
            release({ ok: true });
            return { model, stream: true, ms: now() - at, bytes: text.length };
          }
          const text = await up.text();
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* ignore */
          }
          release({ ok: true });
          const usage = json?.usage || null;
          return {
            model: json?.model || model,
            account: account.label,
            ms: now() - at,
            usage,
            costUsd: Number(usage?.cost ?? usage?.cost_details?.upstream_inference_cost ?? 0) || 0,
            content: String(json?.choices?.[0]?.message?.content || '').slice(0, 200),
            empty: !json?.choices?.[0]?.message?.content,
          };
        } catch (e) {
          release({ ok: false, cooldownMs: 2000, code: e.code || 'error', reason: e.message });
          throw e;
        }
      }, { critical: true });
    }

    const failed = steps.filter((s) => !s.ok);
    const criticalFailed = failed.filter((s) => s.critical);
    sendJson(res, 200, {
      ok: criticalFailed.length === 0,
      identity: id,
      level: criticalFailed.length ? 'critical' : failed.length ? 'warn' : 'ok',
      totalMs: now() - t0,
      summary: criticalFailed.length
        ? `关键项失败：${criticalFailed.map((s) => s.step).join(', ')}`
        : failed.length
          ? `部分失败：${failed.map((s) => s.step).join(', ')}`
          : '全部通过',
      steps,
      model,
      playbook: Object.fromEntries(failed.map((s) => [s.error?.code || 'error', playbookFor(s.error?.code || 'error')])),
    });
  }));

  return r;
}

function maskSecret(s) {
  if (!s) return '';
  return s.length <= 12 ? '…' : `${s.slice(0, 8)}…${s.slice(-4)}`;
}

// ── 健康快照 ──────────────────────────────────────────────
async function healthSnapshot(ctx, { probe = false } = {}) {
  const { store, freepi, pool, metrics } = ctx;
  const t = now();
  const st = pool.status();
  const count = (s) => st.filter((a) => a.state === s).length;

  let storeSize = null;
  try {
    storeSize = fs.statSync(store.file).size;
  } catch {
    /* 文件还没落过盘 */
  }

  const catAgeMs = freepi._catalogAt ? t - freepi._catalogAt : null;
  const issues = [];
  if (!freepi._catalog) issues.push({ id: 'catalog_missing', level: 'critical', title: '模型目录为空', detail: '还没成功拉到 /client-version' });
  else if (catAgeMs > 30 * 60_000) issues.push({ id: 'catalog_stale', level: 'warn', title: '模型目录已过期', detail: `上次刷新 ${Math.round(catAgeMs / 60000)} 分钟前` });
  if (!store.accounts.length) issues.push({ id: 'no_accounts', level: 'critical', title: '号池为空', detail: '去账号池添加账号' });
  else if (!store.accounts.some((a) => a.enabled)) issues.push({ id: 'no_enabled_accounts', level: 'critical', title: '没有已启用账号', detail: '全部被停用或过期' });
  else if (!st.some((a) => a.state === 'ready')) issues.push({ id: 'no_ready_accounts', level: 'warn', title: '此刻没有可用账号', detail: `${count('cooling')} 冷却 / ${count('busy')} 占用` });
  if (!store.keys.length) issues.push({ id: 'no_keys', level: 'warn', title: '没有对外 API Key', detail: '/v1 无法被调用' });
  if (store.data.admin?.mustSetPassword) issues.push({ id: 'default_password', level: 'warn', title: '管理员密码仍是初始值', detail: '建议尽快在设置页修改' });

  if (probe) {
    const at = now();
    try {
      const c = await freepi.catalog({ force: true });
      issues.push({ id: 'upstream_ok', level: 'info', title: '上游可达', detail: `${Array.isArray(c.models) ? c.models.length : 0} 个模型 · ${now() - at}ms` });
    } catch (e) {
      issues.push({ id: 'upstream_down', level: 'critical', title: '上游不可达', detail: String(e.message).slice(0, 200) });
    }
  }

  return {
    level: issues.some((i) => i.level === 'critical') ? 'critical' : issues.some((i) => i.level === 'warn') ? 'warn' : 'ok',
    process: {
      pid: process.pid,
      node: process.version,
      platform: process.platform,
      uptimeSec: Math.floor(process.uptime()),
      rssMb: +(process.memoryUsage().rss / 1048576).toFixed(1),
      heapUsedMb: +(process.memoryUsage().heapUsed / 1048576).toFixed(1),
      logFile: process.env.LOG_FILE || null,
    },
    store: {
      file: store.file,
      sizeBytes: storeSize,
      accounts: store.accounts.length,
      keys: store.keys.length,
      requestsRetained: store.data.requests.length,
      daysTracked: Object.keys(store.stats.byDay).length,
      since: store.stats.since,
    },
    accounts: {
      total: store.accounts.length,
      enabled: store.accounts.filter((a) => a.enabled).length,
      ready: count('ready'),
      busy: count('busy'),
      cooling: count('cooling'),
      disabled: count('disabled'),
      expired: count('expired'),
      waiters: pool.waiters.length,
      queue: pool.queueInfo(),
      // 会话亲和：命中率低 = 同一条对话在换号，上游会回「属于另一个账号」占位
      affinity: ctx.affinity?.stats?.() || null,
      pool: st,
    },
    catalog: {
      at: freepi._catalogAt || null,
      ageMs: catAgeMs,
      stale: catAgeMs === null || catAgeMs > 30 * 60_000,
      models: Array.isArray(freepi._catalog?.models) ? freepi._catalog.models.length : 0,
      enabledModels: annotate(freepi._catalog?.models || [], store.settings).filter((m) => m.enabled).length,
      latest: freepi._catalog?.latest || null,
      min: freepi._catalog?.min || null,
      clientVersion: store.settings.clientVersion || null,
      policy: normalizePolicy(store.settings.modelPolicy),
      defaultModel: freepi._catalog?.default_model || store.settings.defaultModel,
    },
    metrics: {
      windowMs: metrics?.windowMs || 0,
      total: metrics?.total || 0,
      ok: metrics?.ok || 0,
      latency: metrics?.latencyStats() || null,
      recent15m: metrics?.recent(15 * 60_000) || null,
      errors: metrics?.errorsTop(10) || [],
    },
    issues,
  };
}

// ── 诊断规则 ──────────────────────────────────────────────
function diagnose(ctx, health) {
  const { store, metrics } = ctx;
  const findings = [];
  const checks = [];
  const add = (ok, id, detail) => checks.push({ id, ok, detail });

  const push = (level, id, title, detail, fix = [], code = null) =>
    findings.push({ id, level, title, detail, fix, ...(code ? { code, playbook: playbookFor(code) } : {}) });

  // 1. 账号
  if (health.accounts.total === 0) {
    add(false, 'accounts', '0 个账号');
    push('critical', 'no_accounts', '号池为空', '一个账号都没有，/v1 会直接 503 no_account。', ERROR_PLAYBOOK.no_account.fix, 'no_account');
  } else if (health.accounts.enabled === 0) {
    add(false, 'accounts', '全部停用/过期');
    push('critical', 'no_enabled_accounts', '没有已启用账号', `共 ${health.accounts.total} 个号，全部不可用。`, ['重新登录失效账号', '检查 disabledReason'], 'no_account');
  } else {
    add(true, 'accounts', `${health.accounts.enabled}/${health.accounts.total} 启用，ready ${health.accounts.ready}`);
    if (health.accounts.ready === 0) {
      push('warn', 'no_ready_accounts', '此刻无可用账号', `${health.accounts.cooling} 个冷却中、${health.accounts.busy} 个占用中。`, ERROR_PLAYBOOK.all_accounts_cooling.fix, 'all_accounts_cooling');
    }
    const expired = health.accounts.pool.filter((a) => a.state === 'expired').map((a) => a.label);
    if (expired.length) push('warn', 'expired_accounts', '账号 JWT 过期', `过期：${expired.join('、')}`, ['重新浏览器连接'], 'unauthorized');
    const disabled = health.accounts.pool.filter((a) => a.state === 'disabled').map((a) => `${a.label}（${a.lastError?.code || '未知'}）`);
    if (disabled.length) push('warn', 'disabled_accounts', '有账号被停用', disabled.join('；'), ['确认是手动停用还是自动停用', '修好后重新启用'], 'unauthorized');
    // 排队压力：ETA 已经接近单次等待上限时，说明号池在过载边缘
    const q = health.accounts.queue || {};
    const waitMs = store.settings.poolWaitMs || 25000;
    if ((q.depth || 0) > 0 && (q.etaMs || 0) > waitMs * 0.8) {
      push(
        'warn',
        'queue_pressure',
        '号池排队压在临界点',
        `队列 ${q.depth} 个在等，${q.capacity} 个账号在轮转，平均占用 ${q.avgLeaseMs}ms，排完预计 ${Math.ceil((q.etaMs || 0) / 1000)}s（上限 ${Math.ceil(waitMs / 1000)}s）。再往上就会开始回 429 queue_full。`,
        ['加账号是最直接的办法', '或让客户端降并发：上游每号只允许 1 个在飞请求'],
        'queue_full',
      );
    }
  }

  // 1b. 会话亲和
  const aff = health.accounts.affinity;
  if (store.settings.conversationAffinity === false) {
    push(
      'warn',
      'affinity_off',
      '会话亲和已关闭',
      '同一条对话每次请求都可能换账号。上游会把「对话在换号」判成违规，返回 200 + 一段英文占位而不是结果。',
      ['把 settings.conversationAffinity 改回 true'],
      'conversation_owner_conflict',
    );
  } else if (aff) {
    add(true, 'affinity', `亲和 ${aff.size} 条，命中率 ${Math.round((aff.hitRate || 0) * 100)}%`);
    if (aff.conflicts > 0) {
      push(
        aff.conflicts > 20 ? 'warn' : 'info',
        'affinity_conflicts',
        '出现过「对话属于另一个账号」',
        `累计 ${aff.conflicts} 次，之后由亲和表自愈。集中在重启后的第一轮属正常（亲和表在重新学）。`,
        ERROR_PLAYBOOK.conversation_owner_conflict.fix,
        'conversation_owner_conflict',
      );
    }
  }

  // 2. Key
  if (health.store.keys === 0) {
    add(false, 'keys', '0 个 Key');
    push('warn', 'no_keys', '没有对外 API Key', '/v1 无法被调用（除了管理后台自身）。', ['后台「API Keys」新建一个'], 'invalid_api_key');
  } else add(true, 'keys', `${health.store.keys} 个 Key`);

  // 3. 上游目录
  if (!health.catalog.at) {
    add(false, 'catalog', '从未成功拉取');
    push('critical', 'catalog_missing', '模型目录从未拉取成功', '连不上 freepi 的 /client-version，/v1/models 会报 upstream_unavailable。', ERROR_PLAYBOOK.upstream_unavailable.fix, 'upstream_unavailable');
  } else if (health.catalog.stale) {
    add(false, 'catalog', '过期');
    push('warn', 'catalog_stale', '模型目录过期', `上次刷新 ${Math.round((health.catalog.ageMs || 0) / 60000)} 分钟前（正常 10 分钟一次）。`, ['检查出网与定时器', '看日志 catalog 相关报错'], 'catalog_failed');
  } else add(true, 'catalog', `${health.catalog.models} 个模型 · ${Math.round((health.catalog.ageMs || 0) / 1000)}s 前刷新`);

  // 4. 模型策略
  const visible = health.catalog.enabledModels;
  if (visible === 0) push('warn', 'no_visible_models', '对外一个模型都没开放', `策略 ${health.catalog.policy}，目录 ${health.catalog.models} 个。`, ['把模型策略改成 free_only 或 all'], 'model_disabled');
  else add(true, 'models', `${visible}/${health.catalog.models} 开放（${health.catalog.policy}）`);

  // 5. 错误率 / 延迟
  const rec = health.metrics.recent15m || {};
  if (rec.chatRequests >= 3) {
    if (rec.chatErrorRate >= 0.5) {
      const top = health.metrics.errors[0];
      add(false, 'error_rate', `近 15 分钟真实请求错误率 ${(rec.chatErrorRate * 100).toFixed(0)}%`);
      push(
        'warn',
        'high_error_rate',
        '近 15 分钟错误率偏高',
        `${rec.chatErrors}/${rec.chatRequests} 次真实请求失败${top ? `，最多的是 ${top.code}（${top.count} 次）` : ''}`,
        top ? playbookFor(top.code).fix : ['看 /api/ai/errors'],
        top?.code || null,
      );
    } else add(true, 'error_rate', `近 15 分钟真实请求错误率 ${(rec.chatErrorRate * 100).toFixed(0)}%`);
  } else add(true, 'error_rate', '样本不足');
  // 预检/调度拒绝（拿错 key、模型没开放、号池空）是客户端侧问题，不算服务健康度
  if (rec.preflight > 0) add(true, 'preflight', `${rec.preflight} 次预检/调度拒绝（不计入健康度，见 /api/ai/errors）`);

  const lat = health.metrics.latency;
  if (lat && lat.count >= 3) {
    if (lat.p95 > 45000) {
      add(false, 'latency', `p95 ${lat.p95}ms`);
      push('warn', 'slow_p95', '响应偏慢', `p95 ${lat.p95}ms，p99 ${lat.p99}ms，最大 ${lat.maxMs}ms。`, ['下调 requestTimeoutMs 让卡死请求早失败', '看 /api/ai/requests?minMs=30000', '检查上游 5xx'], 'http_502');
    } else add(true, 'latency', `p95 ${lat.p95}ms`);
  } else add(true, 'latency', '样本不足');

  // 6. 近期错误码 → 手册
  const codes = (health.metrics.errors || []).slice(0, 5);
  for (const e of codes) {
    const p = playbookFor(e.code);
    if (p.level === 'info') continue; // info 级别不重复报
    if (findings.some((f) => f.code === e.code)) continue;
    push(p.level === 'critical' ? 'warn' : p.level, `code_${e.code}`, `${e.code}：${p.title}`, `${e.count} 次，最后 ${new Date(e.lastAt).toISOString()}${e.lastMessage ? `，${e.lastMessage}` : ''}`, p.fix, e.code);
  }

  // 7. 存储 / 密码
  if (health.store.sizeBytes === null) {
    add(false, 'store', '数据文件缺失');
    push('warn', 'store_missing', '数据文件还没落盘', store.file, ['确认 DATA_DIR 可写'], null);
  } else add(true, 'store', `${(health.store.sizeBytes / 1024).toFixed(1)} KB，保留 ${health.store.requestsRetained} 条明细`);
  if (store.data.admin?.mustSetPassword) {
    push('warn', 'default_password', '管理员密码仍是初始值', '首次启动生成的密码没改过。', ['后台「设置」→ 修改密码'], null);
  }

  const rank = { ok: 0, info: 1, warn: 2, critical: 3 };
  const level = findings.reduce((m, f) => (rank[f.level] > rank[m] ? f.level : m), 'ok');
  const summary =
    level === 'ok'
      ? '没有发现异常'
      : findings
          .filter((f) => f.level === level || (level !== 'critical' && f.level === 'warn'))
          .slice(0, 3)
          .map((f) => f.title)
          .join('；');

  return { level, summary, findings: findings.sort((a, b) => rank[b.level] - rank[a.level]), checks };
}
