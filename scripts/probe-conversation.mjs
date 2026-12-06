// 诊断：上游是怎么认定「同一个对话」的？
//
// 背景：下游报 "This conversation belongs to another free-pi account. Sharing or
// rotating accounts isn't allowed" —— 需要确认判定依据是「消息内容」还是
// 「x-session-id」，才能决定修法（账号亲和 vs 别的）。
//
// 注意：必须先打广告曝光，否则上游会返回 200 + 空 content（广告闸），
// 那样根本走不到会话校验逻辑，看起来「没触发」是假阴性。
//
// 用法：node scripts/probe-conversation.mjs [账号A序号] [账号B序号]

const BASE = process.env.FREEPI_BASE_URL || 'https://api.freepi.ai';
const MODEL = process.env.MODEL || 'particle';

const { readFileSync } = await import('node:fs');
const store = JSON.parse(readFileSync(new URL('../data/store.json', import.meta.url), 'utf8'));
const [ia = 1, ib = 2] = process.argv.slice(2).map(Number);
const A = store.accounts[ia - 1];
const B = store.accounts[ib - 1];
if (!A || !B) {
  console.error(`账号序号越界（库里 ${store.accounts.length} 个）`);
  process.exit(1);
}

const clientVersion =
  process.env.CLIENT_VERSION ||
  (await fetch(`${BASE}/client-version`, { signal: AbortSignal.timeout(20_000) })
    .then((r) => r.json())
    .then((j) => j.min || j.latest)
    .catch(() => '0.6.30'));

const HIT = /another free-pi|rotating accounts|belongs to another|Sharing or rotating/i;

function headers(account, sessionId, extra = {}) {
  return {
    authorization: `Bearer ${account.token}`,
    'content-type': 'application/json',
    'x-session-id': sessionId,
    'x-client-version': clientVersion,
    ...extra,
  };
}

// ── 广告曝光三步（照 src/freepi.js warmAds 抄的）────────────
async function warm(account) {
  const h = (extra) => headers(account, account.sessionId, extra);
  const next = await fetch(`${BASE}/ads/next?slot=banner`, {
    headers: h({
      'x-client-os': process.platform,
      'x-client-arch': process.arch,
      'x-ad-layout': '2',
      'x-client-timezone': 'Asia/Shanghai',
      'x-client-locale': 'zh-CN',
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (next.status === 204) return { ads: 'no-slot' };
  if (!next.ok) return { ads: `next HTTP ${next.status}` };
  const ad = await next.json().catch(() => null);
  if (!ad?.ad_id) return { ads: 'no-ad_id' };
  let impFired = false;
  if (ad.imp_url) {
    try {
      const u = new URL(ad.imp_url);
      if (u.protocol === 'https:' && /(^|\.)(trygravity\.(ai|com))$/.test(u.hostname)) {
        fetch(ad.imp_url, { signal: AbortSignal.timeout(3000) }).catch(() => {});
        impFired = true;
      }
    } catch {}
  }
  const imp = await fetch(`${BASE}/ads/impression`, {
    method: 'POST',
    headers: h(),
    body: JSON.stringify({ ad_id: ad.ad_id, click_token: ad.click_token, ...(impFired ? { imp_fired: true } : {}) }),
    signal: AbortSignal.timeout(30_000),
  });
  await new Promise((r) => setTimeout(r, 500));
  return { ads: `imp ${imp.status}${impFired ? ' +pixel' : ''}`, adId: ad.ad_id };
}

// ── 一次对话调用 ────────────────────────────────────────────
async function chat(label, { account, sessionId, messages }) {
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: headers(account, sessionId),
      body: JSON.stringify({ model: MODEL, messages, max_tokens: 512, stream: false }),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (e) {
    console.log(`  ${label.padEnd(30)} net-error   ${e.message}`);
    return { ok: false, fake: false, hit: false, text: e.message };
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const code = json?.code || json?.error?.code || '';
  const content = json?.choices?.[0]?.message?.content || '';
  const hit = HIT.test(text);
  const fake = res.ok && !content && !hit;
  let tag;
  if (hit) tag = '⛔ 会话被拒';
  else if (fake) tag = '⚠ 假200/广告闸 ' + text.replace(/\s+/g, ' ').slice(0, 90);
  else if (content) tag = `✓ ${content.replace(/\s+/g, ' ').slice(0, 34)}`;
  else tag = (json?.message || json?.error?.message || text).replace(/\s+/g, ' ').slice(0, 60);
  console.log(`  ${label.padEnd(30)} ${String(res.status).padEnd(4)} ${(code || '-').padEnd(20)} ${String(Date.now() - t0 + 'ms').padEnd(7)} ${tag}`);
  return { ok: res.ok && !fake && !hit, status: res.status, code, content, hit, fake, text };
}

console.log(`上游 ${BASE}   模型 ${MODEL}   x-client-version ${clientVersion}`);
console.log(`A = 账号 ${ia}（sess ${A.sessionId.slice(0, 8)}）   B = 账号 ${ib}（sess ${B.sessionId.slice(0, 8)}）`);

console.log('\n打广告曝光：');
console.log('  A', JSON.stringify(await warm(A)));
console.log('  B', JSON.stringify(await warm(B)));

const uniq = Math.random().toString(36).slice(2, 8);
const opener = `PROBE-${uniq}：从现在起你只需要回一个字，不要解释。`;

console.log('\n① A 开会话');
const t1 = await chat('A·turn1', { account: A, sessionId: A.sessionId, messages: [{ role: 'user', content: opener }] });
if (!t1.content) {
  console.log('\n⚠ 第一轮就没内容，后面结论不可信（广告闸没打通）。换个时间再跑。');
  process.exit(2);
}
const history = [{ role: 'user', content: opener }, { role: 'assistant', content: t1.content }];

console.log('\n② B 接着这条会话（A 的历史 + B 自己的 token / sessionId）');
const t2 = await chat('B·同历史', {
  account: B,
  sessionId: B.sessionId,
  messages: [...history, { role: 'user', content: '再说一次。' }],
});

console.log('\n③ 对照：B 自己开新会话');
const t3 = await chat('B·新会话', {
  account: B,
  sessionId: B.sessionId,
  messages: [{ role: 'user', content: `PROBE-${uniq}-B：只回一个字。` }],
});

console.log('\n④ A 回到原会话（换过 sessionId，token 仍是 A）');
const t4 = await chat('A·原会话/新sess', {
  account: A,
  sessionId: B.sessionId,
  messages: [...history, { role: 'user', content: '再说一次。' }],
});

console.log('\n⑤ B 接着 A 的历史，但借用 A 的 sessionId');
const t5 = await chat('B·同历史/借A-sess', {
  account: B,
  sessionId: A.sessionId,
  messages: [...history, { role: 'user', content: '再说一次。' }],
});

console.log('\n' + '─'.repeat(112));
console.log('② 同一消息历史换账号 → ' + (t2.hit ? '⛔ 被拒（内容维度成立）' : '✓ 通过（内容维度未触发）'));
console.log('④ 同账号换 sessionId    → ' + (t4.hit ? '⛔ 被拒（sessionId 有影响）' : '✓ 通过（sessionId 无关）'));
console.log('⑤ 借 sessionId 换账号   → ' + (t5.hit ? '⛔ 被拒（sessionId 绑定）' : '✓ 通过'));
console.log('③ 新会话对照            → ' + (t3.ok ? '✓ 账号 B 本身健康' : '⚠ 账号 B 不可用'));
