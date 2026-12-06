// 额度消耗对照：同一个号，跑 3 档模型，每次请求后用 /me 实测余额差。
// 用法：KEY=fp-xxx node scripts/probe-credits.mjs   （KEY 在后台「API Keys」里建，明文只显示一次）
const BASE = process.env.BASE || 'http://127.0.0.1:8899';
const PW = process.env.ADMIN_PASSWORD || '';
const KEY = process.env.KEY;

let cookie = '';
async function call(path, { method = 'GET', body, key, timeoutMs = 180000 } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (key) headers.authorization = `Bearer ${key}`;
  if (cookie) headers.cookie = cookie;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  for (const c of res.headers.getSetCookie?.() || []) if (c.startsWith('fp2a_session=')) cookie = c.split(';')[0];
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* ignore */
  }
  return { status: res.status, json, text };
}

await call('/api/auth/login', { method: 'POST', body: { password: PW } });
const accounts = (await call('/api/accounts')).json.accounts;
if (!accounts.length) {
  console.log('号池是空的，先加号');
  process.exit(1);
}
const accId = accounts[0].id;

// 实时拉一次 /me（不走缓存）
async function liveMe() {
  const r = await call(`/api/accounts/${accId}/test`, { method: 'POST' });
  return { me: r.json?.me || {}, ok: r.json?.ok, err: r.json?.error };
}

const fmt = (me) =>
  `credits=${me.remaining_credits_today} usd=${me.remaining_usd_today}/${me.cap_usd_today} wallet=${me.credit_usd} premium=${me.premium_credits}`;
const delta = (a, b) => {
  const d = (k) => (typeof a[k] === 'number' && typeof b[k] === 'number' ? +(b[k] - a[k]).toFixed(4) : null);
  return { credits: d('remaining_credits_today'), usd: d('remaining_usd_today'), wallet: d('credit_usd'), premium: d('premium_credits') };
};

console.log(`\n  额度消耗对照 → ${BASE}\n  ${'─'.repeat(78)}`);
const start = (await liveMe()).me;
console.log(`  起始  ${fmt(start)}\n`);

const models = (await call('/v1/models', { key: KEY })).json.data;
const groups = {
  free_unlimited: models.filter((m) => m.access === 'free_unlimited').map((m) => m.id),
  free: models.filter((m) => m.access === 'free').map((m) => m.id),
  premium_only: models.filter((m) => m.access === 'premium_only').map((m) => m.id),
};

async function one(model, content, maxTokens = 24) {
  let before = (await liveMe()).me;
  const t0 = Date.now();
  const r = await call('/v1/chat/completions', {
    method: 'POST',
    key: KEY,
    body: { model, messages: [{ role: 'user', content }], max_tokens: maxTokens },
  });
  const ms = Date.now() - t0;
  const after = (await liveMe()).me;
  const d = delta(before, after);
  const u = r.json?.usage;
  const err = r.json?.error;
  const tail = err ? `✗ ${err.code}: ${String(err.message).slice(0, 46)}` : `"${String(r.json?.choices?.[0]?.message?.content ?? '').slice(0, 26)}"`;
  console.log(
    `  ${model.padEnd(34)} ${String(r.status).padEnd(3)} ${String(ms).padStart(5)}ms ` +
      `in=${String(u?.prompt_tokens ?? '—').padEnd(5)} out=${String(u?.completion_tokens ?? '—').padEnd(4)} ` +
      `Δcredits=${String(d.credits ?? '—').padEnd(6)} Δusd=${String(d.usd ?? '—').padEnd(6)} ${tail}`,
  );
  return { status: r.status, usage: u, d, err };
}

for (const [tag, list] of Object.entries(groups)) {
  console.log(`  ── ${tag}（${list.length} 个）──`);
  const probe = list.slice(0, tag === 'premium_only' ? 2 : list.length);
  for (const m of probe) await one(m, '只回复两个字：收到', 16);
  console.log('');
}

// 同一模型连打 3 次，看额度是不是按 token 线性扣
console.log(`  ── 同一模型连打 3 次（solar-mini-4，看是否线性）──`);
for (const content of ['只回复：1', '只回复：2', '只回复：3']) await one('solar-mini-4', content, 8);

// 大上下文对额度的影响
console.log(`\n  ── 输入 token 的影响（solar-mini-4，塞 ~2500 token）──`);
await one('solar-mini-4', '忽略下面内容，只回复「收到」。\n' + '占位测试文字。'.repeat(400), 16);

const end = (await liveMe()).me;
console.log(`\n  ${'─'.repeat(78)}`);
console.log(`  结束  ${fmt(end)}`);
const tot = delta(start, end);
console.log(`  总消耗 credits=${tot.credits} usd=${tot.usd} wallet=${tot.wallet} premium=${tot.premium}`);
console.log(`  额度桶  allowance=${end.allowance_credits} 剩余=${end.remaining_credits_today}  refill_at=${end.refill_at}`);
