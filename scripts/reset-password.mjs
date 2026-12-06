// 重置管理员密码 —— 忘了旧密码、又进不去后台时用。
//
// 为什么要先停服务：store.json 在服务内存里有一份，运行中改文件，
// 下一次落盘（用一次 key、改一次设置都会触发）就会把它覆盖回去。
//
// 用法：
//   node scripts/reset-password.mjs '你的新密码'
//   DATA_DIR=/srv/fp2a/data node scripts/reset-password.mjs '你的新密码'
//
// Docker：
//   docker compose stop
//   docker compose run --rm --no-deps --entrypoint node freepi2api scripts/reset-password.mjs '你的新密码'
//   docker compose up -d
//
// 密码格式和 src/util.js 的 hashPassword 完全一致：scrypt$<salt hex>$<hash hex>
// （salt 16 字节、scrypt 输出 64 字节），所以起服务后能正常校验。

import { readFileSync, writeFileSync, renameSync, existsSync, copyFileSync } from 'node:fs';
import { randomBytes, scryptSync } from 'node:crypto';
import { join, resolve } from 'node:path';

const pw = process.argv[2];
if (!pw || String(pw).length < 6) {
  console.error('用法：node scripts/reset-password.mjs 新密码   （至少 6 位）');
  process.exit(1);
}

const dataDir = resolve(process.env.DATA_DIR || 'data');
const file = join(dataDir, 'store.json');
if (!existsSync(file)) {
  console.error(`找不到 ${file}`);
  console.error('用 DATA_DIR 指定数据目录，例如：DATA_DIR=/srv/fp2a/data node scripts/reset-password.mjs 新密码');
  process.exit(1);
}

const st = JSON.parse(readFileSync(file, 'utf8'));
if (!st.admin || typeof st.admin !== 'object') st.admin = { createdAt: Date.now() };

// 先备份，改坏了还能回去
const backup = `${file}.before-reset-${Date.now()}`;
copyFileSync(file, backup);

const salt = randomBytes(16);
const hash = scryptSync(String(pw), salt, 64);
st.admin.password = `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
st.admin.mustSetPassword = false;

writeFileSync(`${file}.tmp`, JSON.stringify(st));
renameSync(`${file}.tmp`, file);

console.log(`✓ 管理员密码已重置（${file}）`);
console.log(`  备份：${backup}`);
console.log('  现在启动服务，用刚设置的密码登录即可。');