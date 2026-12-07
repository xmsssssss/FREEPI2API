// 拟人化：账号人格 / 抖动 / 单号日上限。纯单元测试，不碰网络。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from '../src/pool.js';
import { personaFor, jitter, randBetween, stableFloat, localDayKey, DEFAULTS } from '../src/stealth.js';

// ── 人格 ──────────────────────────────────────────────────
test('personaFor：同一个账号永远同一套，重启也不会漂', () => {
  const a = personaFor('2e6c950a-0e7d-80be-84d5-70d5bc432fba');
  const b = personaFor('2e6c950a-0e7d-80be-84d5-70d5bc432fba');
  assert.deepEqual(a, b);
  assert.ok(['win32', 'darwin', 'linux'].includes(a.os));
  assert.ok(['x64', 'arm64'].includes(a.arch));
});

test('personaFor：不同账号会分到不同机器，不会全池一样', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const p = personaFor(`acc-${i}`);
    seen.add(`${p.os}/${p.arch}`);
  }
  assert.ok(seen.size >= 3, `至少三种组合，实际 ${[...seen].join(', ')}`);
  // 容器里 process.platform 恒为 linux —— 分散后 linux 不该是主流
  const linux = [...seen].filter((s) => s.startsWith('linux')).length;
  assert.ok(linux <= 1, 'linux 最多一种组合（不可能是主力）');
});

test('personaFor：空 id 也给一套合法人格', () => {
  const p = personaFor('');
  assert.ok(p.os && p.arch);
});

// ── 抖动 ──────────────────────────────────────────────────
test('jitter：落在 ±ratio 区间内，且再小的值也有下限', () => {
  for (let i = 0; i < 200; i++) {
    const v = jitter(2000, 0.3);
    assert.ok(v >= 1400 && v <= 2600, `${v} 超出 2000±30%`);
  }
  // ratio=0 时不应该抖
  for (let i = 0; i < 20; i++) assert.equal(jitter(2000, 0), 2000);
  // 0 / 负数原样返回
  assert.equal(jitter(0, 0.3), 0);
  assert.equal(jitter(-5, 0.3), -5);
  // 极小的值至少留 40ms
  for (let i = 0; i < 50; i++) assert.ok(jitter(1, 0.3) >= 40);
});

test('jitter：同一个输入不该每次同值（真随机）', () => {
  const seen = new Set();
  for (let i = 0; i < 40; i++) seen.add(jitter(64000, 0.35));
  assert.ok(seen.size > 10, `应出现多种取值，实际 ${seen.size} 种`);
});

test('jitter：可以注入 rand 做确定性验证', () => {
  assert.equal(jitter(1000, 0.5, () => 0), 500);
  assert.equal(jitter(1000, 0.5, () => 1), 1500);
  assert.equal(jitter(1000, 0.5, () => 0.5), 1000);
});

test('randBetween：闭区间内且能取到两端', () => {
  assert.equal(randBetween(10, 20, () => 0), 10);
  assert.equal(randBetween(10, 20, () => 1), 20);
  for (let i = 0; i < 100; i++) {
    const v = randBetween(220, 900);
    assert.ok(v >= 220 && v <= 900, `${v} 越界`);
  }
});

test('stableFloat：同 seed/salt 恒定，不同 salt 分散', () => {
  assert.equal(stableFloat(7, 'a'), stableFloat(7, 'a'));
  const vals = new Set(['a', 'b', 'c', 'd'].map((s) => stableFloat(7, s)));
  assert.ok(vals.size >= 3);
  for (const v of vals) assert.ok(v >= 0 && v < 1);
});

test('localDayKey：本地日期，不跟 UTC 跑', () => {
  assert.equal(localDayKey(new Date(2026, 11, 7, 9, 30).getTime()), '2026-12-07');
  assert.equal(localDayKey(new Date(2026, 0, 1, 0, 0).getTime()), '2026-01-01');
});

// ── 号池：日上限 / 冷却抖动 ───────────────────────────────
function makePool(n, settings = {}) {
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
    settings: { poolStrategy: 'lru', poolWaitMs: 25000, stealth: { ...DEFAULTS, ...settings } },
    save() {},
  };
  const pool = new Pool({ store, freepi: {}, log: { info() {}, warn() {}, error() {} } });
  return { pool, store, accounts };
}

test('日上限：某个号当天用满后不再被选中', () => {
  const { pool, accounts } = makePool(1, { dailyRequestCap: 2 });
  const a = accounts[0];

  assert.equal(a.dayCount || 0, 0);
  pool.bumpDay(a);
  pool.bumpDay(a);
  assert.equal(a.dayCount, 2);

  assert.equal(pool.available(a), false, '到上限后不该再选它');
  // 其它约束都满足，只差这一项 —— 证明确实是日上限拦的
  assert.equal(a.enabled, true);
  assert.equal(a.cooldownUntil, 0);
});

test('日上限：跨日后自动归零', () => {
  const { pool, accounts } = makePool(1, { dailyRequestCap: 2 });
  const a = accounts[0];
  a.dayKey = '1999-01-01';
  a.dayCount = 99;
  assert.equal(pool.available(a), true, '不是今天的计数就不该拦');
  pool.bumpDay(a);
  assert.equal(a.dayCount, 1, '跨日后重新开始计数');
  assert.notEqual(a.dayKey, '1999-01-01');
});

test('日上限：0 表示不限', () => {
  const { pool, accounts } = makePool(1, { dailyRequestCap: 0 });
  const a = accounts[0];
  a.dayCount = 999;
  a.dayKey = localDayKey();
  assert.equal(pool.available(a), true);
});

test('日上限：号池用尽时 acquire 会被拒，而不是硬塞', async () => {
  const { pool, accounts } = makePool(1, { dailyRequestCap: 1 });
  const lease = pool.lock(accounts[0]);
  lease.release({ ok: true });
  // 用了一次，上限 1 → 现在没有可用号
  await assert.rejects(
    () => pool.acquire({ timeoutMs: 200 }),
    (e) => ['no_account', 'pool_timeout', 'queue_full'].includes(e.code),
  );
});

test('冷却抖动：release 后的冷却落在 ±ratio 区间', () => {
  const { pool, accounts } = makePool(1, { cooldownJitter: 0.3 });
  for (let i = 0; i < 8; i++) {
    const a = accounts[0];
    a.cooldownUntil = 0;
    const lease = pool.lock(a);
    const t = Date.now();
    lease.release({ ok: false, cooldownMs: 8000, code: 'server' });
    const left = a.cooldownUntil - t;
    assert.ok(left >= 8000 * 0.7 - 50 && left <= 8000 * 1.3 + 50, `冷却 ${left}ms 不在 ±30% 内`);
  }
});

test('冷却抖动：关掉 stealth 后是精确值', () => {
  const { pool, accounts } = makePool(1, { enabled: false });
  const a = accounts[0];
  const lease = pool.lock(a);
  const t = Date.now();
  lease.release({ ok: false, cooldownMs: 5000, code: 'server' });
  const left = a.cooldownUntil - t;
  assert.ok(left >= 5000 && left <= 5000 + 60, `应为精确 5000ms，实际 ${left}`);
});

test('同号最短间隔：刚用过的号在 gap 内不可选', () => {
  const { pool, accounts } = makePool(2, { requestGapMs: 5000 });
  const [a, b] = accounts;
  a.lastUsedAt = Date.now();
  b.lastUsedAt = 1;
  assert.equal(pool.available(a), false, '刚用过的号应被挡');
  assert.equal(pool.available(b), true);
  // 过期的 lastUsedAt 就能选
  a.lastUsedAt = Date.now() - 6000;
  assert.equal(pool.available(a), true);
});