// 会话亲和 + 上游「对话属于别的账号」占位识别
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ConversationAffinity,
  conversationKey,
  isOwnerConflictText,
  looksLikeOwnerConflictPrefix,
  ownerConflictIn,
  OWNER_CONFLICT_TEXT,
} from '../src/convo.js';

const user = (t) => ({ role: 'user', content: t });
const assistant = (t) => ({ role: 'assistant', content: t });

// 上游实测回来的原句（scripts/probe-conv-hop.mjs 抓的）
const PLACEHOLDER = OWNER_CONFLICT_TEXT;

test('指纹只取第一条 user 消息：历史往后加，指纹不变', () => {
  const a = [user('帮我写个快排')];
  const b = [user('帮我写个快排'), assistant('好的'), user('再快一点')];
  const c = [user('帮我写个快排'), assistant('好的'), user('换成 Python')];
  assert.equal(conversationKey(a), conversationKey(b));
  assert.equal(conversationKey(b), conversationKey(c));
});

test('system 提示词带时间戳也不影响指纹', () => {
  const a = [{ role: 'system', content: '现在是 2026-12-06 21:00' }, user('同一句话')];
  const b = [{ role: 'system', content: '现在是 2027-01-01 09:30' }, user('同一句话')];
  assert.equal(conversationKey(a), conversationKey(b));
});

test('不同开头 → 不同指纹（否则两条对话会被硬凑到一个号上）', () => {
  assert.notEqual(conversationKey([user('话题 A')]), conversationKey([user('话题 B')]));
});

test('空白归一化，但没有 user 消息时返回 null', () => {
  assert.equal(conversationKey([user('  a   b  ')]), conversationKey([user('a b')]));
  assert.equal(conversationKey([{ role: 'system', content: 'x' }]), null);
  assert.equal(conversationKey([]), null);
  assert.equal(conversationKey(null), null);
  assert.equal(conversationKey([user('   ')]), null);
});

test('多模态 content 数组也能算指纹', () => {
  const a = [{ role: 'user', content: [{ type: 'text', text: '看图' }] }];
  assert.equal(conversationKey(a), conversationKey([user('看图')]));
});

test('认得上游占位原文', () => {
  assert.equal(isOwnerConflictText(PLACEHOLDER), true);
  assert.equal(isOwnerConflictText('  ' + PLACEHOLDER + '\n'), true);
  assert.equal(isOwnerConflictText('好的，开始记账。'), false);
  assert.equal(isOwnerConflictText(''), false);
  assert.equal(isOwnerConflictText(null), false);
});

test('占位可能以 SSE 分片到达：前缀要能认出来，正常开头要立刻放手', () => {
  assert.equal(looksLikeOwnerConflictPrefix(''), true, '还没内容 → 继续等');
  assert.equal(looksLikeOwnerConflictPrefix('This conversation'), true);
  assert.equal(looksLikeOwnerConflictPrefix('This conversation belongs to'), true);
  assert.equal(looksLikeOwnerConflictPrefix(PLACEHOLDER), true);

  // 正常输出必须在很早的地方就判定为「不是它」，否则会白白扣留首包
  assert.equal(looksLikeOwnerConflictPrefix('好的'), false);
  assert.equal(looksLikeOwnerConflictPrefix('T'), true, '单个 T 还判断不了，下一片就见分晓');
  assert.equal(looksLikeOwnerConflictPrefix('The'), false);
  assert.equal(looksLikeOwnerConflictPrefix('This is fine'), false);
});

test('非流式响应体识别：占位 / 正常 / error 变体', () => {
  const wrap = (content, usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }) => ({
    id: 'chatcmpl-x',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage,
  });
  assert.equal(ownerConflictIn(wrap(PLACEHOLDER)), true);
  assert.equal(ownerConflictIn(wrap('好的，开始记账。', { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 })), false);
  assert.equal(ownerConflictIn(wrap([{ type: 'text', text: PLACEHOLDER }])), true);
  assert.equal(ownerConflictIn({ error: { message: PLACEHOLDER } }), true);
  assert.equal(ownerConflictIn(null), false);
  assert.equal(ownerConflictIn({ choices: [] }), false);
});

test('亲和表：set → get 命中，并按 LRU 刷新顺序', () => {
  const aff = new ConversationAffinity({ ttlMs: 60_000, max: 3 });
  aff.set('k1', 'acc-1', 1000);
  aff.set('k2', 'acc-2', 1001);
  assert.equal(aff.get('k1', 1002), 'acc-1');
  assert.equal(aff.get('nope', 1002), null);
  assert.equal(aff.stats().hits, 1);
  assert.equal(aff.stats().misses, 1);
});

test('亲和表：TTL 到期后不再命中', () => {
  const aff = new ConversationAffinity({ ttlMs: 1000 });
  aff.set('k', 'acc', 0);
  assert.equal(aff.get('k', 500), 'acc');
  assert.equal(aff.get('k', 2000), null, '过期就该放手，否则一条老对话永远占着一个号');
});

test('亲和表：超过上限按 LRU 淘汰最久未用的', () => {
  const aff = new ConversationAffinity({ ttlMs: 60_000, max: 2 });
  aff.set('a', 'x', 0);
  aff.set('b', 'y', 1);
  aff.get('a', 2); // a 变新
  aff.set('c', 'z', 3); // 挤掉 b
  assert.equal(aff.get('a', 4), 'x');
  assert.equal(aff.get('c', 4), 'z');
  assert.equal(aff.get('b', 4), null);
});

test('dropFor 只在记的正是这个账号时才丢', () => {
  const aff = new ConversationAffinity({ ttlMs: 60_000 });
  aff.set('k', 'owner');
  // 并发请求已经把亲和改投到正确的主人了，这时别把正确记录删掉
  assert.equal(aff.dropFor('k', 'wrong-account'), false);
  assert.equal(aff.get('k'), 'owner');
  assert.equal(aff.dropFor('k', 'owner'), true);
  assert.equal(aff.get('k'), null);
  assert.equal(aff.stats().conflicts, 1);
});

test('亲和表能落盘并读回，accountId 已不在号池的条目被丢弃', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aff-'));
  const file = join(dir, 'affinity.json');
  try {
    const a = new ConversationAffinity({ ttlMs: 60_000, max: 10 });
    a.attach(file, {});
    a.set('keep', 'acc-1');
    a.set('gone', 'acc-deleted');
    a.close();
    assert.ok(existsSync(file), 'close() 应该强制写一次盘');

    const raw = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(Object.keys(raw.entries).length, 2);

    const b = new ConversationAffinity();
    const n = b.attach(file, { validIds: new Set(['acc-1']) });
    assert.equal(n, 1, '被删掉的账号不该恢复');
    assert.equal(b.get('keep'), 'acc-1');
    assert.equal(b.get('gone'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('落盘不写已过期的条目', () => {
  const aff = new ConversationAffinity({ ttlMs: 1000 });
  aff.set('old', 'acc', 0);
  aff.set('fresh', 'acc', 5000);
  const dump = aff.toJSON(5500);
  assert.ok(!('old' in dump.entries), '过期的没必要写进去');
  assert.ok('fresh' in dump.entries);
});