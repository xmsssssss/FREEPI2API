// 真实账号压力+额度探针：验证一次请求花多少额度、单并发是否成立、流式是否可用。
// 用法：BASE=http://127.0.0.1:8899 ADMIN_PASSWORD=xxx node scripts/probe-quota.mjs
const BASE = process.env.BASE || 'http://127.0.0.1:8899';
const PW = process.env.ADMIN_PASSWORD || '';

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
  const sc = res.headers.getSetCookie?.() || [];
  for (const c of sc) if (c.startsWith('fp2a_session=')) cookie = c.split(';')[0];
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* ignore */
  }
  return { status: res.status, json, text, headers: res.headers };
}

const pad = (s, n) => String(s).padEnd(n);
const num = (v) => (v === null || v === undefined ? '—' : typeof v === 'number' ? v.toFixed(2) : String(v));

await call('/api/auth/login', { method: 'POST', body: { password: PW } });

// 拿一个 key（没有就建）
let keys = (await call('/api/keys')).json.keys || [];
if (!keys.length) {
  const k = await call('/api/keys', { method: 'POST', body: { name: 'probe' } });
  console.log(`  建 key: ${k.json.secret?.slice(0, 12)}…`);
  globalThis.lastSecret = k.json.secret;
  keys = (await call('/api/keys')).json.keys;
}
const secret = globalThis.lastSecret || process.env.KEY;
if (!secret) {
  console.log('需要 KEY 环境变量（key 明文只显示一次，重新建一个或设置 KEY）');
}

async function snapshot(tag) {
  const acc = (await call('/api/accounts')).json.accounts;
  const a = acc[0];
  const me = a?.me || {};
  return {
    tag,
    credits: me.remaining_credits_today,
    usd: me.remaining_usd_today,
    wallet: me.credit_usd,
    cap: me.cap_usd_today,
    bonus: me.bonus_credits,
    premium: me.premium_credits,
    streak: me.streak,
    at: me.refill_at,
    pool: a?.cooldownUntil || 0,
  };
}

function diff(a, b) {
  const d = (x, y) => (typeof x === 'number' && typeof y === 'number' ? +(y - x).toFixed(4) : null);
  return {
    credits: d(a.credits, b.credits),
    usd: d(a.usd, b.usd),
    wallet: d(a.wallet, b.wallet),
    bonus: d(a.bonus, b.bonus),
    premium: d(a.premium, b.premium),
  };
}

console.log(`\n  freepi2api 额度探针 → ${BASE}\n  ${'─'.repeat(70)}`);

const before = await snapshot('before');
console.log(`  账号余额  credits=${num(before.credits)}  usd_today=${num(before.usd)}/${num(before.cap)}  wallet=${num(before.wallet)}  bonus=${num(before.bonus)}  premium=${num(before.premium)}`);

// ── 模型 ────────────────────────────────────────────────
const models = (await call('/v1/models', { key: secret })).json;
const free = models.data.filter((m) => m.free).map((m) => m.id);
console.log(`  模型      ${models.data.length} 个，free=${free.length}：${free.join(', ')}`);

// ── 1. 非流式最小请求 ────────────────────────────────────
async function chat(body, tag) {
  const t0 = Date.now();
  const r = await call('/v1/chat/completions', { method: 'POST', key: secret, body });
  const ms = Date.now() - t0;
  const u = r.json?.usage;
  const txt = r.json?.choices?.[0]?.message?.content ?? r.json?.error?.message;
  console.log(
    `  ${pad(tag, 16)} ${r.status}  ${String(ms).padStart(6)}ms  in=${pad(u?.prompt_tokens ?? '—', 5)} out=${pad(u?.completion_tokens ?? '—', 4)} ` +
      `total=${pad(u?.total_tokens ?? '—', 5)}  ${JSON.stringify(String(txt ?? '').slice(0, 40))}`,
  );
  return { r, ms, u };
}

const c1 = await chat(
  { model: 'particle', messages: [{ role: 'user', content: '只回复一个词：pong' }], max_tokens: 16 },
  '① 非流式最小',
);
const after1 = await snapshot('after1');
console.log(`  额度变化  ${JSON.stringify(diff(before, after1))}`);

// ── 2. 流式请求 ─────────────────────────────────────────
async function chatStream(body, tag) {
  const t0 = Date.now();
  const res = await fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
    body: JSON.stringify({ ...body, stream: true }),
    signal: AbortSignal.timeout(180000),
  });
  let chunks = 0;
  let usage = null;
  let text = '';
  let ttft = 0;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      const l = line.trim();
      if (!l.startsWith('data:')) continue;
      const data = l.slice(5).trim();
      if (data === '[DONE]') continue;
      chunks++;
      if (!ttft) ttft = Date.now() - t0;
      try {
        const j = JSON.parse(data);
        if (j.usage) usage = j.usage;
        const d = j.choices?.[0]?.delta?.content;
        if (d) text += d;
      } catch {
        /* ignore */
      }
    }
  }
  const ms = Date.now() - t0;
  console.log(
    `  ${pad(tag, 16)} ${res.status}  ${String(ms).padStart(6)}ms  ttft=${String(ttft).padStart(4)}ms  chunks=${pad(chunks, 4)} ` +
      `in=${pad(usage?.prompt_tokens ?? '—', 5)} out=${pad(usage?.completion_tokens ?? '—', 4)}  ${JSON.stringify(text.slice(0, 40))}`,
  );
  return { usage, text, ms, status: res.status };
}

const s1 = await chatStream(
  { model: 'particle', messages: [{ role: 'user', content: '数一下 1 到 30，只输出数字，逗号分隔' }], max_tokens: 200 },
  '② 流式 200tok',
);
const after2 = await snapshot('after2');
console.log(`  额度变化  ${JSON.stringify(diff(after1, after2))}`);

// ── 3. 大上下文请求（测输入 token 的计价）─────────────────
const longText = '以下是一段无关紧要的填充文本，请忽略内容只回答「收到」。\n' + '这是一段用于占位的测试文字。'.repeat(300);
const c3 = await chat(
  { model: 'particle', messages: [{ role: 'user', content: longText }], max_tokens: 32 },
  '③ 大上下文',
);
const after3 = await snapshot('after3');
console.log(`  额度变化  ${JSON.stringify(diff(after2, after3))}`);

// ── 4. 另一个模型 ────────────────────────────────────────
const other = models.data.find((m) => !m.free && m.access !== 'none' && !m.id.includes('/')) || models.data[1];
const c4 = await chat({ model: other.id, messages: [{ role: 'user', content: '说三个字：你好呀' }], max_tokens: 24 }, `④ ${other.id}`);
const after4 = await snapshot('after4');
console.log(`  额度变化  ${JSON.stringify(diff(after3, after4))}`);

// ── 5. 单并发：3 个并发请求 ──────────────────────────────
console.log('  ── 并发 3 个（每号 1 并发限制下应排队串行）──');
const t0 = Date.now();
const rs = await Promise.all(
  [1, 2, 3].map((i) =>
    call('/v1/chat/completions', {
      method: 'POST',
      key: secret,
      body: { model: 'particle', messages: [{ role: 'user', content: `只回答数字 ${i}` }], max_tokens: 12 },
    }),
  ),
);
console.log(`  3 并发结果 ${rs.map((r) => r.status).join(',')}  总耗时 ${Date.now() - t0}ms（串行≈3×单次）`);

const afterAll = await snapshot('afterAll');
const total = diff(before, afterAll);
console.log(`\n  ${'─'.repeat(70)}`);
console.log(`  合计消耗  credits ${num(total.credits)}  usd ${num(total.usd)}  wallet ${num(total.wallet)}`);
console.log(`  剩余      credits=${num(afterAll.credits)}  usd_today=${num(afterAll.usd)}/${num(afterAll.cap)}  wallet=${num(afterAll.wallet)}`);

const st = (await call('/api/stats?days=1')).json;
console.log(`  代理统计  requests=${st.totals.requests} ok=${st.totals.ok} errors=${st.totals.errors} in=${st.totals.promptTokens} out=${st.totals.completionTokens}`);
console.log(`  按模型    ${st.byModel.map((m) => `${m.model}:${m.requests}`).join('  ')}`);
console.log(`  按账号    ${st.byAccount.map((a) => `${a.id.slice(0, 8)}:${a.requests}`).join('  ')}`);
