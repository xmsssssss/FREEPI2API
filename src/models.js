// 模型开放策略：决定哪些上游模型允许通过 /v1 对外暴露。
//
// 三档策略（settings.modelPolicy）：
//   free_only  默认。只开放「免费可用」的模型：free_unlimited / access=free。
//              premium_only 那 19 个需要钱包，放出去也只会 403 model_requires_credits。
//   all        全部开放（含 premium_only，前提是你有 premium credits）。
//   none       只开放手动勾选的（settings.modelOverrides 里为 true 的）。
//
// 逐模型覆盖（settings.modelOverrides）优先级最高：
//   true  → 强制开放（比如 free_only 下想偷偷开一个付费模型）
//   false → 强制关闭
//   未设置 → 跟随策略

export const MODEL_POLICIES = ['free_only', 'all', 'none'];
export const DEFAULT_POLICY = 'free_only';

/** 单条模型目录项是否「免费可用」。注意 free 是前缀匹配字段，access 才是权限档位。 */
export function isFreeModel(m) {
  if (!m) return false;
  if (m.free === true) return true;
  return m.access === 'free' || m.access === 'free_unlimited';
}

/** premium_only 需要钱包/付费额度，放出去只会失败。 */
export function needsPremium(m) {
  return m?.access === 'premium_only';
}

export function normalizePolicy(p) {
  return MODEL_POLICIES.includes(p) ? p : DEFAULT_POLICY;
}

/**
 * 某个模型当前是否对外可见。
 * @param {object} settings  store.settings
 * @param {object} m         目录项（{ id, free, access, unavailable }）
 * @returns {{enabled: boolean, reason: string}}
 */
export function modelState(settings, m) {
  if (!m || !m.id) return { enabled: false, reason: 'unknown' };
  const overrides = settings?.modelOverrides || {};
  const ov = overrides[m.id];

  if (ov === true) return { enabled: true, reason: '手动开启' };
  if (ov === false) return { enabled: false, reason: '手动关闭' };
  if (m.unavailable === true) return { enabled: false, reason: '上游已下架' };

  const policy = normalizePolicy(settings?.modelPolicy);
  if (policy === 'all') return { enabled: true, reason: '全部开放' };
  if (policy === 'none') return { enabled: false, reason: '策略：仅手动勾选' };
  // free_only
  if (isFreeModel(m)) return { enabled: true, reason: needsPremium(m) ? '免费档' : '免费' };
  return { enabled: false, reason: '需付费额度（premium_only）' };
}

export function modelEnabled(settings, m) {
  return modelState(settings, m).enabled;
}

/** 给 /v1/models 用：过滤出对外可见的模型。 */
export function filterVisible(models, settings) {
  return (models || []).filter((m) => modelState(settings, m).enabled);
}

/** 给后台用：每条带上 enabled/reason，方便 UI 直接渲染。 */
export function annotate(models, settings) {
  return (models || []).map((m) => {
    const st = modelState(settings, m);
    return {
      id: m.id,
      name: m.name || m.id,
      free: Boolean(m.free),
      access: m.access || null,
      section: m.section || null,
      usage_x: m.usage_x ?? null,
      stats_id: m.stats_id || null,
      unavailable: Boolean(m.unavailable),
      enabled: st.enabled,
      override: settings?.modelOverrides?.[m.id] === true ? true : settings?.modelOverrides?.[m.id] === false ? false : null,
      reason: st.reason,
    };
  });
}

/** 默认对外模型：优先 particle，其次第一个免费可用的。 */
export function pickDefaultModel(models, settings) {
  const visible = filterVisible(models, settings);
  if (!visible.length) return null;
  return visible.find((m) => m.id === 'particle')?.id || visible[0].id;
}
