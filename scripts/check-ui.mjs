// 前端静态自检：data-act / data-form 是否都有处理分支，$('#id') 引用的 id 是否都在模板里定义
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');

const uniq = (arr) => [...new Set(arr)];
const refs = uniq([...src.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]));
const defs = new Set([
  ...[...src.matchAll(/id="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]),
  ...[...html.matchAll(/id="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]),
]);

// 只在特定分支出现的 id（登录/初始化流程）
const conditional = new Set(['pw2']);

const missingIds = refs.filter((r) => !defs.has(r) && !conditional.has(r));

const acts = uniq([...src.matchAll(/data-act="([a-z-]+)"/g)].map((m) => m[1]));
const cases = new Set([
  ...[...src.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]),
  ...[...src.matchAll(/act === '([a-z-]+)'/g)].map((m) => m[1]), // switch 之前的特殊分支
]);
const missingActs = acts.filter((a) => !cases.has(a));

const forms = uniq([...src.matchAll(/data-form="([a-z-]+)"/g)].map((m) => m[1]));
const kinds = new Set([...src.matchAll(/kind === '([a-z-]+)'/g)].map((m) => m[1]));
const missingForms = forms.filter((f) => !kinds.has(f));

const line = (s) => console.log('  ' + s);
console.log('\n  前端静态自检');
line('─'.repeat(52));
line(`id  引用 ${refs.length} / 定义 ${defs.size}  ${missingIds.length ? '\x1b[31m缺 ' + missingIds.join(',') + '\x1b[0m' : '\x1b[32m✓\x1b[0m'}`);
line(`action 定义 ${acts.length} / 处理 ${cases.size}  ${missingActs.length ? '\x1b[31m缺 ' + missingActs.join(',') + '\x1b[0m' : '\x1b[32m✓\x1b[0m'}`);
line(`form 定义 ${forms.length} / 处理 ${kinds.size}  ${missingForms.length ? '\x1b[31m缺 ' + missingForms.join(',') + '\x1b[0m' : '\x1b[32m✓\x1b[0m'}`);
line('─'.repeat(52));

const bad = missingIds.length + missingActs.length + missingForms.length;
console.log(bad ? `\n  \x1b[31m${bad} 项不一致\x1b[0m\n` : '\n  \x1b[32m全部一致\x1b[0m\n');
process.exit(bad ? 1 : 0);