// 小工具集合：HTTP 辅助、路由、哈希、日志。零依赖。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const now = () => Date.now();
export const uuid = () => crypto.randomUUID();
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

export function maskToken(t) {
  if (!t || typeof t !== 'string') return '';
  if (t.length <= 16) return t.slice(0, 4) + '…';
  return t.slice(0, 10) + '…' + t.slice(-6);
}

export function jwtExp(token) {
  try {
    const p = token.split('.')[1];
    const json = JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return typeof json.exp === 'number' ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

// 每日桶统一用 UTC，展示时前端按本地时区格式化
export const dayKey = (ts = Date.now()) => new Date(ts).toISOString().slice(0, 10);

export function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function readJson(req, limit) {
  const raw = await readBody(req, limit);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('body 不是合法 JSON'), { statusCode: 400 });
  }
}

export function sendJson(res, status, obj, headers = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(body);
}

export function sendText(res, status, text, headers = {}) {
  const body = Buffer.from(String(text));
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': body.length, ...headers });
  res.end(body);
}

export function sendError(res, status, message, code = null, extra = {}) {
  // OpenAI 风格错误体，管理端也复用
  sendJson(res, status, { error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error', code, ...extra } });
}

export function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function setCookie(res, name, value, opts = {}) {
  const bits = [`${name}=${encodeURIComponent(value)}`, `Path=${opts.path || '/'}`];
  if (opts.maxAge != null) bits.push(`Max-Age=${Math.floor(opts.maxAge)}`);
  bits.push(`SameSite=${opts.sameSite || 'Strict'}`);
  if (opts.httpOnly !== false) bits.push('HttpOnly');
  const prev = res.getHeader('set-cookie');
  const list = prev ? (Array.isArray(prev) ? prev : [prev]) : [];
  list.push(bits.join('; '));
  res.setHeader('set-cookie', list);
}

export function clearCookie(res, name) {
  setCookie(res, name, '', { maxAge: 0 });
}

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw), salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(pw, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, saltHex, hashHex] = stored.split('$');
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  const got = crypto.scryptSync(String(pw), salt, expected.length);
  return expected.length === got.length && crypto.timingSafeEqual(expected, got);
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

export function serveStatic(res, rootDir, urlPath) {
  const clean = decodeURIComponent(urlPath.split('?')[0]);
  const rel = clean === '/' ? '/index.html' : clean;
  const abs = path.join(rootDir, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!abs.startsWith(path.resolve(rootDir))) {
    sendText(res, 403, 'forbidden');
    return true;
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const body = fs.readFileSync(abs);
  res.writeHead(200, {
    'content-type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
    'content-length': body.length,
    'cache-control': 'no-cache',
  });
  res.end(body);
  return true;
}

// ── 迷你路由 ────────────────────────────────────────────────
export function createRouter() {
  const routes = [];
  const add = (method, pattern, handler) => {
    routes.push({ method, parts: pattern.split('/').filter(Boolean), handler });
  };

  const router = {
    get: (p, h) => add('GET', p, h),
    post: (p, h) => add('POST', p, h),
    patch: (p, h) => add('PATCH', p, h),
    put: (p, h) => add('PUT', p, h),
    delete: (p, h) => add('DELETE', p, h),
    async handle(req, res, ctx) {
      const urlPath = (req.url || '/').split('?')[0];
      const parts = urlPath.split('/').filter(Boolean);
      const method = (req.method || 'GET').toUpperCase();
      let pathMatched = false;
      for (const r of routes) {
        if (r.parts.length !== parts.length) continue;
        const params = {};
        let ok = true;
        for (let i = 0; i < r.parts.length; i++) {
          const p = r.parts[i];
          if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(parts[i]);
          else if (p !== parts[i]) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        pathMatched = true;
        if (r.method !== method) continue;
        await r.handler(req, res, params, ctx);
        return true;
      }
      if (pathMatched) {
        sendError(res, 405, '方法不允许', 'method_not_allowed');
        return true;
      }
      return false;
    },
  };
  return router;
}

// ── 日志：内存环形缓冲 + SSE 订阅 + 可选落盘 ───────────────
/**
 * 把日志追加写到文件。返回 (line) => void，失败静默（日志不该拖垮服务）。
 * 用追加流而不是同步写，避免每条日志都阻塞事件循环。
 */
export function createFileSink(file) {
  if (!file) return null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const stream = fs.createWriteStream(file, { flags: 'a' });
    stream.on('error', () => {});
    return (line) => {
      try {
        stream.write(`${line}\n`);
      } catch {
        /* ignore */
      }
    };
  } catch {
    return null;
  }
}

export class Logger {
  constructor(limit = 600, sink = null) {
    this.limit = limit;
    this.lines = [];
    this.subs = new Set();
    this.seq = 0;
    this.sink = sink;
  }
  push(level, msg, meta) {
    const entry = { seq: ++this.seq, ts: Date.now(), level, msg, ...(meta ? { meta } : {}) };
    this.lines.push(entry);
    if (this.lines.length > this.limit) this.lines.shift();
    const line = `[${new Date(entry.ts).toISOString()}] ${level.toUpperCase()} ${msg}${meta ? ' ' + JSON.stringify(meta) : ''}`;
    if (process.env.FREEPI2API_QUIET !== '1') {
      const stream = level === 'error' ? process.stderr : process.stdout;
      stream.write(line + '\n');
    }
    this.sink?.(line);
    for (const fn of this.subs) {
      try {
        fn(entry);
      } catch {
        /* ignore */
      }
    }
    return entry;
  }
  info(m, meta) {
    return this.push('info', m, meta);
  }
  warn(m, meta) {
    return this.push('warn', m, meta);
  }
  error(m, meta) {
    return this.push('error', m, meta);
  }
  subscribe(fn) {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }
  tail(n = 200) {
    return this.lines.slice(-n);
  }
}

export function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || '';
}