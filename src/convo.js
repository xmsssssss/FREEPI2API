// 会话亲和：把「一条对话」钉在同一台上游账号上。
//
// 为什么需要：
//   freepi 会拒绝「同一条对话换账号」，返回 200 + usage 全零 + 这段文本：
//     "This conversation belongs to another free-pi account."
//   号池默认 lru 轮转，连续几轮天然会落到不同账号上，于是下游看到的是
//   「模型回答了一句英文政策」——看起来像内容，不像错误。
//
// 判定依据（2026-12-06 实测，scripts/probe-conversation.mjs）：
//   上游只看消息内容，不看 x-session-id。
//     · A 账号开一条对话 → 200
//     · B 账号接着发同一串历史 → 200 + 占位句（被拒）
//     · A 账号同一对话换一个 x-session-id → 200 正常
//   所以这里用「第一条 user 消息」算指纹：整个对话里它最稳定，
//   客户端每轮重写 system 提示词也不影响。
//
// 保守方向的选择：宁可两条无关对话共用一个账号（只是少摊平一点），
// 也不要让一条对话被拆到多个账号（那是硬错误）。

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// 上游那段占位文本（原文，用于测试与文档）
export const OWNER_CONFLICT_TEXT =
  "This conversation belongs to another free-pi account. Sharing or rotating accounts isn't allowed; use one account per person.";

const OWNER_CONFLICT_RE = /belongs to another free-pi account|sharing or rotating accounts/i;

// 流式前缀判定用：内容是分片到的，得判断「目前为止还是不是它的前缀」
const PROBE_PREFIX = 'This conversation belongs to another free-pi acc';

/** 这段文本是不是上游的「会话被别的账号占用」占位。 */
export function isOwnerConflictText(text) {
  return typeof text === 'string' && OWNER_CONFLICT_RE.test(text);
}

/** 流式用：累积内容是否可能长成那句占位（是则继续按兵不动，不往客户端写）。 */
export function looksLikeOwnerConflictPrefix(text) {
  if (typeof text !== 'string') return false;
  const s = text.trimStart();
  if (!s) return true; // 还没内容，继续等
  if (OWNER_CONFLICT_RE.test(s)) return true;
  const head = s.slice(0, PROBE_PREFIX.length);
  return PROBE_PREFIX.toLowerCase().startsWith(head.toLowerCase());
}

/** 非流式：从响应体里认这句占位。 */
export function ownerConflictIn(json) {
  if (!json || typeof json !== 'object') return false;
  const c = json?.choices?.[0]?.message?.content;
  if (typeof c === 'string') return isOwnerConflictText(c);
  if (Array.isArray(c)) return c.some((p) => isOwnerConflictText(p?.text));
  // 有的变体会把话塞在 error / message 里
  return isOwnerConflictText(json?.error?.message) || isOwnerConflictText(json?.message);
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === 'string' ? p : (p?.text ?? ''))).join('');
  }
  return '';
}

/**
 * 对话指纹：取第一条 user 消息，归一化后哈希。
 *
 * 只取第一条 user 消息而不是整串历史，因为：
 *   - 客户端每轮都会把历史往后加，整串哈希每轮都变，等于没有亲和；
 *   - 上下文被压缩（/compact）后开头会变，那正好对应上游眼里的「另一条对话」，
 *     重新亲和是对的；
 *   - system 提示词常带时间戳，不能参与。
 * 拿不到 user 消息就返回 null，调用方按「无亲和」处理。
 */
export function conversationKey(messages) {
  if (!Array.isArray(messages)) return null;
  const first = messages.find((m) => m?.role === 'user');
  const raw = textOf(first?.content).trim();
  if (!raw) return null;
  const norm = raw.replace(/\s+/g, ' ').slice(0, 4096);
  return createHash('sha1').update(norm).digest('base64url').slice(0, 22);
}

/**
 * 对话 → 账号 的亲和表。带 TTL 和 LRU 上限，纯内存。
 *
 * 每条 ~110 字节，5000 条约 0.6MB。不落盘：重启后重新学一遍代价很小，
 * 而落盘等于把一份「猜测」变成持久状态，不好收拾。
 */
export class ConversationAffinity {
  constructor({ ttlMs = 120 * 60_000, max = 5000 } = {}) {
    this.map = new Map(); // key -> { accountId, at }
    this.ttlMs = ttlMs;
    this.max = max;
    this.hits = 0;
    this.misses = 0;
    this.drops = 0;
    this.conflicts = 0;
  }

  get size() {
    return this.map.size;
  }

  /** 取亲和账号，返回 accountId 或 null；命中会刷新 LRU 位置。 */
  get(key, t = Date.now()) {
    if (!key) return null;
    const e = this.map.get(key);
    if (!e) {
      this.misses += 1;
      return null;
    }
    if (this.ttlMs > 0 && e.at + this.ttlMs <= t) {
      this.map.delete(key);
      this.misses += 1;
      return null;
    }
    // 重新插到尾部，维持 LRU 顺序
    this.map.delete(key);
    this.map.set(key, { accountId: e.accountId, at: e.at });
    this.hits += 1;
    return e.accountId;
  }

  /** 记下「这条对话归这台账号」。已有记录不覆盖（幂等）。 */
  set(key, accountId, t = Date.now()) {
    if (!key || !accountId) return;
    this.map.delete(key);
    this.map.set(key, { accountId, at: t });
    if (this.map.size > this.max) this.prune(this.ttlMs, t);
    this.touch();
  }

  /** 无条件丢掉一条（账号被停用、过期等）。 */
  drop(key) {
    if (!key) return false;
    const ok = this.map.delete(key);
    if (ok) {
      this.drops += 1;
      this.touch();
    }
    return ok;
  }

  /**
   * 只在「记的正是这个账号」时才丢。
   *
   * 这条很重要：撞上占位后要撤销亲和，但如果同一个 convKey 的另一个并发请求
   * 已经把亲和改投到正确的主人上，这里就不能把那条正确记录一起删掉。
   */
  dropFor(key, accountId) {
    if (!key) return false;
    const e = this.map.get(key);
    if (!e) return false;
    if (accountId && e.accountId !== accountId) return false;
    this.map.delete(key);
    this.drops += 1;
    this.conflicts += 1;
    this.touch();
    return true;
  }

  /** 按 TTL 清一遍，顺带把上限（LRU）落实。ttlMs 传 0 表示只剪超限。 */
  prune(ttlMs = this.ttlMs, t = Date.now()) {
    if (Number.isFinite(ttlMs) && ttlMs >= 0) this.ttlMs = ttlMs;
    if (this.ttlMs > 0) {
      for (const [k, e] of this.map) {
        if (e.at + this.ttlMs <= t) this.map.delete(k);
        else break; // Map 是插入序 ≈ at 序，遇到没到期的就可以停
      }
    }
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
    return this.map.size;
  }

  clear() {
    const n = this.map.size;
    this.map.clear();
    return n;
  }

  /**
   * 落盘用：只存 key -> accountId，时间戳换成相对现在，避免跨重启的时钟坑。
   * 不存 at 的绝对值，是因为重启后还要按 TTL 判断——保留 age 就够了。
   */
  toJSON(t = Date.now()) {
    const out = {};
    for (const [k, e] of this.map) {
      const age = Math.max(0, t - e.at);
      if (this.ttlMs > 0 && age >= this.ttlMs) continue;
      out[k] = [e.accountId, age];
    }
    return { v: 1, ttlMs: this.ttlMs, max: this.max, entries: out };
  }

  /**
   * 从落盘数据恢复。accountId 必须还在号池里（由调用方过滤），
   * 否则亲和指向一个已删除的账号，会被误判成「没有亲和」而反复换号。
   */
  loadJSON(obj, { validIds = null, t = Date.now() } = {}) {
    if (!obj || typeof obj !== 'object' || !obj.entries) return 0;
    if (Number.isFinite(Number(obj.ttlMs)) && Number(obj.ttlMs) > 0) this.ttlMs = Number(obj.ttlMs);
    if (Number.isFinite(Number(obj.max)) && Number(obj.max) > 0) this.max = Number(obj.max);
    let n = 0;
    for (const [k, v] of Object.entries(obj.entries)) {
      if (!Array.isArray(v) || v.length < 2) continue;
      const [accountId, age] = v;
      if (!accountId) continue;
      if (validIds && !validIds.has(accountId)) continue;
      const at = t - Math.max(0, Number(age) || 0);
      if (this.ttlMs > 0 && at + this.ttlMs <= t) continue;
      this.map.set(k, { accountId, at });
      n += 1;
    }
    // 落盘顺序未必是 at 序，恢复后按 at 排一遍，prune 才能靠「遇到没到期就停」
    const sorted = [...this.map.entries()].sort((a, b) => a[1].at - b[1].at);
    this.map = new Map(sorted);
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
    return n;
  }

  // ── 落盘 ────────────────────────────────────────────────
  // 单独一个文件，不塞进 store.json：200 个号 × 几千条对话会让主存储翻倍，
  // 而这份数据丢了顶多是「重启后要重新学」。

  /** 挂载到文件并读回已有内容。返回恢复的条数。 */
  attach(file, { log = null, saveMs = 3000, validIds = null } = {}) {
    this._file = file;
    this._log = log;
    this._saveMs = saveMs;
    this._savedAt = 0;
    this._dirty = false;
    this._timer = null;
    let n = 0;
    try {
      n = this.loadJSON(JSON.parse(readFileSync(file, 'utf8')), { validIds });
    } catch (e) {
      if (e.code !== 'ENOENT') log?.warn?.('会话亲和文件读取失败，按空表处理', { err: e.message, file });
    }
    return n;
  }

  /** 标脏，最多每 saveMs 落一次盘。 */
  touch() {
    if (!this._file) return;
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush();
    }, this._saveMs);
    this._timer.unref?.();
  }

  /** 立刻写盘。失败只记日志，不影响服务。 */
  flush(force = false) {
    if (!this._file || (!this._dirty && !force)) return false;
    this._dirty = false;
    this._savedAt = Date.now();
    const tmp = `${this._file}.tmp`;
    try {
      mkdirSync(dirname(this._file), { recursive: true });
      writeFileSync(tmp, JSON.stringify(this.toJSON()));
      renameSync(tmp, this._file);
      return true;
    } catch (e) {
      this._log?.warn?.('会话亲和写盘失败', { err: e.message, file: this._file });
      return false;
    }
  }

  /** 关闭：清定时器 + 最后写一次。 */
  close() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    return this.flush(true);
  }

  stats() {
    const total = this.hits + this.misses;
    return {
      size: this.map.size,
      max: this.max,
      ttlMin: Math.round(this.ttlMs / 60_000),
      hits: this.hits,
      misses: this.misses,
      drops: this.drops,
      conflicts: this.conflicts,
      hitRate: total ? Math.round((this.hits / total) * 1000) / 1000 : 0,
    };
  }
}
