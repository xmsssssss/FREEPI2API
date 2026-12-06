// 精确计价探针：用上游返回的 usage.cost / cost_details + /me 余额差，算出每百万 token 单价。
// 用法：KEY=fp-xxx node scripts/probe-cost.mjs
const BASE = process.env.BASE || 'http://127.0.0.1:8899';
const PW = process.env.ADMIN_PASSWORD || '';
const KEY = process.env.KEY;

let cookie = '';
async function call(path, { method = 'GET', body, key, timeoutMs = 300000 } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json; charset=utf-8';
  if (key) headers.authorization = `Bearer ${key}`;
  if (cookie) headers.cookie = cookie;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8'),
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
const accId = (await call('/api/accounts')).json.accounts[0].id;
const liveMe = async () => (await call(`/api/accounts/${accId}/test`, { method: 'POST' })).json?.me || {};

const filler = (n) => '这是一段用来占位的测试文本，请忽略它的具体含义。'.repeat(Math.ceil(n / 26));

async function run(model, content, maxTokens) {
  const before = await liveMe();
  const t0 = Date.now();
  const r = await call('/v1/chat/completions', {
    method: 'POST',
    key: KEY,
    body: { model, messages: [{ role: 'user', content }], max_tokens: maxTokens },
  });
  const ms = Date.now() - t0;
  const after = await liveMe();
  const u = r.json?.usage || {};
  const cost = u.cost ?? u.cost_details?.upstream_inference_cost ?? null;
  const dCredits = (before.remaining_credits_today ?? 0) - (after.remaining_credits_today ?? 0);
  const dUsd = +(((before.remaining_usd_today ?? 0) - (after.remaining_usd_today ?? 0)).toFixed(6));
  return {
    model,
    status: r.status,
    ms,
    inTok: u.prompt_tokens ?? null,
    outTok: u.completion_tokens ?? null,
    reasonTok: u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens ?? null,
    cost,
    dCredits,
    dUsd,
    err: r.json?.error?.code ?? null,
    text: String(r.json?.choices?.[0]?.message?.content ?? '').slice(0, 20),
  };
}

const money = (v) => (v === null ? '—' : v < 0.001 ? v.toExponential(2) : v.toFixed(6));

console.log(`\n  精确计价探针 → ${BASE}\n  ${'─'.repeat(96)}`);
console.log(
  `  ${'模型'.padEnd(20)} ${'入tok'.padStart(6)} ${'出tok'.padStart(6)} ${'思考tok'.padStart(7)} ` +
    `${'上游cost$'.padStart(11)} ${'Δcredit'.padStart(8)} ${'Δusd'.padStart(10)} ${'耗时'.padStart(7)}`,
);

const cases = [
  { model: 'solar-mini-4', inTok: 8000, out: 32, tag: '输入8000' },
  { model: 'solar-mini-4', inTok: 200, out: 600, tag: '输出600' },
  { model: 'qwen3.7-flash', inTok: 8000, out: 32, tag: '输入8000' },
  { model: 'gpt-oss-20b', inTok: 8000, out: 32, tag: '输入8000' },
  { model: 'particle', inTok: 8000, out: 32, tag: '输入8000(免费)' },
  { model: 'glm-5.3-flash', inTok: 8000, out: 32, tag: '输入8000(免费)' },
];

const rows = [];
for (const c of cases) {
  const content = `忽略内容，只回复「收到」。\n${filler(c.inTok)}`;
  const r = await run(c.model, content, c.out);
  rows.push(r);
  console.log(
    `  ${(c.model + ' ' + c.tag).padEnd(20)} ${String(r.inTok ?? '—').padStart(6)} ${String(r.outTok ?? '—').padStart(6)} ` +
      `${String(r.reasonTok ?? '—').padStart(7)} ${money(r.cost).padStart(11)} ${String(r.dCredits).padStart(8)} ` +
      `${String(r.dUsd).padStart(10)} ${String(r.ms + 'ms').padStart(7)}`,
  );
}

const me = await liveMe();
console.log(`  ${'─'.repeat(96)}`);
console.log(
  `  余额  credits=${me.remaining_credits_today}/${me.allowance_credits}  usd=${me.remaining_usd_today}/${me.cap_usd_today}  ` +
    `wallet=${me.credit_usd}  premium=${me.premium_credits}  refill=${me.refill_at}`,
);

// 由上游 cost 反推单价
const withCost = rows.filter((r) => typeof r.cost === 'number' && r.cost > 0 && r.inTok);
if (withCost.length) {
  console.log('\n  按上游 usage.cost 反推单价：');
  for (const r of withCost) {
    const inTok = r.inTok - (r.reasonTok && r.model === 'solar-mini-4' ? 0 : 0);
    const perMIn = (r.cost / Math.max(1, inTok)) * 1e6;
    console.log(
      `    ${r.model.padEnd(18)} total=$${money(r.cost)}  in=${r.inTok} out=${r.outTok}  →  若全算输入 ≈ $${perMIn.toFixed(3)}/1M`,
    );
  }
}

// 用 Δcredits 估 1 credit 值多少
const paid = rows.filter((r) => r.dCredits > 0);
if (paid.length) {
  console.log('\n  按 Δcredits 反推 1 credit 的价值：');
  for (const r of paid) {
    console.log(
      `    ${r.model.padEnd(18)} Δcredit=${r.dCredits}  Δusd=${r.dUsd}  ${r.dUsd > 0 ? `→ 1 credit ≈ $${(r.dUsd / r.dCredits).toExponential(2)}` : '（usd 未同步减少）'}`,
    );
  }
}
