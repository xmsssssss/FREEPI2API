// 凭证识别层：把用户粘贴的任何东西分类成「能进号池的令牌」或「带原因的拒绝」。
//
// 背景（实测于 2026-12-03）：
//   - 后台能用的凭证是 /auth/token 或 /auth/connect/poll 发的长效 JWT（约 90 天）。
//   - 浏览器里 freepi.ai 用的是 Clerk，__session cookie 里的 JWT 只有 60 秒寿命
//     （iat 与 exp 相差 60s），且由 clerk.freepi.ai 签发，进号池等于存个废字符串。
//   - 所以贴 cookie 这条路必须在入口处说清楚，而不是默默入库再 401。

/** 低于这个寿命（秒）的不可能是可存储凭证——Clerk 浏览器会话就是 60s。 */
export const STORABLE_MIN_TTL = 300;

export function isJwtShape(t) {
  return /^eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}$/.test(String(t).trim());
}

/** 宽松判定：只要三段且头段是 eyJ 开头就当 JWT 来审视（截断的签名也要认出来，别放成"不透明令牌"）。 */
export function looksLikeJwt(t) {
  const parts = String(t ?? '').trim().split('.');
  return parts.length === 3 && /^eyJ[A-Za-z0-9_-]{4,}$/.test(parts[0]) && parts[1].length >= 8;
}

export function decodeJwt(token) {
  const s = String(token).trim();
  const parts = s.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return json && typeof json === 'object' ? json : null;
  } catch {
    return null;
  }
}

/** 解析 `a=1; b=2` 形式的 cookie 串。 */
export function parseCookieHeader(str) {
  const out = {};
  for (const part of String(str).split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function looksLikeCookieJar(s) {
  return !s.includes('\n') && s.includes('=') && s.includes(';');
}

/** 从 cookie 串里挑出 Clerk 会话 JWT（__session 或 __session_<instance>）。 */
export function sessionFromCookies(jar) {
  const c = parseCookieHeader(jar);
  const keys = Object.keys(c);
  const exact = keys.find((k) => k === '__session');
  const scoped = keys.find((k) => k.startsWith('__session_'));
  const key = exact || scoped;
  if (!key) return null;
  return { key, value: c[key], hasRefresh: keys.some((k) => k.startsWith('__refresh')) };
}

const short = (s, n = 18) => (String(s).length > n ? `${String(s).slice(0, n)}…` : String(s));

/**
 * 单个候选凭证 → 判定结果。
 * @returns {{ok:boolean, kind:string, value?:string, note?:string, reason?:string, meta?:object}}
 */
export function classifyCredential(input, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const raw = String(input ?? '').trim();
  if (!raw) return { ok: false, kind: 'empty', reason: '空字符串' };

  // 1) 整串 cookie：只取出 __session，然后按 JWT 继续判定
  if (looksLikeCookieJar(raw) && !looksLikeJwt(raw)) {
    const s = sessionFromCookies(raw);
    if (!s) {
      return {
        ok: false,
        kind: 'cookie_jar',
        reason: '这是一串浏览器 cookie，但里面没有 __session 字段；号池要的是长效 JWT，不是 cookie。',
      };
    }
    const inner = classifyCredential(s.value, { nowSec });
    if (!inner.ok) {
      return {
        ...inner,
        kind: inner.kind === 'clerk_session' ? 'clerk_session' : 'cookie_jar',
        reason: `${inner.reason}（取自 cookie 的 ${s.key}）`,
        meta: { ...inner.meta, cookieKey: s.key, hasRefresh: s.hasRefresh },
      };
    }
    return { ...inner, meta: { ...inner.meta, cookieKey: s.key } };
  }

  // 2) JWT：看签发方与剩余寿命
  const payload = decodeJwt(raw);
  if (looksLikeJwt(raw) && !payload) {
    return {
      ok: false,
      kind: 'broken_jwt',
      reason: '看着像 JWT 但载荷解不出来（可能被截断或复制不全），重新复制完整的 eyJ….eyJ….xxx',
    };
  }
  if (payload) {
    const iss = typeof payload.iss === 'string' ? payload.iss : '';
    const isClerk = /(^|\.|\/\/)clerk[.\/]/i.test(iss);
    const ttl = Number(payload.exp) - Number(payload.iat);
    const leftSec = Number(payload.exp) - nowSec;

    if (isClerk || (Number.isFinite(ttl) && ttl > 0 && ttl <= STORABLE_MIN_TTL)) {
      const ttlText = Number.isFinite(ttl) ? `${ttl}s` : '未知';
      const state = leftSec <= 0 ? `已过期 ${Math.abs(leftSec)}s` : `还剩 ${leftSec}s`;
      const who = isClerk
        ? `这是 Clerk 浏览器会话令牌（签发方 ${iss || 'clerk'}），寿命 ${ttlText}，${state}。浏览器每秒都在换新的，存进号池立刻失效；请改用「浏览器连接」或「GitHub 设备码」。`
        : `这个 JWT 寿命只有 ${ttlText}（签发方 ${iss || '未知'}），${state}。号池要求至少 5 分钟寿命；请改用「浏览器连接」或「GitHub 设备码」。`;
      return {
        ok: false,
        kind: 'clerk_session',
        reason: who,
        meta: { iss, ttl, leftSec, sub: payload.sub || null, sid: payload.sid || null },
      };
    }

    if (leftSec <= 0) {
      const exp = new Date(Number(payload.exp) * 1000).toISOString();
      return {
        ok: false,
        kind: 'expired_jwt',
        reason: `JWT 已过期（exp ${exp}，过期 ${-leftSec}s）。重新登录拿一个新的。`,
        meta: { iss, leftSec },
      };
    }

    return {
      ok: true,
      kind: 'jwt',
      value: raw,
      note: iss ? `iss ${iss}` : '',
      meta: { iss, leftSec, sub: payload.sub || null, exp: Number(payload.exp) },
    };
  }

  // 3) 不透明令牌（connect 令牌 43 字符、旧版 API key）：收紧成 base64url 单段 32~80 字符
  if (/^[A-Za-z0-9_-]{32,80}$/.test(raw)) {
    return {
      ok: true,
      kind: 'opaque',
      value: raw,
      note: `不透明令牌（${raw.length} 字符）`,
      meta: {},
    };
  }

  const hint = raw.includes('.') ? '（含点号但没有完整三段结构，JWT 大概被截断了）' : '';
  return {
    ok: false,
    kind: 'unknown',
    reason: `既不像 JWT 也不像 cookie${hint}（长度 ${raw.length}，前 18 字符「${short(raw)}」）`,
  };
}

/**
 * 把一整块粘贴文本拆成候选列表。
 * 支持：JSON 数组 / {"tokens":[...]} / {"accounts":[{token}]} / 每行一个 / cookie 头（整行算一条）/ 逗号空格分隔。
 */
export function splitCandidates(raw) {
  return dedupe(splitRaw(raw));
}

function splitRaw(raw) {
  // 已经解析成对象/数组的情况
  if (Array.isArray(raw)) {
    return raw.map((x) => (typeof x === 'string' ? x : x?.token)).filter(Boolean).map((t) => String(t).trim());
  }
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.tokens)) return splitRaw(raw.tokens);
    if (Array.isArray(raw.accounts)) return splitRaw(raw.accounts);
    if (typeof raw.token === 'string') return [raw.token.trim()];
    if (typeof raw.text === 'string') return splitRaw(raw.text);
    return [];
  }

  let text = String(raw ?? '').trim();
  if (!text) return [];

  // 先试 JSON
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const nested = splitCandidates(parsed);
      if (nested.length) return dedupe(nested);
    } catch {
      /* 退回按行拆 */
    }
  }

  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const l = line.trim();
    if (!l) continue;
    if (looksLikeCookieJar(l)) {
      out.push(l); // cookie 头整行保留，交给 classifyCredential 抽 __session
      continue;
    }
    for (const piece of l.split(/[\s,]+/)) {
      const p = piece.trim().replace(/^["']|["']$/g, '');
      if (p) out.push(p);
    }
  }
  return dedupe(out);
}

function dedupe(list) {
  return [...new Set(list.map((x) => String(x).trim()).filter(Boolean))];
}
