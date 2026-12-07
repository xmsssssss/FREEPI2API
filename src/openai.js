// 对外 OpenAI 兼容层：/v1/models + /v1/chat/completions（流式/非流式）
import { createRouter, readJson, sendJson, sendError, clientIp, now, uuid, sha256 } from './util.js';
import { looksFake200 } from './freepi.js';
import { filterVisible, modelState } from './models.js';
import {
  ConversationAffinity,
  conversationKey,
  isOwnerConflictText,
  looksLikeOwnerConflictPrefix,
  ownerConflictIn,
  OWNER_CONFLICT_TEXT,
} from './convo.js';

const estimateTokens = (text) => Math.ceil(String(text || '').length / 3.5);

// 流式开头扣住多久还没判断出来就放行（正常首包 0.3–2s，扣留几乎不影响 TTFT）
const STREAM_PROBE_MS = 3000;

function messagesChars(messages) {
  let n = 0;
  for (const m of messages || []) {
    if (typeof m.content === 'string') n += m.content.length;
    else if (Array.isArray(m.content)) for (const part of m.content) if (typeof part?.text === 'string') n += part.text.length;
    if (typeof m.reasoning_content === 'string') n += m.reasoning_content.length;
  }
  return n;
}

export function buildOpenAI(ctx) {
  const { store, freepi, pool, log, metrics } = ctx;
  const r = createRouter();
  const rpmHits = new Map(); // keyId -> [ts]
  // 单 key 在飞数：放 ctx 上，管理后台 / 诊断接口也要看
  const keyInflight = ctx.keyInflight instanceof Map ? ctx.keyInflight : new Map();
  // 对话 → 账号 的亲和表：同一条对话固定走同一个号，避免上游看到「对话在换号」
  // 挂在 ctx 上，管理后台 / 诊断接口也能读到命中率
  const affinity = ctx.affinity instanceof ConversationAffinity ? ctx.affinity : new ConversationAffinity();
  ctx.affinity = affinity;
  const affinityStats = () => affinity.stats();
  let affinityPrunedAt = 0;
  // 顺手按 TTL 剪一次（最多 1 分钟一次），把设置里的上限落下去
  const touchAffinity = () => {
    const t = now();
    if (t - affinityPrunedAt < 60_000) return;
    affinityPrunedAt = t;
    affinity.prune((store.settings.affinityTtlMin || 120) * 60_000);
    affinity.max = Math.max(64, Number(store.settings.affinityMax) || 5000);
  };

  const openaiError = (res, status, message, code, type = 'invalid_request_error') =>
    sendJson(res, status, { error: { message, type, param: null, code } });

  // 预检失败（401/403/400）也要落进统计：这些才是「报错调试」里最常被问的那类
  const reject = (res, status, message, code, extra = {}) => {
    record({
      ok: false,
      model: extra.model || null,
      account: null,
      key: extra.key || null,
      usage: {},
      ms: extra.ms || 0,
      stream: Boolean(extra.stream),
      estimated: false,
      status,
      reqId: extra.reqId || null,
      error: code,
      errorMessage: message,
      phase: extra.phase || 'preflight',
      endpoint: extra.endpoint || 'chat',
    });
    openaiError(res, status, message, code, extra.type);
  };

  function authKey(req, res, extra = {}) {
    const raw = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
    if (!m) {
      reject(res, 401, '缺少 Authorization: Bearer <key>', 'invalid_api_key', { ...extra, type: 'authentication_error' });
      return null;
    }
    const secret = m[1].trim();
    const key = store.findKeyBySecret(secret);
    if (!key) {
      reject(res, 401, 'API key 无效', 'invalid_api_key', { ...extra, type: 'authentication_error' });
      return null;
    }
    if (!key.enabled) {
      reject(res, 403, 'API key 已停用', 'key_disabled', { ...extra, key, type: 'permission_error' });
      return null;
    }
    // RPM
    if (key.rpm > 0) {
      const t = now();
      const hits = (rpmHits.get(key.id) || []).filter((x) => t - x < 60000);
      if (hits.length >= key.rpm) {
        reject(res, 429, `超过该 key 的每分钟请求上限 (${key.rpm} RPM)`, 'rate_limit_exceeded', { ...extra, key, type: 'rate_limit_error' });
        return null;
      }
      hits.push(t);
      rpmHits.set(key.id, hits);
    }
    // 日 token 配额
    if (key.dailyTokenQuota > 0) {
      const used = key.tokensDay === new Date().toISOString().slice(0, 10) ? key.tokensToday || 0 : 0;
      if (used >= key.dailyTokenQuota) {
        reject(res, 429, `该 key 今日 token 配额已用尽 (${key.dailyTokenQuota})`, 'quota_exceeded', { ...extra, key, type: 'rate_limit_error' });
        return null;
      }
    }
    // 单 key 并发上限：号池就 N 个坑，一个客户端不该能把池子占满
    if (key.maxConcurrency > 0) {
      const used = keyInflight.get(key.id) || 0;
      if (used >= key.maxConcurrency) {
        reject(res, 429, `该 key 的并发上限是 ${key.maxConcurrency}，当前已有 ${used} 个在跑`, 'key_concurrency_exceeded', {
          ...extra,
          key,
          type: 'rate_limit_error',
        });
        return null;
      }
    }
    return key;
  }

  async function resolveModel(requested) {
    let models = [];
    try {
      models = await freepi.models();
    } catch {
      models = [];
    }
    const fallback = store.settings.defaultModel || 'particle';
    let id = typeof requested === 'string' && requested.trim() ? requested.trim() : fallback;
    id = id.replace(/^freepi\//i, '');
    let hit = models.find((m) => m.id === id);
    if (!hit) hit = models.find((m) => (m.stats_id || '').split('/').pop() === id);
    if (hit) return { id: hit.id, model: hit, known: true };
    if (store.settings.allowUnknownModels) return { id, model: { id, free: false, access: null }, known: false };
    return null;
  }

  // ── /v1/models ──────────────────────────────────────────
  r.get('/v1/models', async (req, res) => {
    const key = authKey(req, res, { endpoint: 'models' });
    if (!key) return;
    let models = [];
    try {
      models = await freepi.models();
    } catch (e) {
      return reject(res, 502, `上游模型目录不可用: ${e.message}`, 'upstream_unavailable', { key, endpoint: 'models', type: 'server_error' });
    }
    // 先按「模型开放策略」过滤，再按 key 的白名单过滤
    const visible = filterVisible(models, store.settings);
    const allow = Array.isArray(key.allowedModels) ? key.allowedModels : [];
    const list = visible
      .filter((m) => !allow.length || allow.includes(m.id))
      .map((m) => ({
        id: m.id,
        object: 'model',
        created: Math.floor((freepi._catalogAt || now()) / 1000),
        owned_by: 'freepi',
        name: m.name,
        free: Boolean(m.free),
        access: m.access || null,
        usage_x: m.usage_x ?? null,
        section: m.section || null,
      }));
    sendJson(res, 200, { object: 'list', data: list });
  });

  // ── /v1/chat/completions ────────────────────────────────
  r.post('/v1/chat/completions', async (req, res) => {
    const reqId = uuid();
    res.setHeader('x-request-id', reqId);
    const key = authKey(req, res, { reqId });
    if (!key) return;

    // 该 key 的在飞计数：finish / close 都会触发，用 once 守卫只减一次
    let inflightDone = false;
    const releaseInflight = () => {
      if (inflightDone) return;
      inflightDone = true;
      const n = (keyInflight.get(key.id) || 1) - 1;
      if (n <= 0) keyInflight.delete(key.id);
      else keyInflight.set(key.id, n);
    };
    keyInflight.set(key.id, (keyInflight.get(key.id) || 0) + 1);
    res.once('finish', releaseInflight);
    res.once('close', releaseInflight);

    let body;
    try {
      body = await readJson(req, 12 * 1024 * 1024);
    } catch (e) {
      return reject(res, e.statusCode || 400, e.message, 'invalid_json', { reqId, key });
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return reject(res, 400, 'messages 必须是非空数组', 'invalid_messages', { reqId, key, model: body.model });
    }
    const resolved = await resolveModel(body.model);
    if (!resolved) {
      const visible = filterVisible(await freepi.models().catch(() => []), store.settings).map((m) => m.id);
      return reject(
        res,
        400,
        `未知模型: ${body.model}（当前可用的有 ${visible.join(', ') || '（空）'}）`,
        'model_not_found',
        { reqId, key, model: String(body.model || '') },
      );
    }
    // 模型开放策略：默认只放免费档，付费档在这里就挡掉，不用先打上游
    const mState = modelState(store.settings, resolved.model);
    if (!mState.enabled) {
      return reject(res, 403, `模型 ${resolved.id} 未开放对外使用：${mState.reason}`, 'model_disabled', {
        reqId,
        key,
        model: resolved.id,
        type: 'permission_error',
      });
    }
    if (Array.isArray(key.allowedModels) && key.allowedModels.length && !key.allowedModels.includes(resolved.id)) {
      return reject(res, 403, `该 key 不允许使用模型 ${resolved.id}`, 'model_not_allowed', {
        reqId,
        key,
        model: resolved.id,
        type: 'permission_error',
      });
    }

    const wantsStream = body.stream === true;
    const startedAt = now();
    // ── 会话亲和 ────────────────────────────────────────────
    // 上游把一条对话绑在首次服务它的账号上；换号继续会被回 200 + 占位句。
    // 所以同一条对话必须固定一个号，宁可排队也不轮换。
    const affinityOn = store.settings.conversationAffinity !== false;
    const convKey = affinityOn ? conversationKey(body.messages) : null;
    // 亲和号还在就只等它。挂了、被停用、过期、冷却太久 → 放掉，重新分配
    const pinnedAccount = () => {
      if (!convKey) return null;
      const id = affinity.get(convKey);
      if (!id) return null;
      const acc = store.accounts.find((a) => a.id === id);
      if (!acc || !acc.enabled || pool.isExpired(acc)) {
        affinity.drop(convKey);
        return null;
      }
      // 冷却太久就别干等了：放掉亲和，让它自然换号（换号可能撞占位，但总比 429 强）
      if ((acc.cooldownUntil || 0) - now() > 5000) {
        affinity.drop(convKey);
        return null;
      }
      return id;
    };
    // 撞上「对话属于别的账号」时：既不冷却账号（不是号的错），也要记下来
    const onOwnerConflict = (account, attempt, { recordNow = true } = {}) => {
      affinity.dropFor(convKey, account.id);
      lastError = {
        code: 'conversation_owner_conflict',
        status: 409,
        message: '上游判定这条对话属于另一个账号（本代理换了号）',
        reason:
          '这条对话在上游已经被别的账号占用，继续用它只会一直拿到那句英文占位。新建一条对话即可恢复。',
      };
      log.warn('会话属于别的账号，撤销亲和后换号重试', {
        account: account.label,
        attempt: attempt + 1,
        conversation: convKey ? convKey.slice(0, 8) : null,
      });
      if (!recordNow) return;
      record({
        ok: false,
        model: resolved.id,
        account,
        key,
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        ms: now() - startedAt,
        stream: wantsStream,
        estimated: false,
        status: 409,
        reqId,
        error: 'conversation_owner_conflict',
        errorMessage: '上游返回「对话属于另一个 free-pi 账号」占位，已撤销亲和',
      });
    };
    // 真的服务成功之后才记亲和：中途被广告闸/限流打回的号不该占用这条对话
    const rememberOwner = (account) => {
      if (!convKey) return;
      touchAffinity();
      affinity.set(convKey, account.id);
    };
    const maxAttempts = Math.max(1, Math.min(6, store.settings.maxAttempts || 3));
    // 撞占位时要靠「多试几个号」找到真正的主人，所以按号池规模放宽尝试次数
    const attempts = convKey ? Math.max(maxAttempts, Math.min(6, pool.capacity())) : maxAttempts;
    const tried = new Set();
    let fatal = false;
    const clientGone = { value: false };
    // 跨重试共享一个等待预算：以前每轮重试各自等 poolWaitMs，3 次就是 75s
    const retryBudget = Number(store.settings.retryBudgetMs) || Number(store.settings.poolWaitMs) || 25000;
    const waitDeadline = startedAt + retryBudget;
    const onClose = () => {
      clientGone.value = true;
    };
    req.on('aborted', onClose);
    res.on('close', onClose);

    let lastError = null;
    // 最后一次真正打到上游的账号——失败记录要能指认是谁，否则 403/409 这类
    // 账号级问题在明细里全是 accountId:null，事后无法定位该摘哪个号
    let lastAccount = null;

    for (let attempt = 0; attempt < attempts; attempt++) {
      let lease;
      // 亲和的号这一轮已经试过了，就不能再拿它当目标（否则会把自己排进一个永远不来的队列）
      let pinId = pinnedAccount();
      if (pinId && tried.has(pinId)) pinId = null;
      try {
        lease = await pool.acquire({
          exclude: tried,
          accountId: pinId || undefined,
          timeoutMs: store.settings.poolWaitMs || 25000,
          deadline: waitDeadline,
        });
      } catch (e) {
        if (!lastError) {
          const snap = pool.status();
          const cooling = snap.filter((a) => a.state === 'cooling');
          const ready = snap.filter((a) => a.state === 'ready').length;
          // 排队来不及：立刻告诉客户端多久后来，别让它干等一轮再失败
          if (e.code === 'queue_full') {
            const retryAfter = Math.max(1, Math.min(600, Math.ceil((e.retryAfterMs || 5000) / 1000)));
            res.setHeader('retry-after', String(retryAfter));
            res.setHeader('x-queue-depth', String(e.queue ?? pool.queueDepth()));
            return reject(res, 429, `${e.message}（retry-after ${retryAfter}s）`, 'queue_full', {
              reqId,
              key,
              model: resolved.id,
              stream: wantsStream,
              ms: now() - startedAt,
              phase: 'scheduling',
              type: 'rate_limit_error',
            });
          }
          if (cooling.length && !ready) {
            const retry = Math.max(1, Math.ceil(Math.min(...cooling.map((a) => a.cooldownLeftMs)) / 1000));
            res.setHeader('retry-after', String(retry));
            return reject(res, 429, `所有账号都在冷却，最快 ${retry}s 后可用（号池 ${snap.length} 个）`, 'all_accounts_cooling', {
              reqId,
              key,
              model: resolved.id,
              stream: wantsStream,
              ms: now() - startedAt,
              phase: 'scheduling',
              type: 'rate_limit_error',
            });
          }
          return reject(res, 503, `${e.message}。号池共 ${snap.length} 个账号，可用 ${ready} 个。`, e.code || 'no_account', {
            reqId,
            key,
            model: resolved.id,
            stream: wantsStream,
            ms: now() - startedAt,
            phase: 'scheduling',
            type: 'server_error',
          });
        }
        break;
      }

      const account = lease.account;
      lastAccount = account;
      tried.add(account.id);
      const t0 = now();
      let leaseReleased = false;
      const release = (info) => {
        if (leaseReleased) return;
        leaseReleased = true;
        lease.release(info);
      };

      try {
        // 广告曝光不够会被上游 403/pause，先确保曝光
        await freepi.ensureAds(account);

        const payload = {
          ...body,
          model: resolved.id,
          stream: wantsStream,
        };
        if (wantsStream && store.settings.captureStreamUsage && payload.stream_options == null) {
          payload.stream_options = { include_usage: true };
        }

        const upstream = await freepi.chat(account, payload, {});
        const upstreamReqId = upstream.headers.get('x-request-id') || '';
        if (upstreamReqId) res.setHeader('x-upstream-request-id', upstreamReqId);
        const notice = upstream.headers.get('x-freepi-notice');
        if (notice) log.info('上游通告', { notice, account: account.label });

        if (!upstream.ok) {
          const err = await freepi.toError(upstream, 'chat');
          const cls = freepi.classify(err);
          // fatal 错误（模型要付费、参数不对、上下文超限）换号也没用，直接把上游结论交出去
          lastError = { ...cls, message: err.message, status: cls.fatal ? cls.status : err.status, upstreamStatus: err.status };

          if (cls.fatal) {
            release({ ok: true }); // 账号本身没问题，不冷却、不计失败
            log.warn('上游业务拒绝，不再换号', { account: account.label, code: cls.code, upstreamStatus: err.status });
            fatal = true;
            break;
          }

          if (cls.limit === 'concurrent_session') {
            const rs = await freepi.resetSession(account);
            account.sessionId = uuid();
            account.adsAt = 0;
            log.warn('会话坑占满，已 reset 并换 sessionId', { account: account.label, ok: rs.ok });
          }
          if (cls.warm) {
            await freepi.ensureAds(account, { force: true }).catch(() => {});
          }
          release({ ok: false, cooldownMs: cls.cooldownMs, code: cls.code, reason: cls.reason, limit: cls.limit, disable: cls.disable });
          log.warn('上游拒绝，换号重试', {
            account: account.label,
            code: cls.code,
            status: cls.status,
            cooldownMs: cls.cooldownMs,
            attempt: attempt + 1,
          });
          // 号被停用（token 失效 / 被封审）后不能再钉着它，否则这条对话永远打在一个死号上
          if (cls.disable && convKey) affinity.dropFor(convKey, account.id);
          continue;
        }

        // 上游对「这条对话属于别的账号」回的是 200 + 普通 JSON，即使请求里 stream:1
        // 也一样——只是 content-type 不是 SSE。这时还没写出任何响应头，必须先认掉。
        if (wantsStream) {
          const ctype = String(upstream.headers.get('content-type') || '');
          if (!ctype.includes('text/event-stream')) {
            const text = await upstream.text().catch(() => '');
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {
              /* 不是 JSON，下面按异常处理 */
            }
            if (json && ownerConflictIn(json)) {
              release({ ok: true });
              onOwnerConflict(account, attempt);
              continue;
            }
            lastError = {
              code: 'upstream_not_streaming',
              status: 502,
              message: '上游对 stream=1 回了非 SSE 响应',
            };
            release({
              ok: false,
              cooldownMs: store.settings.cooldown.server || 8000,
              code: 'upstream_not_streaming',
              reason: `上游未返回 SSE（content-type: ${ctype || '空'}）`,
            });
            log.warn('流式请求上游未回 SSE', { account: account.label, contentType: ctype });
            continue;
          }
        }

        // ── 流式 ──
        if (wantsStream) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          });

          const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
          let sawContent = false;
          let outChars = 0;
          let outText = ''; // 前若干字符，用来认「对话属于别的账号」那句占位
          let buf = '';
          const started = now();

          const reader = upstream.body.getReader();
          const decoder = new TextDecoder();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (clientGone.value) {
                await upstream.body.cancel().catch(() => {});
                break;
              }
              res.write(Buffer.from(value));
              buf += decoder.decode(value, { stream: true });
              // 逐行解析 usage / 是否真有内容
              let idx;
              while ((idx = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 1);
                if (!line.startsWith('data:')) continue;
                const data = line.slice(5).trim();
                if (!data || data === '[DONE]') continue;
                try {
                  const obj = JSON.parse(data);
                  const delta = obj.choices?.[0]?.delta || {};
                  if (delta.content || delta.reasoning_content || delta.tool_calls) sawContent = true;
                  if (typeof delta.content === 'string') outChars += delta.content.length;
                  if (typeof delta.content === 'string' && outText.length < 400) outText += delta.content;
                  else if (typeof delta.reasoning_content === 'string') outChars += delta.reasoning_content.length;
                  if (obj.usage) {
                    usage.prompt_tokens = obj.usage.prompt_tokens ?? usage.prompt_tokens;
                    usage.completion_tokens = obj.usage.completion_tokens ?? usage.completion_tokens;
                    usage.total_tokens = obj.usage.total_tokens ?? usage.total_tokens;
                  }
                } catch {
                  /* 半包，忽略 */
                }
              }
            }
          } catch (e) {
            log.warn('流式转发中断', { err: e.message, account: account.label });
          } finally {
            res.end();
            req.off('aborted', onClose);
            res.off('close', onClose);
          }

          // 占位如果是以 SSE 分片到的，响应头早发出去了，没法再改状态码；
          // 但至少要如实记账、撤销亲和，别把它算成一次成功补全。
          const ownerHit = isOwnerConflictText(outText);
          const fake = !ownerHit && usage.prompt_tokens === 0 && usage.completion_tokens === 0 && !sawContent;
          // 上游只在 stream_options.include_usage 时回 usage；拿不到就按实际流出的字符估，别瞎填常数
          const estimated = !usage.prompt_tokens && !usage.completion_tokens;
          if (estimated) {
            usage.prompt_tokens = estimateTokens(messagesChars(body.messages));
            usage.completion_tokens = estimateTokens('x'.repeat(outChars));
            usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
          } else if (!usage.total_tokens) {
            usage.total_tokens = (usage.prompt_tokens || 0) + (usage.completion_tokens || 0);
          }
          if (ownerHit) {
            // 已经在流里把话发出去了，改不了状态码。记账记成失败、撤销亲和、
            // 让下游下次新建对话；不再续用这条被污染的亲和。
            record({
              ok: false,
              model: resolved.id,
              account,
              key,
              usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
              ms: now() - started,
              stream: true,
              estimated: false,
              status: 409,
              reqId,
              error: 'conversation_owner_conflict',
              errorMessage: '流式返回了「对话属于另一个账号」占位（响应头已发出，无法改状态码）',
            });
            release({ ok: true });
            onOwnerConflict(account, attempt, { recordNow: false });
            log.warn('流式命中会话占位：已发出，只能事后记账', { account: account.label });
            return;
          }
          record({ ok: !fake, model: resolved.id, account, key, usage, ms: now() - started, stream: true, estimated, status: 200, reqId });
          release({ ok: !fake, cooldownMs: fake ? store.settings.cooldown.ads_required || 2000 : 0, code: fake ? 'ads_required' : null, reason: fake ? '流式返回空内容（广告闸）' : '' });
          if (fake) log.warn('流式疑似假 200（广告闸）', { account: account.label });
          else rememberOwner(account);
          return;
        }

        // ── 非流式 ──
        const text = await upstream.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* ignore */
        }

        // 占位：上游把这条对话判给别的账号了（200 + 一句话 + usage 全零）
        if (json && ownerConflictIn(json)) {
          release({ ok: true }); // 账号本身没问题，不冷却、不计失败
          onOwnerConflict(account, attempt);
          continue;
        }

        if (json && looksFake200(json)) {
          const cls = freepi.classify({ status: 200, code: 'ads_required', message: 'fake 200' });
          release({ ok: false, cooldownMs: cls.cooldownMs, code: 'ads_required', reason: cls.reason, limit: cls.limit, warm: true });
          await freepi.ensureAds(account, { force: true }).catch(() => {});
          log.warn('假 200（广告闸），重打曝光后重试', { account: account.label, attempt: attempt + 1 });
          lastError = { code: 'ads_required', message: '上游返回空内容（广告曝光不足）' };
          continue;
        }

        const usage = json?.usage || {
          prompt_tokens: estimateTokens(messagesChars(body.messages)),
          completion_tokens: estimateTokens(json?.choices?.[0]?.message?.content || ''),
          total_tokens: 0,
        };
        if (!usage.total_tokens) usage.total_tokens = (usage.prompt_tokens || 0) + (usage.completion_tokens || 0);
        const estimated = !json?.usage;
        record({ ok: true, model: json?.model || resolved.id, account, key, usage, ms: now() - t0, stream: false, estimated, status: upstream.status, reqId });
        release({ ok: true });
        rememberOwner(account);

        res.writeHead(upstream.status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(text),
        });
        res.end(text);
        return;
      } catch (e) {
        const cls = freepi.classify(e);
        lastError = { ...cls, message: e.message, status: cls.fatal ? cls.status : cls.status };
        release({ ok: false, cooldownMs: cls.cooldownMs, code: cls.code, reason: e.message, limit: cls.limit, disable: cls.disable });
        log.error('代理异常', { err: e.message, account: account.label, attempt: attempt + 1 });
        if (res.headersSent) {
          // 已经开始回包，没法换成错误 JSON；至少把这次失败记进统计
          record({
            ok: false,
            model: resolved.id,
            account,
            key,
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            ms: now() - startedAt,
            stream: wantsStream,
            estimated: false,
            status: 502,
            reqId,
            error: cls.code || 'upstream_error',
          });
          res.end();
          return;
        }
        if (cls.fatal) {
          fatal = true;
          break;
        }
        continue;
      }
    }

    // 全部账号都失败（或上游给了不可重试的业务拒绝）
    // 会话冲突不是「服务挂了」，是这条对话在上游被别的号占了：给它 409，
    // 别落成 503 让客户端以为是本代理的问题、白白重试。
    const conflict = lastError?.code === 'conversation_owner_conflict';
    const status = conflict
      ? 409
      : fatal
        ? lastError?.status && lastError.status >= 400 && lastError.status <= 499
          ? lastError.status
          : 502
        : lastError?.status === 429
          ? 429
          : 503;
    const code = lastError?.code || 'upstream_error';
    const msg = conflict
      ? lastError?.reason || lastError?.message || '这条对话在上游属于另一个账号'
      : fatal
        ? lastError?.reason || lastError?.message || '上游拒绝了这次请求'
        : lastError
          ? `所有可用账号都失败：${code} ${lastError.message || ''}`.trim()
          : '号池没有可用账号';
    record({
      ok: false,
      model: resolved.id,
      account: lastAccount,
      key,
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      ms: now() - startedAt,
      stream: wantsStream,
      estimated: false,
      status,
      reqId,
      error: code,
      errorMessage: msg,
    });
    return openaiError(res, status, msg, code, fatal || conflict ? 'invalid_request_error' : 'server_error');
  });

  function record({ ok, model, account, key, usage, ms, stream, estimated, status, reqId, error = null, errorMessage = null, phase = 'chat', endpoint = 'chat' }) {
    // 上游是 OpenRouter 一系的响应，会带 usage.cost（真实美元成本）；免费模型没有
    const costUsd = Number(usage?.cost ?? usage?.cost_details?.upstream_inference_cost ?? 0) || 0;
    const rec = {
      ts: now(),
      reqId,
      ok,
      model: model || 'unknown',
      accountId: account?.id || null,
      accountLabel: account?.label || null,
      keyId: key?.id || null,
      keyName: key?.name || null,
      promptTokens: usage.prompt_tokens || 0,
      completionTokens: usage.completion_tokens || 0,
      totalTokens: usage.total_tokens || (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
      costUsd,
      ms,
      stream,
      estimated: Boolean(estimated),
      status,
      error,
      errorMessage: errorMessage ? String(errorMessage).slice(0, 300) : null,
      phase,
      endpoint,
    };
    store.recordRequest(rec);
    metrics?.record(rec);

    if (key) {
      key.lastUsedAt = now();
      const dk = new Date().toISOString().slice(0, 10);
      if (key.tokensDay !== dk) {
        key.tokensDay = dk;
        key.tokensToday = 0;
      }
      key.tokensToday = (key.tokensToday || 0) + rec.totalTokens;
      key.totalTokens = (key.totalTokens || 0) + rec.totalTokens;
      key.totalRequests = (key.totalRequests || 0) + 1;
      store.save();
    }
    log.info('chat', {
      model: rec.model,
      account: rec.accountLabel,
      key: rec.keyName,
      tokens: rec.totalTokens,
      ms: rec.ms,
      stream: rec.stream,
      ok: rec.ok,
    });
  }

  return r;
}