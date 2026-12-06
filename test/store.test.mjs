// 存储层：请求明细拆到 requests.jsonl、异步落盘、老格式迁移、保留条数裁剪。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fp2a-store-'));
}

function rec(i, extra = {}) {
  return {
    ts: Date.now() + i,
    reqId: `req-${i}`,
    ok: true,
    model: 'particle',
    accountId: 'acc-1',
    accountLabel: '账号 1',
    keyId: 'k1',
    keyName: 'test',
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    costUsd: 0,
    ms: 100,
    stream: false,
    estimated: false,
    status: 200,
    error: null,
    errorMessage: null,
    phase: 'chat',
    endpoint: 'chat',
    ...extra,
  };
}

test('store：请求明细写进 requests.jsonl，不再进 store.json', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'store.json');
  const s = new Store(file).load();
  for (let i = 0; i < 5; i++) s.recordRequest(rec(i));
  s.close();

  assert.ok(fs.existsSync(file), 'store.json 应生成');
  const main = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal('requests' in main, false, 'store.json 里不该再有 requests 字段');

  const lines = fs
    .readFileSync(path.join(dir, 'requests.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  assert.equal(lines.length, 5, '5 条明细应都在 jsonl 里');
  assert.equal(lines.at(-1).reqId, 'req-4');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('store：重启后请求明细和统计都能读回来', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'store.json');
  const a = new Store(file).load();
  for (let i = 0; i < 3; i++) a.recordRequest(rec(i));
  a.close();

  const b = new Store(file).load();
  assert.equal(b.data.requests.length, 3, '明细应从 jsonl 读回来');
  assert.equal(b.stats.totals.requests, 3, '统计应在 store.json 里');
  assert.equal(b.stats.byModel.particle.requests, 3);
  assert.equal(b.data.schema, 3);
  b.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('store：老格式（requests 存在 store.json 里）自动迁移到 jsonl', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'store.json');
  // 造一个 v2 的老文件：requests 还在主文件里
  const legacy = {
    schema: 2,
    settings: {},
    accounts: [],
    keys: [],
    audit: [],
    requests: [rec(1), rec(2), rec(3)],
    stats: { since: 1, totals: {}, byDay: {}, byModel: {}, byAccount: {}, byKey: {} },
  };
  fs.writeFileSync(file, JSON.stringify(legacy));

  const s = new Store(file).load();
  assert.equal(s.data.requests.length, 3, '老明细应被读进内存');
  // 迁移要自己排上写盘（不能等下一次业务 save，否则磁盘上一直是老格式）
  await sleep(900);
  const mainEarly = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal('requests' in mainEarly, false, '启动后应主动把主文件重写成新格式');
  s.close();

  const main = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal('requests' in main, false, '迁移后 store.json 不该再有 requests');
  const jsonl = fs.readFileSync(path.join(dir, 'requests.jsonl'), 'utf8').trim().split('\n');
  assert.equal(jsonl.length, 3, '老明细应搬进 jsonl');
  assert.equal(JSON.parse(jsonl[0]).reqId, 'req-1');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('store：明细按 requestRetention 裁剪，文件也会压缩', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'store.json');
  const s = new Store(file).load();
  s.settings.requestRetention = 50; // 下限就是 50
  for (let i = 0; i < 600; i++) s.recordRequest(rec(i));
  s.close();

  assert.equal(s.data.requests.length, 50, '内存里只留最后 50 条');
  assert.equal(s.data.requests.at(-1).reqId, 'req-599');

  const lines = fs
    .readFileSync(path.join(dir, 'requests.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean);
  assert.ok(lines.length <= 200, `文件应被压缩到 4×保留数以内，实际 ${lines.length} 行`);
  const last = JSON.parse(lines.at(-1));
  assert.equal(last.reqId, 'req-599', '压缩后最新的那条不能丢');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('store：异步落盘不阻塞，稍后能看到文件', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'store.json');
  const s = new Store(file).load();
  s.settings.defaultModel = 'async-model';
  s.save();
  assert.equal(fs.existsSync(file), false, 'save() 是防抖的，此刻还不该有文件');
  await sleep(900);
  assert.ok(fs.existsSync(file), '400ms 后应已异步落盘');
  const main = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(main.settings.defaultModel, 'async-model');
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('store：中途 flush() 不会把 store 变成只读', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'store.json');
  const s = new Store(file).load();
  s.settings.defaultModel = 'first';
  s.save();
  await sleep(700);
  s.flush(); // 同步落一次
  s.settings.defaultModel = 'second';
  s.save();
  await sleep(700);
  const main = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(main.settings.defaultModel, 'second', 'flush 后 save 仍应生效');
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('store：坏文件会备份并重置，不炸掉启动', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'store.json');
  fs.writeFileSync(file, '{ this is not json');
  const s = new Store(file).load();
  assert.ok(s.data._loadError, '应记录解析错误');
  assert.equal(s.accounts.length, 0);
  const backups = fs.readdirSync(dir).filter((f) => f.includes('.broken-'));
  assert.equal(backups.length, 1, '坏文件应被备份一份');
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
