// 并发压测：验证「每号严格 1 并发 + 排队等号」在真实上游下的表现。
// 用法：
//   node scripts/loadtest.mjs                              # 默认 20 并发，模型 particle（0 消耗）
//   node scripts/loadtest.mjs --concurrency 60
//   node scripts/loadtest.mjs --concurrency 20 --model solar-mini-4 --rounds 3
//   node scripts/loadtest.mjs --base http://h:8899 --password xxx
// 说明：只用免费档 0 消耗模型做压测；临时 key 用完即删。

const args = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = args[i + 1];
  return v && !v.startsWith('--') ? v : true;
};

const base = String(arg('base', process.env.FP2A_BASE || 'http://127.0.0.1:8899')).replace(/\/+$/, '');
const password = arg('password', process.env.ADMIN_PASSWORD || '');
const concurrency = Number(arg('concurrency', 20));
const model = String(arg('model', 'particle'));
const rounds = Number(arg('rounds', 1));
const maxTokens = Number(arg('max-tokens', 16));
const prompt = String(arg('prompt', 'ping'));
const pollMs = 200;

const out = [];
const say = (s = '') => {
  console.log(s);
  out.push(s);
};

let cookie = '';
async function req(pathname, { method = 'GET', body, headers: extra = {} } = {}) {
  const headers = { ...extra };
  if (body) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const res = await fetch(base + pathname, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const sc = res.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* ignore */
  }
  return { status: res.status, json, text, headers: res.headers };
}

const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[i];
};

if (!password) {
  console.error('缺少 --password（管理员密码）');
  process.exit(1);
}
const login = await req('/api/auth/login', { method: 'POST', body: { password } });
if (login.status !== 200) {
  console.error(`登录失败 HTTP ${login.status}：${login.text.slice(0, 200)}`);
  process.exit(1);
}
const accounts = (await req('/api/accounts')).json;
const poolSize = (accounts.accounts || accounts || []).length;
say(`登录成功 · 号池 ${poolSize} 个账号 · 并发 ${concurrency} · 模型 ${model}`);

const keyRes = await req('/api/keys', { method: 'POST', body: { name: '__load', rpm: 0 } });
const secret = keyRes.json?.secret;
if (!secret) {
  console.error(`建临时 key 失败 HTTP ${keyRes.status}：${keyRes.text.slice(0, 200)}`);
  process.exit(1);
}

// 后台采样：池里同时 busy 的账号数峰值（上游硬约束是每号 1，等于 poolSize 才正常）
let peakBusy = 0;
let peakQueue = 0;
let peakCooling = 0;
let sampling = true;
const sampler = (async () => {
  while (sampling) {
    try {
      const r = await req('/api/overview');
      const a = r.json?.accounts || {};
      if ((a.busy || 0) > peakBusy) peakBusy = a.busy;
      if ((a.queue || 0) > peakQueue) peakQueue = a.queue;
      if ((a.cooling || 0) > peakCooling) peakCooling = a.cooling;
    } catch {
      /* ignore */
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
})();

function once(id) {
  const t0 = Date.now();
  return fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: `${prompt} #${id}` }], max_tokens: maxTokens }),
  })
    .then(async (res) => {
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* ignore */
      }
      return {
        id,
        status: res.status,
        ms: Date.now() - t0,
        retryAfter: res.headers.get('retry-after'),
        queuePos: res.headers.get('x-queue-position'),
        code: json?.error?.code || null,
        tokens: json?.usage?.total_tokens || 0,
      };
    })
    .catch((e) => ({ id, status: 0, ms: Date.now() - t0, code: e.name || 'network_error', tokens: 0 }));
}

for (let round = 1; round <= rounds; round++) {
  say(`\n════ 第 ${round}/${rounds} 轮 · ${concurrency} 并发 ════`);
  peakBusy = 0;
  peakQueue = 0;
  peakCooling = 0;
  const t0 = Date.now();
  const results = await Promise.all(Array.from({ length: concurrency }, (_, i) => once(i)));
  const wall = Date.now() - t0;

  const ok = results.filter((r) => r.status === 200);
  const fails = results.filter((r) => r.status !== 200);
  const okMs = ok.map((r) => r.ms);
  const allMs = results.map((r) => r.ms);
  const hist = {};
  for (const r of results) {
    const k = `${r.status}${r.code ? ` ${r.code}` : ''}`;
    hist[k] = (hist[k] || 0) + 1;
  }
  const retry = results.find((r) => r.retryAfter)?.retryAfter;

  say(`成功 ${ok.length}/${concurrency}（${((ok.length / concurrency) * 100).toFixed(0)}%）· 墙钟 ${wall}ms · 吞吐 ${(ok.length / (wall / 1000)).toFixed(2)} req/s`);
  say(`延迟：p50 ${pct(allMs, 50)}ms  p90 ${pct(allMs, 90)}ms  p95 ${pct(allMs, 95)}ms  max ${Math.max(...allMs)}ms`);
  if (okMs.length) say(`成功请求：p50 ${pct(okMs, 50)}ms  p95 ${pct(okMs, 95)}ms`);
  say(`状态分布：${Object.entries(hist).map(([k, v]) => `${k} ×${v}`).join(' · ')}`);
  if (retry) say(`retry-after：${retry}s`);
  say(`池内并发峰值：${peakBusy}/${poolSize}（每号 1 并发的硬约束，达标即 ${poolSize}）· 队列峰值 ${peakQueue} · 冷却峰值 ${peakCooling}`);
  if (fails.length) {
    const sample = fails.slice(0, 3).map((f) => `#${f.id} → ${f.status} ${f.code || ''} ${f.ms}ms`);
    say(`失败样本：${sample.join(' | ')}`);
  }
  say(`tokens 合计 ${results.reduce((n, r) => n + r.tokens, 0)}`);
}

sampling = false;
await sampler.catch(() => {});

await req(`/api/keys/${keyRes.json.key.id}`, { method: 'DELETE' });
say('\n临时 key 已删除');

const { mkdirSync, writeFileSync } = await import('node:fs');
const { resolve, join } = await import('node:path');
const logFile = resolve(join(process.cwd(), 'logs', 'loadtest.log'));
mkdirSync(resolve(process.cwd(), 'logs'), { recursive: true });
writeFileSync(logFile, out.join('\n') + '\n', 'utf8');
console.log(`已写入 ${logFile}`);
