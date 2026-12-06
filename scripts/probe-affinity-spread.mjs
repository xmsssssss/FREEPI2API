// 验证：多条不同对话并发进入号池时，亲和不该把她们全挤到同一个号上。
const BASE = process.env.BASE || 'http://127.0.0.1:8899';
const KEY = process.env.KEY;
const N = Number(process.env.N || 5);

if (!KEY) {
  console.error("缺 KEY：$env:KEY='fp-xxx'; node scripts/probe-affinity-spread.mjs");
  process.exit(1);
}

async function chat(tag, turn = 1, history = []) {
  const messages = history.length
    ? [...history, { role: 'user', content: `第 ${turn} 轮，只回一句 short。` }]
    : [{ role: 'user', content: `${tag} 只回一句 short。` }];
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'particle', messages, max_tokens: 64 }),
    signal: AbortSignal.timeout(240_000),
  });
  const j = await res.json().catch(() => ({}));
  const c = j?.choices?.[0]?.message?.content || '';
  const bad = /belongs to another free-pi/i.test(c);
  return { status: res.status, content: c, bad, ms: 0 };
}

const tag = () => `PROBE-${Math.random().toString(36).slice(2, 8)}`;

console.log(`并发开 ${N} 条互不相干的对话`);
const tags = Array.from({ length: N }, tag);
const first = await Promise.all(tags.map((t) => chat(t)));
first.forEach((r, i) => console.log(`  对话${i + 1} ${r.status} ${r.bad ? '⛔' : '✓'} ${r.content.slice(0, 30)}`));

// 每条各续两轮
for (let turn = 2; turn <= 3; turn++) {
  const rs = await Promise.all(
    tags.map((t, i) => chat(t, turn, [
      { role: 'user', content: `${t} 只回一句 short。` },
      { role: 'assistant', content: first[i].content || 'ok' },
    ])),
  );
  const bads = rs.filter((r) => r.bad || r.status !== 200).length;
  console.log(`  第 ${turn} 轮：${rs.length - bads}/${rs.length} 正常${bads ? `，${bads} 条被拒` : ''}`);
}