// 一次性验收脚本：登录 → 贴 cookie 导入 → 浏览器连接 start/poll
//
// 用法（cookie 不要写进源码，走环境变量）：
//   $env:BASE='http://127.0.0.1:8899'
//   $env:PW='你的管理员密码'
//   $env:COOKIE_JAR='__client_uat=...; __session=eyJ...'
//   node scripts/verify-connect.mjs
//
// 不填 COOKIE_JAR 就跳过“导入整串 cookie”那一步，其余照跑。
// 预期结果：cookie 被判为 Clerk 60 秒会话令牌 → 拒绝入库（accounts 应为 0）。

const BASE = process.env.BASE || 'http://127.0.0.1:8899';
const COOKIE_JAR = process.env.COOKIE_JAR || '';

if (!process.env.PW) {
  console.error('缺少管理员密码。用法：$env:PW=\'你的管理员密码\'; node scripts/verify-connect.mjs');
  process.exit(1);
}

let cookie = '';
async function call(path, { method = 'GET', body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setc = res.headers.getSetCookie?.() || [];
  for (const c of setc) cookie = c.split(';')[0];
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, json };
}

const line = (t) => console.log(`\n===== ${t} =====`);

line('登录');
console.log(await call('/api/auth/login', { method: 'POST', body: { password: process.env.PW } }));

if (COOKIE_JAR) {
  line('导入整串浏览器 cookie');
  let r = await call('/api/accounts/import', { method: 'POST', body: { payload: COOKIE_JAR } });
  console.log('status', r.status);
  console.log(JSON.stringify(r.json, null, 2));
} else {
  line('跳过：未设置 COOKIE_JAR');
}

line('导入 JSON 数组（含一个过期 JWT + 一个垃圾串）');
const expired = `eyJhbGciOiJub25lIn0.${Buffer.from(
  JSON.stringify({ iat: 1700000000, exp: 1700000100, iss: 'https://api.freepi.ai' }),
).toString('base64url')}.sig`;
let r = await call('/api/accounts/import', { method: 'POST', body: { payload: JSON.stringify([expired, 'hello']) } });
console.log('status', r.status);
console.log(JSON.stringify(r.json, null, 2));

line('浏览器连接 start（真打上游）');
r = await call('/api/accounts/connect/start', { method: 'POST' });
console.log('status', r.status);
const conn = r.json;
console.log(JSON.stringify(conn, null, 2));

if (conn?.connectUrl) {
  line('浏览器连接 poll（未授权 → 应 pending）');
  r = await call('/api/accounts/connect/poll', {
    method: 'POST',
    body: { sessionId: conn.sessionId, pollSecret: conn.pollSecret },
  });
  console.log('status', r.status, JSON.stringify(r.json));
}

line('账号数（应为 0，坏的没入库）');
r = await call('/api/accounts');
console.log('accounts:', r.json.accounts?.length, 'pool:', r.json.pool?.length);
