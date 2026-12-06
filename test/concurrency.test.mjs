// 并发专项：号池调度（每号 1 并发 / 准入控制 / 无队首阻塞）+ 单 key 并发上限。
// 前两段是纯单元测试（直接驱动 Pool，不依赖 HTTP），最后一段用假上游跑端到端。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Pool, PoolBusyError, PoolTimeoutError } from '../src/pool.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 单元：号池 ────────────────────────────────────────────
function makePool(n = 2, settings = {}) {
  const accounts = Array.from({ length: n }, (_, i) => ({
    id: `acc-${i + 1}`,
    label: `账号 ${i + 1}`,
    enabled: true,
    expiresAt: Date.now() + 86400_000,
    cooldownUntil: 0,
    lastUsedAt: 0,
    failCount: 0,
    sessionId: `s-${i + 1}`,
  }));
  const store = {
    accounts,
    settings: { poolStrategy: 'lru', poolWaitMs: 25000, ...settings },
    save() {},
  };
  const pool = new Pool({ store, freepi: {}, log: { info() {}, warn() {}, error() {} } });
  return { pool, store, accounts };
}

test('pool：没空号时先排队，释放后立刻服务（不等 1s 定时器）', async () => {
  const { pool, accounts } = makePool(1);
  const held = pool.lock(accounts[0]);
  const t0 = Date.now();
  const waiting = pool.acquire({ timeoutMs: 5000 });
  await sleep(30);
  assert.equal(pool.queueDepth(), 1, '应该进队列');
  held.release({ ok: true });
  const lease = await waiting;
  const ms = Date.now() - t0;
  assert.equal(lease.account.id, 'acc-1');
  assert.ok(ms < 400, `释放后应立即被服务，实际 ${ms}ms`);
  lease.release({ ok: true });
  pool.close();
});

test('pool：队首 waiter 挑不到号时，不能阻塞后面的 waiter', async () => {
  // 历史 bug：pump() 里对「挑不到号」用的是 break，队首那个 waiter 的排除集
  // 刚好覆盖了全部正在用的账号（重试过的请求就是这样）时，后面所有人都跟着等到超时。
  const { pool, accounts } = makePool(3);
  accounts[2].cooldownUntil = Date.now() + 60000; // 第三个号在冷却，实际只有两个能用
  const l0 = pool.lock(accounts[0]);
  const l1 = pool.lock(accounts[1]);

  const headExclude = new Set([accounts[0].id, accounts[1].id]);
  let headSettled = false;
  const head = pool
    .acquire({ exclude: headExclude, timeoutMs: 1500 })
    .then((l) => {
      headSettled = true;
      return l;
    })
    .catch(() => {
      headSettled = true;
      return null;
    });
  const behind = pool.acquire({ timeoutMs: 3000 });
  await sleep(30);
  assert.equal(pool.queueDepth(), 2, '两个 waiter 都应在队列里');

  l1.release({ ok: true }); // 腾出一个号：队首排除它，应该让给后面那个
  const lease = await Promise.race([behind, sleep(1500).then(() => 'timeout')]);
  assert.notEqual(lease, 'timeout', '后面的 waiter 被队首阻塞了');
  assert.equal(lease.account.id, accounts[1].id, '应该把腾出来的那个号给后面的人');
  assert.equal(headSettled, false, '队首 waiter 不该被塞一个它排除掉的号');

  lease.release({ ok: true });
  l0.release({ ok: true });
  await head;
  pool.close();
});

test('pool：准入控制——排到队尾也来不及的请求直接 429，不干等', async () => {
  const { pool, accounts } = makePool(1, { poolWaitMs: 25000 });
  const held = pool.lock(accounts[0]);
  // 单号 + 默认 avgLeaseMs 2s：第 1~12 个排得进 25s，第 13 个开始必然超预算
  const admitted = Array.from({ length: 12 }, () => pool.acquire({ timeoutMs: 25000 }).catch(() => null));
  await sleep(20);
  assert.equal(pool.queueDepth(), 12, `应放进 12 个，实际 ${pool.queueDepth()}`);

  await assert.rejects(pool.acquire({ timeoutMs: 25000 }), (e) => {
    assert.ok(e instanceof PoolBusyError, `应抛 PoolBusyError，实际 ${e?.code}`);
    assert.equal(e.code, 'queue_full');
    assert.ok(e.retryAfterMs > 25000, `retry-after 应大于等待上限，实际 ${e.retryAfterMs}`);
    assert.ok(e.queue >= 12, `应回报队列深度，实际 ${e.queue}`);
    return true;
  });

  held.release({ ok: true });
  await Promise.allSettled(admitted);
  pool.close();
});

test('pool：跨重试共享等待预算（deadline），不会每轮各等一次', async () => {
  const { pool, accounts } = makePool(1);
  const held = pool.lock(accounts[0]);
  // 预算已耗尽：直接拒，不再排 25s
  await assert.rejects(pool.acquire({ timeoutMs: 25000, deadline: Date.now() - 1 }), (e) => e.code === 'pool_timeout');
  // 预算很短而 ETA 更长：准入控制立刻拒（比干等更快）
  const t0 = Date.now();
  await assert.rejects(pool.acquire({ timeoutMs: 25000, deadline: Date.now() + 300 }), (e) =>
    ['queue_full', 'pool_timeout'].includes(e.code),
  );
  const ms = Date.now() - t0;
  assert.ok(ms < 800, `应在 300ms 预算内迅速失败，实际 ${ms}ms`);
  held.release({ ok: true });
  pool.close();
});

test('pool：全在冷却时 ETA 要把解冻时间算进去，不能算出 0 把人骗进队列', async () => {
  // 冷却余量在等待预算内：应该老老实实等，不要误拒
  const ok = makePool(2);
  for (const a of ok.accounts) a.cooldownUntil = Date.now() + 400;
  const t0 = Date.now();
  const lease = await ok.pool.acquire({ timeoutMs: 25000 });
  assert.ok(Date.now() - t0 >= 300, '应该等到冷却结束才拿到号');
  lease.release({ ok: true });
  ok.pool.close();

  // 冷却余量超过预算：立刻拒掉并给出诚实的 retry-after，而不是排进队列干等 25s
  const p = makePool(2);
  for (const a of p.accounts) a.cooldownUntil = Date.now() + 40000;
  const t1 = Date.now();
  await assert.rejects(p.pool.acquire({ timeoutMs: 25000 }), (e) => {
    assert.equal(e.code, 'queue_full');
    assert.ok(e.retryAfterMs >= 35000, `retry-after 应包含冷却余量，实际 ${e.retryAfterMs}ms`);
    return true;
  });
  assert.ok(Date.now() - t1 < 500, '应立即拒绝');
  assert.equal(p.pool.queueDepth(), 0, '不该留下 waiter');
  p.pool.close();
});

test('pool：ETA 用实际占用时长做 EWMA，不用固定常数', async () => {
  const { pool, accounts } = makePool(2);
  const before = pool.avgLeaseMs;
  for (let i = 0; i < 6; i++) {
    const l = pool.lock(accounts[i % 2]);
    await sleep(120);
    l.release({ ok: true });
  }
  assert.ok(pool.avgLeaseMs < before, `慢号应把 ETA 拉高，快号应拉低：${before} → ${pool.avgLeaseMs}`);
  assert.ok(pool.avgLeaseMs >= 50, 'EWMA 不应低于采样下限');
  const qi = pool.queueInfo();
  assert.equal(qi.depth, 0);
  assert.equal(qi.capacity, 2);
  pool.close();
});

test('pool：200 个账号的规模下，派发不发散、不重复占号', async () => {
  const { pool, accounts } = makePool(200);
  const held = new Set();
  const seen = [];
  const workers = Array.from({ length: 300 }, () =>
    pool.acquire({ timeoutMs: 5000 }).then((lease) => {
      const id = lease.account.id;
      assert.equal(held.has(id), false, `账号 ${id} 被同时租给两个请求`);
      assert.equal(lease.account.activeSince > 0, true, '租出去时 activeSince 应有值');
      held.add(id);
      seen.push(id);
      assert.ok(id.startsWith('acc-'), '应拿到真实账号');
      held.delete(id);
      lease.release({ ok: true });
      return true;
    }),
  );
  // 300 个 waiter > 200 个号：先跑完头 200 个，剩下的靠归还后续上
  const t0 = Date.now();
  await Promise.all(workers);
  const ms = Date.now() - t0;
  assert.equal(seen.length, 300, '300 个请求都该拿到号');
  assert.ok(ms < 5000, `300 次派发应在 5s 内完成，实际 ${ms}ms`);
  assert.equal(pool.queueDepth(), 0, '跑完队列应为空');
  pool.close();
});

test('pool：200 个号 + 2000 排队时，单次 pump 不能膨胀（旧实现是 5ms）', async () => {
  const { pool, accounts } = makePool(200, { poolMaxQueue: 1_000_000 });
  for (const a of accounts) pool.lock(a); // 全占满，pump 只能空转扫描
  const pending = [];
  for (let i = 0; i < 2000; i++) pending.push(pool.acquire({ timeoutMs: 60000 }).catch(() => null));
  assert.equal(pool.queueDepth(), 2000);

  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 100; i++) pool.pump();
  const perPumpMs = Number(process.hrtime.bigint() - t0) / 1e6 / 100;
  assert.ok(perPumpMs < 1, `单次 pump 应远低于 1ms（旧实现 5ms），实际 ${perPumpMs.toFixed(3)}ms`);

  pool.close();
  await Promise.allSettled(pending);
});

// ── 端到端：单 key 并发上限 + 高并发下每号仍只有 1 并发 ──────
let child;
let base = '';
let dataDir = '';
const up = { maxInflight: new Map(), inflight: new Map(), delayMs: 120 };
let apiKey = '';

function track(t) {
  const n = (up.inflight.get(t) || 0) + 1;
  up.inflight.set(t, n);
  up.maxInflight.set(t, Math.max(up.maxInflight.get(t) || 0, n));
}
function untrack(t) {
  up.inflight.set(t, Math.max(0, (up.inflight.get(t) || 1) - 1));
}
const json = (res, status, obj) => {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': b.length });
  res.end(b);
};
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
  models: [{ id: 'particle', name: 'Particle-1', free: true, access: 'free_unlimited' }],
};

const fakeUpstream = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (url.pathname === '/client-version') return json(res, 200, CATALOG);
  if (url.pathname === '/ads/next') return json(res, 200, { ad_id: 'ad_1', click_token: 'ct_1', imp_url: '' });
  if (url.pathname === '/me') return json(res, 200, { remaining_credits_today: 12000, allowance: 15000, tier: 'free' });
  if (url.pathname === '/ads/impression') return json(res, 200, { ok: true });
  if (url.pathname === '/session/reset') return json(res, 200, { ok: true });
  if (url.pathname === '/v1/chat/completions') {
    const body = JSON.parse(await readAll(req));
    track(token);
    await sleep(up.delayMs);
    try {
      json(res, 200, {
        id: 'chatcmpl-fake',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
      });
    } finally {
      untrack(token);
    }
    return;
  }
  json(res, 404, { error: 'not found' });
});

let cookie = '';
async function call(pathname, { method = 'GET', body, key } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (key) headers.authorization = `Bearer ${key}`;
  if (cookie) headers.cookie = cookie;
  const res = await fetch(base + pathname, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const sc = res.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp2a-conc-'));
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
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    const to = setTimeout(() => reject(new Error('服务 15s 未就绪: ' + buf.slice(-500))), 15000);
    child.stdout.on('data', (c) => {
      buf += c.toString();
      const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(buf);
      if (m) {
        clearTimeout(to);
        resolve(Number(m[1]));
      }
    });
    child.stderr.on('data', (c) => (buf += c.toString()));
  });
  base = `http://127.0.0.1:${port}`;
  await call('/api/auth/login', { method: 'POST', body: { password: 'test123456' } });
  await call('/api/accounts/import', {
    method: 'POST',
    body: { payload: ['conc-token-1-0123456789abcdef0123456789', 'conc-token-2-0123456789abcdef0123456789'] },
  });
  const k = await call('/api/keys', { method: 'POST', body: { name: 'conc' } });
  apiKey = k.json.secret;
});

after(async () => {
  child?.kill();
  await new Promise((r) => fakeUpstream.close(r));
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

const chat = (key = apiKey) =>
  call('/v1/chat/completions', { method: 'POST', key, body: { model: 'particle', messages: [{ role: 'user', content: 'ping' }] } });

test('端到端：12 个并发下每个上游账号仍然只有 1 个在飞请求', async () => {
  up.maxInflight.clear();
  const rs = await Promise.all(Array.from({ length: 12 }, () => chat()));
  assert.ok(
    rs.every((r) => r.status === 200),
    '全部应成功：' + rs.map((r) => r.status).join(','),
  );
  for (const [token, max] of up.maxInflight) assert.equal(max, 1, `${token} 出现了并发 ${max}`);
});

test('端到端：单 key 并发上限生效，超出立刻 429 而不是排队', async () => {
  const created = await call('/api/keys', { method: 'POST', body: { name: 'single', maxConcurrency: 1 } });
  const secret = created.json.secret;
  assert.equal(created.json.key.maxConcurrency, 1);

  up.delayMs = 400;
  const rs = await Promise.all(Array.from({ length: 4 }, () => chat(secret)));
  up.delayMs = 120;

  const ok = rs.filter((r) => r.status === 200);
  const blocked = rs.filter((r) => r.status === 429);
  assert.ok(ok.length >= 1, '至少 1 个成功');
  assert.ok(blocked.length >= 1, '应有多余请求被并发上限挡住：' + rs.map((r) => r.status).join(','));
  for (const b of blocked) assert.equal(b.json.error.code, 'key_concurrency_exceeded');

  const listed = await call('/api/keys');
  const key = listed.json.keys.find((k) => k.name === 'single');
  assert.equal(key.inflight <= 1, true, `在飞数应回到 0/1，实际 ${key.inflight}`);
  await call(`/api/keys/${key.id}`, { method: 'DELETE' });
});

test('端到端：/api/overview 能看到队列与并发视图', async () => {
  const r = await call('/api/overview');
  assert.equal(r.status, 200);
  assert.equal(typeof r.json.accounts.queue, 'number');
  assert.equal(typeof r.json.concurrency.capacity, 'number');
  assert.equal(typeof r.json.concurrency.avgLeaseMs, 'number');
  assert.ok(r.json.concurrency.avgLeaseMs > 0, '跑过请求后 EWMA 应该有值');
});
