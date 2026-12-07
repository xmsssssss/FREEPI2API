// mihomo（Clash.Meta）联动：把一个订阅展开成「每号一个出口」。
//
// 思路不是自己解析订阅，而是让 mihomo 去拉、去展开——它本来就会。
// 我们只做三件事：
//   1. 推一份最小配置，里面只有 proxy-provider（订阅地址）
//   2. 等 mihomo 把节点拉进来，用 /proxies/:name/delay 测速，取最快的 N 个
//   3. 再推一份带 listeners 的配置：每个端口固定绑一个节点（每个节点套一个
//      单成员 select 组，避免节点重名/特殊字符的引用问题）
//
// 之后每个账号走自己的本地端口，出口就分开了。
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { probeProxy, resetProxyAgents } from './netproxy.js';

// mihomo 内置的虚拟出站，不是真节点
const VIRTUAL = new Set([
  'direct',
  'reject',
  'rejectdrop',
  'pass',
  'compatible',
  'selector',
  'urltest',
  'fallback',
  'loadbalance',
  'relay',
  'dns',
  'rejectdrop',
]);

const DEFAULTS = {
  enabled: false,
  apiUrl: 'http://127.0.0.1:9090',
  secret: '',
  subscriptionUrl: '',
  basePort: 20001,
  mixedPort: 7890,
  // listeners 绑在 mihomo 那台机器上；本进程要连的地址未必是 127.0.0.1
  // ——docker 里跑 freepi2api、mihomo 在宿主机时就得填 host.docker.internal
  proxyHost: '127.0.0.1',
  delayTestUrl: 'http://www.gstatic.com/generate_204',
  delayTimeoutMs: 3000,
  topN: 0, // 0 = 跟着启用账号数走
  // 生成的配置额外落到这个文件。空 = 只走 PUT /configs（纯内存态，重启即丢）。
  // 容器里由 MIHOMO_CONFIG_PATH 打底成 /data/mihomo/config.yaml —— 跟 entrypoint
  // 给 mihomo 的 -f 是同一个文件，所以容器重启后节点分配原样回来，不用重同步。
  configPath: '',
  providerName: 'freepi-sub',
  lastSyncAt: 0,
  lastSyncSummary: null,
  lastError: null,
};

// ── 极简 YAML（flow 风格）。mihomo 吃标准 YAML，flow 写法合法且好生成 ──
function yamlStr(s) {
  const v = String(s ?? '');
  if (v === '') return '""';
  const plain =
    /^[A-Za-z0-9_.\/@+-]+$/.test(v) &&
    !/^(true|false|null|yes|no|on|off|~)$/i.test(v) &&
    !/^\d/.test(v);
  return plain ? v : JSON.stringify(v);
}

function flow(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  if (typeof v === 'string') return yamlStr(v);
  if (Array.isArray(v)) return `[${v.map(flow).join(', ')}]`;
  const body = Object.entries(v)
    .filter(([, x]) => x !== undefined)
    .map(([k, x]) => `${k}: ${flow(x)}`)
    .join(', ');
  return `{ ${body} }`;
}

export class Mihomo {
  constructor({ store, log }) {
    this.store = store;
    this.log = log;
  }

  opts() {
    return { ...DEFAULTS, ...(this.store.settings.mihomo || {}) };
  }

  controllerHostPort() {
    const o = this.opts();
    try {
      const u = new URL(o.apiUrl);
      return `${u.hostname}:${u.port || 9090}`;
    } catch {
      return '127.0.0.1:9090';
    }
  }

  // mihomo 自己监听哪儿。apiUrl 的 hostname 是「本进程怎么找到它」，
  // 不一定等于「它该绑哪儿」—— sidecar 时代是容器名（mihomo），写进它自己的
  // 配置会绑到一个它解析不了的名字上。所以只取端口，绑定地址按可达性判断：
  //   本进程从回环连 → 它也绑回环（最收敛，容器内就是这个场景）
  //   本进程从外部连 → 它得绑 0.0.0.0，否则谁也连不进去
  static isLoopback(h) {
    const s = String(h || '')
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '');
    return s === '127.0.0.1' || s === 'localhost' || s === '::1' || s === '0:0:0:0:0:0:0:1';
  }

  controllerBind() {
    const o = this.opts();
    try {
      const u = new URL(o.apiUrl);
      const host = Mihomo.isLoopback(u.hostname) ? '127.0.0.1' : '0.0.0.0';
      return `${host}:${u.port || 9090}`;
    } catch {
      return '127.0.0.1:9090';
    }
  }

  // listeners 绑哪儿：跟 proxyHost 是同一个判断 —— 本进程从回环连这些端口，
  // 那就只开回环；要连的是别的机器上（或别的容器里）的 mihomo，就得开 0.0.0.0。
  listenerBind() {
    const o = this.opts();
    return Mihomo.isLoopback(o.proxyHost) ? '127.0.0.1' : '0.0.0.0';
  }

  async api(path, init = {}) {
    const o = this.opts();
    const base = String(o.apiUrl || '').replace(/\/+$/, '');
    if (!base) throw Object.assign(new Error('没配置 mihomo API 地址'), { code: 'mihomo_not_configured' });
    const headers = { 'content-type': 'application/json', ...(init.headers || {}) };
    if (o.secret) headers.authorization = `Bearer ${o.secret}`;
    let res;
    try {
      res = await fetch(base + path, { ...init, headers, signal: AbortSignal.timeout(init.timeoutMs || 12000) });
    } catch (e) {
      throw Object.assign(new Error(`连不上 mihomo（${base}）：${e.message}`), { code: 'mihomo_unreachable' });
    }
    const text = await res.text().catch(() => '');
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* 有些端点返回空体 */
    }
    if (!res.ok) {
      const msg = json?.message || json?.error || text.slice(0, 200) || `HTTP ${res.status}`;
      throw Object.assign(new Error(`mihomo ${path} → ${res.status}：${msg}`), {
        code: res.status === 401 ? 'mihomo_unauthorized' : 'mihomo_api_error',
        status: res.status,
      });
    }
    return json ?? { ok: true };
  }

  version() {
    return this.api('/version');
  }

  /**
   * 快速探活：内置那份 mihomo 到底起没起来。失败不抛，返回 null。
   * 用短超时（默认 1.5s）—— 它是给后台状态页和排障用的，不该拖慢接口。
   */
  async ping(timeoutMs = 1500) {
    try {
      return await this.api('/version', { timeoutMs });
    } catch {
      return null;
    }
  }

  proxies() {
    return this.api('/proxies');
  }

  delay(name, { url, timeout } = {}) {
    const o = this.opts();
    const u = encodeURIComponent(url || o.delayTestUrl);
    const t = Number(timeout || o.delayTimeoutMs);
    return this.api(`/proxies/${encodeURIComponent(name)}/delay?url=${u}&timeout=${t}`, { timeoutMs: t + 5000 });
  }

  /**
   * 把配置落到磁盘。失败只告警 —— 落盘是「重启后省一次重同步」的保险，
   * 不是本次生效的前置条件（本次生效走 PUT /configs）。
   */
  persist(payload) {
    const p = String(this.opts().configPath || '').trim();
    if (!p) return false;
    const tmp = `${p}.tmp`;
    try {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(tmp, payload, 'utf8');
      // 同目录 rename 是原子的：就算 mihomo 正好在这时重启，也不会读到半截文件
      renameSync(tmp, p);
      return true;
    } catch (e) {
      this.log?.warn?.('mihomo：配置落盘失败（本次仍会生效，但重启后会回到旧配置）', {
        path: p,
        err: String(e.message || e).slice(0, 200),
      });
      return false;
    }
  }

  /**
   * 推配置给 mihomo。
   * @param {object} [opts]  `persist` 默认 true。中间态（只带 provider、还没选好端口）
   *   要传 false —— 否则一次失败的同步会把磁盘上那份好配置盖成没有 listeners 的。
   */
  reload(payload, { persist = true } = {}) {
    if (persist) this.persist(payload);
    return this.api('/configs', { method: 'PUT', body: JSON.stringify({ path: '', payload }) });
  }

  /** 生成配置文本。ports 为空时只带 provider（用来先把节点拉下来） */
  buildConfig(ports = []) {
    const o = this.opts();
    const lines = [];
    lines.push(`mixed-port: ${Number(o.mixedPort) || 7890}`);
    lines.push('allow-lan: false');
    lines.push('mode: rule');
    lines.push('log-level: warning');
    lines.push(`external-controller: ${yamlStr(this.controllerBind())}`);
    if (o.secret) lines.push(`secret: ${yamlStr(o.secret)}`);
    lines.push('proxy-providers:');
    lines.push(`  ${o.providerName}:`);
    lines.push('    type: http');
    lines.push(`    url: ${yamlStr(o.subscriptionUrl)}`);
    lines.push('    interval: 3600');
    lines.push(`    path: ./providers/${o.providerName}.yaml`);
    lines.push(
      '    health-check: ' +
        flow({ enable: true, url: o.delayTestUrl, interval: 300, lazy: true, timeout: o.delayTimeoutMs }),
    );

    if (ports.length) {
      lines.push('proxy-groups:');
      for (const p of ports) {
        // 每个节点套一个单成员 select 组：listener 引用组名，节点名再怪也不怕
        lines.push(`  - ${flow({ name: p.group, type: 'select', proxies: [p.node] })}`);
      }
      lines.push('listeners:');
      const bind = this.listenerBind();
      for (const p of ports) {
        lines.push(`  - ${flow({ name: p.listener, type: 'mixed', listen: bind, port: p.port, proxy: p.group })}`);
      }
    }
    lines.push('rules:');
    lines.push('  - MATCH,DIRECT');
    return lines.join('\n') + '\n';
  }

  /** 等 provider 把节点拉进来（mihomo 是后台异步拉的） */
  async waitNodes({ timeoutMs = 45000, pollMs = 1000 } = {}) {
    const t0 = Date.now();
    let last = [];
    while (Date.now() - t0 < timeoutMs) {
      last = await this.nodes().catch(() => []);
      if (last.length) return last;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return last;
  }

  /** 当前真实节点名列表（排除 mihomo 内置的虚拟出站和各个组） */
  async nodes() {
    const all = (await this.proxies()).proxies || {};
    return Object.values(all)
      .filter((p) => p && p.name && !VIRTUAL.has(String(p.type || '').toLowerCase()))
      .filter((p) => !p.all) // 带 all 的是组
      .map((p) => p.name);
  }

  async measure(names, { concurrency = 16 } = {}) {
    const out = new Array(names.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < names.length) {
        const i = cursor++;
        const name = names[i];
        try {
          const j = await this.delay(name);
          out[i] = { name, delay: Number(j?.delay) || 0 };
        } catch {
          out[i] = { name, delay: 0 };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, names.length || 1) }, worker));
    return out.filter(Boolean);
  }

  /**
   * 全流程：推 provider → 等节点 → 测速 → 取前 N → 推 listeners。
   * @returns {{picked:Array, ports:Array<number>, config:string, ranked:Array}}
   */
  async sync({ accountCount = 0 } = {}) {
    const o = this.opts();
    if (!o.subscriptionUrl) {
      throw Object.assign(new Error('没配置订阅地址'), { code: 'mihomo_no_subscription' });
    }
    const ver = await this.version();
    if (!ver.meta) {
      throw Object.assign(new Error('这不是 mihomo（Clash.Meta）：不支持 listeners，换 mihomo 内核'), {
        code: 'mihomo_not_meta',
      });
    }

    this.log?.info?.('mihomo：推送 provider 配置', { provider: o.providerName });
    // 中间态不落盘：这一步只有 provider、没有 listeners。万一后面测速失败，
    // 磁盘上应该留着上一次成功的那份完整配置，而不是这份半成品。
    await this.reload(this.buildConfig([]), { persist: false });

    const names = await this.waitNodes();
    if (!names.length) {
      throw Object.assign(
        new Error('订阅里没拉到任何节点（检查订阅地址是否返回 clash YAML，或者 mihomo 没有网络）'),
        { code: 'mihomo_no_nodes' },
      );
    }

    this.log?.info?.('mihomo：测速中', { nodes: names.length });
    const ranked = (await this.measure(names)).sort((a, b) => a.delay - b.delay || a.name.localeCompare(b.name));
    const alive = ranked.filter((x) => x.delay > 0);
    if (!alive.length) {
      throw Object.assign(new Error(`订阅里 ${names.length} 个节点全部测速失败`), { code: 'mihomo_all_dead' });
    }

    // 想要几个：topN 优先，否则跟账号数；订阅不够就按实际有的来
    const want = Math.max(1, Number(o.topN) || Number(accountCount) || 0);
    const picked = alive.slice(0, Math.min(want, alive.length));

    const ports = picked.map((p, i) => ({
      node: p.name,
      delay: p.delay,
      port: Number(o.basePort) + i,
      group: `fp-g-${i + 1}`,
      listener: `fp-l-${i + 1}`,
    }));

    const config = this.buildConfig(ports);
    // 先让 mihomo 接受，再落盘：它认了这份配置才说明合法，落盘之后重启才敢读。
    // 反过来（先落盘再加载）一旦被拒，容器重启就会卡在这份坏配置上起不来。
    await this.reload(config, { persist: false });
    const persisted = this.persist(config);
    resetProxyAgents(); // 旧的隧道必须扔掉，否则还走老节点

    const result = {
      at: Date.now(),
      nodes: names.length,
      alive: alive.length,
      picked: ports.map((p) => ({ node: p.node, port: p.port, delay: p.delay })),
      short: Math.max(0, Number(accountCount) - ports.length),
      persisted,
      config,
    };
    this.store.settings.mihomo = {
      ...this.store.settings.mihomo,
      lastSyncAt: result.at,
      lastSyncSummary: { nodes: result.nodes, alive: result.alive, picked: result.picked, short: result.short },
      lastError: null,
    };
    this.store.save?.();
    return result;
  }

  /** 逐个探一下分配出去的端口，确认真的能出去 */
  async probePorts(ports, { timeoutMs = 8000 } = {}) {
    const host = this.opts().proxyHost || '127.0.0.1';
    const out = [];
    for (const p of ports) {
      try {
        const r = await probeProxy({ host, port: p.port }, undefined, timeoutMs);
        out.push({ ...p, ok: r.ok, status: r.status, ms: r.ms });
      } catch (e) {
        out.push({ ...p, ok: false, error: String(e.message || e).slice(0, 160) });
      }
    }
    return out;
  }
}

export const MIHOMO_DEFAULTS = DEFAULTS;