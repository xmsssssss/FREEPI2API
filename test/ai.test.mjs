// /api/ai/* 诊断接口的端到端测试：假上游 + 真 server 子进程。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const json = (res, status, obj) => {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': b.length });
  res.end(b);
};
const readAll = (req) => new Promise((resolve) => {
  let s = '';
  req.on('data', (c) => (s += c));
  req.on('end', () => resolve(s || '{}'));
});

const CATALOG = {
  min: '0.6.28',
  latest: '0.6.30',
  default_model: 'particle',
  models: [
    { id: 'particle', name: 'Particle-1', free: true, access: 'free_unlimited' },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', free: true, access: 'free_unlimited' },
    { id: 'solar-pro-4', name: 'Solar Pro 4', free: false, access: 'premium_only', usage_x: '1.2' },
  ],
};

const up = { chats: 0, ads: 0 };
const fakeUpstream = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (url.pathname === '/client-version') return json(res, 200, CATALOG);
  if (!token) return json(res, 401, { code: 'unauthorized', message: 'missing bearer token' });
  if (url.pathname === '/ads/next') return json(res, 200, { ad_id: 'ad_1', click_token: 'ct_1', imp_url: '' });
  if (url.pathname === '/ads/impression') {
    up.ads += 1;
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/me') return json(res, 200, { remaining_credits_today: 3900, allowance: 4000, tier: 'free' });
  if (url.pathname === '/session/reset') return json(res, 200, { ok: true });
  if (url.pathname === '/v1/chat/completions') {
    const body = JSON.parse(await readAll(req));
    up.chats += 1;
    await sleep(80);
    return json(res, 200, {
      id: 'chatcmpl-fake',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9, cost: 0.00003 },
    });
  }
  return json(res, 404, { error: 'not found' });
});

let child;
let base = '';
let dataDir = '';
let cookie = '';
let chatKey = '';
let aiToken = '';

function waitForServer(proc) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const to = setTimeout(() => reject(new Error('服务 15s 未就绪: ' + buf.slice(-500))), 15000);
    proc.stdout.on('data', (c) => {
      buf += c.toString();
      const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(buf);
      if (m) {
        clearTimeout(to);
        resolve(Number(m[1]));
      }
    });
    proc.stderr.on('data', (c) => (buf += c.toString()));
    proc.on('exit', (code) => {
      clearTimeout(to);
      reject(new Error(`服务退出 code=${code}\n${buf.slice(-1500)}`));
    });
  });
}

async function call(pathname, { method = 'GET', body, key, useCookie = true } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (key) headers.authorization = `Bearer ${key}`;
  if (useCookie && cookie && !key) headers.cookie = cookie;
  const res = await fetch(base + pathname, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const sc = res.headers.get('set-cookie');
  if (sc && !key) cookie = sc.split(';')[0];
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* ignore */
  }
  return { status: res.status, json: parsed, text, headers: res.headers };
}

before(async () => {
  await new Promise((r) => fakeUpstream.listen(0, '127.0.0.1', r));
  const upPort = fakeUpstream.address().port;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp2a-ai-'));
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: '0',
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      ADMIN_PASSWORD: 'test123456',
      FREEPI_BASE_URL: `http://127.0.0.1:${upPort}`,
      FREEPI2API_QUIET: '1',
      OPS_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  base = `http://127.0.0.1:${await waitForServer(child)}`;
  await call('/api/auth/login', { method: 'POST', body: { password: 'test123456' } });
  await call('/api/accounts/import', { method: 'POST', body: { payload: ['good-token-1-0123456789abcdef0123456789'] } });
  const k = await call('/api/keys', { method: 'POST', body: { name: 'ai-test' } });
  chatKey = k.json.secret;
  // 诊断 Token 由服务启动时生成，用后台会话读出来
  const idx = await call('/api/ai');
  aiToken = idx.json.auth.aiToken;
});

after(async () => {
  child?.kill();
  await new Promise((r) => fakeUpstream.close(r));
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

test('未认证一律 401', async () => {
  const r = await call('/api/ai', { useCookie: false });
  assert.equal(r.status, 401);
  assert.equal(r.json.error.code, 'unauthorized');
  const bad = await call('/api/ai/health', { key: 'nope', useCookie: false });
  assert.equal(bad.status, 401);
});

test('/api/ai 自描述：接口清单 + 诊断 Token', async () => {
  const r = await call('/api/ai');
  assert.equal(r.status, 200);
  assert.equal(r.json.service, 'freepi2api');
  assert.ok(Array.isArray(r.json.endpoints) && r.json.endpoints.length >= 9);
  assert.ok(r.json.errorCodes.includes('ads_required'));
  assert.match(aiToken, /^fpops-/);
  assert.equal(r.json.identity.via, 'cookie');
  // 路径覆盖：每条都有 method/path/desc
  for (const e of r.json.endpoints) {
    assert.ok(e.method && e.path.startsWith('/api/ai') && e.desc, `bad endpoint ${JSON.stringify(e)}`);
  }
});

test('aiToken 可独立鉴权（不依赖 cookie）', async () => {
  const r = await call('/api/ai/health', { key: aiToken, useCookie: false });
  assert.equal(r.status, 200);
  assert.equal(r.json.identity.via, 'ai-token');
  assert.equal(r.json.ok, true);
  assert.ok(r.json.accounts, 'health 应带账号池概览');
  assert.ok(Array.isArray(r.json.issues));
});

test('chat key 只能读，不能跑 selftest', async () => {
  const read = await call('/api/ai/stats', { key: chatKey, useCookie: false });
  assert.equal(read.status, 200);
  assert.equal(read.json.identity.via, 'chat-key');
  assert.equal(read.json.identity.scope, 'read');
  const write = await call('/api/ai/selftest', { method: 'POST', body: { chat: false }, key: chatKey, useCookie: false });
  assert.equal(write.status, 403);
  assert.equal(write.json.error.code, 'forbidden');
});

test('预检失败也进统计（model_disabled）', async () => {
  const r = await call('/v1/chat/completions', {
    method: 'POST',
    key: chatKey,
    useCookie: false,
    body: { model: 'solar-pro-4', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, 'model_disabled');
  await sleep(120);
  const errs = await call('/api/ai/errors?includePlaybook=1');
  assert.equal(errs.status, 200);
  const g = errs.json.groups.find((x) => x.code === 'model_disabled');
  assert.ok(g, `应有 model_disabled 分组，实际 ${errs.json.groups.map((x) => x.code)}`);
  assert.equal(g.items === undefined, true);
  assert.ok(g.playbook.title, '分组应带中文手册');
  const item = errs.json.items.find((x) => x.code === 'model_disabled');
  assert.equal(item.phase, 'preflight');
  assert.equal(item.model, 'solar-pro-4');

  // 预检失败单独计数：不能把「客户端配错」算成「服务不健康」
  const st = await call('/api/ai/stats?days=1');
  const rec = st.json.runtime.recent15m;
  assert.ok(rec.preflight >= 1, `应有 preflight 计数，实际 ${JSON.stringify(rec)}`);
  assert.equal(rec.chatRequests, 0, '此时还没有真实 chat 请求');
  assert.equal(rec.chatErrorRate, 0, '预检失败不该污染真实错误率');
});

test('成功请求进统计，并可按 reqId 反查', async () => {
  const r = await call('/v1/chat/completions', {
    method: 'POST',
    key: chatKey,
    useCookie: false,
    body: { model: 'particle', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(r.status, 200);
  const reqId = r.headers.get('x-request-id');
  assert.match(reqId, /^[0-9a-f-]{36}$/);

  const st = await call('/api/ai/stats?days=1');
  assert.equal(st.status, 200);
  assert.ok(st.json.totals.requests >= 2, '至少 2 次请求（含预检失败）');
  assert.ok(st.json.runtime.latency.count >= 1, '应有延迟样本');
  assert.ok(st.json.runtime.latency.p50 > 0);
  assert.ok(st.json.series.length === 1);
  assert.ok(st.json.byModel.some((m) => m.model === 'particle'));

  const filtered = await call('/api/ai/stats?days=1&model=particle&ok=1');
  assert.equal(filtered.json.filtered.requests, 1, '过滤后只剩 1 条成功请求');
  assert.ok(filtered.json.filtered.costUsd > 0, 'cost 应从 usage.cost 抓出来');

  const one = await call(`/api/ai/requests/${reqId}`);
  assert.equal(one.status, 200);
  assert.equal(one.json.request.ok, true);
  assert.equal(one.json.request.model, 'particle');
  assert.equal(one.json.request.phase, 'chat');

  const missing = await call('/api/ai/requests/not-a-real-id');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'request_not_found');
});

test('请求列表可按 ok/minMs 过滤并分页', async () => {
  const bad = await call('/api/ai/requests?ok=0&limit=10');
  assert.equal(bad.status, 200);
  assert.ok(bad.json.total >= 1);
  assert.ok(bad.json.items.every((x) => x.ok === false));
  const page = await call('/api/ai/requests?limit=1&offset=0');
  assert.equal(page.json.items.length, 1);
  assert.equal(page.json.nextOffset, 1);
  const slow = await call('/api/ai/requests?minMs=999999');
  assert.equal(slow.json.total, 0);
});

test('diagnose 给结论 + findings + checks', async () => {
  const r = await call('/api/ai/diagnose');
  assert.equal(r.status, 200);
  assert.ok(['ok', 'info', 'warn', 'critical'].includes(r.json.level));
  assert.ok(Array.isArray(r.json.findings));
  assert.ok(Array.isArray(r.json.checks) && r.json.checks.length >= 5);
  assert.equal(typeof r.json.summary, 'string');
  assert.ok(r.json.health.accounts.total >= 1);
  // 默认策略下 solar-pro-4 不该被算成「已开放」
  assert.ok(r.json.health.catalog.enabledModels >= 1);
  assert.ok(r.json.health.catalog.enabledModels < r.json.health.catalog.models);
});

test('日志可过滤（level / q）', async () => {
  const all = await call('/api/ai/logs?limit=50');
  assert.equal(all.status, 200);
  assert.ok(Array.isArray(all.json.lines));
  const err = await call('/api/ai/logs?level=error&limit=20');
  assert.ok(err.json.lines.every((l) => l.level === 'error'));
  const q = await call('/api/ai/logs?q=chat&limit=20');
  assert.ok(q.json.lines.length >= 1, '应有 chat 相关日志');
});

test('playbook 可按 code 查', async () => {
  const all = await call('/api/ai/playbook');
  assert.ok(all.json.count >= 20);
  assert.ok(all.json.playbook.no_account.fix.length >= 1);
  const one = await call('/api/ai/playbook?code=ads_required');
  assert.equal(one.json.playbook.level, 'warn');
  assert.ok(one.json.playbook.cause.includes('曝光'));
  const unknown = await call('/api/ai/playbook?code=whatever_xx');
  assert.equal(unknown.json.playbook.title, '未收录的错误码');
});

test('dump 一次性打包', async () => {
  const r = await call('/api/ai/dump');
  assert.equal(r.status, 200);
  for (const k of ['level', 'summary', 'findings', 'health', 'stats', 'errors', 'logs']) assert.ok(k in r.json, `缺 ${k}`);
  assert.ok(r.json.stats.latency);
  assert.ok(r.json.version);
});

test('selftest 逐项探测真实上游', async () => {
  const r = await call('/api/ai/selftest', { method: 'POST', body: { chat: true } });
  assert.equal(r.status, 200);
  const names = r.json.steps.map((s) => s.step);
  assert.ok(names.includes('store:writable'));
  assert.ok(names.includes('upstream:catalog'));
  assert.ok(names.includes('ads:impression'));
  assert.ok(names.includes('chat:roundtrip'));
  assert.ok(names.some((n) => n.startsWith('account:')));
  assert.equal(r.json.ok, true, `selftest 应全绿：${JSON.stringify(r.json.steps.filter((s) => !s.ok))}`);
  const chat = r.json.steps.find((s) => s.step === 'chat:roundtrip');
  assert.equal(chat.detail.model, 'particle');
  assert.equal(chat.detail.usage.total_tokens, 9);
});

test('selftest 能识别上游故障', async () => {
  // 把 freepiBaseUrl 指到一个没监听端口，catalog 必须失败
  await call('/api/settings', { method: 'PATCH', body: { freepiBaseUrl: 'http://127.0.0.1:1' } });
  const r = await call('/api/ai/selftest', { method: 'POST', body: { chat: false, accounts: 1 } });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, false);
  const cat = r.json.steps.find((s) => s.step === 'upstream:catalog');
  assert.equal(cat.ok, false);
  assert.ok(r.json.playbook, '失败步骤应带手册');
  // 恢复
  await call('/api/settings', { method: 'PATCH', body: { freepiBaseUrl: `http://127.0.0.1:${fakeUpstream.address().port}` } });
});
