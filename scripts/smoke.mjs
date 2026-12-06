// 端到端冒烟：不花上游额度也能验证 80% 的链路
// 用法：node scripts/smoke.mjs            （默认 http://127.0.0.1:8899）
//       BASE=http://127.0.0.1:9000 ADMIN_PASSWORD=xxx node scripts/smoke.mjs
const BASE = process.env.BASE || process.env.FP2A_BASE || 'http://127.0.0.1:8899';
const PW = process.env.ADMIN_PASSWORD || '';

let cookie = '';
const results = [];
const ok = (name, extra = '') => results.push(['\x1b[32m✓\x1b[0m', name, extra]);
const bad = (name, extra = '') => results.push(['\x1b[31m✗\x1b[0m', name, extra]);

async function call(path, { method = 'GET', body, key, raw = false } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (key) headers.authorization = `Bearer ${key}`;
  if (cookie) headers.cookie = cookie;
  const res = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* ignore */
  }
  return { status: res.status, json, text, raw };
}

const step = async (name, fn) => {
  try {
    const r = await fn();
    ok(name, typeof r === 'string' ? r : '');
  } catch (e) {
    bad(name, e.message);
  }
};

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

console.log(`\n  freepi2api smoke → ${BASE}\n  ${'─'.repeat(58)}`);

await step('healthz', async () => {
  const r = await call('/healthz');
  assert(r.status === 200 && r.json.ok, `期望 200 ok，得到 ${r.status}`);
  return `uptime ${r.json.uptime}s · 账号 ${r.json.accounts}`;
});

await step('/v1/models 无 key 应 401', async () => {
  const r = await call('/v1/models');
  assert(r.status === 401, `期望 401，得到 ${r.status}`);
  return r.json?.error?.code || '';
});

 await step('登录后台', async () => {
  const r = await call('/api/auth/login', { method: 'POST', body: { password: PW } });
  if (r.status === 428) return '跳过：尚未设置管理员密码';
  // 没带 ADMIN_PASSWORD 时密码是空串，登录必然 401：直接说清楚，
  // 否则后面每个需要 cookie 的项都会报「xxx 缺失」，很容易误判成服务坏了。
  if (r.status === 401 && !PW) {
    throw new Error('登录需要密码：加 ADMIN_PASSWORD=你的管理员密码 再跑');
  }
  assert(r.status === 200, `期望 200，得到 ${r.status} ${r.json?.error?.message || ''}`);
  assert(cookie, '没有拿到 cookie');
  return 'cookie ok';
});

// 没登进去就别往下跑了：后面每一项都需要 cookie，会连着报一堆「xxx 缺失」，
// 看起来像服务挂了，其实只是密码没给。
if (!cookie) {
  console.error('\n没有后台会话，后面的检查没法跑。用 ADMIN_PASSWORD=你的管理员密码 再跑一次。');
  process.exit(1);
}

await step('创建 API Key', async () => {
  const r = await call('/api/keys', { method: 'POST', body: { name: 'smoke', rpm: 0, dailyTokenQuota: 0 } });
  assert(r.status === 200 && r.json.secret, `期望 200，得到 ${r.status}`);
  globalThis.__key = r.json.secret;
  globalThis.__keyId = r.json.key?.id || null;
  return r.json.secret.slice(0, 10) + '…';
});

await step('/v1/models 带 key', async () => {
  const r = await call('/v1/models', { key: globalThis.__key });
  assert(r.status === 200, `期望 200，得到 ${r.status}`);
  assert(Array.isArray(r.json.data), 'data 不是数组');
  const free = r.json.data.filter((m) => m.free).length;
  return `${r.json.data.length} 个模型（free_unlimited ${free}）`;
});

await step('号池状态', async () => {
  const r = await call('/api/accounts');
  assert(r.status === 200, `期望 200，得到 ${r.status}`);
  return `${r.json.accounts.length} 个账号 · ready ${r.json.pool.filter((p) => p.state === 'ready').length}`;
});

await step('device flow 起会话（真打上游）', async () => {
  const r = await call('/api/accounts/device/start', { method: 'POST' });
  assert(r.status === 200, `期望 200，得到 ${r.status} ${r.json?.error?.message || ''}`);
  assert(r.json.userCode, '没有 user_code');
  return `code ${r.json.userCode} · 过期 ${r.json.expiresIn}s`;
});

await step('浏览器连接 起会话（真打上游）', async () => {
  const r = await call('/api/accounts/connect/start', { method: 'POST' });
  assert(r.status === 200, `期望 200，得到 ${r.status} ${r.json?.error?.message || ''}`);
  assert(r.json.pollSecret, '没有 poll_secret');
  assert(String(r.json.connectUrl).startsWith('https://freepi.ai/connect'), `connectUrl 异常：${r.json.connectUrl}`);
  return `code ${r.json.confirmCode} · 过期 ${r.json.expiresIn}s`;
});

await step('浏览器连接 未授权时 poll 应 pending', async () => {
  const s = await call('/api/accounts/connect/start', { method: 'POST' });
  const r = await call('/api/accounts/connect/poll', {
    method: 'POST',
    body: { sessionId: s.json.sessionId, pollSecret: s.json.pollSecret },
  });
  assert(r.status === 200 && r.json.pending, `期望 pending，得到 ${r.status} ${r.text.slice(0, 80)}`);
  return '';
});

await step('贴浏览器 cookie 应被拒绝且说明原因', async () => {
  // 造一个和真实 __session 同形的 Clerk 令牌（60 秒寿命）
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const nowSec = Math.floor(Date.now() / 1000);
  const clerk = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: 'https://clerk.freepi.ai',
    iat: nowSec,
    exp: nowSec + 60,
    sub: 'user_smoke',
    sid: 'sess_smoke',
  })}.${'x'.repeat(64)}`;
  const jar = `__client_uat=${nowSec}; __refresh_fxVHMxNn=a:b; __session=${clerk}`;
  const before = (await call('/api/accounts')).json.accounts.length;
  const r = await call('/api/accounts/import', { method: 'POST', body: { payload: jar } });
  assert(r.status === 200, `期望 200，得到 ${r.status}`);
  assert(r.json.added === 0, `不该入库，实际 added=${r.json.added}`);
  assert(r.json.rejected?.[0]?.kind === 'clerk_session', `拒绝类型异常：${JSON.stringify(r.json.rejected)}`);
  const after = (await call('/api/accounts')).json.accounts.length;
  assert(after === before, '账号数变了');
  return 'clerk_session → 提示改用浏览器连接';
});

await step('统计接口', async () => {
  const r = await call('/api/stats?days=7');
  assert(r.status === 200 && Array.isArray(r.json.series), 'series 缺失');
  return `series ${r.json.series.length} 天 · 累计请求 ${r.json.totals.requests}`;
});

await step('设置接口（只读）', async () => {
  const r = await call('/api/settings');
  assert(r.status === 200 && r.json.settings, 'settings 缺失');
  return `策略 ${r.json.settings.poolStrategy} · 默认模型 ${r.json.settings.defaultModel}`;
});

await step('未登录访问后台应 401', async () => {
  const saved = cookie;
  cookie = '';
  const r = await call('/api/accounts');
  cookie = saved;
  assert(r.status === 401, `期望 401，得到 ${r.status}`);
  return '';
});

// 冒烟建的是临时 key，跑完删掉，否则每跑一次后台就多一个 smoke
await step('清理临时 Key', async () => {
  if (!globalThis.__keyId) return '没有创建过 key';
  const r = await call(`/api/keys/${globalThis.__keyId}`, { method: 'DELETE' });
  assert(r.status === 200, `删除失败 ${r.status}`);
  return '已删除';
});

console.log('  ' + '─'.repeat(58));
for (const [mark, name, extra] of results) console.log(`  ${mark} ${name}${extra ? '  \x1b[2m' + extra + '\x1b[0m' : ''}`);
const failed = results.filter((r) => r[0].includes('✗')).length;
console.log(`  ${'─'.repeat(58)}\n  ${failed ? `\x1b[31m${failed} 项失败\x1b[0m` : '\x1b[32m全部通过\x1b[0m'}\n`);
process.exit(failed ? 1 : 0);