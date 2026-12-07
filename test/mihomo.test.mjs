// mihomo 联动 + 代理隧道。全离线：假 mihomo API + 假 CONNECT 代理 + 假目标站点。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { Mihomo } from '../src/mihomo.js';
import { proxyFetch, probeProxy, resetProxyAgents } from '../src/netproxy.js';

// ── 假 mihomo（external-controller）──────────────────────
const mihomo = {
  configs: [], // 每次 PUT /configs 的 payload
  delays: new Map(), // 节点名 -> 毫秒（0 = 测速失败）
  nodes: [],
  requireSecret: '',
};

const fakeMihomo = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, obj) => {
    const b = Buffer.from(JSON.stringify(obj));
    res.writeHead(code, { 'content-type': 'application/json', 'content-length': b.length });
    res.end(b);
  };
  if (mihomo.requireSecret) {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${mihomo.requireSecret}`) return send(401, { message: 'Unauthorized' });
  }
  if (url.pathname === '/version') return send(200, { meta: true, version: 'v1.19.0' });
  if (url.pathname === '/proxies') {
    const proxies = {};
    for (const n of mihomo.nodes) proxies[n] = { name: n, type: 'Shadowsocks', udp: true };
    proxies.DIRECT = { name: 'DIRECT', type: 'Direct' };
    proxies.REJECT = { name: 'REJECT', type: 'Reject' };
    proxies['🚀 节点选择'] = { name: '🚀 节点选择', type: 'Selector', all: ['a'] };
    return send(200, { proxies });
  }
  const m = url.pathname.match(/^\/proxies\/(.+)\/delay$/);
  if (m) {
    const name = decodeURIComponent(m[1]);
    const d = mihomo.delays.get(name) ?? 0;
    if (!d) return send(504, { message: 'Timeout' });
    return send(200, { delay: d });
  }
  if (url.pathname === '/configs' && req.method === 'PUT') {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || '{}');
    mihomo.configs.push(body.payload || '');
    // 模拟 provider 异步展开：推完配置才开始有节点
    if (!mihomo.configs.some((p) => p.includes('listeners:'))) mihomo.nodes = ['香港01', '日本02', '美国03'];
    return res.writeHead(204).end();
  }
  send(404, { message: 'not found ' + url.pathname });
});

// ── 假 CONNECT 代理 + 假目标站点 ─────────────────────────
const target = http.createServer((req, res) => {
  const b = Buffer.from(JSON.stringify({ hello: 'via-proxy', path: req.url }));
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': b.length });
  res.end(b);
});

let proxyHits = 0;
const fakeProxy = http.createServer((req, res) => {
  res.writeHead(400).end('only CONNECT');
});
fakeProxy.on('connect', (req, clientSocket, head) => {
  proxyHits += 1;
  const [host, port] = String(req.url).split(':');
  const up = net.connect(Number(port), host === 'localhost' ? '127.0.0.1' : host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head?.length) up.write(head);
    up.pipe(clientSocket);
    clientSocket.pipe(up);
  });
  up.on('error', () => clientSocket.destroy());
});

let mihomoPort = 0;
let proxyPort = 0;
let targetPort = 0;

before(async () => {
  await new Promise((r) => fakeMihomo.listen(0, '127.0.0.1', r));
  await new Promise((r) => fakeProxy.listen(0, '127.0.0.1', r));
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  mihomoPort = fakeMihomo.address().port;
  proxyPort = fakeProxy.address().port;
  targetPort = target.address().port;
});

after(async () => {
  resetProxyAgents();
  await new Promise((r) => fakeMihomo.close(r));
  await new Promise((r) => fakeProxy.close(r));
  await new Promise((r) => target.close(r));
});

function makeStore(over = {}) {
  return {
    settings: {
      mihomo: {
        apiUrl: `http://127.0.0.1:${mihomoPort}`,
        subscriptionUrl: 'https://example.com/sub?flag=clash',
        basePort: 21001,
        topN: 0,
        providerName: 'freepi-sub',
        ...over,
      },
    },
    save() {},
  };
}

// ── 配置生成 ─────────────────────────────────────────────
test('buildConfig：external-controller 只取端口，绑定地址按可达性选', () => {
  // 同容器（默认部署）：本进程从 127.0.0.1 连它 → 它也绑回环，最收敛
  const mk = (apiUrl) => new Mihomo({ store: makeStore({ apiUrl }) }).buildConfig([]);
  assert.match(mk('http://127.0.0.1:9090'), /external-controller: "?127\.0\.0\.1:9090"?/);
  assert.match(mk('http://localhost:9091'), /external-controller: "?127\.0\.0\.1:9091"?/);
  assert.match(mk('http://[::1]:9092'), /external-controller: "?127\.0\.0\.1:9092"?/);

  // 要在外面连进来（另一台机器 / 另一个容器）→ 只能绑 0.0.0.0；
  // 而且 apiUrl 里的主机名不该出现在它自己的配置里（它解析不了）
  const y = mk('http://mihomo:9090');
  assert.match(y, /external-controller: "?0\.0\.0\.0:9090"?/);
  assert.doesNotMatch(y, /mihomo:9090/, 'apiUrl 里的容器名不该出现在它自己的配置里');
  assert.match(mk('http://host.docker.internal:19090'), /external-controller: "?0\.0\.0\.0:19090"?/);
});

test('buildConfig：listeners 绑回环还是 0.0.0.0 取决于 proxyHost', () => {
  const ports = [{ node: 'n', port: 21001, group: 'fp-g-1', listener: 'fp-l-1' }];
  const mk = (proxyHost) => new Mihomo({ store: makeStore({ proxyHost }) }).buildConfig(ports);

  // 本进程从回环连这些端口 → 只开回环（容器内默认就是这种）
  assert.match(mk('127.0.0.1'), /listen: "?127\.0\.0\.1"?/);
  for (const h of ['localhost', '::1', '[::1]', ' 127.0.0.1 ']) {
    assert.match(mk(h), /listen: "?127\.0\.0\.1"?/, `proxyHost=${h}`);
  }

  // 要连的是别的机器上 / 别的容器里的 mihomo → 绑回环就没人能连进来
  for (const h of ['10.0.0.5', 'mihomo', 'host.docker.internal']) {
    assert.match(mk(h), /listen: "?0\.0\.0\.0"?/, `proxyHost=${h}`);
  }
});

test('buildConfig：只有 secret 存在时才写 secret 行', () => {
  assert.doesNotMatch(new Mihomo({ store: makeStore({ secret: '' }) }).buildConfig([]), /^secret:/m);
  assert.match(new Mihomo({ store: makeStore({ secret: 's3cret' }) }).buildConfig([]), /^secret: s3cret$/m);
});

test('buildConfig：只带 provider 时不生成 listeners', () => {
  const store = makeStore();
  const m = new Mihomo({ store, log: { info() {}, warn() {} } });
  const y = m.buildConfig([]);
  assert.match(y, /proxy-providers:/);
  assert.match(y, /url: "https:\/\/example\.com\/sub\?flag=clash"/);
  assert.match(y, /path: \.\/providers\/freepi-sub\.yaml/);
  assert.doesNotMatch(y, /listeners:/);
  assert.doesNotMatch(y, /proxy-groups:/);
  assert.match(y, /MATCH,DIRECT/);
});

test('buildConfig：每个端口一个单成员 select 组，listener 引用组名', () => {
  const store = makeStore();
  const m = new Mihomo({ store });
  const y = m.buildConfig([
    { node: '香港 01', port: 21001, group: 'fp-g-1', listener: 'fp-l-1' },
    { node: 'a:b|c', port: 21002, group: 'fp-g-2', listener: 'fp-l-2' },
  ]);
  assert.match(y, /proxy-groups:/);
  assert.match(y, /name: fp-g-1/);
  assert.match(y, /proxies: \["香港 01"\]/);
  // 带特殊字符的节点名必须被引号包住，否则 YAML 会把它当映射
  assert.match(y, /proxies: \["a:b\|c"\]/);
  assert.match(y, /port: 21001/);
  assert.match(y, /proxy: fp-g-1/);
  assert.match(y, /port: 21002/);
  // 两个 listener 各指各的组，不能共用
  assert.equal((y.match(/proxy: fp-g-/g) || []).length, 2);
});

test('buildConfig：secret 带特殊字符也能生成合法 YAML', () => {
  const store = makeStore({ secret: 'a"b#c: d' });
  const y = new Mihomo({ store }).buildConfig([]);
  assert.match(y, /secret: "a\\"b#c: d"/);
});

// ── API ──────────────────────────────────────────────────
test('version / proxies / delay 走通，内置出站被排除', async () => {
  const m = new Mihomo({ store: makeStore() });
  const v = await m.version();
  assert.equal(v.meta, true);

  mihomo.nodes = ['香港01', '日本02'];
  mihomo.delays.set('香港01', 80);
  mihomo.delays.set('日本02', 120);
  const nodes = await m.nodes();
  assert.deepEqual(nodes.sort(), ['日本02', '香港01'].sort());
  assert.equal(nodes.includes('DIRECT'), false, '内置出站不算节点');
  assert.equal(nodes.includes('🚀 节点选择'), false, '组不算节点');
});

test('api：连不上时给的是 mihomo_unreachable，不是裸的 fetch 错误', async () => {
  const m = new Mihomo({ store: makeStore({ apiUrl: 'http://127.0.0.1:1' }) });
  await assert.rejects(() => m.version(), (e) => {
    assert.equal(e.code, 'mihomo_unreachable');
    return true;
  });
});

test('api：secret 不对时报 mihomo_unauthorized', async () => {
  mihomo.requireSecret = 'right-secret';
  try {
    const m = new Mihomo({ store: makeStore({ secret: 'wrong' }) });
    await assert.rejects(() => m.version(), (e) => e.code === 'mihomo_unauthorized');
  } finally {
    mihomo.requireSecret = '';
  }
});

// ── sync 全流程 ───────────────────────────────────────────
test('sync：拉节点 → 测速 → 取最快的 N 个 → 推 listeners', async () => {
  mihomo.configs.length = 0;
  mihomo.nodes = [];
  mihomo.delays = new Map([
    ['香港01', 200],
    ['日本02', 60],
    ['美国03', 140],
  ]);
  const store = makeStore({ topN: 0 });
  const m = new Mihomo({ store, log: { info() {}, warn() {} } });

  const r = await m.sync({ accountCount: 2 });
  assert.equal(r.nodes, 3);
  assert.equal(r.alive, 3);
  // 按延迟升序取前 2：日本02(60) → 美国03(140)
  assert.deepEqual(r.picked.map((p) => p.node), ['日本02', '美国03']);
  assert.deepEqual(r.picked.map((p) => p.port), [21001, 21002]);
  assert.equal(r.short, 0);

  // 两次 reload：先 provider，再 listeners
  assert.equal(mihomo.configs.length, 2);
  assert.doesNotMatch(mihomo.configs[0], /listeners:/);
  assert.match(mihomo.configs[1], /listeners:/);
  assert.match(mihomo.configs[1], /proxy: fp-g-1/);
  assert.equal(store.settings.mihomo.lastSyncSummary.picked.length, 2);
});

// ── 配置落盘：容器重启后节点分配不该丢 ────────────────────
test('persist：把配置原子写到 configPath（目录自动建，临时文件不残留）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp2a-persist-'));
  const file = path.join(dir, 'nested', 'config.yaml');
  try {
    const m = new Mihomo({ store: makeStore({ configPath: file }), log: { warn() {} } });
    const cfg = m.buildConfig([]);
    assert.equal(m.persist(cfg), true);
    assert.equal(fs.readFileSync(file, 'utf8'), cfg);
    assert.equal(fs.existsSync(`${file}.tmp`), false, '原子写之后不该留下临时文件');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persist：没配 configPath 就不写盘（本地开发不该凭空产生文件）', () => {
  const m = new Mihomo({ store: makeStore({ configPath: '' }), log: { warn() {} } });
  assert.equal(m.persist('any'), false);
});

test('persist：写不进去只告警，不抛 —— 落盘不该挡住本次生效', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp2a-bad-'));
  const warned = [];
  try {
    // 把一个目录当文件写：写临时文件可能成功，但 rename 过去必然失败（跨平台一致）
    const m = new Mihomo({ store: makeStore({ configPath: dir }), log: { warn: (s) => warned.push(s) } });
    assert.equal(m.persist('x'), false);
    assert.equal(warned.length, 1, '应该有一条告警');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(`${dir}.tmp`, { force: true });
  }
});

test('sync：成功后把最终配置落盘（重启后不用重同步）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp2a-sync-'));
  const file = path.join(dir, 'config.yaml');
  try {
    mihomo.configs.length = 0;
    mihomo.nodes = [];
    mihomo.delays = new Map([
      ['香港01', 80],
      ['日本02', 120],
    ]);
    const store = makeStore({ configPath: file });
    const r = await new Mihomo({ store, log: { info() {}, warn() {} } }).sync({ accountCount: 2 });
    assert.equal(r.persisted, true);
    const disk = fs.readFileSync(file, 'utf8');
    assert.match(disk, /listeners:/, '磁盘上必须留下带 listeners 的完整配置');
    assert.equal(disk, mihomo.configs.at(-1), '落盘内容 == 最后一次推给 mihomo 的内容');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync：失败时中间态不落盘，磁盘上那份好配置必须原样留着', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp2a-mid-'));
  const file = path.join(dir, 'config.yaml');
  const good = '# 上一次成功的完整配置（含 listeners）\n';
  fs.writeFileSync(file, good);
  try {
    mihomo.configs.length = 0;
    mihomo.nodes = [];
    mihomo.delays = new Map(); // 全挂
    const store = makeStore({ configPath: file });
    const m = new Mihomo({ store, log: { info() {}, warn() {} } });
    await assert.rejects(() => m.sync({ accountCount: 1 }), (e) => e.code === 'mihomo_all_dead');
    assert.equal(mihomo.configs.length, 1, '只推过中间态那一份');
    assert.equal(fs.readFileSync(file, 'utf8'), good, '旧配置不能被半成品盖掉');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync：节点不够时 short 报出来，而不是硬塞重复节点', async () => {
  mihomo.configs.length = 0;
  mihomo.nodes = [];
  mihomo.delays = new Map([
    ['香港01', 90],
    ['日本02', 100],
  ]);
  const store = makeStore();
  const r = await new Mihomo({ store }).sync({ accountCount: 5 });
  assert.equal(r.picked.length, 2, '只有两个节点就只给两个');
  assert.equal(r.short, 3, '剩下 3 个号要被告知没有端口');
});

test('sync：测速全挂时明确报 mihomo_all_dead', async () => {
  mihomo.configs.length = 0;
  mihomo.nodes = [];
  mihomo.delays = new Map();
  const store = makeStore();
  await assert.rejects(() => new Mihomo({ store }).sync({ accountCount: 1 }), (e) => e.code === 'mihomo_all_dead');
});

test('sync：没配订阅直接拒绝', async () => {
  const m = new Mihomo({ store: makeStore({ subscriptionUrl: '' }) });
  await assert.rejects(() => m.sync({ accountCount: 1 }), (e) => e.code === 'mihomo_no_subscription');
});

test('sync：不是 mihomo 内核（没有 meta）就拒绝，别推坏配置', async () => {
  const m = new Mihomo({ store: makeStore() });
  // 用一个只回 {meta:false} 的假服务
  const srv = http.createServer((req, res) => {
    const b = Buffer.from(JSON.stringify({ version: '1.0', meta: false }));
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': b.length });
    res.end(b);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    m.store = makeStore({ apiUrl: `http://127.0.0.1:${srv.address().port}` });
    await assert.rejects(() => m.sync({ accountCount: 1 }), (e) => e.code === 'mihomo_not_meta');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

// ── 代理隧道 ─────────────────────────────────────────────
test('proxyFetch：经 CONNECT 隧道取到目标响应，形状跟 fetch 一致', async () => {
  proxyHits = 0;
  const res = await proxyFetch(
    `http://127.0.0.1:${targetPort}/ping`,
    { method: 'GET' },
    { host: '127.0.0.1', port: proxyPort },
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  const j = await res.json();
  assert.equal(j.hello, 'via-proxy');
  assert.equal(j.path, '/ping');
  assert.equal(proxyHits, 1, '应该真的走了代理');
});

test('proxyFetch：POST body 能透过隧道，headers.get 大小写不敏感', async () => {
  const res = await proxyFetch(
    `http://127.0.0.1:${targetPort}/echo`,
    { method: 'POST', body: JSON.stringify({ a: 1 }), headers: { 'content-type': 'application/json' } },
    { host: '127.0.0.1', port: proxyPort },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'application/json');
  await res.text();
});

test('proxyFetch：代理端口打不通时报错，而不是静默直连', async () => {
  await assert.rejects(() =>
    proxyFetch(`http://127.0.0.1:${targetPort}/x`, {}, { host: '127.0.0.1', port: 1 }),
  );
});

test('proxyFetch：没有 proxy 时退回原生 fetch', async () => {
  const res = await proxyFetch(`http://127.0.0.1:${targetPort}/direct`, {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.hello, 'via-proxy'); // 同一个假站点
});

test('probeProxy：能给出 ok/status/ms', async () => {
  const r = await probeProxy({ host: '127.0.0.1', port: proxyPort }, `http://127.0.0.1:${targetPort}/probe`);
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.ok(Number.isFinite(r.ms));
});