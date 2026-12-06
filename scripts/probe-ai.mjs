// 手动体检：对着一个正在跑的 freepi2api 把所有 /api/ai/* 打一遍。
// 用法：
//   node scripts/probe-ai.mjs                        # 默认 http://127.0.0.1:8899，密码取 ADMIN_PASSWORD
//   node scripts/probe-ai.mjs --base http://h:8899 --password xxx --selftest
//   node scripts/probe-ai.mjs --token fpops-xxx      # 直接用诊断 Token，跳过登录
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = args[i + 1];
  return v && !v.startsWith('--') ? v : true;
};

const base = String(arg('base', process.env.FP2A_BASE || 'http://127.0.0.1:8899')).replace(/\/+$/, '');
const password = arg('password', process.env.ADMIN_PASSWORD || '');
const wantSelftest = Boolean(arg('selftest', false));
const wantChat = Boolean(arg('chat', false));
let token = arg('token', process.env.OPS_TOKEN || '');

const out = [];
const say = (s = '') => {
  console.log(s);
  out.push(s);
};

let cookie = '';
async function req(pathname, { method = 'GET', body, useToken = true, headers: extra = {} } = {}) {
  const headers = { ...extra };
  if (body) headers['content-type'] = 'application/json';
  if (useToken && token) headers.authorization = `Bearer ${token}`;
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

const ms = (t0) => `${Date.now() - t0}ms`;

if (!token) {
  const r = await req('/api/auth/login', { method: 'POST', body: { password }, useToken: false });
  if (r.status !== 200) {
    console.error(`登录失败 HTTP ${r.status}：${r.text.slice(0, 200)}`);
    process.exit(1);
  }
  const idx = await req('/api/ai');
  token = idx.json?.auth?.aiToken || '';
  say(`登录成功，诊断 Token：${token ? `${token.slice(0, 10)}…` : '（未生成）'}`);
}

const show = async (label, pathname, { method = 'GET', body, pick } = {}) => {
  const t0 = Date.now();
  const r = await req(pathname, { method, body });
  const size = Buffer.byteLength(r.text);
  say(`\n── ${label}  ${method} ${pathname}  →  HTTP ${r.status}  ${ms(t0)}  ${(size / 1024).toFixed(1)}KB`);
  if (r.status !== 200) {
    say(`   ${String(r.text).slice(0, 300)}`);
    return null;
  }
  if (pick) say(pick(r.json));
  return r.json;
};

const idx = await show('接口目录', '/api/ai', {
  pick: (j) => `   接口 ${j.endpoints.length} 个 · 错误码手册 ${j.errorCodes.length} 条 · 身份 ${j.identity.via}/${j.identity.scope}`,
});

await show('健康快照', '/api/ai/health?probe=1', {
  pick: (j) => `   level=${j.level} · 账号 ${j.accounts.enabled}/${j.accounts.total}（ready ${j.accounts.ready}）· 目录 ${j.catalog.models} 个模型 · ${j.process.uptimeSec}s 运行`,
});

await show('一键诊断', '/api/ai/diagnose', {
  pick: (j) =>
    `   level=${j.level} · ${j.summary}\n` +
    (j.findings.length ? j.findings.map((f) => `     [${f.level}] ${f.title} — ${f.detail}`).join('\n') : '     （无 finding）') +
    `\n   检查项：${j.checks.map((c) => `${c.ok ? '✓' : '!'}${c.id}`).join(' ')}`,
});

await show('统计', '/api/ai/stats?days=1', {
  pick: (j) => {
    const l = j.runtime.latency || {};
    const r = j.runtime.recent15m || {};
    return `   今日 ${j.today.requests} 次 · tokens ${j.today.promptTokens}+${j.today.completionTokens} · 成本 $${j.today.costUsd}\n   运行时延迟 p50 ${l.p50}ms p95 ${l.p95}ms max ${l.maxMs}ms（样本 ${l.count}）\n   近 15 分钟：真实请求 ${r.chatRequests || 0} 次 / 错误率 ${((r.chatErrorRate || 0) * 100).toFixed(1)}% · 预检拒绝 ${r.preflight || 0} 次`;
  },
});

await show('报错', '/api/ai/errors?limit=5&includePlaybook=1', {
  pick: (j) =>
    j.groups.length
      ? j.groups.map((g) => `   ${g.code} ×${g.count} — ${g.playbook.title}`).join('\n')
      : '   近 24 小时没有报错',
});

await show('日志', '/api/ai/logs?level=warn&limit=3', { pick: (j) => `   ${j.total} 条 warn/error` });
await show('打包', '/api/ai/dump', { pick: (j) => `   level=${j.level} · findings ${j.findings.length} · 近 7 天 ${j.stats.last7d.length} 桶` });

if (wantChat) {
  // 真发一次 /v1 请求，验证「请求 → 统计 → 报错 → 延迟分位」整条链路（用完即删临时 key）
  const k = await req('/api/keys', { method: 'POST', body: { name: '__probe', rpm: 0 } });
  const secret = k.json?.secret;
  if (!secret) say('   建临时 key 失败，跳过真实请求');
  else {
    const t0 = Date.now();
    const chat = await req('/v1/chat/completions', {
      method: 'POST',
      body: { model: arg('model', 'particle'), messages: [{ role: 'user', content: 'ping' }], max_tokens: 16 },
      useToken: false,
      headers: { authorization: `Bearer ${secret}` },
    });
    const reqId = chat.headers.get('x-request-id');
    say(
      `\n── 真实请求  POST /v1/chat/completions  →  HTTP ${chat.status}  ${ms(t0)}  reqId ${reqId}\n` +
        `   usage ${JSON.stringify(chat.json?.usage || null)}`,
    );
    const st = await req('/api/ai/stats?days=1');
    const l = st.json?.runtime?.latency || {};
    say(`   延迟 p50 ${l.p50}ms p95 ${l.p95}ms max ${l.maxMs}ms（样本 ${l.count}）`);
    const one = reqId ? await req(`/api/ai/requests/${reqId}`) : null;
    if (one) say(`   反查该请求：${one.status === 200 ? `ok=${one.json.request.ok} model=${one.json.request.model} tokens=${one.json.request.totalTokens}` : `HTTP ${one.status}`}`);
    await req(`/api/keys/${k.json.key.id}`, { method: 'DELETE' });
    say('   已删除临时 key');
  }
}

if (wantSelftest) {
  await show('主动自检', '/api/ai/selftest', {
    method: 'POST',
    body: { chat: true },
    pick: (j) =>
      `   ${j.ok ? '✓ 全绿' : '✗ 有问题'} · ${j.summary} · ${j.totalMs}ms\n` +
      j.steps.map((s) => `     ${s.ok ? '✓' : '✗'} ${s.step} (${s.ms}ms) ${s.ok ? JSON.stringify(s.detail ?? null).slice(0, 150) : `${s.error?.code} ${s.error?.message}`}`).join('\n'),
  });
}

const logFile = path.resolve(process.env.PROBE_LOG || path.join(process.cwd(), 'logs', 'probe-ai.log'));
fs.mkdirSync(path.dirname(logFile), { recursive: true });
fs.writeFileSync(logFile, out.join('\n') + '\n', 'utf8');
console.log(`\n已写入 ${logFile}`);
