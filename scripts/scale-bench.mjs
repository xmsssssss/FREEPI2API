// 规模压测：号池调度在「200 个账号」量级下的开销。
// 纯内存，不打上游、不花额度。
//
//   node scripts/scale-bench.mjs                          # 200 账号 / 2000 排队
//   node scripts/scale-bench.mjs --accounts 500 --waiters 5000
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from '../src/pool.js';

const args = process.argv.slice(2);
const arg = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : d;
};
const N_ACC = arg('accounts', 200);
const N_WAIT = arg('waiters', 2000);

const out = [];
const say = (s = '') => {
  console.log(s);
  out.push(s);
};

function makePool(n) {
  const accounts = Array.from({ length: n }, (_, i) => ({
    id: `acc-${String(i + 1).padStart(4, '0')}`,
    label: `账号 ${i + 1}`,
    enabled: true,
    expiresAt: Date.now() + 86400_000,
    cooldownUntil: 0,
    lastUsedAt: i,
    failCount: 0,
    priority: 0,
  }));
  const store = {
    accounts,
    settings: { poolStrategy: 'lru', poolWaitMs: 25000, poolMaxQueue: 1_000_000 },
    save() {},
  };
  const pool = new Pool({ store, freepi: {}, log: { info() {}, warn() {}, error() {} } });
  return { pool, accounts };
}

// 复刻旧实现：每个 waiter 各自 pick 一次（每次都过一遍全部账号）
function legacyPump(pool) {
  if (!pool.waiters.length) return;
  for (const waiter of [...pool.waiters]) {
    if (waiter.settled) continue;
    const i = pool.waiters.indexOf(waiter);
    if (i < 0) continue;
    const account = pool.pick({ exclude: waiter.exclude, accountId: waiter.accountId });
    if (!account) continue;
    waiter.settled = true;
    pool.waiters.splice(i, 1);
    clearTimeout(waiter.timer);
    waiter.resolve(pool.lock(account));
  }
}

const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6;

say(`号池 ${N_ACC} 个账号 · 队列 ${N_WAIT} 个 waiter · 策略 lru`);
say('');

// ── 1) 账号全忙、队列满：一次 pump 的开销（最坏情况） ──────────
async function benchPump(label, fn) {
  const { pool, accounts } = makePool(N_ACC);
  for (const a of accounts) pool.lock(a); // 全占满：pump 找不到号，只能空转扫描
  const pending = [];
  for (let i = 0; i < N_WAIT; i++) pending.push(pool.acquire({ timeoutMs: 60000 }).catch(() => null));
  const depth = pool.queueDepth();

  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 100; i++) fn(pool);
  const total = ms(t0);

  say(`${label.padEnd(8)} 队列 ${String(depth).padStart(5)} → 单次 pump ${(total / 100).toFixed(3)} ms（100 次 ${total.toFixed(0)} ms）`);
  pool.close();
  await Promise.allSettled(pending);
  return total / 100;
}

const oldPer = await benchPump('旧实现', legacyPump);
const newPer = await benchPump('新实现', (p) => p.pump());
say(`→ pump 快了 ${(oldPer / newPer).toFixed(1)} 倍`);
say('');

// ── 2) 调度吞吐：放行 → 立即归还，链条自己转起来 ───────────────
{
  const { pool, accounts } = makePool(N_ACC);
  const hold = accounts.map((a) => pool.lock(a));
  const pending = [];
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < N_WAIT; i++) {
    pending.push(
      pool.acquire({ timeoutMs: 60000 }).then((lease) => {
        lease.release({ ok: true }); // 还回去，pump 会接着派给下一个
        return true;
      }),
    );
  }
  for (const h of hold) h.release({ ok: true }); // 点燃链条
  await Promise.all(pending);
  const total = ms(t0);
  say(`调度吞吐 ${N_WAIT} 个请求 ${total.toFixed(0)} ms → 每次派发 ${((total / N_WAIT) * 1000).toFixed(1)} µs`);
  pool.close();
}

// ── 3) 200 个号里挑一个（pick） ────────────────────────────────
{
  const { pool } = makePool(N_ACC);
  const ROUNDS = 20000;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < ROUNDS; i++) if (!pool.pick()) break;
  say(`pick() 单次 ${((ms(t0) / ROUNDS) * 1000).toFixed(1)} µs`);
  pool.close();
}

// ── 4) 队列上限自动值（用默认设置算，别用上面压测放开的队列） ──
{
  const { pool } = makePool(N_ACC);
  pool.store.settings.poolMaxQueue = 0;
  say(`maxQueue 自动值 ${pool.maxQueue()}（每号 12 个位子，硬上限 1024）`);
  pool.close();
}

mkdirSync('logs', { recursive: true });
writeFileSync(join('logs', 'scale-bench.log'), `${out.join('\n')}\n`, 'utf8');
