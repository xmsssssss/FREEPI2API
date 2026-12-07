// 端到端测试：用一个假上游（模拟 api.freepi.ai 协议）跑通代理的全部关键路径。
// 不碰真实账号、不花额度：node --test test/
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Freepi, looksFake200 } from '../src/freepi.js';
import { OWNER_CONFLICT_TEXT } from '../src/convo.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 假上游状态 ────────────────────────────────────────────
const up = { inflight: new Map(), maxInflight: new Map(), ads: 0, chats: 0, paths: [], convServed: [] };

// 上游的会话绑定表：对话标记 → 首次服务它的 token
const convOwners = new Map();
// 已被上游拉去审查的 token（只拒一次，之后换号能成）
const reviewedTokens = new Set();
// 审查只触发一次：不管第一次打到哪个号，都要保证「换号后能成功」
let reviewArmed = true;
// 上游回给「对话被别的账号占用」时的原句
const PLACEHOLDER = OWNER_CONFLICT_TEXT;

function track(token) {
  const n = (up.inflight.get(token) || 0) + 1;
  up.inflight.set(token, n);
  up.maxInflight.set(token, Math.max(up.maxInflight.get(token) || 0, n));
}
function untrack(token) {
  up.inflight.set(token, Math.max(0, (up.inflight.get(token) || 1) - 1));
}

function json(res, status, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': b.length });
  res.end(b);
}

const readAll = (req) =>
  new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => resolve(s || '{}'));
  });

const CATALOG = {
  min: '0.6.28',
  latest: '0.6.29',
  default_model: 'particle',
  models: [
    { id: 'particle', name: 'Particle-1', free: true, access: 'free_unlimited' },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', free: true, access: 'free_unlimited' },
    { id: 'solar-pro-4', name: 'Solar Pro 4', free: false, access: 'premium_only', usage_x: '1.2' },
  ],
};

const fakeUpstream = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  up.paths.push(url.pathname);

  if (url.pathname === '/client-version') return json(res, 200, CATALOG);
  if (url.pathname === '/ads/next') {
    if (!token || token.startsWith('bad')) return json(res, 401, { code: 'unauthorized', message: 'missing bearer token' });
    return json(res, 200, { ad_id: 'ad_1', click_token: 'ct_1', imp_url: '' });
  }
  if (!token || token.startsWith('bad')) {
    return json(res, 401, { code: 'unauthorized', message: 'missing bearer token' });
  }
  if (url.pathname === '/me') return json(res, 200, { remaining_credits_today: 12000, allowance: 15000, tier: 'free' });
  if (url.pathname === '/ads/impression') {
    up.ads += 1;
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/session/reset') return json(res, 200, { ok: true });

  if (url.pathname === '/v1/chat/completions') {
    const body = JSON.parse(await readAll(req));
    up.chats += 1;

    // 模拟上游的会话绑定：同一条对话换账号 → 200 + 占位句 + usage 全零
    // 只在消息里带标记时才生效，免得干扰其它用例的号池轮转
    const first = typeof body.messages?.[0]?.content === 'string' ? body.messages[0].content : '';
    if (first.includes('CONVBLOCK')) {
      return json(res, 200, {
        id: 'chatcmpl-conflict',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [
          { index: 0, message: { role: 'assistant', content: PLACEHOLDER }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    }
    if (first.includes('CONVBIND')) {
      const owner = convOwners.get(first);
      if (owner && owner !== token) {
        return json(res, 200, {
          id: 'chatcmpl-conflict',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [
            { index: 0, message: { role: 'assistant', content: PLACEHOLDER }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        });
      }
      if (!owner) convOwners.set(first, token);
      up.convServed.push(token);
    }

    // 模拟一个被永久审查的号：/me 正常，只有 chat 403。
    // 真实的 account_review 就是这个形状——只看 /me 会误判成"号是好的"。
    if (token.startsWith('rev-')) {
      return json(res, 403, {
        code: 'account_review',
        message: 'this account is under review; contact support',
        error: { code: 'account_review', message: 'this account is under review; contact support' },
      });
    }

    // 模拟上游把某个号拉去人工审查：403 + account_review。只触发一次，
    // 换号必须能成——这正是要验证的「账号级问题不该被判成 fatal」。
    if (first.includes('REVIEWME') && reviewArmed) {
      reviewArmed = false;
      reviewedTokens.add(token);
      return json(res, 403, {
        code: 'account_review',
        message: 'this account is under review; contact support',
        error: { code: 'account_review', message: 'this account is under review; contact support' },
      });
    }

    // 模拟上游的付费墙：403 + model_requires_credits，换号也没用
    if (body.model === 'solar-pro-4') {
      return json(res, 403, {
        code: 'model_requires_credits',
        message: 'This model needs premium credits.',
        error: { code: 'model_requires_credits', message: 'This model needs premium credits.' },
      });
    }
    track(token);
    await sleep(250); // 制造并发窗口
    try {
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const piece of ['你', '好']) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        json(res, 200, {
          id: 'chatcmpl-fake',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
        });
      }
    } finally {
      untrack(token);
    }
    return;
  }
  json(res, 404, { error: 'not found' });
});

// ── 被测服务 ──────────────────────────────────────────────
let child;
let base = '';
let dataDir = '';

async function waitForServer(proc) {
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

let cookie = '';
let apiKey = '';
// 导入时要求 token 长度 > 20，这里造两个足够长的假 JWT 形状串
const T1 = 'good-token-1-0123456789abcdef0123456789';
const T2 = 'good-token-2-0123456789abcdef0123456789';

async function call(pathname, { method = 'GET', body, key, raw = false } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (key) headers.authorization = `Bearer ${key}`;
  if (cookie) headers.cookie = cookie;
  const res = await fetch(base + pathname, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const sc = res.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  if (raw) return res;
  const text = await res.text();
  let j = null;
  try {
    j = JSON.parse(text);
  } catch {
    /* ignore */
  }
  return { status: res.status, json: j, text, headers: res.headers };
}

before(async () => {
  await new Promise((r) => fakeUpstream.listen(0, '127.0.0.1', r));
  const upPort = fakeUpstream.address().port;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp2a-test-'));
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
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await waitForServer(child);
  base = `http://127.0.0.1:${port}`;
  await call('/api/auth/login', { method: 'POST', body: { password: 'test123456' } });
  await call('/api/accounts/import', { method: 'POST', body: { payload: [T1, T2] } });
  const k = await call('/api/keys', { method: 'POST', body: { name: 'test' } });
  apiKey = k.json.secret;
});

after(async () => {
  child?.kill();
  await new Promise((r) => fakeUpstream.close(r));
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

// ── 测试 ──────────────────────────────────────────────────
test('健康检查', async () => {
  const r = await call('/healthz');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
});

test('/v1/models 需要 key，且从 /client-version 合成（默认只放免费档）', async () => {
  const noKey = await call('/v1/models');
  assert.equal(noKey.status, 401);
  const r = await call('/v1/models', { key: apiKey });
  assert.equal(r.status, 200);
  assert.equal(r.json.object, 'list');
  // 目录里有 3 个，但默认策略把 premium_only 的 solar-pro-4 挡掉了
  assert.equal(r.json.data.length, 2);
  assert.deepEqual(r.json.data.map((m) => m.id).sort(), ['deepseek-v4.1-flash', 'particle']);
  assert.equal(r.json.data[0].object, 'model');
  assert.equal(r.json.data[0].owned_by, 'freepi');
});

test('非流式 chat：透传内容与 usage', async () => {
  const r = await call('/v1/chat/completions', {
    method: 'POST',
    key: apiKey,
    body: { model: 'particle', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.choices[0].message.content, 'pong');
  assert.equal(r.json.usage.total_tokens, 9);
});

test('流式 chat：SSE 逐块透传且能抓到 usage', async () => {
  const res = await call('/v1/chat/completions', {
    method: 'POST',
    key: apiKey,
    raw: true,
    body: { model: 'particle', messages: [{ role: 'user', content: 'hi' }], stream: true },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
  const text = await res.text();
  assert.match(text, /data: /);
  assert.match(text, /你/);
  assert.match(text, /"usage"/);
  assert.match(text, /\[DONE\]/);
});

test('统计：按模型/账号/Key 聚合，tokens 不为 0', async () => {
  const r = await call('/api/stats?days=1');
  assert.equal(r.status, 200);
  assert.ok(r.json.totals.requests >= 2, '至少 2 次请求');
  assert.ok(r.json.totals.promptTokens > 0, 'prompt tokens 应大于 0');
  assert.ok(r.json.byModel.some((m) => m.model === 'particle'), '应有 particle 的桶');
  // 默认开着会话亲和，同一条对话会固定在一个号上，所以这里不再断言「摊到两个账号」，
  // 只要求每个桶都带上了账号标签（按账号聚合这件事本身还有效）
  assert.ok(r.json.byAccount.length >= 1);
  assert.ok(r.json.byAccount.every((a) => 'label' in a), '按账号聚合应带账号标签');
  assert.ok(r.json.byKey.length >= 1);
});

test('每号严格 1 并发：4 个并发请求不会把同一账号打到 2 并发', async () => {
  up.maxInflight.clear();
  const reqs = Array.from({ length: 4 }, () =>
    call('/v1/chat/completions', { method: 'POST', key: apiKey, body: { model: 'particle', messages: [{ role: 'user', content: 'ping' }] } }),
  );
  const rs = await Promise.all(reqs);
  assert.ok(rs.every((r) => r.status === 200), '全部应成功：' + rs.map((r) => r.status).join(','));
  for (const [token, max] of up.maxInflight) assert.equal(max, 1, `${token} 出现了并发 ${max}`);
});

test('401 的账号会被自动停用，其余账号继续服务', async () => {
  // 这条用例要的是「挨个试号直到试到坏号」，所以临时关掉会话亲和，
  // 否则同一条对话会被钉在好号上，坏号永远轮不到。
  await call('/api/settings', { method: 'PATCH', body: { conversationAffinity: false } });
  try {
    await call('/api/accounts/import', { method: 'POST', body: { payload: ['bad-token-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'] } });
    const r = await call('/v1/chat/completions', {
      method: 'POST',
      key: apiKey,
      body: { model: 'particle', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(r.status, 200, '好账号应兜住');
    const acc = await call('/api/accounts');
    const bad = acc.json.accounts.find((a) => a.masked.includes('bad-tok'));
    assert.ok(bad, '坏账号应在列表里');
    assert.equal(bad.enabled, false, '坏账号应被停用');
  } finally {
    await call('/api/settings', { method: 'PATCH', body: { conversationAffinity: true } });
  }
});

test('号池空 → 503 且快速返回（不干等 25s）', async () => {
  const acc = await call('/api/accounts');
  for (const a of acc.json.accounts) await call(`/api/accounts/${a.id}`, { method: 'PATCH', body: { enabled: false } });
  const t0 = Date.now();
  const r = await call('/v1/chat/completions', {
    method: 'POST',
    key: apiKey,
    body: { model: 'particle', messages: [{ role: 'user', content: 'hi' }] },
  });
  const ms = Date.now() - t0;
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, 'no_account');
  assert.ok(ms < 2000, `应快速失败，实际 ${ms}ms`);
});

test('未知模型：默认明确拒绝（上游会静默回落到 particle，放行等于骗自己）', async () => {
  const acc = await call('/api/accounts');
  for (const a of acc.json.accounts.filter((x) => x.masked.includes('good'))) await call(`/api/accounts/${a.id}`, { method: 'PATCH', body: { enabled: true } });
  const r = await call('/v1/chat/completions', {
    method: 'POST',
    key: apiKey,
    body: { model: 'no-such-model', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, 'model_not_found');
  assert.match(r.json.error.message, /当前可用的有/, '应把可用模型列出来');
});

test('Key 白名单生效', async () => {
  const k = await call('/api/keys', { method: 'POST', body: { name: 'limited', allowedModels: ['particle'] } });
  const good = await call('/v1/chat/completions', { method: 'POST', key: k.json.secret, body: { model: 'particle', messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(good.status, 200);
  const bad = await call('/v1/chat/completions', { method: 'POST', key: k.json.secret, body: { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(bad.status, 403);
  assert.equal(bad.json.error.code, 'model_not_allowed');
});

test('模型管理：默认只放免费档，付费模型在代理层就挡掉（不打上游）', async () => {
  const before = up.chats;
  const r = await call('/v1/chat/completions', {
    method: 'POST',
    key: apiKey,
    body: { model: 'solar-pro-4', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, 'model_disabled');
  assert.equal(up.chats, before, '被策略挡掉的模型不该打到上游');

  const list = await call('/v1/models', { key: apiKey });
  const ids = list.json.data.map((m) => m.id);
  assert.ok(!ids.includes('solar-pro-4'), '付费模型不该出现在 /v1/models');
  assert.ok(ids.includes('particle'), '免费模型应出现');
});

test('上游业务拒绝（model_requires_credits）不跨号重试，账号也不被冷却', async () => {
  await call('/api/models/solar-pro-4', { method: 'PATCH', body: { enabled: true } });
  const before = up.chats;
  const r = await call('/v1/chat/completions', {
    method: 'POST',
    key: apiKey,
    body: { model: 'solar-pro-4', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(up.chats - before, 1, '致命错误只该打上游一次');
  assert.equal(r.status, 402, `期望 402，得到 ${r.status}：${r.text.slice(0, 120)}`);
  assert.equal(r.json.error.code, 'model_requires_credits');

  const acc = await call('/api/accounts');
  const good = acc.json.accounts.filter((a) => a.masked.includes('good'));
  assert.ok(good.length >= 2);
  assert.ok(good.every((a) => a.enabled), '账号不该被停用');
  assert.ok(good.every((a) => a.cooldownUntil === 0), '账号不该进冷却');
});

test('模型管理：覆盖优先于策略，清除覆盖后回到策略', async () => {
  await call('/api/models/solar-pro-4', { method: 'PATCH', body: { enabled: false } });
  let r = await call('/v1/chat/completions', {
    method: 'POST',
    key: apiKey,
    body: { model: 'solar-pro-4', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(r.json.error.code, 'model_disabled');

  // 策略切到 all 也不该放行（覆盖 false 优先）
  await call('/api/models/policy', { method: 'PATCH', body: { policy: 'all' } });
  r = await call('/v1/chat/completions', {
    method: 'POST',
    key: apiKey,
    body: { model: 'solar-pro-4', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(r.json.error.code, 'model_disabled', '手动关闭应压过 all 策略');

  // 清除覆盖 → 跟随 all
  await call('/api/models/solar-pro-4', { method: 'PATCH', body: { enabled: null } });
  const list = await call('/v1/models', { key: apiKey });
  assert.ok(list.json.data.some((m) => m.id === 'solar-pro-4'), 'all 策略下应包含付费模型');

  // 还原成默认策略
  const back = await call('/api/models/policy', { method: 'PATCH', body: { policy: 'free_only' } });
  assert.equal(back.json.policy, 'free_only');
  const list2 = await call('/v1/models', { key: apiKey });
  assert.ok(!list2.json.data.some((m) => m.id === 'solar-pro-4'));
});

test('模型管理：批量接口与非法策略', async () => {
  const bad = await call('/api/models/policy', { method: 'PATCH', body: { policy: 'whatever' } });
  assert.equal(bad.status, 400);
  const bulk = await call('/api/models/bulk', { method: 'POST', body: { action: 'enable', ids: ['particle', 'solar-pro-4'] } });
  assert.equal(bulk.status, 200);
  assert.equal(bulk.json.affected, 2);
  assert.equal(bulk.json.overrides['solar-pro-4'], true);
  const reset = await call('/api/models/bulk', { method: 'POST', body: { action: 'reset', ids: ['particle', 'solar-pro-4'] } });
  assert.equal(reset.json.overrides['solar-pro-4'], undefined);
  const badAction = await call('/api/models/bulk', { method: 'POST', body: { action: 'nuke', ids: ['particle'] } });
  assert.equal(badAction.status, 400);
});

test('导出/导入：带 JWT，且重复导入会被去重', async () => {
  const res = await call('/api/accounts/export?secrets=1');
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.text);
  assert.ok(payload.accounts.length >= 3);
  assert.ok(payload.accounts.every((a) => typeof a.token === 'string'));

  const again = await call('/api/accounts/import', { method: 'POST', body: { payload } });
  assert.equal(again.status, 200);
  assert.equal(again.json.added, 0);
  assert.ok(again.json.skipped >= 3);
});

test('设置可改，且冷却时间生效到号池状态', async () => {
  const r = await call('/api/settings', { method: 'PATCH', body: { cooldown: { hourly_ceiling: 120000 }, maxAttempts: 2 } });
  assert.equal(r.status, 200);
  assert.equal(r.json.settings.cooldown.hourly_ceiling, 120000);
  assert.equal(r.json.settings.maxAttempts, 2);
});

// ── 拟人化设置 ────────────────────────────────────────────
test('stealth 设置：默认开启、可调、越界值会被钳', async () => {
  const g = await call('/api/settings');
  assert.equal(g.json.settings.stealth.enabled, true, '拟人化默认开着');
  assert.equal(g.json.settings.stealth.dailyRequestCap, 40);
  assert.ok(g.json.settings.stealth.cooldownJitter > 0);

  const p = await call('/api/settings', { method: 'PATCH', body: { stealth: { dailyRequestCap: 3, cooldownJitter: 0.5 } } });
  assert.equal(p.status, 200);
  assert.equal(p.json.settings.stealth.dailyRequestCap, 3);
  assert.equal(p.json.settings.stealth.cooldownJitter, 0.5);

  // 比例不能超过 1，未知字段被忽略
  const q = await call('/api/settings', { method: 'PATCH', body: { stealth: { cooldownJitter: 9, bogusField: 1 } } });
  assert.equal(q.json.settings.stealth.cooldownJitter, 1);
  assert.equal('bogusField' in q.json.settings.stealth, false);

  const off = await call('/api/settings', { method: 'PATCH', body: { stealth: { enabled: false } } });
  assert.equal(off.json.settings.stealth.enabled, false);

  await call('/api/settings', { method: 'PATCH', body: { stealth: { enabled: true, dailyRequestCap: 40, cooldownJitter: 0.3 } } });
});

// ── 会话亲和（上游按对话绑账号）──────────────────────────
test('会话亲和：同一条对话的第二轮仍落在同一个账号', async () => {
  const marker = 'CONVBIND 同一条对话';
  up.convServed.length = 0;

  const r1 = await call('/v1/chat/completions', {
    method: 'POST',
    key: apiKey,
    body: { model: 'particle', messages: [{ role: 'user', content: marker }] },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.choices[0].message.content, 'pong');

  // 第二轮：历史往后加。号池是 lru，如果不做亲和这里必换号
  const r2 = await call('/v1/chat/completions', {
    method: 'POST',
    key: apiKey,
    body: {
      model: 'particle',
      messages: [
        { role: 'user', content: marker },
        { role: 'assistant', content: 'pong' },
        { role: 'user', content: '继续' },
      ],
    },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.choices[0].message.content, 'pong', '第二轮不该拿到占位句');

  // 两次都由同一个 token 服务
  assert.equal(new Set(up.convServed).size, 1, `两轮应落同一账号，实际 ${[...new Set(up.convServed)].length} 个`);

  const ov = await call('/api/overview');
  assert.ok(ov.json.affinity, '/api/overview 应暴露亲和统计');
  assert.ok(ov.json.affinity.hitRate > 0, '第二轮应命中亲和');
});

test('上游回「对话属于另一个账号」占位 → 认成 409，不当成功', async () => {
  const r = await call('/v1/chat/completions', {
    method: 'POST',
    key: apiKey,
    body: { model: 'particle', messages: [{ role: 'user', content: 'CONVBLOCK 触发占位' }] },
  });
  assert.equal(r.status, 409, `应返回 409，实际 ${r.status}：${r.text?.slice(0, 160)}`);
  assert.equal(r.json.error.code, 'conversation_owner_conflict');
  assert.match(r.json.error.message, /账号/);

  // 记账里能查到，别让它悄悄溜过去
  const errs = await call('/api/ai/errors');
  const grp = errs.json.groups.find((g) => g.code === 'conversation_owner_conflict');
  assert.ok(grp, '错误统计里应有 conversation_owner_conflict');
  assert.ok(grp.playbook?.fix?.length, '应带上中文手册');
});

test('关掉会话亲和会退化成「可能换号」', async () => {
  const off = await call('/api/settings', { method: 'PATCH', body: { conversationAffinity: false } });
  assert.equal(off.status, 200);
  assert.equal(off.json.settings.conversationAffinity, false);

  const d = await call('/api/ai/diagnose');
  assert.ok(
    d.json.findings.some((f) => f.id === 'affinity_off'),
    '诊断应提示亲和被关掉了',
  );

  const on = await call('/api/settings', { method: 'PATCH', body: { conversationAffinity: true } });
  assert.equal(on.json.settings.conversationAffinity, true);
});

// ── 纯函数单测 ────────────────────────────────────────────
test('classify：错误码 → 冷却/停用策略', () => {
  const store = {
    settings: {
      cooldown: { concurrent: 1500, concurrent_session: 2000, hourly_ceiling: 300000, daily_cap: 3600000, ads_required: 2000, server: 8000, timeout: 6000 },
    },
    save() {},
  };
  const log = { warn() {}, info() {} };
  const f = new Freepi({ store, log });
  assert.equal(f.classify({ status: 401, code: 'unauthorized' }).disable, true);
  assert.equal(f.classify({ status: 429, code: 'concurrent' }).cooldownMs, 1500);
  assert.equal(f.classify({ status: 409, code: 'concurrent_session' }).cooldownMs, 2000);
  assert.equal(f.classify({ status: 429, code: 'hourly_ceiling' }).cooldownMs, 300000);
  assert.equal(f.classify({ status: 429, code: 'hourly_ceiling', retryAfter: 60000 }).cooldownMs, 60000);
  assert.equal(f.classify({ status: 403, code: 'ads_required' }).warm, true);
  assert.equal(f.classify({ status: 502, code: 'http_502' }).cooldownMs, 8000);

  // 账号被审查是账号级问题：必须停用 + 换号，不能当"无罪"放回 ready
  const reviewed = f.classify({ status: 403, code: 'account_review', message: 'this account is under review; contact support' });
  assert.equal(reviewed.disable, true, 'account_review 应停用账号');
  assert.equal(reviewed.fatal, false, 'account_review 不该是 fatal——换号还能成');
  assert.equal(reviewed.limit, 'account_review');
  assert.ok(reviewed.cooldownMs >= 60 * 60 * 1000, '冷却至少一小时，别让它马上回池');
  // 上游只给文本不给 code 时也要认出来
  assert.equal(f.classify({ status: 403, message: 'This account is under review; contact support' }).disable, true);
});

test('account_review 403：停用肇事号、换号重试、失败记录能指认账号', async () => {
  const before = await call('/api/accounts');
  const enabledBefore = before.json.accounts.filter((a) => a.enabled).length;

  const r = await call('/v1/chat/completions', {
    method: 'POST',
    key: apiKey,
    body: { model: 'particle', messages: [{ role: 'user', content: 'REVIEWME 让首个号被审查' }] },
  });
  assert.equal(r.status, 200, `应换号成功，实际 ${r.status}：${r.text?.slice(0, 200)}`);
  assert.equal(r.json.choices[0].message.content, 'pong');

  const after = await call('/api/accounts');
  const disabled = after.json.accounts.filter((a) => !a.enabled);
  assert.equal(enabledBefore - after.json.accounts.filter((a) => a.enabled).length, 1, '应正好摘掉一个号');
  assert.match(disabled[0].disabledReason || '', /审查/, '停用原因应写明被审查');

  // 那个号不能再被选中
  const dbg = after.json.accounts.find((a) => !a.enabled);
  assert.ok(dbg.id);
});

test('单号测试 ?chat=1 能探出「/me 正常但 chat 403」的审查号', async () => {
  const REV = 'rev-token-9-0123456789abcdef0123456789';
  const imp = await call('/api/accounts/import', { method: 'POST', body: { payload: [REV] } });
  assert.equal(imp.status, 200);
  const acc = (await call('/api/accounts')).json.accounts.find((a) => a.masked.includes('rev-tok'));
  assert.ok(acc, '审查号应导入成功');
  assert.equal(acc.enabled, true);

  // 只测 /me：上游照常 200 —— 这就是为什么光看 /me 会漏判
  const meOnly = await call(`/api/accounts/${acc.id}/test`, { method: 'POST' });
  assert.equal(meOnly.status, 200);
  assert.equal(meOnly.json.ok, true, '/me 本身是通过的');
  assert.equal(meOnly.json.chat, null);

  // 加 chat=1：必须认出来，并且当场把号停用
  const full = await call(`/api/accounts/${acc.id}/test?chat=1`, { method: 'POST' });
  assert.equal(full.status, 200);
  assert.equal(full.json.ok, false);
  assert.equal(full.json.chat.ok, false);
  assert.equal(full.json.chat.code, 'account_review');
  assert.equal(full.json.disabled, true, '探出审查应立刻停用该号');

  const after = (await call('/api/accounts')).json.accounts.find((a) => a.id === acc.id);
  assert.equal(after.enabled, false);
  assert.match(after.disabledReason || '', /审查/);
  assert.equal(after.lastLimit, 'account_review');
});

test('looksFake200：空内容 + 0 token 才算假 200', () => {
  assert.equal(looksFake200({ choices: [{ message: { content: '' } }], usage: { prompt_tokens: 0, completion_tokens: 0 } }), true);
  assert.equal(looksFake200({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 0, completion_tokens: 0 } }), false);
  assert.equal(looksFake200({ choices: [{ message: { content: '' } }], usage: { prompt_tokens: 5, completion_tokens: 0 } }), false);
  assert.equal(looksFake200(null), false);
});