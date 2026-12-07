// 入口：静态后台 + 管理 API + OpenAI API + 后台巡检
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.js';
import { Logger, serveStatic, sendJson, sendError, clientIp, hashPassword, now, sleep, dayKey, randomToken, createFileSink } from './util.js';
import { Freepi } from './freepi.js';
import { Pool } from './pool.js';
import { Metrics } from './metrics.js';
import { buildAdminApi } from './api.js';
import { buildAiApi } from './ai.js';
import { buildOpenAI } from './openai.js';
import { Mihomo } from './mihomo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// ── 极简 .env 解析（不引依赖） ─────────────────────────────
function loadEnv() {
  const file = path.join(rootDir, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 0) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[k] === undefined) process.env[k] = v;
  }
}
loadEnv();

const PORT = Number(process.env.PORT || 8899);
const HOST = process.env.HOST || '0.0.0.0';
const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(rootDir, 'data');
const storeFile = path.join(dataDir, 'store.json');

const logFile = process.env.LOG_FILE ? path.resolve(process.env.LOG_FILE) : null;
const sink = createFileSink(logFile);
const log = new Logger(Number(process.env.LOG_LINES || 600), sink);
const say = (line) => {
  console.log(line);
  sink?.(line);
};
const store = new Store(storeFile).load();

if (store.data._loadError) log.error('store.json 解析失败，已备份并重置', { err: store.data._loadError });

if (process.env.FREEPI_BASE_URL) store.settings.freepiBaseUrl = process.env.FREEPI_BASE_URL.replace(/\/+$/, '');
if (process.env.DEFAULT_MODEL) store.settings.defaultModel = process.env.DEFAULT_MODEL;

// 容器内 mihomo 的坐标。只在「还没被显式配过」时用环境变量打底，
// 否则用户后台改过的地址每次重启都被冲掉。
//
// 默认就是 127.0.0.1：mihomo 跟 node 在同一个容器里（deploy/docker-entrypoint.sh
// 拉起来的），不需要容器名，也不需要跨容器网络。
store.settings.mihomo = store.settings.mihomo || {};
if (process.env.MIHOMO_API_URL && !store.settings.mihomo.apiUrlTouched) {
  store.settings.mihomo.apiUrl = process.env.MIHOMO_API_URL.replace(/\/+$/, '');
}
if (process.env.MIHOMO_PROXY_HOST && !store.settings.mihomo.proxyHostTouched) {
  store.settings.mihomo.proxyHost = process.env.MIHOMO_PROXY_HOST;
}
if (process.env.MIHOMO_SECRET && !store.settings.mihomo.secret) {
  store.settings.mihomo.secret = process.env.MIHOMO_SECRET;
}
// 配置落盘路径：跟 entrypoint 传给 mihomo 的 -f 是同一个文件，
// 所以容器重启后节点分配自动回来，不用回后台重同步。
if (process.env.MIHOMO_CONFIG_PATH && !store.settings.mihomo.configPathTouched) {
  store.settings.mihomo.configPath = process.env.MIHOMO_CONFIG_PATH;
}

const freepi = new Freepi({ store, log });
const metrics = new Metrics({ windowMs: 6 * 3600_000 });
const pool = new Pool({ store, freepi, log, metrics });
// 运行时指标（延迟分位 / 错误码分布 / 分钟线），只存内存，重启归零
log.subscribe((entry) => metrics.fromLog(entry));

// 首次启动：没有管理员密码就用 env 或随机生成
if (!store.data.admin.password) {
  const initial = process.env.ADMIN_PASSWORD || randomToken(9);
  store.data.admin.password = hashPassword(initial);
  store.data.admin.mustSetPassword = !process.env.ADMIN_PASSWORD;
  store.data.admin.createdAt = now();
  store.save();
  if (!process.env.ADMIN_PASSWORD) {
    log.warn('已生成管理员初始密码（请登录后立刻修改）', { password: initial });
    console.log(`\n  ┌────────────────────────────────────────────────┐`);
    console.log(`  │  管理后台初始密码: ${initial.padEnd(28)}│`);
    console.log(`  └────────────────────────────────────────────────┘\n`);
  }
}

// AI / 运维诊断 Token（/api/ai/*），首次启动生成一次
if (!store.settings.aiToken) {
  store.settings.aiToken = `fpops-${randomToken(24)}`;
  store.save();
  log.info('已生成 AI 诊断 Token（后台「AI 接口」页可查看 / 重置，或用 OPS_TOKEN 覆盖）');
}

const sessions = new Map();
const loginGuard = new Map();
// keyId -> 在飞请求数（单 key 并发上限用，同时给后台展示）
const keyInflight = new Map();
const ctx = { store, freepi, pool, log, sessions, loginGuard, rootDir, metrics, keyInflight };
// mihomo 联动：把订阅展开成「每号一个出口」，见 src/mihomo.js
ctx.mihomo = new Mihomo({ store, log });

const adminApi = buildAdminApi(ctx);
const aiApi = buildAiApi(ctx);
const openaiApi = buildOpenAI(ctx);

// 会话亲和落盘：不持久化的话，一重启所有正在进行的对话都会撞
// 「这条对话属于另一个账号」——200 个号时按尝试次数根本找不回原来的主人。
const affinityFile = path.join(dataDir, 'affinity.json');
const affinityRestored = ctx.affinity.attach(affinityFile, {
  log,
  validIds: new Set(store.accounts.map((a) => a.id)),
});
if (affinityRestored) log.info('会话亲和已恢复', { entries: affinityRestored, file: affinityFile });

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, x-requested-with',
  'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'access-control-max-age': '86400',
};

const server = http.createServer(async (req, res) => {
  const started = now();
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'OPTIONS' && (urlPath.startsWith('/v1/') || urlPath === '/healthz')) {
    res.writeHead(204, CORS);
    res.end();
    return;
  }
  if (urlPath.startsWith('/v1/') || urlPath === '/healthz') {
    for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
  }

  const onDone = () => {
    const ms = now() - started;
    if (ms > 1500 && urlPath.startsWith('/api/')) log.warn('慢请求', { path: urlPath, ms });
  };
  res.on('finish', onDone);

  try {
    if (await openaiApi.handle(req, res, ctx)) return;
    if (await aiApi.handle(req, res, ctx)) return;
    if (await adminApi.handle(req, res, ctx)) return;
    if (urlPath.startsWith('/api/')) {
      sendError(res, 404, '接口不存在', 'not_found');
      return;
    }
    if (serveStatic(res, path.join(rootDir, 'public'), urlPath)) return;
    if (serveStatic(res, path.join(rootDir, 'public'), '/index.html')) return;
    sendError(res, 404, 'Not Found', 'not_found');
  } catch (e) {
    log.error('未捕获异常', { path: urlPath, err: e.stack?.split('\n').slice(0, 3).join(' | ') || e.message });
    if (!res.headersSent) sendError(res, 500, 'Internal Server Error', 'internal_error');
    else res.end();
  }
});

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

// 并发相关。Node 默认 keepAliveTimeout 只有 5s，带连接池的客户端会不断重连，
// 高并发下表现为偶发 ECONNRESET / 空回复；上游超时由 requestTimeoutMs 自己控，
// 这里的 requestTimeout 只是兜底，别把它设成 Node 默认的 300s 去砍长流。
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 600_000;
// ── 后台巡检 ─────────────────────────────────────────────
async function refreshCatalog() {
  try {
    const cat = await freepi.catalog({ force: true });
    log.info('模型目录已刷新', { models: cat.models?.length || 0, latest: cat.latest, min: cat.min });
  } catch (e) {
    log.warn('模型目录刷新失败', { err: e.message });
  }
}

// 账号巡检。以前是「每轮全查 + 每个号 sleep(400)」——5 个号时 2 秒，
// 200 个号时一轮要 2 分半，等于巡检常驻在跑，还每轮打 200 次上游 /me。
// 改成：本地先扫过期（不联网），再每 60s 挑一批「最久没查过、且超过 30 分钟」的号，
// 并发 3 查 /me。号越多每批越大，覆盖一个号的时间基本恒定在 ~30 分钟。
const ME_TTL_MS = 30 * 60_000;

async function refreshAccounts() {
  const t = now();
  // 1) 本地判断：JWT 快过期/已过期的直接标记，不浪费一次上游请求
  for (const a of store.accounts) {
    if (!a.enabled) continue;
    if (a.expiresAt && a.expiresAt - 60_000 < t) {
      a.lastLimit = 'token_expired';
      a.lastError = { code: 'unauthorized', message: 'JWT 已过期，请重新登录', at: t };
    }
  }

  // 2) 挑一批最久没查的号
  const due = store.accounts
    .filter((a) => a.enabled && !(a.expiresAt && a.expiresAt - 60_000 < t))
    .filter((a) => !a.lastMeAt || t - a.lastMeAt > ME_TTL_MS)
    .sort((a, b) => (a.lastMeAt || 0) - (b.lastMeAt || 0));
  if (!due.length) {
    store.save();
    return;
  }
  const batchSize = Math.min(24, Math.max(4, Math.ceil(store.accounts.length / 30)));
  const batch = due.slice(0, batchSize);

  // 3) 并发 3 查，不再固定 sleep
  let next = 0;
  const worker = async () => {
    while (next < batch.length) {
      const a = batch[next++];
      try {
        const me = await freepi.me(a);
        a.me = me;
        a.lastMeAt = now();
        a.guest = Boolean(me?.guest);
        a.tier = me?.tier || a.tier || null;
        a.failCount = 0;
        if (a.lastLimit === 'token_expired') a.lastLimit = null;
      } catch (e) {
        a.lastMeAt = now(); // 查过了就别每分钟重试同一个坏号
        a.failCount = (a.failCount || 0) + 1;
        if (e.status === 401) {
          // token 已经死了：不自动停用的话，每次请求都会先白试这个号一次
          a.lastLimit = 'token_expired';
          a.lastError = { code: 'unauthorized', message: 'JWT 失效，请重新登录', at: now() };
          a.enabled = false;
          a.disabledReason = 'JWT 失效（自动停用，重新登录后启用）';
          log.warn('账号 JWT 失效，已自动停用', { account: a.label });
        } else {
          a.lastError = { code: e.code || 'me_failed', message: String(e.message).slice(0, 200), at: now() };
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, batch.length) }, worker));
  store.save();
}

server.listen(PORT, HOST, async () => {
  const actualPort = server.address()?.port ?? PORT;
  const shown = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  say('');
  say('  freepi2api 已启动');
  say(`  管理后台   http://${shown}:${actualPort}/`);
  say(`  OpenAI 端点 http://${shown}:${actualPort}/v1  (Authorization: Bearer <你在后台创建的 key>)`);
  say(`  健康检查   http://${shown}:${actualPort}/healthz`);
  say(`  AI 诊断    http://${shown}:${actualPort}/api/ai   (Authorization: Bearer <诊断 Token>)`);
  say(`  数据文件   ${storeFile}`);
  if (logFile) say(`  日志文件   ${logFile}`);
  say(`  账号 ${store.accounts.length} 个 · Key ${store.keys.length} 个 · 策略 ${store.settings.poolStrategy}`);
  say('');

  await refreshCatalog();
  refreshAccounts().catch(() => {});
  setInterval(() => refreshCatalog().catch(() => {}), 10 * 60 * 1000).unref?.();
  // 60s 一跳，每次只查一小批最久没查过的号（见 refreshAccounts 注释）
  setInterval(() => refreshAccounts().catch(() => {}), 60 * 1000).unref?.();
});

let closing = false;
function shutdown(sig) {
  if (closing) return;
  closing = true;
  console.log(`\n收到 ${sig}，停止接收新请求，等在飞的跑完再刷盘退出…`);
  pool.close(); // 先把排队中的 waiter 全部拒掉，它们不会再等到号
  server.close(() => {
    finalize();
  });
  // 上游单次请求最多 requestTimeoutMs（默认 240s），不能真等那么久；
  // 15s 是 docker stop_grace_period 留出的量，超时就强退，反正 store 每 400ms 落盘。
  setTimeout(finalize, 15000).unref();
}

function finalize() {
  try {
    ctx.affinity?.close?.();
  } catch (e) {
    console.error('会话亲和刷盘失败', e.message);
  }
  try {
    store.close();
  } catch (e) {
    console.error('刷盘失败', e.message);
  }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => log.error('unhandledRejection', { err: String(e?.message || e) }));