// 模型开放策略单测：纯函数，不联网。
import test from 'node:test';
import assert from 'node:assert/strict';
import { modelState, modelEnabled, filterVisible, annotate, pickDefaultModel, isFreeModel, normalizePolicy } from '../src/models.js';

const CAT = [
  { id: 'particle', free: true, access: 'free_unlimited' },
  { id: 'glm-5.3-flash', free: true, access: 'free_unlimited' },
  { id: 'solar-mini-4', free: false, access: 'free' }, // 走每日 credits，但不用付钱
  { id: 'solar-pro-4', free: false, access: 'premium_only' }, // 要钱包
  { id: 'gpt-6.2-astra', free: false, access: 'premium_only' },
];

test('free_only（默认）：只放免费档，premium_only 全挡', () => {
  const s = { modelPolicy: 'free_only', modelOverrides: {} };
  assert.deepEqual(filterVisible(CAT, s).map((m) => m.id), ['particle', 'glm-5.3-flash', 'solar-mini-4']);
  assert.equal(modelEnabled(s, CAT[3]), false);
  assert.match(modelState(s, CAT[3]).reason, /付费/);
});

test('策略缺失时按 free_only 处理（老数据也能用）', () => {
  assert.equal(normalizePolicy(undefined), 'free_only');
  assert.equal(normalizePolicy('nonsense'), 'free_only');
  assert.equal(modelEnabled({}, CAT[0]), true);
  assert.equal(modelEnabled({}, CAT[3]), false);
});

test('all：全部开放', () => {
  const s = { modelPolicy: 'all', modelOverrides: {} };
  assert.equal(filterVisible(CAT, s).length, 5);
});

test('none：只放手动勾选的', () => {
  const s = { modelPolicy: 'none', modelOverrides: { 'solar-pro-4': true } };
  assert.deepEqual(filterVisible(CAT, s).map((m) => m.id), ['solar-pro-4']);
});

test('覆盖优先于策略：true 强开、false 强关、null 跟随', () => {
  assert.equal(modelEnabled({ modelPolicy: 'free_only', modelOverrides: { 'solar-pro-4': true } }, CAT[3]), true);
  assert.equal(modelEnabled({ modelPolicy: 'all', modelOverrides: { particle: false } }, CAT[0]), false);
  assert.equal(modelEnabled({ modelPolicy: 'all', modelOverrides: {} }, CAT[0]), true);
  assert.equal(modelState({ modelPolicy: 'all', modelOverrides: { particle: false } }, CAT[0]).reason, '手动关闭');
});

test('上游下架（unavailable）默认不对外，但可以手动强开排查', () => {
  const m = { id: 'old-model', free: true, access: 'free_unlimited', unavailable: true };
  assert.equal(modelEnabled({ modelPolicy: 'free_only', modelOverrides: {} }, m), false);
  assert.match(modelState({ modelPolicy: 'free_only', modelOverrides: {} }, m).reason, /下架/);
  assert.equal(modelEnabled({ modelPolicy: 'free_only', modelOverrides: { 'old-model': true } }, m), true);
});

test('annotate：后台表格要拿到 enabled / override / reason', () => {
  const rows = annotate(CAT, { modelPolicy: 'none', modelOverrides: { particle: true, 'solar-pro-4': true } });
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId.particle.enabled, true);
  assert.equal(byId.particle.override, true);
  assert.equal(byId['solar-pro-4'].enabled, true);
  assert.equal(byId['glm-5.3-flash'].enabled, false);
  assert.equal(byId['glm-5.3-flash'].override, null);
  assert.ok(byId['glm-5.3-flash'].reason.length > 0);
});

test('pickDefaultModel 只在可见模型里挑，优先 particle', () => {
  assert.equal(pickDefaultModel(CAT, { modelPolicy: 'all', modelOverrides: {} }), 'particle');
  assert.equal(pickDefaultModel(CAT, { modelPolicy: 'none', modelOverrides: { 'solar-mini-4': true } }), 'solar-mini-4');
  assert.equal(pickDefaultModel(CAT, { modelPolicy: 'none', modelOverrides: {} }), null);
});

test('isFreeModel：free 标志与 access 档位都算', () => {
  assert.equal(isFreeModel({ free: true }), true);
  assert.equal(isFreeModel({ access: 'free' }), true);
  assert.equal(isFreeModel({ access: 'free_unlimited' }), true);
  assert.equal(isFreeModel({ free: false, access: 'premium_only' }), false);
  assert.equal(isFreeModel(null), false);
});
