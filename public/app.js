// freepi2api 控制台（零构建、原生 JS）
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtNum = (n) => {
  const v = Number(n || 0);
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e4) return (v / 1e3).toFixed(1) + 'k';
  return String(v);
};
const fmtTime = (ts) => (ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—');
// 上游成本：0 表示免费模型（不是缺数据），很小时用科学计数免得全变 0.0000
const fmtUsd = (n) => {
  const v = Number(n || 0);
  if (!v) return '0';
  if (v < 1e-4) return '$' + v.toExponential(1).replace('e-', 'e-');
  if (v < 1) return '$' + v.toFixed(4);
  return '$' + v.toFixed(2);
};
const fmtClock = (ts) => (ts ? new Date(ts).toLocaleTimeString('zh-CN', { hour12: false }) : '—');
const fmtAgo = (ts) => {
  if (!ts) return '从未';
  const d = Date.now() - ts;
  if (d < 5000) return '刚刚';
  if (d < 60000) return Math.floor(d / 1000) + 's 前';
  if (d < 3600000) return Math.floor(d / 60000) + 'm 前';
  if (d < 86400000) return Math.floor(d / 3600000) + 'h 前';
  return Math.floor(d / 86400000) + 'd 前';
};
const fmtDur = (ms) => {
  if (!ms || ms <= 0) return '—';
  const s = Math.ceil(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm' + (s % 60 ? (s % 60) + 's' : '');
  return Math.floor(m / 60) + 'h' + (m % 60 ? (m % 60) + 'm' : '');
};

function toast(msg, type = 'ok') {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok) {
    const msg = json?.error?.message || `${res.status} ${res.statusText}`;
    const err = new Error(msg);
    err.status = res.status;
    err.code = json?.error?.code;
    throw err;
  }
  return json;
}

const state = {
  view: 'overview',
  me: null,
  overview: null,
  accounts: [],
  pool: [],
  keys: [],
  models: [],
  stats: null,
  requests: [],
  settings: null,
  logs: [],
  logLive: true,
  logPaused: false,
  device: null,
  connect: null,
  modelMeta: null,
  usageDays: 7,
  debugResult: null,
  ai: null,
  aiHealth: null,
  aiDiag: null,
  aiErrorItems: [],
  aiErrorGroups: [],
  aiToken: '',
  aiSelftest: null,
  busy: false,
};

const VIEWS = [
  { id: 'overview', label: '概览', ico: '◈' },
  { id: 'accounts', label: '账号池', ico: '☷' },
  { id: 'models', label: '模型', ico: '◍' },
  { id: 'keys', label: 'API Keys', ico: '⚿' },
  { id: 'usage', label: '用量统计', ico: '▤' },
  { id: 'ai', label: 'AI 接口', ico: '✦' },
  { id: 'logs', label: '实时日志', ico: '⌘' },
  { id: 'settings', label: '设置', ico: '⚙' },
];

// ── 登录 ──────────────────────────────────────────────────
function renderLogin(needsSetup = false) {
  $('#app').innerHTML = `
  <div class="login-wrap">
    <div class="card login-card">
      <div class="card-body" style="padding:26px">
        <div class="brand" style="justify-content:center">
          <div class="logo">f</div>
          <div><b>freepi2api</b><span>控制台</span></div>
        </div>
        <form data-form="${needsSetup ? 'setup' : 'login'}" style="display:flex;flex-direction:column;gap:12px;margin-top:8px">
          <label class="field">${needsSetup ? '设置管理员密码' : '管理员密码'}
            <input type="password" id="pw" autofocus autocomplete="current-password" placeholder="至少 6 位" />
          </label>
          ${needsSetup ? `<label class="field">确认密码<input type="password" id="pw2" autocomplete="new-password" /></label>` : ''}
          <button class="btn primary" type="submit" style="justify-content:center">${needsSetup ? '创建并登录' : '登录'}</button>
          <div class="hint">${needsSetup ? '首次使用，请设置后台密码。' : '密码在首次启动时打印在控制台，可用 ADMIN_PASSWORD 环境变量指定。'}</div>
        </form>
      </div>
    </div>
  </div>`;
}

// ── 主框架 ────────────────────────────────────────────────
function renderShell() {
  const v = VIEWS.find((x) => x.id === state.view) || VIEWS[0];
  const ov = state.overview;
  const ready = ov?.accounts?.ready ?? 0;
  const total = ov?.accounts?.enabled ?? 0;
  const dotCls = ready > 0 ? 'ok' : total > 0 ? 'warn' : 'bad';

  $('#app').innerHTML = `
  <aside class="sidebar">
    <div class="brand"><div class="logo">f</div><div><b>freepi2api</b><span>OpenAI 兼容网关</span></div></div>
    ${VIEWS.map(
      (x) => `<button class="nav-item ${x.id === v.id ? 'active' : ''}" data-act="nav" data-view="${x.id}">
                <span class="ico">${x.ico}</span><span>${x.label}</span>
                ${x.id === 'accounts' ? `<span class="badge">${ready}/${total}</span>` : ''}
                ${x.id === 'keys' ? `<span class="badge">${ov?.keys ?? 0}</span>` : ''}
              </button>`,
    ).join('')}
    <div class="sidebar-footer">
      <div><span class="dot ${dotCls}"></span>${ready} 个账号可用</div>
      <div style="margin-top:4px">client-version ${esc(ov?.catalog?.clientVersion || '—')}</div>
    </div>
  </aside>
  <div class="main">
    <header class="topbar">
      <h1>${v.label}</h1>
      <span class="hint" id="topbar-sub"></span>
      <div class="spacer"></div>
      <span class="hint">排队 ${ov?.waiting ?? 0}</span>
      <button class="btn sm ghost" data-act="refresh">刷新</button>
      <button class="btn sm ghost" data-act="logout">退出</button>
    </header>
    <main class="content" id="view-root"><div class="empty">加载中…</div></main>
  </div>`;
}

// ── 概览 ──────────────────────────────────────────────────
function viewOverview() {
  const ov = state.overview;
  if (!ov) return `<div class="empty">加载中…</div>`;
  const t = ov.today;
  const rate = t.requests ? Math.round((t.ok / t.requests) * 1000) / 10 : null;
  const models = state.models || [];
  // 概览只列「现在真的对外可用」的模型（策略 + 覆盖算完的结果）
  const freeModels = models.filter((m) => m.enabled !== false);
  // 概览只列前 30 个（200 个号时整表重绘会卡），其余去「账号池」页看
  const POOL_PREVIEW = 30;
  const allPool = (ov.accounts.pool || [])
    .slice()
    .sort((a, b) => (a.state === 'ready' ? -1 : 1) - (b.state === 'ready' ? -1 : 1));
  const poolRows = allPool
    .slice(0, POOL_PREVIEW)
    .map(
      (a) => `<tr>
        <td>${esc(a.label)}${a.note ? `<div class="hint">${esc(a.note)}</div>` : ''}</td>
        <td>${stateChip(a.state)}</td>
        <td class="num">${a.credits != null ? fmtNum(a.credits) : '—'}</td>
        <td class="num">${a.state === 'cooling' ? fmtDur(a.cooldownLeftMs) : '—'}</td>
        <td class="num">${a.dayCount || 0}</td>
        <td class="mono hint">${esc(a.lastLimit || '')}</td>
        <td class="hint">${fmtAgo(a.lastUsedAt)}</td>
      </tr>`,
    )
    .join('');

  return `
  <div class="grid k4">
    <div class="stat accent"><div class="label">今日请求</div><div class="value">${fmtNum(t.requests)}</div>
      <div class="hint">成功 ${fmtNum(t.ok)} · 失败 ${fmtNum(t.errors)}</div></div>
    <div class="stat"><div class="label">今日 Tokens</div><div class="value">${fmtNum(t.promptTokens + t.completionTokens)}</div>
      <div class="hint">入 ${fmtNum(t.promptTokens)} / 出 ${fmtNum(t.completionTokens)}</div></div>
    <div class="stat"><div class="label">今日上游成本</div><div class="value">${fmtUsd(t.costUsd)}</div>
      <div class="hint">累计 ${fmtUsd(ov.totals.costUsd)} · 免费模型不计</div></div>
    <div class="stat ${rate != null && rate < 80 ? 'warn' : 'ok'}"><div class="label">成功率</div>
      <div class="value">${rate == null ? '—' : rate + '%'}</div>
      <div class="hint">累计 ${fmtNum(ov.totals.requests)} 次请求</div></div>
    <div class="stat ${ov.accounts.ready ? '' : 'warn'}"><div class="label">可用账号</div>
      <div class="value">${ov.accounts.ready}<span class="hint" style="font-size:14px"> / ${ov.accounts.total}</span></div>
      <div class="hint">冷却 ${ov.accounts.cooling} · 占用 ${ov.accounts.busy} · 停用 ${ov.accounts.disabled} · 过期 ${ov.accounts.expired}${ov.accounts.queue ? ` · <b>排队 ${ov.accounts.queue}</b>` : ''}</div></div>
  </div>

  <div class="grid k2">
    <div class="card">
      <div class="card-head"><h2>号池状态</h2><span class="sub">每号严格 1 并发${allPool.length > POOL_PREVIEW ? ` · 只列前 ${POOL_PREVIEW}/${allPool.length} 个` : ''}</span>
        <div class="spacer"></div><button class="btn sm ghost" data-act="nav" data-view="accounts">管理</button></div>
      <div class="card-body tight table-wrap">
        <table>
          <thead><tr><th>账号</th><th>状态</th><th class="right">额度</th><th class="right">冷却</th><th class="right">今日</th><th>限制</th><th>最近使用</th></tr></thead>
          <tbody>${poolRows || `<tr><td colspan="6"><div class="empty">还没有账号，去「账号池」用 GitHub 登录添加</div></td></tr>`}</tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>模型目录</h2><span class="sub">${models.length} 个 · client-version ${esc(ov.catalog.clientVersion || '—')}</span></div>
      <div class="card-body">
        <div class="hint" style="margin-bottom:10px">默认模型 <b class="mono">${esc(ov.catalog.defaultModel || '—')}</b> · 倍率越高越烧额度（1x 最省）</div>
        <div class="row" style="gap:6px;max-height:190px;overflow:auto">
          ${freeModels
            .slice(0, 40)
            .map((m) => `<span class="chip ${m.free ? 'ok' : ''}" title="${esc(m.statsId || '')}">${esc(m.displayName || m.id)}${m.usageX ? ' · ' + esc(m.usageX) + 'x' : ''}</span>`)
            .join('') || '<span class="hint">目录为空（上游未连通）</span>'}
        </div>
      </div>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>在线调试</h2><span class="sub">直接经号池打一发，验证链路</span></div>
    <div class="card-body">
      <form data-form="debug" class="row" style="align-items:flex-start">
        <label class="field" style="flex:0 0 220px">模型
          <select id="dbg-model">
            ${models.map((m) => `<option value="${esc(m.id)}" ${m.id === (ov.catalog.defaultModel || '') ? 'selected' : ''}>${esc(m.displayName || m.id)}</option>`).join('') || '<option value="">—</option>'}
          </select>
        </label>
        <label class="field flex1">提示词
          <input type="text" id="dbg-prompt" value="用一句话介绍你自己" />
        </label>
        <button class="btn primary" type="submit" style="margin-top:18px" ${ov.accounts.ready ? '' : 'disabled'}>发送</button>
      </form>
      ${state.debugResult ? `<div class="code-box" style="margin-top:12px;white-space:pre-wrap">${esc(state.debugResult)}</div>` : ''}
    </div>
  </div>`;
}

function stateChip(s) {
  const map = {
    ready: ['ok', '可用'],
    busy: ['busy', '占用中'],
    cooling: ['warn', '冷却中'],
    disabled: ['mute', '已停用'],
    expired: ['bad', 'Token 过期'],
  };
  const [cls, label] = map[s] || ['mute', s || '未知'];
  return `<span class="chip ${cls}">${label}</span>`;
}

// ── 账号池 ────────────────────────────────────────────────
function viewAccounts() {
  const rows = state.accounts
    .map((a) => {
      const pool = state.pool.find((p) => p.id === a.id) || {};
      const credits = a.me?.remaining_credits_today ?? a.me?.credits_remaining ?? null;
      return `<tr>
      <td><input type="checkbox" name="acc" value="${a.id}" /></td>
      <td>
        <div><b>${esc(a.label)}</b></div>
        <div class="hint">${esc(a.masked)} · ${esc(a.source || '')}${a.note ? ' · ' + esc(a.note) : ''}${a.proxyPort ? ` · 出口 :${a.proxyPort}${a.proxyNode ? ' ' + esc(String(a.proxyNode).slice(0, 18)) : ''}` : ''}</div>
      </td>
      <td>${stateChip(pool.state)}</td>
      <td class="num">${credits != null ? fmtNum(credits) : '—'}</td>
      <td class="num">${pool.state === 'cooling' ? fmtDur(pool.cooldownLeftMs) : '—'}</td>
      <td class="num" title="今天这个号被用了多少次（拟人化：单号日上限）">${pool.dayCount || 0}</td>
      <td class="mono hint">${esc(pool.lastLimit || a.lastLimit || '')}</td>
      <td class="hint" title="${esc(a.lastError?.message || '')}">${esc((a.lastError?.message || '').slice(0, 42))}</td>
      <td class="hint nowrap">${fmtAgo(a.lastUsedAt)}</td>
      <td class="hint nowrap">${a.expiresAt ? new Date(a.expiresAt).toLocaleDateString('zh-CN') : '—'}</td>
      <td class="nowrap">
        <button class="btn sm ghost" data-act="test-acc" data-id="${a.id}">查额度</button>
        <button class="btn sm ghost" data-act="priority-acc" data-id="${a.id}" data-priority="${a.priority || 0}" title="优先级，仅 strategy=priority 时生效">P${a.priority || 0}</button>
        <button class="btn sm ghost" data-act="reset-acc" data-id="${a.id}">重置会话</button>
        <button class="btn sm ghost" data-act="toggle-acc" data-id="${a.id}">${a.enabled ? '停用' : '启用'}</button>
        <button class="btn sm danger" data-act="del-acc" data-id="${a.id}">删除</button>
      </td>
    </tr>`;
    })
    .join('');

  return `
  <div class="card">
    <div class="card-head">
      <h2>账号池</h2><span class="sub">${state.accounts.length} 个 · 策略 ${esc(state.settings?.poolStrategy || 'lru')}</span>
      <div class="spacer"></div>
      <button class="btn primary sm" data-act="connect-acc">＋ 浏览器连接</button>
      <button class="btn sm" data-act="add-acc">GitHub 设备码</button>
      <button class="btn sm" data-act="import-acc">导入</button>
      <button class="btn sm" data-act="export-acc">导出</button>
    </div>
    <div class="card-body tight table-wrap">
      <table>
        <thead><tr>
          <th style="width:28px"><input type="checkbox" data-act="check-all" /></th>
          <th>账号</th><th>状态</th><th class="right">今日额度</th><th class="right">冷却</th><th class="right">今日次数</th><th>限制</th>
          <th>最近错误</th><th>最近使用</th><th>Token 到期</th><th>操作</th>
        </tr></thead>
        <tbody>${rows || `<tr><td colspan="11"><div class="empty">空号池。点右上「＋ 浏览器连接」（浏览器里已登录 freepi.ai 就一步）或「GitHub 设备码」。</div></td></tr>`}</tbody>
      </table>
    </div>
    <div class="card-body" style="border-top:1px solid var(--line-soft)">
      <div class="row">
        <span class="hint">批量：</span>
        <button class="btn sm" data-act="bulk" data-bulk="enable">启用</button>
        <button class="btn sm" data-act="bulk" data-bulk="disable">停用</button>
        <button class="btn sm" data-act="bulk" data-bulk="clear-cooldown">清冷却</button>
        <button class="btn sm danger" data-act="bulk" data-bulk="delete">删除</button>
        <div class="spacer flex1"></div>
        <span class="hint">导出默认含 JWT；分享前请用「导出（不含密钥）」</span>
        <button class="btn sm ghost" data-act="export-acc-safe">导出（不含密钥）</button>
      </div>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>号池调度说明</h2></div>
    <div class="card-body hint" style="line-height:1.9">
      · 上游 <b>单账号单并发</b>：同一账号第二条并发会被 429 <span class="mono">concurrent</span> 拒绝，所以这里每号一把锁。<br />
      · <span class="mono">concurrent_session</span>（409/429）＝ 每个账号最多 4 个会话坑被占，代理会自动 <span class="mono">POST /session/reset</span> 抢回并换 sessionId。<br />
      · <span class="mono">hourly_ceiling</span> 按小时计，刷广告解不开，只能换号 —— 这是号池存在的唯一理由。<br />
      · <span class="mono">ads_required</span>：上游按 session 统计广告曝光，代理会在每次请求前按 TTL 自动补曝光（默认 ${esc(state.settings?.adImpressionTtlSec ?? 900)}s）。<br />
      · 冷却时间全部可在「设置 → 冷却」调整。
    </div>
  </div>`;
}

// ── API Keys ──────────────────────────────────────────────
function viewKeys() {
  const rows = state.keys
    .map(
      (k) => `<tr>
      <td><b>${esc(k.name)}</b><div class="hint mono">${esc(k.prefix)}…</div></td>
      <td>${k.enabled ? '<span class="chip ok">启用</span>' : '<span class="chip mute">停用</span>'}</td>
      <td class="hint">${k.allowedModels?.length ? k.allowedModels.map(esc).join(', ') : '全部'}</td>
      <td class="num">${k.rpm || '∞'}</td>
      <td class="num">${k.dailyTokenQuota ? fmtNum(k.dailyTokenQuota) : '∞'}</td>
      <td class="num">${fmtNum(k.tokensToday)}</td>
      <td class="num">${fmtNum(k.totalRequests)}</td>
      <td class="hint nowrap">${fmtAgo(k.lastUsedAt)}</td>
      <td class="nowrap">
        <button class="btn sm ghost" data-act="toggle-key" data-id="${k.id}">${k.enabled ? '停用' : '启用'}</button>
        <button class="btn sm danger" data-act="del-key" data-id="${k.id}">删除</button>
      </td>
    </tr>`,
    )
    .join('');

  return `
  <div class="card">
    <div class="card-head"><h2>创建 API Key</h2><span class="sub">对外用 Bearer 调用</span></div>
    <div class="card-body">
      <form data-form="key">
        <div class="field-grid">
          <label class="field">名称<input type="text" id="k-name" placeholder="例如 cursor / hermes" /></label>
          <label class="field">允许模型（逗号分隔，留空=全部）<input type="text" id="k-models" placeholder="particle, deepseek-v4.1-flash" /></label>
          <label class="field">RPM 限制（0=不限）<input type="number" id="k-rpm" value="0" min="0" /></label>
          <label class="field">每日 Token 配额（0=不限）<input type="number" id="k-quota" value="0" min="0" /></label>
        </div>
        <div class="row end" style="margin-top:12px"><button class="btn primary" type="submit">创建</button></div>
      </form>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>已有 Key</h2><span class="sub">${state.keys.length} 个</span></div>
    <div class="card-body tight table-wrap">
      <table>
        <thead><tr><th>名称</th><th>状态</th><th>模型</th><th class="right">RPM</th><th class="right">日配额</th>
          <th class="right">今日 tokens</th><th class="right">请求数</th><th>最近使用</th><th>操作</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="9"><div class="empty">还没有 Key，创建一个就能对外提供 OpenAI 接口了</div></td></tr>`}</tbody>
      </table>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>接入示例</h2></div>
    <div class="card-body">
      <div class="code-box">export OPENAI_BASE_URL=http://${esc(location.host)}/v1
export OPENAI_API_KEY=fp-xxxxxxxx</div>
      <div class="code-box" style="margin-top:10px">curl http://${esc(location.host)}/v1/chat/completions \\
  -H "Authorization: Bearer fp-xxxxxxxx" -H "Content-Type: application/json" \\
  -d '{"model":"particle","messages":[{"role":"user","content":"hi"}],"stream":true}'</div>
    </div>
  </div>`;
}

// ── 用量 ──────────────────────────────────────────────────
function viewUsage() {
  const st = state.stats;
  if (!st) return `<div class="empty">加载中…</div>`;
  const series = st.series || [];
  return `
  <div class="card">
    <div class="card-head">
      <h2>每日用量</h2>
      <div class="spacer"></div>
      ${[7, 14, 30].map((d) => `<button class="btn sm ${state.usageDays === d ? 'primary' : 'ghost'}" data-act="usage-range" data-days="${d}">${d} 天</button>`).join('')}
    </div>
    <div class="card-body">
      <canvas class="chart" id="chart"></canvas>
      <div class="row" style="margin-top:10px;gap:16px">
        <span class="hint"><span class="chip" style="border-color:#2f5b9e">■</span> 输入 tokens</span>
        <span class="hint"><span class="chip" style="border-color:#2e7a67">■</span> 输出 tokens</span>
        <span class="hint">累计 ${fmtNum(st.totals.promptTokens + st.totals.completionTokens)} tokens / ${fmtNum(st.totals.requests)} 请求</span>
      </div>
    </div>
  </div>

  <div class="grid k2">
    <div class="card">
      <div class="card-head"><h2>按模型</h2></div>
      <div class="card-body tight table-wrap">
        <table><thead><tr><th>模型</th><th class="right">请求</th><th class="right">入</th><th class="right">出</th><th class="right">成本</th><th class="right">错误</th></tr></thead>
        <tbody>${(st.byModel || []).map((m) => `<tr><td class="mono">${esc(m.model)}</td><td class="num">${fmtNum(m.requests)}</td>
          <td class="num">${fmtNum(m.promptTokens)}</td><td class="num">${fmtNum(m.completionTokens)}</td>
          <td class="num">${fmtUsd(m.costUsd)}</td>
          <td class="num">${m.errors ? `<span style="color:var(--bad)">${m.errors}</span>` : 0}</td></tr>`).join('') || '<tr><td colspan="6"><div class="empty">暂无</div></td></tr>'}</tbody></table>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h2>按账号</h2></div>
      <div class="card-body tight table-wrap">
        <table><thead><tr><th>账号</th><th class="right">请求</th><th class="right">入</th><th class="right">出</th><th class="right">成本</th><th class="right">错误</th></tr></thead>
        <tbody>${(st.byAccount || []).map((a) => `<tr><td>${esc(a.label)}</td><td class="num">${fmtNum(a.requests)}</td>
          <td class="num">${fmtNum(a.promptTokens)}</td><td class="num">${fmtNum(a.completionTokens)}</td>
          <td class="num">${fmtUsd(a.costUsd)}</td>
          <td class="num">${a.errors ? `<span style="color:var(--bad)">${a.errors}</span>` : 0}</td></tr>`).join('') || '<tr><td colspan="6"><div class="empty">暂无</div></td></tr>'}</tbody></table>
      </div>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>按 Key</h2></div>
    <div class="card-body tight table-wrap">
      <table><thead><tr><th>Key</th><th class="right">请求</th><th class="right">tokens</th><th class="right">错误</th></tr></thead>
      <tbody>${(st.byKey || []).map((k) => `<tr><td>${esc(k.name)}</td><td class="num">${fmtNum(k.requests)}</td>
        <td class="num">${fmtNum(k.promptTokens + k.completionTokens)}</td><td class="num">${k.errors || 0}</td></tr>`).join('') || '<tr><td colspan="4"><div class="empty">暂无</div></td></tr>'}</tbody></table>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>最近请求</h2><span class="sub">最近 ${state.requests.length} 条</span></div>
    <div class="card-body tight table-wrap">
      <table><thead><tr><th>时间</th><th>模型</th><th>账号</th><th>Key</th><th class="right">入</th><th class="right">出</th><th class="right">成本</th><th class="right">耗时</th><th>流</th><th>结果</th></tr></thead>
      <tbody>${state.requests.map((r) => `<tr>
        <td class="mono hint nowrap">${fmtClock(r.ts)}</td>
        <td class="mono">${esc(r.model)}</td>
        <td class="hint">${esc(r.accountLabel || '—')}</td>
        <td class="hint">${esc(r.keyName || '—')}</td>
        <td class="num">${fmtNum(r.promptTokens)}</td>
        <td class="num">${fmtNum(r.completionTokens)}</td>
        <td class="num">${fmtUsd(r.costUsd)}</td>
        <td class="num">${r.ms ? (r.ms / 1000).toFixed(1) + 's' : '—'}</td>
        <td class="hint">${r.stream ? '✓' : ''}</td>
        <td>${r.ok ? '<span class="chip ok">ok</span>' : '<span class="chip bad">fail</span>'}${r.estimated ? ' <span class="chip mute">估</span>' : ''}</td>
      </tr>`).join('') || '<tr><td colspan="9"><div class="empty">暂无请求</div></td></tr>'}</tbody></table>
    </div>
  </div>`;
}

function drawChart() {
  const cv = $('#chart');
  if (!cv || !state.stats) return;
  const series = state.stats.series || [];
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth;
  const h = 180;
  cv.width = w * dpr;
  cv.height = h * dpr;
  const ctx = cv.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const pad = { l: 44, r: 8, t: 10, b: 22 };
  const iw = Math.max(10, w - pad.l - pad.r);
  const ih = h - pad.t - pad.b;
  const max = Math.max(1, ...series.map((s) => (s.promptTokens || 0) + (s.completionTokens || 0)));
  const n = Math.max(1, series.length);
  const bw = Math.max(2, Math.min(28, (iw / n) * 0.62));

  ctx.strokeStyle = '#1b2029';
  ctx.fillStyle = '#6b7688';
  ctx.font = '10px ui-monospace, monospace';
  for (let i = 0; i <= 3; i++) {
    const y = pad.t + (ih * i) / 3;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(w - pad.r, y);
    ctx.stroke();
    const val = max - (max * i) / 3;
    ctx.fillText(fmtNum(val), 4, y + 3);
  }
  series.forEach((s, i) => {
    const cx = pad.l + (iw / n) * (i + 0.5);
    const ph = ((s.promptTokens || 0) / max) * ih;
    const ch = ((s.completionTokens || 0) / max) * ih;
    ctx.fillStyle = '#2f5b9e';
    ctx.fillRect(cx - bw / 2, pad.t + ih - ph, bw, ph);
    ctx.fillStyle = '#2e7a67';
    ctx.fillRect(cx - bw / 2, pad.t + ih - ph - ch, bw, ch);
    if (n <= 14 || i % Math.ceil(n / 8) === 0) {
      ctx.fillStyle = '#6b7688';
      ctx.fillText(s.day.slice(5), cx - 14, h - 6);
    }
  });
}

// ── 日志 ──────────────────────────────────────────────────
function viewLogs() {
  return `
  <div class="card">
    <div class="card-head">
      <h2>实时日志</h2>
      <div class="spacer"></div>
      <button class="btn sm ${state.logPaused ? '' : 'primary'}" data-act="log-live">${state.logPaused ? '继续滚动' : '滚动中'}</button>
      <button class="btn sm ghost" data-act="log-clear">清空</button>
    </div>
    <div class="logbox" id="logbox"></div>
  </div>`;
}

function renderLogs() {
  const box = $('#logbox');
  if (!box) return;
  box.innerHTML = state.logs
    .map(
      (l) => `<div class="logline">
      <span class="t">${fmtClock(l.ts)}</span>
      <span class="l ${esc(l.level)}">${esc(l.level)}</span>
      <span class="m">${esc(l.msg)}${l.meta ? ' <span class="meta">' + esc(JSON.stringify(l.meta)) + '</span>' : ''}</span>
    </div>`,
    )
    .join('');
  if (!state.logPaused) box.scrollTop = box.scrollHeight;
}

// ── 设置 ──────────────────────────────────────────────────
function mihomoLine(mh) {
  const s = mh.lastSyncSummary;
  if (mh.lastError?.message) return `上次失败（${new Date(mh.lastError.at).toLocaleString('zh-CN')}）：${mh.lastError.message}`;
  if (!s) return '还没同步过。同步会把订阅节点测速、取最快的若干个，每个绑一个本地端口并分配给账号。';
  const at = mh.lastSyncAt ? new Date(mh.lastSyncAt).toLocaleString('zh-CN') : '—';
  const parts = [`上次同步 ${at}`, `订阅节点 ${s.nodes}`, `可用 ${s.alive}`, `分出去 ${s.picked?.length || 0} 个`];
  if (s.short) parts.push(`缺 ${s.short} 个号没有端口（仍直连）`);
  if (mh.configPath) parts.push('已落盘，容器重启不用重同步');
  return parts.join(' · ');
}

function viewSettings() {
  const s = state.settings;
  if (!s) return `<div class="empty">加载中…</div>`;
  const cd = s.cooldown || {};
  const st = s.stealth || {};
  const mh = s.mihomo || {};
  const cdFields = [
    ['concurrent', '单并发 (429 concurrent)'],
    ['concurrent_session', '会话坑占满'],
    ['hourly_ceiling', '小时上限'],
    ['daily_cap', '日额度上限'],
    ['global_cap', '服务全局上限'],
    ['credits_exhausted', '额度耗尽'],
    ['ads_required', '广告曝光不足'],
    ['server', '上游 5xx'],
    ['timeout', '请求超时'],
  ];
  return `
  <form data-form="settings">
  <div class="card">
    <div class="card-head"><h2>基本</h2></div>
    <div class="card-body field-grid">
      <label class="field">上游地址<input type="text" id="s-baseUrl" value="${esc(s.freepiBaseUrl)}" /></label>
      <label class="field">默认模型<input type="text" id="s-defaultModel" value="${esc(s.defaultModel)}" /></label>
      <label class="field">号池策略
        <select id="s-strategy">
          <option value="lru" ${s.poolStrategy === 'lru' ? 'selected' : ''}>LRU（最久没用先用，摊平消耗）</option>
          <option value="rr" ${s.poolStrategy === 'rr' ? 'selected' : ''}>轮询</option>
          <option value="priority" ${s.poolStrategy === 'priority' ? 'selected' : ''}>优先级（按 priority 字段）</option>
        </select>
      </label>
      <label class="field">时区<input type="text" id="s-timezone" value="${esc(s.timezone)}" /></label>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>调度</h2></div>
    <div class="card-body field-grid">
      <label class="field">最多换号次数<input type="number" id="s-maxAttempts" min="1" max="6" value="${s.maxAttempts}" /></label>
      <label class="field">等号超时 (ms)<input type="number" id="s-poolWaitMs" min="1000" value="${s.poolWaitMs}" /></label>
      <label class="field">排队上限（0=自动 <span class="hint">账号数×12</span>）<input type="number" id="s-poolMaxQueue" min="0" value="${s.poolMaxQueue || 0}" /></label>
      <label class="field">换号总等待预算 (ms)<span class="hint">0 = 同「等号超时」，避免每轮重试各等一次</span><input type="number" id="s-retryBudgetMs" min="0" value="${s.retryBudgetMs || 0}" /></label>
      <label class="field">上游超时 (ms)<input type="number" id="s-requestTimeoutMs" min="5000" value="${s.requestTimeoutMs}" /></label>
      <label class="field">广告曝光 TTL (s)<input type="number" id="s-adImpressionTtlSec" min="60" value="${s.adImpressionTtlSec}" /></label>
      <label class="field">会话有效期 (h)<input type="number" id="s-sessionTtlHours" min="1" value="${s.sessionTtlHours}" /></label>
      <label class="field">统计保留天数<input type="number" id="s-statsDays" min="7" value="${s.statsDays}" /></label>
      <label class="field">会话亲和<span class="hint">同一条对话钉在同一个号上；关掉会被上游判成「对话在换号」</span>
        <select id="s-conversationAffinity">
          <option value="1" ${s.conversationAffinity !== false ? 'selected' : ''}>开启（推荐）</option>
          <option value="0" ${s.conversationAffinity === false ? 'selected' : ''}>关闭</option>
        </select>
      </label>
      <label class="field">亲和有效时长 (min)<span class="hint">一条对话闲置多久后不再占用账号</span><input type="number" id="s-affinityTtlMin" min="1" value="${s.affinityTtlMin || 120}" /></label>
      <label class="field">请求记录条数<input type="number" id="s-requestRetention" min="50" value="${s.requestRetention}" /></label>
      <label class="field">流式补 usage 统计
        <select id="s-captureStreamUsage">
          <option value="1" ${s.captureStreamUsage ? 'selected' : ''}>开启（推荐，tokens 更准）</option>
          <option value="0" ${!s.captureStreamUsage ? 'selected' : ''}>关闭</option>
        </select>
      </label>
      <label class="field">未知模型
        <select id="s-allowUnknownModels">
          <option value="1" ${s.allowUnknownModels ? 'selected' : ''}>放行（上游会落到默认模型）</option>
          <option value="0" ${!s.allowUnknownModels ? 'selected' : ''}>拒绝 404</option>
        </select>
      </label>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>拟人化</h2><span class="sub">别让上游把整个号池认成一个程序</span></div>
    <div class="card-body field-grid">
      <label class="field">总开关
        <select id="s-stealthEnabled">
          <option value="1" ${st.enabled !== false ? 'selected' : ''}>开启（推荐）</option>
          <option value="0" ${st.enabled === false ? 'selected' : ''}>关闭</option>
        </select>
      </label>
      <label class="field">单号日上限<span class="hint">每号每天最多几次；0 = 不限。把长尾摊平，别让个别号吃掉全部流量</span><input type="number" id="s-stealthDailyRequestCap" min="0" value="${st.dailyRequestCap ?? 40}" /></label>
      <label class="field">冷却抖动<span class="hint">每次冷却上下浮动的比例（0~1）。固定 1.5s/2s/8s 是最容易认的机器人指纹</span><input type="number" step="0.05" min="0" max="1" id="s-stealthCooldownJitter" value="${st.cooldownJitter ?? 0.3}" /></label>
      <label class="field">曝光 TTL 抖动<span class="hint">广告曝光间隔的浮动比例（0~1）</span><input type="number" step="0.05" min="0" max="1" id="s-stealthAdsTtlJitter" value="${st.adsTtlJitter ?? 0.25}" /></label>
      <label class="field">同号最短间隔 (ms)<span class="hint">0 = 不限。号少时会明显降吞吐，号多时才有意义</span><input type="number" id="s-stealthRequestGapMs" min="0" value="${st.requestGapMs ?? 0}" /></label>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>出口（mihomo）</h2><span class="sub">容器内自带 mihomo，把订阅展开成「每号一个出口 IP」</span></div>
    <div class="card-body field-grid">
      <label class="field">mihomo API<span class="hint">内置的那份就在 <code>http://127.0.0.1:9090</code>，不用改；接了外部 mihomo 才填它的地址</span><input type="text" id="m-apiUrl" value="${esc(mh.apiUrl || '')}" placeholder="http://127.0.0.1:9090" /></label>
      <label class="field">secret<span class="hint">配置里的 secret，没设就留空（内置默认没有）</span><input type="text" id="m-secret" value="${esc(mh.secret || '')}" /></label>
      <label class="field" style="grid-column:1/-1">订阅地址<span class="hint">必须是 clash YAML 订阅（机场一般加 <code>&amp;flag=clash</code>）。这是唯一必须自己填的一项</span><input type="text" id="m-subscriptionUrl" value="${esc(mh.subscriptionUrl || '')}" placeholder="https://.../sub?token=...&amp;flag=clash" /></label>
      <label class="field">起始端口<span class="hint">第 i 个节点 = 起始端口 + i</span><input type="number" id="m-basePort" min="1024" max="65000" value="${mh.basePort || 20001}" /></label>
      <label class="field">出口主机<span class="hint">本进程连这些端口用的地址；内置就是 <code>127.0.0.1</code>，mihomo 在别的机器上才需要改</span><input type="text" id="m-proxyHost" value="${esc(mh.proxyHost || '127.0.0.1')}" /></label>
      <label class="field">Top N<span class="hint">0 = 跟启用账号数一致</span><input type="number" id="m-topN" min="0" value="${mh.topN || 0}" /></label>
      <label class="field">测速 URL<input type="text" id="m-delayTestUrl" value="${esc(mh.delayTestUrl || 'http://www.gstatic.com/generate_204')}" /></label>
      <label class="field">混合端口<span class="hint">不影响分流，保留给人用</span><input type="number" id="m-mixedPort" min="1024" value="${mh.mixedPort || 7890}" /></label>
    </div>
    <div class="card-body" style="border-top:1px solid var(--line-soft)">
      <div class="row">
        <button type="button" class="btn" data-act="mihomo-sync">同步节点并分配</button>
        <button type="button" class="btn ghost" data-act="mihomo-assign">只重新分配</button>
        <button type="button" class="btn ghost" data-act="mihomo-probe">测端口</button>
        <button type="button" class="btn danger" data-act="mihomo-clear">清空分配</button>
      </div>
      <div class="hint" style="margin-top:8px">${mihomoLine(mh)}</div>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>冷却时间 (ms)</h2><span class="sub">按上游错误码分档</span></div>
    <div class="card-body field-grid">
      ${cdFields
        .map(
          ([k, label]) => `<label class="field">${esc(label)}
        <input type="number" id="cd-${k}" min="0" value="${Number(cd[k] || 0)}" /></label>`,
        )
        .join('')}
    </div>
  </div>

  <div class="row end"><button class="btn primary" type="submit">保存设置</button></div>
  </form>

  <div class="card">
    <div class="card-head"><h2>修改密码</h2></div>
    <div class="card-body">
      <form data-form="password" class="field-grid">
        <label class="field">当前密码<input type="password" id="pw-cur" /></label>
        <label class="field">新密码<input type="password" id="pw-new" /></label>
        <div class="row end" style="grid-column:1/-1"><button class="btn" type="submit">修改（会退出所有会话）</button></div>
      </form>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>数据</h2></div>
    <div class="card-body">
      <div class="hint mono">${esc(s.dataFile || '')}</div>
      <div class="row" style="margin-top:12px">
        <button class="btn danger sm" data-act="reset-stats">清空统计</button>
        <span class="hint">只删统计与请求记录，不动账号和 Key。</span>
      </div>
    </div>
  </div>`;
}

// ── 数据加载 ──────────────────────────────────────────────
async function loadOverview() {
  const [ov, models] = await Promise.all([api('/api/overview'), api('/api/models').catch(() => ({ models: [] }))]);
  state.overview = ov;
  state.models = models.models || [];
  state.settings = { ...(state.settings || {}), ...(ov.settings || {}) };
}

async function loadAccounts() {
  const r = await api('/api/accounts');
  state.accounts = r.accounts || [];
  state.pool = r.pool || [];
  if (!state.settings) {
    const s = await api('/api/settings').catch(() => null);
    if (s) state.settings = { ...s.settings, dataFile: s.dataFile };
  }
}

async function loadKeys() {
  const r = await api('/api/keys');
  state.keys = r.keys || [];
}

async function loadUsage() {
  const [st, rq] = await Promise.all([api(`/api/stats?days=${state.usageDays}`), api('/api/requests?limit=120')]);
  state.stats = st;
  state.requests = rq.requests || [];
}

async function loadSettings() {
  const r = await api('/api/settings');
  state.settings = r.settings;
  state.settings.dataFile = r.dataFile;
}

async function loadLogs() {
  const r = await api('/api/logs?limit=200');
  state.logs = r.lines || [];
}

// ── 渲染 ──────────────────────────────────────────────────
async function render() {
  if (!state.me) return;
  renderShell();
  const root = $('#view-root');
  const sub = $('#topbar-sub');
  try {
    switch (state.view) {
      case 'overview':
        await loadOverview();
        root.innerHTML = viewOverview();
        sub.textContent = `client-version ${state.overview?.catalog?.clientVersion || '—'}`;
        break;
      case 'accounts':
        await loadAccounts();
        root.innerHTML = viewAccounts();
        sub.textContent = `${state.accounts.length} 个账号`;
        break;
      case 'models':
        await loadModels();
        root.innerHTML = viewModels();
        sub.textContent = `对外 ${state.modelMeta?.counts?.enabled ?? '—'} / ${state.modelMeta?.counts?.total ?? '—'} 个模型`;
        break;
      case 'keys':
        await loadKeys();
        root.innerHTML = viewKeys();
        sub.textContent = `${state.keys.length} 个 Key`;
        break;
      case 'usage':
        await loadUsage();
        root.innerHTML = viewUsage();
        requestAnimationFrame(drawChart);
        sub.textContent = `近 ${state.usageDays} 天`;
        break;
      case 'ai':
        await loadAi();
        root.innerHTML = viewAi();
        sub.textContent = state.aiDiag?.level ? `诊断：${AI_LEVEL_TEXT[state.aiDiag.level] || state.aiDiag.level}` : '诊断接口';
        break;
      case 'logs':
        await loadLogs();
        root.innerHTML = viewLogs();
        renderLogs();
        sub.textContent = state.logPaused ? '已暂停滚动' : '实时';
        break;      case 'settings':
        await loadSettings();
        root.innerHTML = viewSettings();
        break;
    }
  } catch (e) {
    if (e.status === 401) {
      state.me = null;
      renderLogin();
      return;
    }
    root.innerHTML = `<div class="card"><div class="card-body"><div class="empty">加载失败：${esc(e.message)}</div></div></div>`;
  }
}

// ── 弹窗 ──────────────────────────────────────────────────
function openModal(html, wide = false) {
  $('#modal-root').innerHTML = `<div class="overlay" data-act="overlay"><div class="modal ${wide ? 'wide' : ''}">${html}</div></div>`;
}
function closeModal() {
  $('#modal-root').innerHTML = '';
  if (state.device?.timer) clearTimeout(state.device.timer);
  if (state.connect?.timer) clearTimeout(state.connect.timer);
  state.device = null;
  state.connect = null;
}

function connectModalHTML() {
  const c = state.connect;
  if (!c) return '';
  const left = Math.max(0, Math.ceil((c.startedAt + c.expiresIn * 1000 - Date.now()) / 1000));
  const expired = left <= 0;
  return `
  <div class="modal-head"><h3>浏览器连接</h3><button class="x" data-act="close-modal">×</button></div>
  <div class="modal-body">
    <div class="hint">1. 点下面的按钮，在 <span class="mono">freepi.ai</span> 页面上确认授权（浏览器里已登录就不用再登）。<br/>
    2. 本代理会自动轮询，拿到长效 JWT 后直接入库。整个过程不经过 GitHub。</div>
    <div class="usercode">${esc(c.confirmCode || '')}</div>
    <div class="row" style="justify-content:center">
      <a class="btn primary" href="${esc(c.connectUrl)}" target="_blank" rel="noreferrer">打开授权页</a>
      <button class="btn ghost" data-act="copy" data-text="${esc(c.connectUrl)}">复制链接</button>
    </div>
    <div class="hint" id="conn-status">
      ${
        expired
          ? '连接会话已过期，请重新生成。'
          : c.done
            ? '已完成'
            : `等待你在浏览器里确认…（每 ${Math.max(2, c.interval)}s 一次，剩 ${left}s）`
      }
      ${c.opened ? '<br/>浏览器已打开授权页，等确认。' : ''}
      ${c.consent ? '<br/>已自动补交同意书，继续等待…' : ''}
      ${c.error ? `<br/><span style="color:var(--bad)">${esc(c.error)}</span>` : ''}
    </div>
    <div class="hint">⚠️ 贴浏览器 cookie 是不行的：那是 Clerk 会话，寿命只有 60 秒。长效 JWT 只能由这个页面（或设备码）签发。</div>
  </div>
  <div class="modal-foot">
    <button class="btn ghost" data-act="close-modal">关闭</button>
    ${expired ? '<button class="btn primary" data-act="connect-acc">重新生成</button>' : '<button class="btn" data-act="poll-connect">立即查询</button>'}
  </div>`;
}

function deviceModalHTML() {
  const d = state.device;
  if (!d) return '';
  const expired = Date.now() > d.startedAt + d.expiresIn * 1000;
  return `
  <div class="modal-head"><h3>添加 freepi 账号</h3><button class="x" data-act="close-modal">×</button></div>
  <div class="modal-body">
    <div class="hint">1. 打开下面的 GitHub 页面，输入这个设备码并授权。代理会自动轮询，拿到 token 后直接入库。</div>
    <div class="usercode">${esc(d.userCode)}</div>
    <div class="row" style="justify-content:center">
      <a class="btn primary" href="${esc(d.verificationUriComplete)}" target="_blank" rel="noreferrer">打开 GitHub 授权页</a>
      <button class="btn ghost" data-act="copy" data-text="${esc(d.userCode)}">复制设备码</button>
    </div>
    <div class="hint" id="dev-status">
      ${expired ? '设备码已过期，请重新开始。' : d.done ? '已完成' : `等待授权中…（每 ${d.interval}s 轮询一次，剩 ${Math.max(0, Math.ceil((d.startedAt + d.expiresIn * 1000 - Date.now()) / 1000))}s）`}
      ${d.consent ? '<br/>已自动补交同意书，继续等待…' : ''}
      ${d.error ? `<br/><span style="color:var(--bad)">${esc(d.error)}</span>` : ''}
    </div>
    <div class="hint">⚠️ 上游会拿你的会话内容训练模型并可能转售 —— 别把密钥和客户代码塞进去。</div>
  </div>
  <div class="modal-foot">
    <button class="btn ghost" data-act="close-modal">关闭</button>
    ${expired ? '<button class="btn primary" data-act="add-acc">重新开始</button>' : '<button class="btn" data-act="poll-device">立即查询</button>'}
  </div>`;
}

function keySecretHTML(secret) {
  return `
  <div class="modal-head"><h3>Key 已创建</h3><button class="x" data-act="close-modal">×</button></div>
  <div class="modal-body">
    <div class="hint">这是唯一一次能看到完整 key（只存哈希）。现在复制走。</div>
    <div class="code-box" id="secret-box">${esc(secret)}</div>
    <div class="row"><button class="btn primary" data-act="copy" data-text="${esc(secret)}">复制</button></div>
  </div>`;
}

// ── 动作 ──────────────────────────────────────────────────
async function startDevice() {
  const d = await api('/api/accounts/device/start', { method: 'POST' });
  state.device = { ...d, startedAt: Date.now(), done: false };
  openModal(deviceModalHTML());
  pollDevice();
}

async function pollDevice() {
  const d = state.device;
  if (!d || d.done) return;
  if (Date.now() > d.startedAt + d.expiresIn * 1000) {
    openModal(deviceModalHTML());
    return;
  }
  try {
    const r = await api('/api/accounts/device/poll', { method: 'POST', body: { sessionId: d.sessionId } });
    if (r.pending) {
      d.consent = Boolean(r.consent);
      if ($('#dev-status')) openModal(deviceModalHTML());
      d.timer = setTimeout(pollDevice, Math.max(3, d.interval) * 1000);
      return;
    }
    d.done = true;
    closeModal();
    toast(`账号已添加：${r.account?.label || ''} ${r.duplicate ? '（已存在，跳过）' : ''}`);
    state.view = 'accounts';
    location.hash = '#/accounts';
    render();
  } catch (e) {
    d.error = e.message;
    openModal(deviceModalHTML());
    d.timer = setTimeout(pollDevice, 5000);
  }
}

async function startConnectFlow() {
  if (state.connect?.timer) clearTimeout(state.connect.timer);
  const c = await api('/api/accounts/connect/start', { method: 'POST' });
  state.connect = { ...c, startedAt: Date.now(), done: false };
  openModal(connectModalHTML());
  if (c.connectUrl) window.open(c.connectUrl, '_blank', 'noreferrer');
  pollConnect();
}

async function pollConnect() {
  const c = state.connect;
  if (!c || c.done) return;
  if (Date.now() > c.startedAt + c.expiresIn * 1000) {
    openModal(connectModalHTML());
    return;
  }
  try {
    const r = await api('/api/accounts/connect/poll', {
      method: 'POST',
      body: { sessionId: c.sessionId, pollSecret: c.pollSecret },
    });
    if (r.pending) {
      c.consent = Boolean(r.consent);
      c.opened = c.opened || Boolean(r.opened);
      if ($('#conn-status')) openModal(connectModalHTML());
      c.timer = setTimeout(pollConnect, Math.max(2, c.interval) * 1000);
      return;
    }
    c.done = true;
    state.connect = null;
    closeModal();
    toast(`账号已添加：${r.account?.label || ''} ${r.duplicate ? '（已存在，跳过）' : ''}`);
    state.view = 'accounts';
    location.hash = '#/accounts';
    render();
  } catch (e) {
    c.error = e.message;
    if ($('#conn-status')) openModal(connectModalHTML());
    if (e.status === 410 || e.code === 'expired' || e.code === 'already_used' || e.code === 'denied') {
      c.expiresIn = 0; // 直接置为过期态，给「重新生成」按钮
      openModal(connectModalHTML());
      return;
    }
    c.timer = setTimeout(pollConnect, 5000);
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    toast('复制失败，请手动选择', 'bad');
  }
}

// mihomo 表单 → API 要的字段。sync 之前也要用它，所以单独抽出来
function readMihomoForm() {
  const val = (id) => $('#' + id)?.value ?? '';
  const int = (id) => Number($('#' + id)?.value || 0);
  return {
    apiUrl: val('m-apiUrl').trim(),
    secret: val('m-secret').trim(),
    subscriptionUrl: val('m-subscriptionUrl').trim(),
    basePort: int('m-basePort'),
    proxyHost: val('m-proxyHost').trim() || '127.0.0.1',
    topN: int('m-topN'),
    mixedPort: int('m-mixedPort'),
    delayTestUrl: val('m-delayTestUrl').trim(),
  };
}

async function submitSettings() {
  const num = (id) => Number($('#' + id)?.value || 0);
  const body = {
    freepiBaseUrl: $('#s-baseUrl').value.trim(),
    defaultModel: $('#s-defaultModel').value.trim(),
    poolStrategy: $('#s-strategy').value,
    timezone: $('#s-timezone').value.trim(),
    maxAttempts: num('s-maxAttempts'),
    poolWaitMs: num('s-poolWaitMs'),
    poolMaxQueue: num('s-poolMaxQueue'),
    retryBudgetMs: num('s-retryBudgetMs'),
    requestTimeoutMs: num('s-requestTimeoutMs'),
    adImpressionTtlSec: num('s-adImpressionTtlSec'),
    sessionTtlHours: num('s-sessionTtlHours'),
    statsDays: num('s-statsDays'),
    requestRetention: num('s-requestRetention'),
    captureStreamUsage: $('#s-captureStreamUsage').value === '1',
    allowUnknownModels: $('#s-allowUnknownModels').value === '1',
    conversationAffinity: $('#s-conversationAffinity').value === '1',
    affinityTtlMin: num('s-affinityTtlMin'),
    stealth: {
      enabled: $('#s-stealthEnabled').value === '1',
      dailyRequestCap: num('s-stealthDailyRequestCap'),
      cooldownJitter: Number($('#s-stealthCooldownJitter').value || 0),
      adsTtlJitter: Number($('#s-stealthAdsTtlJitter').value || 0),
      requestGapMs: num('s-stealthRequestGapMs'),
    },
    mihomo: readMihomoForm(),
    cooldown: {},
  };
  for (const el of $$('[id^="cd-"]')) body.cooldown[el.id.slice(3)] = Number(el.value || 0);
  await api('/api/settings', { method: 'PATCH', body });
  toast('设置已保存');
  render();
}

// ── 全局事件 ──────────────────────────────────────────────
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  const kind = form.dataset.form;
  try {
    if (kind === 'login') {
      await api('/api/auth/login', { method: 'POST', body: { password: $('#pw').value } });
      await boot();
    } else if (kind === 'setup') {
      const p1 = $('#pw').value;
      const p2 = $('#pw2').value;
      if (p1 !== p2) return toast('两次密码不一致', 'bad');
      await api('/api/auth/setup', { method: 'POST', body: { password: p1 } });
      await api('/api/auth/login', { method: 'POST', body: { password: p1 } });
      await boot();
    } else if (kind === 'key') {
      const r = await api('/api/keys', {
        method: 'POST',
        body: {
          name: $('#k-name').value.trim() || 'default',
          allowedModels: $('#k-models')
            .value.split(/[,，\s]+/)
            .map((x) => x.trim())
            .filter(Boolean),
          rpm: Number($('#k-rpm').value || 0),
          dailyTokenQuota: Number($('#k-quota').value || 0),
        },
      });
      openModal(keySecretHTML(r.secret));
      render();
    } else if (kind === 'settings') {
      await submitSettings();
    } else if (kind === 'password') {
      await api('/api/auth/password', { method: 'POST', body: { current: $('#pw-cur').value, next: $('#pw-new').value } });
      toast('密码已修改，请重新登录');
      state.me = null;
      renderLogin();
    } else if (kind === 'debug') {
      const model = $('#dbg-model')?.value;
      const prompt = $('#dbg-prompt')?.value || 'ping';
      const btn = form.querySelector('button[type=submit]');
      if (btn) btn.disabled = true;
      state.debugResult = '请求中…';
      render();
      try {
        const r = await api('/api/debug/chat', { method: 'POST', body: { model, prompt, maxTokens: 128 } });
        state.debugResult = r.ok
          ? `✓ ${r.ms}ms · 账号 ${r.account} · 模型 ${r.model}\n${r.content || '(空)'}\nusage: ${JSON.stringify(r.usage)}`
          : `✗ ${r.ms}ms · ${r.error?.code || ''} ${r.error?.message || ''}`;
      } catch (err) {
        state.debugResult = '✗ ' + err.message;
      }
      await render();
    }
  } catch (err) {
    toast(err.message, 'bad');
  }
});

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  const id = el.dataset.id;

  if (act === 'overlay' && e.target === el) return closeModal();

  try {
    switch (act) {
      case 'nav':
        state.view = el.dataset.view;
        location.hash = '#/' + state.view;
        await render();
        break;
      case 'refresh':
        await render();
        toast('已刷新');
        break;
      case 'logout':
        await api('/api/auth/logout', { method: 'POST' });
        state.me = null;
        state.logStream?.close();
        state.logStream = null;
        renderLogin();
        break;
      case 'close-modal':
        closeModal();
        break;
      case 'copy':
        await copyText(el.dataset.text || '');
        break;
      case 'add-acc':
        await startDevice();
        break;
      case 'connect-acc':
        await startConnectFlow();
        break;
      case 'poll-connect':
        if (state.connect?.timer) clearTimeout(state.connect.timer);
        await pollConnect();
        break;
      case 'poll-device':
        if (state.device?.timer) clearTimeout(state.device.timer);
        await pollDevice();
        break;
      case 'mihomo-sync': {
        el.disabled = true;
        toast('正在拉订阅并测速，节点多的时候要等十几秒…');
        try {
          const r = await api('/api/mihomo/sync', { method: 'POST', body: { mihomo: readMihomoForm() } });
          const bits = [`${r.picked.length} 个节点分到端口（共 ${r.nodes} 个，可用 ${r.alive}）`];
          if (r.warning) bits.push(r.warning);
          if (r.deadPorts) bits.push(`${r.deadPorts} 个端口探不通`);
          toast((r.deadPorts ? '△ ' : '✓ ') + bits.join(' · '), r.deadPorts ? 'bad' : 'ok');
          await loadSettings();
          await render();
        } catch (err) {
          toast('同步失败：' + err.message, 'bad');
        } finally {
          el.disabled = false;
        }
        break;
      }
      case 'mihomo-assign': {
        el.disabled = true;
        try {
          const r = await api('/api/mihomo/assign', { method: 'POST', body: {} });
          toast(`✓ 重新分配了 ${r.assigned.length} 个号`, 'ok');
          await render();
        } catch (err) {
          toast(err.message, 'bad');
        } finally {
          el.disabled = false;
        }
        break;
      }
      case 'mihomo-probe': {
        el.disabled = true;
        try {
          const r = await api('/api/mihomo/probe', { method: 'POST', body: {} });
          const dead = r.probed.filter((x) => !x.ok);
          toast(
            dead.length
              ? `✗ ${dead.length}/${r.probed.length} 个端口打不通：${dead.slice(0, 3).map((x) => ':' + x.port).join(' ')}`
              : `✓ ${r.probed.length} 个端口全部可用`,
            dead.length ? 'bad' : 'ok',
          );
        } catch (err) {
          toast(err.message, 'bad');
        } finally {
          el.disabled = false;
        }
        break;
      }
      case 'mihomo-clear': {
        if (!confirm('清空所有账号的出口端口分配？它们会回到直连。')) break;
        try {
          const r = await api('/api/mihomo/assign', { method: 'DELETE' });
          toast(`已清空 ${r.cleared} 个分配`, 'ok');
          await render();
        } catch (err) {
          toast(err.message, 'bad');
        }
        break;
      }
      case 'test-acc': {
        el.disabled = true;
        const r = await api(`/api/accounts/${id}/test`, { method: 'POST' });
        el.disabled = false;
        toast(r.ok ? `✓ ${r.ms}ms 额度 ${r.me?.remaining_credits_today ?? '—'}` : `✗ ${r.error?.code}: ${r.error?.message || ''}`, r.ok ? 'ok' : 'bad');
        render();
        break;
      }
      case 'reset-acc': {
        const r = await api(`/api/accounts/${id}/reset-session`, { method: 'POST' });
        toast(r.upstream?.ok ? '会话已重置' : `上游返回 ${r.upstream?.status}`, r.upstream?.ok ? 'ok' : 'bad');
        render();
        break;
      }
      case 'priority-acc': {
        const v = prompt('优先级（数字越大越优先，仅“优先级”策略下生效）', el.dataset.priority || '0');
        if (v === null) return;
        await api(`/api/accounts/${id}`, { method: 'PATCH', body: { priority: Number(v) || 0 } });
        toast('优先级已更新');
        render();
        break;
      }
      case 'toggle-acc': {
        const acc = state.accounts.find((a) => a.id === id);
        await api(`/api/accounts/${id}`, { method: 'PATCH', body: { enabled: !acc.enabled } });
        render();
        break;
      }
      case 'del-acc': {
        if (!confirm('删除这个账号？（不影响上游，可重新登录加回）')) return;
        await api(`/api/accounts/${id}`, { method: 'DELETE' });
        toast('已删除');
        render();
        break;
      }
      case 'check-all': {
        for (const cb of $$('input[name=acc]')) cb.checked = el.checked;
        break;
      }
      case 'bulk': {
        const ids = $$('input[name=acc]:checked').map((x) => x.value);
        if (!ids.length) return toast('先勾选账号', 'bad');
        if (el.dataset.bulk === 'delete' && !confirm(`删除 ${ids.length} 个账号？`)) return;
        await api('/api/accounts/bulk', { method: 'POST', body: { action: el.dataset.bulk, ids } });
        toast(`已处理 ${ids.length} 个`);
        render();
        break;
      }
      case 'export-acc':
        location.href = '/api/accounts/export?secrets=1';
        break;
      case 'export-acc-safe':
        location.href = '/api/accounts/export';
        break;
      case 'import-acc':
        openImportModal();
        break;
      case 'import-do': {
        const text = $('#import-text').value.trim();
        if (!text) return toast('先把内容粘进输入框', 'bad');
        const r = await api('/api/accounts/import', { method: 'POST', body: { payload: text } });
        if (r.rejected?.length) {
          openImportResultModal(r);
          if (r.added) render();
          return;
        }
        closeModal();
        toast(`导入 ${r.added} 个，重复跳过 ${r.skipped} 个`);
        render();
        break;
      }
      case 'model-policy': {
        const r = await api('/api/models/policy', { method: 'PATCH', body: { policy: el.dataset.policy } });
        state.settings = { ...(state.settings || {}), modelPolicy: r.policy };
        toast(`策略已切换：${el.dataset.policy}`);
        await render();
        break;
      }
      case 'model-toggle': {
        const id = el.dataset.id;
        const next = el.dataset.enabled === '1' ? false : el.dataset.enabled === '0' ? true : null;
        await api(`/api/models/${encodeURIComponent(id)}`, { method: 'PATCH', body: { enabled: next } });
        toast(next === null ? `${id} 回到策略决定` : `${id} 已${next ? '开放' : '关闭'}`);
        await render();
        break;
      }
      case 'models-bulk': {
        const action = el.dataset.bulk;
        const ids = (state.models || []).map((m) => m.id);
        if (!confirm(`对 ${ids.length} 个模型执行「${action}」？`)) return;
        await api('/api/models/bulk', { method: 'POST', body: { action, ids } });
        toast('已更新');
        await render();
        break;
      }
      case 'toggle-key': {
        const k = state.keys.find((x) => x.id === id);
        await api(`/api/keys/${id}`, { method: 'PATCH', body: { enabled: !k.enabled } });
        render();
        break;
      }
      case 'del-key': {
        if (!confirm('删除这个 Key？用它的客户端会立刻 401。')) return;
        await api(`/api/keys/${id}`, { method: 'DELETE' });
        toast('已删除');
        render();
        break;
      }
      case 'ai-refresh':
        state.aiSelftest = null;
        await render();
        toast('已重新诊断');
        break;
      case 'ai-selftest':
        await runSelftest();
        break;
      case 'ai-token-reset':
        await resetAiToken();
        break;
      case 'usage-range':
        state.usageDays = Number(el.dataset.days);
        await render();
        break;
      case 'log-live':
        state.logPaused = !state.logPaused;
        await render();
        break;
      case 'log-clear':
        state.logs = [];
        renderLogs();
        break;
      case 'reset-stats': {
        if (!confirm('清空所有统计与请求记录？')) return;
        await api('/api/stats/reset', { method: 'POST' });
        toast('统计已清空');
        render();
        break;
      }
    }
  } catch (err) {
    toast(err.message, 'bad');
    if (err.status === 401) {
      state.me = null;
      renderLogin();
    }
  }
});

function openImportResultModal(r) {
  const rows = r.rejected
    .map(
      (x) => `<li><span class="mono">${esc(x.preview || '')}</span><br/><span style="color:var(--bad)">${esc(x.reason)}</span></li>`,
    )
    .join('');
  openModal(
    `
  <div class="modal-head"><h3>导入结果</h3><button class="x" data-act="close-modal">×</button></div>
  <div class="modal-body">
    <div class="hint">入库 <b>${r.added}</b> 个 · 重复跳过 <b>${r.skipped}</b> 个 · 拒绝 <b style="color:var(--bad)">${r.rejected.length}</b> 个</div>
    <ul class="hint" style="padding-left:18px;line-height:1.7">${rows}</ul>
    <div class="hint">要加号请用「＋ 浏览器连接」（浏览器里已登录 freepi.ai 就一步）或「GitHub 设备码」——它们签发的才是长效 JWT。</div>
  </div>
  <div class="modal-foot"><button class="btn primary" data-act="close-modal">知道了</button></div>`,
    true,
  );
}

function openImportModal() {
  openModal(`
  <div class="modal-head"><h3>导入账号</h3><button class="x" data-act="close-modal">×</button></div>
  <div class="modal-body">
    <div class="hint">支持：纯 JWT 数组 <span class="mono">["eyJ..."]</span>、对象 <span class="mono">{"tokens":[...]}</span>、每行一个 JWT、或整个导出的 json 文件。</div>
    <textarea id="import-text" placeholder='["eyJhbGciOi...","eyJhbGciOi..."]' style="min-height:150px"></textarea>
    <label class="field">或选择文件<input type="file" accept=".json,.txt" id="import-file" /></label>
    <div class="hint">重复账号会按 token 指纹自动跳过。导入的 JWT 会以明文存在 data/store.json（文件权限 600）。</div>
    <div class="hint">⚠️ 不能贴浏览器 cookie：<span class="mono">__session</span> 是 Clerk 会话令牌，寿命 60 秒，导进来立刻失效。长效 JWT 只能靠「浏览器连接」或「GitHub 设备码」签发。</div>
  </div>
  <div class="modal-foot">
    <button class="btn ghost" data-act="close-modal">取消</button>
    <button class="btn primary" data-act="import-do">导入</button>
  </div>`, true);

  $('#import-file').addEventListener('change', async (ev) => {
    const f = ev.target.files?.[0];
    if (!f) return;
    $('#import-text').value = await f.text();
  });
}

// ── 模型管理 ──────────────────────────────────────────────
async function loadModels() {
  const r = await api('/api/models');
  state.modelMeta = r;
  state.models = r.models || [];
  state.settings = { ...(state.settings || {}), modelPolicy: r.policy, modelOverrides: r.overrides || {} };
}

const ACCESS_LABEL = { free_unlimited: '免费无限', free: '免费额度', premium_only: '付费专属' };
const ACCESS_CLASS = { free_unlimited: 'ok', free: 'ok', premium_only: 'bad' };

function viewModels() {
  const meta = state.modelMeta || {};
  const rows = (state.models || [])
    .slice()
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || String(a.access).localeCompare(String(b.access)) || a.id.localeCompare(b.id));

  const policy = meta.policy || 'free_only';
  const counts = meta.counts || { total: 0, enabled: 0, free: 0, premium: 0 };

  const policyHint =
    policy === 'free_only'
      ? '只放免费档（免费无限 + 免费额度）。付费模型即使在名单里也会被代理挡在门口，不会白跑一趟上游。'
      : policy === 'all'
        ? '全部开放，包含 19 个付费专属模型。没买 premium credits 的话，调用会返回 402 model_requires_credits。'
        : '只开放你手动勾选的模型，其余一律关闭。';

  return `
  <div class="card">
    <div class="card-head">
      <h2>模型开放策略</h2>
      <span class="sub">对外 ${counts.enabled} / ${counts.total} 个模型</span>
      <div class="spacer"></div>
      <button class="btn sm ${policy === 'free_only' ? 'primary' : ''}" data-act="model-policy" data-policy="free_only">仅免费（推荐）</button>
      <button class="btn sm ${policy === 'all' ? 'primary' : ''}" data-act="model-policy" data-policy="all">全部</button>
      <button class="btn sm ${policy === 'none' ? 'primary' : ''}" data-act="model-policy" data-policy="none">仅手动勾选</button>
    </div>
    <div class="card-body">
      <div class="hint">${esc(policyHint)}</div>
      <div class="row" style="margin-top:12px">
        <span class="hint">批量：</span>
        <button class="btn sm" data-act="models-bulk" data-bulk="enable">全部启用</button>
        <button class="btn sm" data-act="models-bulk" data-bulk="reset">清除手动设置</button>
        <div class="spacer flex1"></div>
        <span class="hint">免费 ${counts.free} · 付费 ${counts.premium} · 默认 ${esc(meta.defaultModel || '—')}</span>
      </div>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>模型列表</h2><span class="sub">点开关切换「是否对 /v1 暴露」，覆盖优先于策略</span></div>
    <div class="card-body tight table-wrap">
      <table>
        <thead><tr><th>模型</th><th>档位</th><th class="right">倍率</th><th>对外</th><th>依据</th><th>操作</th></tr></thead>
        <tbody>${rows
          .map(
            (m) => `<tr>
          <td class="mono">${esc(m.id)}${m.unavailable ? ' <span class="chip mute">下架</span>' : ''}</td>
          <td><span class="chip ${ACCESS_CLASS[m.access] || 'mute'}">${esc(ACCESS_LABEL[m.access] || m.access || '—')}</span></td>
          <td class="num">${m.usageX == null ? '—' : esc(String(m.usageX))}</td>
          <td>${m.enabled ? '<span class="chip ok">开放</span>' : '<span class="chip mute">关闭</span>'}</td>
          <td class="hint">${esc(m.reason || '')}${m.override === null ? '' : ' <span class="chip mute">手动</span>'}</td>
          <td class="nowrap">
            <button class="btn sm" data-act="model-toggle" data-id="${esc(m.id)}" data-enabled="${m.enabled ? '1' : '0'}">${m.enabled ? '关闭' : '开放'}</button>
            ${m.override === null ? '' : `<button class="btn sm ghost" data-act="model-toggle" data-id="${esc(m.id)}" data-enabled="" title="回到策略决定">跟随策略</button>`}
          </td>
        </tr>`,
          )
          .join('') || '<tr><td colspan="6"><div class="empty">模型目录为空，检查上游连通性</div></td></tr>'}</tbody>
      </table>
    </div>
  </div>`;
}

// ── AI 诊断接口 ───────────────────────────────────────────
const AI_LEVEL_CHIP = { ok: 'ok', info: 'mute', warn: 'warn', critical: 'bad' };
const AI_LEVEL_TEXT = { ok: '正常', info: '正常', warn: '需要关注', critical: '故障' };

async function loadAi() {
  const [idx, diag, errs] = await Promise.all([
    api('/api/ai'),
    api('/api/ai/diagnose').catch((e) => ({ level: 'warn', summary: e.message, findings: [], checks: [] })),
    api('/api/ai/errors?limit=8&includePlaybook=1').catch(() => null),
  ]);
  state.ai = idx;
  state.aiToken = idx?.auth?.aiToken || '';
  state.aiDiag = diag;
  state.aiHealth = diag?.health || null;
  state.aiErrorItems = errs?.items || [];
  state.aiErrorGroups = errs?.groups || [];
}

async function runSelftest() {
  state.aiSelftest = { running: true };
  await render();
  try {
    const r = await api('/api/ai/selftest', { method: 'POST', body: { chat: true } });
    state.aiSelftest = r;
    toast(r.ok ? `自检通过（${r.totalMs}ms）` : '自检发现问题，看下方明细', r.ok ? 'ok' : 'bad');
  } catch (e) {
    state.aiSelftest = { error: e.message };
    toast(e.message, 'bad');
  }
  await render();
}

async function resetAiToken() {
  if (!window.confirm('重置后旧 Token 立刻失效，正在调用它的 AI 会 401。继续？')) return;
  const r = await api('/api/ai/token', { method: 'POST' });
  state.aiToken = r.aiToken;
  await render();
  toast('诊断 Token 已重置');
}

function selftestHTML() {
  const s = state.aiSelftest;
  if (!s) return '';
  if (s.running) return '<div class="card"><div class="card-body"><div class="hint">正在逐项探测上游…（会真发一次 chat，约 2–8 秒）</div></div></div>';
  if (s.error) return `<div class="card"><div class="card-body"><div class="empty">自检失败：${esc(s.error)}</div></div></div>`;
  const rows = (s.steps || [])
    .map(
      (st) => `<tr>
      <td class="mono">${esc(st.step)}</td>
      <td>${st.ok ? '<span class="chip ok">通过</span>' : '<span class="chip bad">失败</span>'}</td>
      <td class="num">${st.ms}ms</td>
      <td class="hint">${esc(st.ok ? JSON.stringify(st.detail ?? null).slice(0, 200) : `${st.error?.code || ''} ${st.error?.message || ''}`)}</td>
    </tr>`,
    )
    .join('');
  return `<div class="card">
    <div class="card-head"><h2>主动自检</h2><span class="chip ${AI_LEVEL_CHIP[s.level] || 'mute'}">${esc(AI_LEVEL_TEXT[s.level] || s.level || '')}</span><span class="sub">${esc(s.summary || '')} · ${s.totalMs}ms</span></div>
    <div class="card-body tight table-wrap"><table>
      <thead><tr><th>步骤</th><th>结果</th><th class="right">耗时</th><th>明细</th></tr></thead>
      <tbody>${rows}</tbody></table></div></div>`;
}

function viewAi() {
  const idx = state.ai || {};
  const diag = state.aiDiag || {};
  const health = diag.health || {};
  const level = diag.level || 'ok';
  const findings = diag.findings || [];
  const checks = diag.checks || [];
  const m = health.metrics || {};
  const lat = m.latency || {};
  const rec = m.recent15m || {};
  const groups = state.aiErrorGroups || [];
  const items = state.aiErrorItems || [];
  const base = location.origin;
  const token = state.aiToken || '—';
  const endpoints = idx.endpoints || [];

  const checksHTML =
    checks
      .map(
        (c) =>
          `<span class="chip ${c.ok ? 'ok' : 'warn'}" title="${esc(c.detail || '')}">${c.ok ? '✓' : '!'} ${esc(c.id)}</span>`,
      )
      .join(' ') || '<span class="hint">—</span>';

  const findingsHTML = findings.length
    ? findings
        .map(
          (f) => `<div class="diag-item">
        <div class="row">
          <span class="chip ${AI_LEVEL_CHIP[f.level] || 'mute'}">${esc(AI_LEVEL_TEXT[f.level] || f.level)}</span>
          <strong>${esc(f.title)}</strong>
          ${f.code ? `<code class="mono chip mute">${esc(f.code)}</code>` : ''}
        </div>
        <div class="hint" style="margin:4px 0 6px">${esc(f.detail || '')}</div>
        ${(f.fix || []).length ? `<ul class="fix-list">${f.fix.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      </div>`,
        )
        .join('')
    : '<div class="empty">没有发现异常</div>';

  const groupRows = groups
    .map(
      (g) => `<tr>
      <td class="mono">${esc(g.code)}</td>
      <td class="num">${g.count}</td>
      <td class="hint">${esc(g.playbook?.title || '')}</td>
      <td class="hint">${esc(g.playbook?.cause || '')}</td>
      <td class="hint nowrap">${fmtClock(g.lastAt)}</td>
    </tr>`,
    )
    .join('');

  const itemRows = items
    .map(
      (i) => `<tr>
      <td class="hint nowrap">${fmtClock(i.ts)}</td>
      <td class="mono">${esc(i.code)}</td>
      <td>${i.status}</td>
      <td class="mono">${esc(i.model || '—')}</td>
      <td>${esc(i.account || '—')}</td>
      <td class="hint">${esc(i.phase || '')}</td>
      <td class="hint">${esc((i.message || '').slice(0, 70))}</td>
    </tr>`,
    )
    .join('');

  const endpointRows = endpoints
    .map(
      (e) => `<tr>
      <td><span class="chip mute mono">${esc(e.method)}</span></td>
      <td class="mono">${esc(e.path)}</td>
      <td class="hint">${esc(e.desc)}</td>
      <td class="hint mono">${esc((e.params || []).map((p) => p.name).join(', '))}</td>
    </tr>`,
    )
    .join('');

  const curl = `# 1) 目录：先看有哪些接口
curl -s ${base}/api/ai -H "Authorization: Bearer ${token}"

# 2) 一句话诊断（level + findings + 修复建议）
curl -s ${base}/api/ai/diagnose -H "Authorization: Bearer ${token}"

# 3) 统计（总量/日序列/按模型账号 Key/延迟分位）
curl -s "${base}/api/ai/stats?days=1" -H "Authorization: Bearer ${token}"

# 4) 最近报错（带中文错误码手册）
curl -s "${base}/api/ai/errors?limit=20&includePlaybook=1" -H "Authorization: Bearer ${token}"

# 5) 主动逐项探测（会真发一次 chat，耗额度）
curl -s -X POST ${base}/api/ai/selftest -H "Authorization: Bearer ${token}" \\
  -H "content-type: application/json" -d '{"chat":true}'`;

  return `
  <div class="card">
    <div class="card-head">
      <h2>诊断结论</h2>
      <span class="chip ${AI_LEVEL_CHIP[level] || 'mute'}">${esc(AI_LEVEL_TEXT[level] || level)}</span>
      <span class="sub">${esc(diag.summary || '—')}</span>
      <div class="spacer"></div>
      <button class="btn sm" data-act="ai-refresh">重新诊断</button>
      <button class="btn sm primary" data-act="ai-selftest">跑主动自检</button>
    </div>
    <div class="card-body">
      <div class="row" style="gap:6px;flex-wrap:wrap">${checksHTML}</div>
      <div class="grid k4" style="margin-top:14px">
        <div class="stat"><div class="label">运行时请求</div><div class="value">${fmtNum(m.total || 0)}</div></div>
        <div class="stat ${rec.chatRequests && rec.chatErrorRate > 0.2 ? 'warn' : ''}"><div class="label">近 15 分钟错误率</div><div class="value">${rec.chatRequests ? ((rec.chatErrorRate || 0) * 100).toFixed(0) + '%' : '—'}</div><div class="hint">${rec.preflight ? `另有 ${rec.preflight} 次预检拒绝` : `真实请求 ${rec.chatRequests || 0} 次`}</div></div>
        <div class="stat ${lat.p95 > 30000 ? 'warn' : ''}"><div class="label">p95 延迟</div><div class="value">${lat.p95 ? Math.round(lat.p95) + 'ms' : '—'}</div></div>
        <div class="stat ${health.accounts?.ready ? 'ok' : 'warn'}"><div class="label">就绪账号</div><div class="value">${health.accounts?.ready ?? '—'} / ${health.accounts?.enabled ?? '—'}</div></div>
      </div>
      <div style="margin-top:16px">${findingsHTML}</div>
    </div>
  </div>

  ${selftestHTML()}

  <div class="card">
    <div class="card-head"><h2>最近报错</h2><span class="sub">按错误码聚合 · 近 24 小时</span></div>
    <div class="card-body tight table-wrap">
      <table>
        <thead><tr><th>错误码</th><th class="right">次数</th><th>是什么</th><th>为什么</th><th>最后出现</th></tr></thead>
        <tbody>${groupRows || '<tr><td colspan="5"><div class="empty">近 24 小时没有报错</div></td></tr>'}</tbody>
      </table>
    </div>
    ${
      items.length
        ? `<div class="card-body tight table-wrap" style="border-top:1px solid var(--line)">
      <table>
        <thead><tr><th>时间</th><th>code</th><th>状态码</th><th>模型</th><th>账号</th><th>阶段</th><th>报文</th></tr></thead>
        <tbody>${itemRows}</tbody>
      </table></div>`
        : ''
    }
  </div>

  <div class="card">
    <div class="card-head"><h2>AI 调用方式</h2><span class="sub">给模型 / agent 用的诊断 Token</span></div>
    <div class="card-body">
      <div class="hint">除了这个 Token，也接受后台创建的 chat key（只读）和浏览器会话。所有 <code>/api/ai/*</code> 都返回纯 JSON，不需要 cookie。</div>
      <div class="row" style="margin-top:10px;gap:8px">
        <code class="mono token-box" id="ai-token">${esc(token)}</code>
        <button class="btn sm" data-act="copy" data-text="${esc(token)}">复制</button>
        <button class="btn sm ghost" data-act="ai-token-reset">重置</button>
      </div>
      <pre class="codeblock">${esc(curl)}</pre>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h2>接口清单</h2><span class="sub">${endpoints.length} 个 · GET /api/ai 返回同样的内容，AI 可自行发现</span></div>
    <div class="card-body tight table-wrap">
      <table>
        <thead><tr><th>方法</th><th>路径</th><th>说明</th><th>参数</th></tr></thead>
        <tbody>${endpointRows || '<tr><td colspan="4"><div class="empty">加载失败</div></td></tr>'}</tbody>
      </table>
    </div>
  </div>`;
}

// ── 启动 ──────────────────────────────────────────────────
async function boot() {
  try {
    const me = await api('/api/auth/me');
    state.me = me;
    const hash = location.hash.replace('#/', '');
    state.view = VIEWS.some((v) => v.id === hash) ? hash : 'overview';
    await render();
    connectLogStream();
  } catch (e) {
    if (e.status === 428 || e.code === 'setup_required') return renderLogin(true);
    if (e.status === 401) return renderLogin(false);
    renderLogin(false);
  }
}

window.addEventListener('hashchange', async () => {
  const hash = location.hash.replace('#/', '');
  if (VIEWS.some((v) => v.id === hash) && hash !== state.view) {
    state.view = hash;
    await render();
  }
});

// 概览自动刷新（输入框聚焦时不打断）
setInterval(async () => {
  if (!state.me) return;
  const tag = document.activeElement?.tagName;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;
  if (state.view === 'overview') {
    try {
      await loadOverview();
      if (state.me) {
        const root = $('#view-root');
        if (root) root.innerHTML = viewOverview();
      }
    } catch {
      /* ignore */
    }
  }
}, 6000);

// 日志实时流
function connectLogStream() {
  if (!state.me) {
    setTimeout(connectLogStream, 5000);
    return;
  }
  if (state.logStream) state.logStream.close();
  const es = new EventSource('/api/logs/stream');
  state.logStream = es;
  es.onmessage = (ev) => {
    try {
      const entry = JSON.parse(ev.data);
      state.logs.push(entry);
      if (state.logs.length > 400) state.logs.shift();
      if (state.view === 'logs') {
        const box = $('#logbox');
        if (box) {
          box.insertAdjacentHTML(
            'beforeend',
            `<div class="logline"><span class="t">${fmtClock(entry.ts)}</span><span class="l ${esc(entry.level)}">${esc(entry.level)}</span>
             <span class="m">${esc(entry.msg)}${entry.meta ? ' <span class="meta">' + esc(JSON.stringify(entry.meta)) + '</span>' : ''}</span></div>`,
          );
          if (!state.logPaused) box.scrollTop = box.scrollHeight;
          while (box.children.length > 400) box.removeChild(box.firstChild);
        }
      }
    } catch {
      /* ignore */
    }
  };
  es.onerror = () => {
    es.close();
    setTimeout(connectLogStream, 5000);
  };
}

boot().then(() => connectLogStream());
window.addEventListener('resize', () => {
  if (state.view === 'usage') drawChart();
});