// 凭证识别层单测：不联网，纯解析。
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCredential, splitCandidates, decodeJwt, sessionFromCookies, STORABLE_MIN_TTL } from '../src/token.js';

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
function makeJwt(payload, header = { alg: 'RS256', typ: 'JWT' }) {
  return `${b64(header)}.${b64(payload)}.${'x'.repeat(64)}`;
}
const nowSec = 1_796_300_000;

// 真实样本：2026-12-03 从 freepi.ai 浏览器抓的 __session（iat/exp 差 60 秒）
const CLERK_JWT = makeJwt({
  azp: 'https://freepi.ai',
  exp: nowSec + 60,
  iat: nowSec,
  iss: 'https://clerk.freepi.ai',
  nbf: nowSec - 10,
  sid: 'sess_3Mxaus9PpEr7cQQJn1wa2Sp27V6',
  sts: 'active',
  sub: 'user_3MxaunPIZVwtzXt8Qi6J0VGNGXe',
  v: 2,
});

test('Clerk 60 秒会话令牌被拒绝，并指路浏览器连接', () => {
  const v = classifyCredential(CLERK_JWT, { nowSec });
  assert.equal(v.ok, false);
  assert.equal(v.kind, 'clerk_session');
  assert.match(v.reason, /Clerk/);
  assert.match(v.reason, /60s/);
  assert.match(v.reason, /浏览器连接/);
  assert.equal(v.meta.ttl, 60);
});

test('整串浏览器 cookie 会先抽出 __session 再判定', () => {
  const jar = `__client_uat=${nowSec}; clerk_active_context=sess_3Mx:; __refresh_fxVHMxNn=abc:def; __session=${CLERK_JWT}`;
  const v = classifyCredential(jar, { nowSec });
  assert.equal(v.ok, false);
  assert.equal(v.kind, 'clerk_session');
  assert.equal(v.meta.cookieKey, '__session');
  assert.equal(v.meta.hasRefresh, true);
});

test('带实例后缀的 __session_xxx 也能抽到', () => {
  const jar = `a=1; __session_fxVHMxNn=${CLERK_JWT}; b=2`;
  const s = sessionFromCookies(jar);
  assert.equal(s.key, '__session_fxVHMxNn');
  assert.equal(classifyCredential(jar, { nowSec }).kind, 'clerk_session');
});

test('cookie 串里没有 __session 时给出明确原因', () => {
  const v = classifyCredential('__client_uat=1; foo=bar', { nowSec });
  assert.equal(v.ok, false);
  assert.equal(v.kind, 'cookie_jar');
  assert.match(v.reason, /没有 __session/);
});

test('普通长效 JWT 通过', () => {
  const jwt = makeJwt({ iss: 'https://api.freepi.ai', iat: nowSec, exp: nowSec + 90 * 86400, sub: 'user_1' });
  const v = classifyCredential(jwt, { nowSec });
  assert.equal(v.ok, true);
  assert.equal(v.kind, 'jwt');
  assert.equal(v.value, jwt);
  assert.equal(Math.round(v.meta.leftSec / 86400), 90);
  assert.ok(v.meta.leftSec > STORABLE_MIN_TTL);
});

test('过期 JWT 被拒绝并带上过期时间', () => {
  const jwt = makeJwt({ iss: 'https://api.freepi.ai', iat: nowSec - 1000, exp: nowSec - 100 });
  const v = classifyCredential(jwt, { nowSec });
  assert.equal(v.ok, false);
  assert.equal(v.kind, 'expired_jwt');
  assert.match(v.reason, /已过期/);
});

test('寿命过短的 JWT（<=300s）即使签发方不是 clerk 也拒绝', () => {
  const jwt = makeJwt({ iss: 'https://api.freepi.ai', iat: nowSec, exp: nowSec + 120 });
  const v = classifyCredential(jwt, { nowSec });
  assert.equal(v.ok, false);
  assert.equal(v.kind, 'clerk_session');
});

test('被截断签名的 JWT 仍按 JWT 判定，不会掉进"不透明令牌"', () => {
  const short = `eyJhbGciOiJub25lIn0.${b64({ iat: 1_700_000_000, exp: 1_700_000_100, iss: 'https://api.freepi.ai' })}.sig`;
  const v = classifyCredential(short, { nowSec });
  assert.equal(v.ok, false);
  assert.notEqual(v.kind, 'opaque');
  assert.equal(v.kind, 'clerk_session'); // 寿命 100s < 300s
});

test('像 JWT 但载荷解不出来 → broken_jwt', () => {
  const v = classifyCredential('eyJhbGciOiJSUzI1NiJ9.!!!!!!!!.abcdef', { nowSec });
  assert.equal(v.ok, false);
  assert.equal(v.kind, 'broken_jwt');
  assert.match(v.reason, /截断/);
});

test('不透明令牌（connect 令牌形态）放行', () => {
  const v = classifyCredential('B7aJBjWAzqmIITUu6Fw6XU4CgVOEGZsAa2wLKK7ixBM', { nowSec });
  assert.equal(v.ok, true);
  assert.equal(v.kind, 'opaque');
});

test('垃圾输入被拒绝而不是静默入库', () => {
  assert.equal(classifyCredential('', { nowSec }).ok, false);
  const v = classifyCredential('short', { nowSec });
  assert.equal(v.ok, false);
  assert.equal(v.kind, 'unknown');
  assert.match(v.reason, /长度 5/);
});

test('decodeJwt 对坏输入返回 null', () => {
  assert.equal(decodeJwt('not-a-jwt'), null);
  assert.equal(decodeJwt('a.b.c'), null);
  assert.ok(decodeJwt(CLERK_JWT));
});

test('splitCandidates 支持各种粘贴格式', () => {
  const j1 = makeJwt({ iat: nowSec, exp: nowSec + 86400 });
  const j2 = makeJwt({ iat: nowSec, exp: nowSec + 90000 });

  assert.deepEqual(splitCandidates(JSON.stringify([j1, j2])), [j1, j2]);
  assert.deepEqual(splitCandidates({ tokens: [j1, j2] }), [j1, j2]);
  assert.deepEqual(splitCandidates({ accounts: [{ token: j1 }, { token: j2 }] }), [j1, j2]);
  assert.deepEqual(splitCandidates(`${j1}\n\n${j2}\n`), [j1, j2]);
  assert.deepEqual(splitCandidates(`${j1}, ${j2}`), [j1, j2]);

  // 同一行里的 cookie 头必须整行保留，不能被空格拆碎
  const jar = `a=1; __session=${CLERK_JWT}`;
  assert.deepEqual(splitCandidates(jar), [jar]);

  // 整块 cookie + 换行再跟一个 JWT
  assert.deepEqual(splitCandidates(`${jar}\n${j1}`), [jar, j1]);

  // 去重
  assert.deepEqual(splitCandidates([j1, j1]), [j1]);
  assert.deepEqual(splitCandidates(''), []);
});

test('导出的账号文件（含 accounts[].token）能原样回灌', () => {
  const j1 = makeJwt({ iat: nowSec, exp: nowSec + 86400 });
  const exported = JSON.stringify({ version: 1, accounts: [{ label: 'a', token: j1 }, { label: 'b', token: j1 }] });
  const got = splitCandidates(exported);
  assert.deepEqual(got, [j1]);
  assert.equal(classifyCredential(got[0], { nowSec }).kind, 'jwt');
});
