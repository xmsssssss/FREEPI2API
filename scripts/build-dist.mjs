// 打包 dist：把「部署需要的东西」压成一个 zip，跳过运行时数据与逆向材料。
// 用法：node scripts/build-dist.mjs
import { readdirSync, statSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const outDir = join(root, 'dist');
const name = 'freepi2api-0.1.0';
const zip = join(outDir, `${name}.zip`);

// 明确列白名单，比「黑名单排除」更不容易把 data/ 打进去
const FILES = [
  '.dockerignore',
  '.env.example',
  '.gitattributes',
  '.gitignore',
  'Dockerfile',
  'LICENSE',
  'README.md',
  'MATERIALS.md',
  'docker-compose.yml',
  'package.json',
];
const DIRS = ['src', 'public', 'docs', 'deploy', 'scripts', 'test'];

const entries = [];
for (const f of FILES) if (existsSync(join(root, f))) entries.push(f);
for (const d of DIRS) {
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else entries.push(relative(root, p));
    }
  };
  if (existsSync(join(root, d))) walk(join(root, d));
}

mkdirSync(outDir, { recursive: true });
if (existsSync(zip)) rmSync(zip);

// Windows 自带 bsdtar 能打 zip，且不依赖 PowerShell 的编码坑
execFileSync('tar', ['-a', '-c', '-f', zip, ...entries], { cwd: root, stdio: 'inherit' });

console.log(`✓ ${relative(root, zip)}  ${entries.length} 项`);