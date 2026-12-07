// 没有 docker 也能验镜像：按 Dockerfile 的 COPY + .dockerignore 复刻出「容器里到底有什么」，
// 在复刻出来的目录里真跑一遍 node src/server.js，再把 Dockerfile 里那条 HEALTHCHECK 原样执行。
// 它抓的是这类镜像最常见的两个翻车点：COPY 少文件、DATA_DIR 没权限。
//
//   node scripts/check-image.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = [];
const say = (s = '') => {
  console.log(s);
  out.push(s);
};

// ── 解析 Dockerfile ───────────────────────────────────────
const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
const copyLines = dockerfile
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter((l) => /^COPY\s/i.test(l) && !/^COPY\s+--from/i.test(l))
  .map((l) => l.replace(/^COPY\s+/i, '').split(/\s+/));

const healthLine = dockerfile
  .split(/\r?\n/)
  .map((l) => l.trim())
  .find((l) => /^HEALTHCHECK[\s\S]*CMD\s+node\s+-e\s+/i.test(l) || /^\s*CMD\s+node\s+-e\s+/i.test(l));
const healthScript = healthLine ? /node\s+-e\s+"([\s\S]+)"\s*$/i.exec(healthLine)?.[1] : null;

if (!copyLines.length) {
  console.error('Dockerfile 里没解析到 COPY 行');
  process.exit(1);
}

// ── .dockerignore ────────────────────────────────────────
const ignore = fs
  .readFileSync(path.join(root, '.dockerignore'), 'utf8')
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith('#'))
  .map((l) => l.replace(/^\.\//, '').replace(/\/+$/, ''));

const ignored = (rel) => {
  const parts = rel.split('/');
  return ignore.some((pat) => {
    if (pat.includes('/')) return rel === pat || rel.startsWith(`${pat}/`);
    return parts.includes(pat);
  });
};

// ── 复刻镜像文件系统 ─────────────────────────────────────
const image = fs.mkdtempSync(path.join(os.tmpdir(), 'fp2a-image-'));
const dataDir = path.join(image, 'data');
fs.mkdirSync(dataDir, { recursive: true });

let copied = 0;
let skipped = 0;
function copyInto(srcRel, destRel) {
  const abs = path.join(root, srcRel);
  if (!fs.existsSync(abs)) {
    console.error(`Dockerfile COPY 了不存在的源：${srcRel}`);
    process.exit(1);
  }
  const st = fs.statSync(abs);
  if (st.isDirectory()) {
    fs.mkdirSync(path.join(image, destRel), { recursive: true });
    for (const name of fs.readdirSync(abs)) {
      const rel = srcRel ? `${srcRel}/${name}` : name;
      copyInto(rel, path.join(destRel, name));
    }
    return;
  }
  if (ignored(srcRel)) {
    skipped += 1;
    return;
  }
  fs.mkdirSync(path.dirname(path.join(image, destRel)), { recursive: true });
  fs.copyFileSync(abs, path.join(image, destRel));
  copied += 1;
}

for (const tokens of copyLines) {
  const dest = tokens.at(-1).replace(/^\.\/?$/, '.');
  for (const src of tokens.slice(0, -1)) {
    const destRel = dest === '.' || dest === './' ? path.basename(src) : path.join(dest.replace(/^\.\//, ''), '');
    copyInto(src.replace(/^\.\//, '').replace(/\/+$/, ''), destRel || path.basename(src));
  }
}
say(`镜像文件：${copied} 个文件（.dockerignore 跳过 ${skipped} 个）→ ${image}`);

// ── 镜像结构断言：单容器双进程（node + mihomo）────────────────
// 本地没有 docker，所以这一节把「只有 build 或运行时才会炸」的坑用文本断言提前抓出来。
// 这里最容易翻车的是 docker-entrypoint.sh 存成了 CRLF —— 容器里会报
// /bin/sh^M: not found，日志里完全看不出是换行符的问题。
let failed = 0;
const problems = [];
const bad = (msg) => problems.push(msg);

const shRel = 'usr/local/bin/docker-entrypoint.sh';
const shAbs = path.join(image, shRel);
if (!fs.existsSync(shAbs)) {
  bad('deploy/docker-entrypoint.sh 没被 COPY 进镜像（容器会起不来）');
} else {
  const buf = fs.readFileSync(shAbs);
  if (buf.includes(0x0d)) bad(`${shRel} 含 CRLF —— 容器里会变成 /bin/sh^M: not found，必须存成 LF`);
  const txt = buf.toString('utf8');
  if (!/^#!\/bin\/sh/.test(txt)) bad(`${shRel} 缺 #!/bin/sh`);
  if (!/exec "\$@"/.test(txt)) bad(`${shRel} 没把主进程 exec 出去 —— node 必须留在前台，否则日志/退出码/信号全乱`);
  if (!/MIHOMO_CONFIG_PATH/.test(txt)) bad(`${shRel} 没读 MIHOMO_CONFIG_PATH，会跟后台落盘路径分叉`);
  if (!/mihomo\.config\.yaml/.test(txt)) bad(`${shRel} 没引用初始配置模板`);
}

if (!/^FROM\s+metacubex\/mihomo/m.test(dockerfile)) {
  bad('Dockerfile 缺少从 metacubex/mihomo 取二进制的阶段');
}
if (!/^COPY\s+--from=mihomo-bin\s+\/out\/mihomo\s+\/usr\/local\/bin\/mihomo\s*$/m.test(dockerfile)) {
  bad('Dockerfile 没把阶段 1 抠出来的 mihomo 二进制 COPY 进运行时镜像');
}
if (!/chmod[^\n]*docker-entrypoint\.sh/.test(dockerfile)) {
  bad('Dockerfile 没给 docker-entrypoint.sh 加执行位（Windows 上 checkout 带不了这个位）');
}
if (!/ENTRYPOINT\s+\[[^\]]*docker-entrypoint\.sh/.test(dockerfile)) {
  bad('Dockerfile 的 ENTRYPOINT 没指向 docker-entrypoint.sh');
}
if (!/mkdir[^\n]*\/data\/mihomo/.test(dockerfile)) {
  bad('Dockerfile 没预建 /data/mihomo —— mihomo 以 node 用户跑会写不进去');
}
if (!/^CMD\s+\[/m.test(dockerfile)) {
  bad('Dockerfile 没有 CMD，entrypoint 会没有东西可 exec');
}

const tplRel = 'deploy/mihomo.config.yaml';
const tplAbs = path.join(image, tplRel);
if (!fs.existsSync(tplAbs)) {
  bad(`${tplRel} 没被 COPY 进镜像（entrypoint 首次启动要拿它生成配置）`);
} else {
  const t = fs.readFileSync(tplAbs, 'utf8');
  // entrypoint 用 sed 改这一行来对齐控制器端口，必须是顶格裸 key
  if (!/^external-controller:/m.test(t)) {
    bad(`${tplRel} 里没有顶格的 external-controller 行，entrypoint 的 sed 会白改`);
  }
  if (/\r/.test(t)) bad(`${tplRel} 含 CRLF`);
}

for (const p of problems) say(`  ✘ ${p}`);
if (!problems.length) {
  say('  ✔ 单容器双进程结构：entrypoint + mihomo 二进制 + 初始配置 + LF 换行');
}
failed += problems.length;

// ── 在复刻目录里真跑 ─────────────────────────────────────
const child = spawn(process.execPath, ['src/server.js'], {
  cwd: image,
  env: {
    ...process.env,
    PORT: '0',
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    ADMIN_PASSWORD: 'image-check-123',
    FREEPI2API_QUIET: '1',
    NO_PROXY: '*',
    NODE_USE_ENV_PROXY: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let port = 0;
let buf = '';
const ready = new Promise((resolve, reject) => {
  const to = setTimeout(() => reject(new Error(`15s 未就绪：\n${buf.slice(-800)}`)), 15000);
  child.stdout.on('data', (c) => {
    buf += c.toString();
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(buf);
    if (m && !port) {
      port = Number(m[1]);
      clearTimeout(to);
      resolve(port);
    }
  });
  child.stderr.on('data', (c) => (buf += c.toString()));
  child.on('exit', (code) => {
    clearTimeout(to);
    reject(new Error(`进程退出 code=${code}\n${buf.slice(-1200)}`));
  });
});

try {
  const p = await ready;
  say(`容器内启动成功：127.0.0.1:${p}（cwd=${image}，DATA_DIR=${dataDir}）`);

  const hz = await fetch(`http://127.0.0.1:${p}/healthz`);
  const hzBody = await hz.json();
  say(`GET /healthz → ${hz.status} ${JSON.stringify(hzBody)}`);
  if (hz.status !== 200 || !hzBody.ok) {
    failed += 1;
    say('  ✗ /healthz 不正常');
  }

  // store.json 落在 DATA_DIR 里（验证 VOLUME 挂载点可写，不会 EACCES）
  // 首次启动的写盘是 400ms 防抖，所以最多等 2s
  const storeFile = path.join(dataDir, 'store.json');
  let wrote = false;
  for (let i = 0; i < 20 && !wrote; i++) {
    if (fs.existsSync(storeFile)) wrote = true;
    else await new Promise((r) => setTimeout(r, 100));
  }
  say(`${wrote ? '✓' : '✗'} DATA_DIR 可写：store.json ${wrote ? `已生成（${fs.statSync(storeFile).size} 字节）` : '没生成'}`);
  if (!wrote) failed += 1;

  // Dockerfile 里那条 HEALTHCHECK 原样执行一遍
  if (!healthScript) {
    say('✗ Dockerfile 里没找到 HEALTHCHECK 的 node -e 脚本');
    failed += 1;
  } else {
    const code = await new Promise((resolve) => {
      const hc = spawn(process.execPath, ['-e', healthScript], {
        cwd: image,
        env: { ...process.env, PORT: String(p), NO_PROXY: '*', NODE_USE_ENV_PROXY: '0' },
        stdio: 'ignore',
      });
      hc.on('exit', (c) => resolve(c));
    });
    say(`${code === 0 ? '✓' : '✗'} HEALTHCHECK 脚本退出码 ${code}`);
    if (code !== 0) failed += 1;
  }

  // 关掉进程，看它是不是干净退出（SIGTERM → flush → exit 0）
  // Windows 没有真正的 POSIX 信号，child.kill('SIGTERM') 会直接结束进程（exit code null），
  // 所以这个检查只在类 Unix 上有意义。
  const sig = await new Promise((resolve) => {
    child.on('exit', (c, s) => resolve({ code: c, signal: s }));
    child.kill('SIGTERM');
    setTimeout(() => resolve({ code: 'timeout', signal: null }), 6000);
  });
  if (process.platform === 'win32') {
    say(`· SIGTERM 刷盘退出：Windows 无 POSIX 信号，跳过（code=${sig.code} signal=${sig.signal}）`);
  } else {
    say(`${sig.code === 0 ? '✓' : '✗'} SIGTERM 后退出码 ${sig.code}（0 = 刷盘后正常退出）`);
    if (sig.code !== 0) failed += 1;
  }
} catch (e) {
  failed += 1;
  say(`✗ ${e.message}`);
} finally {
  child.kill('SIGKILL');
  fs.rmSync(image, { recursive: true, force: true });
}

say('');
say(failed === 0 ? '镜像检查全部通过（4/4）' : `镜像检查失败 ${failed} 项`);
process.exit(failed === 0 ? 0 : 1);
