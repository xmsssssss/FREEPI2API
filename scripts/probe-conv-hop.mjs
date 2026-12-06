// 诊断：一条多轮会话穿过号池，会在第几轮被上游判定「会话属于另一个账号」？
//
// 号池 lru 策略下，连续的轮次天然会落到不同账号上。这个脚本就顺着这个行为
// 打一条越来越长的对话，看会不会 reproduces
//   "This conversation belongs to another free-pi account."
//
// 用法：
//   $env:KEY='fp-xxxx'; $env:TURNS=10; node scripts/probe-conv-hop.mjs

const BASE = process.env.BASE || 'http://127.0.0.1:8899';
const KEY = process.env.KEY;
const MODEL = process.env.MODEL || 'particle';
const TURNS = Number(process.env.TURNS || 10);

if (!KEY) {
  console.error("缺 KEY。用法：$env:KEY='fp-xxxx'; node scripts/probe-conv-hop.mjs");
  process.exit(1);
}

const HIT = /another free-pi|rotating accounts|belongs to another|Sharing or rotating/i;

async function turn(messages) {
  const t0 = Date.now();
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, max_tokens: 256, stream: false }),
    signal: AbortSignal.timeout(240_000),
  }).catch((e) => ({ status: 0, text: async () => e.message, headers: new Headers() }));
  const text = typeof res.text === 'function' ? await res.text() : '';
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const msg = json?.error?.message || json?.message || text;
  return {
    status: res.status,
    headers: Object.fromEntries((res.headers || new Headers()).entries()),
    raw: text,
    code: json?.error?.code || json?.code || '',
    content: json?.choices?.[0]?.message?.content || '',
    hit: HIT.test(text),
    msg: String(msg || '').replace(/\s+/g, ' ').slice(0, 150),
    ms: Date.now() - t0,
  };
}

const tag = `PROBE-${Math.random().toString(36).slice(2, 8)}`;
const messages = [
  {
    role: 'system',
    content: '你是一个简短的助手。每轮只输出一个不超过十个字的短句，不要解释。',
  },
  { role: 'user', content: `${tag}：现在开始记账。只回一个短句。` },
];

console.log(`代理 ${BASE}   模型 ${MODEL}   标记 ${tag}   轮数 ${TURNS}`);
console.log('轮  状态  代码                    耗时     内容 / 错误');
console.log('─'.repeat(104));

let firstHit = 0;
for (let i = 1; i <= TURNS; i++) {
  const r = await turn(messages);
  const label = String(i).padEnd(3);
  const cell = r.hit ? '⛔ ' + r.msg : r.content ? '✓ ' + r.content.replace(/\s+/g, ' ').slice(0, 46) : r.msg;
  console.log(`${label} ${String(r.status).padEnd(5)} ${(r.code || '-').padEnd(23)} ${String(r.ms + 'ms').padEnd(8)} ${cell}`);
  if (r.hit && !firstHit) {
    firstHit = i;
    console.log('\n──── 第一次命中的原始响应 ────');
    console.log('响应头:', JSON.stringify(r.headers, null, 2));
    console.log('响应体:', r.raw.slice(0, 1600));
    console.log('────\n');
  }
  if (!r.content) break;
  messages.push({ role: 'assistant', content: r.content });
  messages.push({ role: 'user', content: `第 ${i + 1} 轮：把这一轮的编号说出来，只回一个短句。` });
}

console.log('─'.repeat(104));
if (firstHit) {
  console.log(`⛔ 第 ${firstHit} 轮触发「会话属于另一个账号」——复现了。`);
} else {
  console.log('✓ 这条对话走完没有被拒。看下面 requests.jsonl 里每轮落在哪个账号上：');
}
