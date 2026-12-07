// 最小 HTTP 代理客户端：CONNECT 隧道 + TLS，把 fetch 的响应形状复刻出来。
//
// 为什么不用 undici 的 ProxyAgent：这个项目的卖点是零运行时依赖，
// 而 Node 自带的 global fetch 拿不到 ProxyAgent（undici 不对外暴露模块）。
// 只有 https 目标才需要隧道——mihomo 的 mixed listener 支持 CONNECT，
// api.freepi.ai 是 https，够用。http 目标直接回退到原生 fetch。
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

const agents = new Map();

// 建 CONNECT 隧道，回调里给的是裸 socket（https 目标再套一层 TLS）
function tunnel(proxyHost, proxyPort, target, timeoutMs, cb) {
  let settled = false;
  const done = (err, sock) => {
    if (settled) return;
    settled = true;
    cb(err, sock);
  };
  const req = http.request({
    host: proxyHost,
    port: proxyPort,
    method: 'CONNECT',
    path: target,
    headers: { host: target },
    timeout: timeoutMs || 20000,
  });
  req.once('connect', (res, socket, head) => {
    if (res.statusCode !== 200) {
      socket.destroy();
      done(Object.assign(new Error(`代理拒绝 CONNECT（${res.statusCode}）`), { code: 'proxy_connect_failed' }));
      return;
    }
    if (head && head.length) socket.unshift(head);
    done(null, socket);
  });
  req.once('timeout', () => {
    req.destroy(Object.assign(new Error('代理握手超时'), { code: 'proxy_timeout' }));
  });
  req.once('error', (e) => done(e));
  req.end();
}

function agentFor(proto, proxyHost, proxyPort) {
  const key = `${proto}:${proxyHost}:${proxyPort}`;
  const hit = agents.get(key);
  if (hit) return hit;

  const Agent = proto === 'https' ? https.Agent : http.Agent;
  const agent = new Agent({ keepAlive: true, maxSockets: 8 });
  agent.createConnection = (opts, cb) => {
    const target = `${opts.host}:${opts.port || (proto === 'https' ? 443 : 80)}`;
    tunnel(proxyHost, proxyPort, target, opts.timeout, (err, socket) => {
      if (err) return cb(err);
      if (proto !== 'https') return cb(null, socket);
      const t = tls.connect({ socket, servername: opts.servername || opts.host });
      t.once('secureConnect', () => cb(null, t));
      t.once('error', (e) => cb(e));
    });
  };
  agents.set(key, agent);
  return agent;
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

function wrap(res, mod) {
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    statusText: res.statusMessage || '',
    url: '',
    headers: {
      get(name) {
        const v = res.headers[String(name).toLowerCase()];
        if (v === undefined) return null;
        return Array.isArray(v) ? v.join(', ') : String(v);
      },
    },
    // 和 fetch 的 ReadableStream 一样可以被 for await 消费
    body: res,
    text: () => readAll(res),
    async json() {
      return JSON.parse(await readAll(res));
    },
    _mod: mod,
  };
}

/**
 * 形状兼容 fetch 的最小实现；带 proxy 时走 CONNECT 隧道。
 * @param {string} url
 * @param {object} init  fetch 的 init（method/headers/body/signal）
 * @param {{host?:string, port:number}} proxy
 */
export function proxyFetch(url, init = {}, proxy) {
  const u = new URL(url);
  if (!proxy) return fetch(url, init);

  const proto = u.protocol === 'https:' ? 'https' : 'http:';
  const agent = agentFor(proto === 'https' ? 'https' : 'http', proxy.host || '127.0.0.1', proxy.port);
  const mod = proto === 'https' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (proto === 'https' ? 443 : 80),
        path: u.pathname + u.search,
        method: init.method || 'GET',
        headers: init.headers || {},
        agent,
      },
      (res) => resolve(wrap(res, proto === 'https' ? 'https' : 'http')),
    );
    req.once('error', reject);
    if (init.signal) {
      if (init.signal.aborted) {
        req.destroy(Object.assign(new Error('已取消'), { name: 'AbortError' }));
        return;
      }
      init.signal.addEventListener(
        'abort',
        () => {
          req.destroy(Object.assign(new Error('已取消'), { name: 'AbortError' }));
        },
        { once: true },
      );
    }
    if (init.body != null) req.write(init.body);
    req.end();
  });
}

/** 探一下这个本地端口是不是真的能用（给 UI「测节点」用） */
export async function probeProxy(proxy, url = 'https://api.freepi.ai/client-version', timeoutMs = 8000) {
  const t0 = Date.now();
  const res = await proxyFetch(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) }, proxy);
  await res.text().catch(() => '');
  return { ok: res.ok, status: res.status, ms: Date.now() - t0 };
}

/** 关掉所有缓存的连接池（改配置后调一次，避免旧隧道一直挂着） */
export function resetProxyAgents() {
  for (const a of agents.values()) a.destroy();
  agents.clear();
}