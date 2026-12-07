# /api/ai — 给 AI / 运维脚本的诊断接口

这套接口是给**机器调用**的：模型 agent、巡检脚本、你自己的运维小工具。它和后台用的
`/api/*` 是同一份数据，但做了四件事：

1. **自描述**：`GET /api/ai` 返回全部接口、参数、约定，AI 不用读源码就能用；
2. **不吃 cookie**：`Authorization: Bearer <aiToken>` 即可，不需要浏览器会话；
3. **给结论而不是原料**：`/api/ai/diagnose` 直接给 `level + findings + 修复建议`；
4. **错误码带中文手册**：`ads_required`、`hourly_ceiling` 这些码直接附「是什么 / 为什么 / 怎么修」。

---

## 认证

三种方式，任一即可：

| 方式 | 头 | 权限 |
|---|---|---|
| 诊断 Token | `Authorization: Bearer fpops-...` 或 `X-AI-Token: fpops-...` | 读写（含 `POST /api/ai/selftest`） |
| 环境变量 | `OPS_TOKEN`（启动时 `OPS_TOKEN=xxx`，不落盘） | 读写 |
| 后台 API Key | `Authorization: Bearer fp-...` | **只读** |
| 后台会话 | `Cookie: fp2a_session=...` | 读写 |

诊断 Token 在首次启动时自动生成，写在 `data/store.json` 的 `settings.aiToken`；
后台「AI 接口」页可以复制 / 重置（`POST /api/ai/token`，旧 Token 立刻失效）。

> chat key 只给读权限：它能查到统计，但**不能**触发 `selftest`（那是要真花上游额度的）。

---

## 接口一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/ai` | 目录 + 认证方式 + 错误码清单（AI 先调这个） |
| GET | `/api/ai/health?probe=1` | 健康快照：进程 / 存储 / 号池 / 目录 / 上游 |
| GET | `/api/ai/diagnose` | 一键诊断：`level` + `findings[]` + `checks[]` |
| GET | `/api/ai/stats?days=1` | 统计：总量、日序列、按模型/账号/Key、延迟分位 |
| GET | `/api/ai/errors` | 报错明细 + 按 code 聚合 + 手册 |
| GET | `/api/ai/requests` | 请求明细（过滤 + 分页） |
| GET | `/api/ai/requests/:reqId` | 单条请求（用 `x-request-id` 反查） |
| GET | `/api/ai/logs` | 结构化日志（level / since / q） |
| GET | `/api/ai/playbook?code=` | 错误码手册全文或单条 |
| GET | `/api/ai/dump` | 一次性打包（给 AI 单次 ingest） |
| POST | `/api/ai/selftest` | 逐项主动探测（存储 / 目录 / 每号 /me / 广告 / 真实 chat） |
| POST | `/api/ai/token` | 重置诊断 Token |

所有响应都是 JSON，`ok: true` 表示接口本身执行成功；**业务结论**看 `diagnose.level`
或 `health.issues`。

---

## 典型返回

### `GET /api/ai/diagnose`

```json
{
  "ok": true,
  "level": "warn",
  "summary": "此刻无可用账号；hourly_ceiling：上游小时上限",
  "findings": [
    {
      "id": "no_ready_accounts",
      "level": "warn",
      "title": "此刻无可用账号",
      "detail": "2 个冷却中、0 个占用中。",
      "fix": ["GET /api/ai/errors 看 dominant code...", "多账号时确认 poolStrategy=lru..."],
      "code": "all_accounts_cooling",
      "playbook": { "level": "warn", "title": "所有账号都在冷却中", "cause": "...", "fix": ["..."] }
    }
  ],
  "checks": [
    { "id": "accounts", "ok": true, "detail": "2/2 启用，ready 0" },
    { "id": "catalog", "ok": true, "detail": "30 个模型 · 12s 前刷新" }
  ],
  "health": { "...": "与 /api/ai/health 相同" }
}
```

`level` 取 `ok | info | warn | critical`，`findings` 按严重度排序。

### `GET /api/ai/stats?days=1`

```json
{
  "range": { "days": 1, "from": "2026-12-04", "to": "2026-12-04" },
  "totals": { "requests": 39, "ok": 37, "errors": 2, "promptTokens": 30111, "completionTokens": 3208, "costUsd": 0.0029 },
  "today": { "...": "同上结构" },
  "series": [{ "day": "2026-12-04", "requests": 39, "...": "" }],
  "byModel": [{ "model": "particle-ai/particle-1", "requests": 12, "...": "" }],
  "byAccount": [{ "accountId": "...", "label": "账号 1", "...": "" }],
  "byKey": [{ "keyId": "...", "name": "1", "...": "" }],
  "runtime": {
    "windowMs": 21600000,
    "latency": { "count": 39, "p50": 1806, "p90": 3100, "p95": 4100, "p99": 80697, "maxMs": 80697 },
    "recent15m": { "requests": 5, "ok": 4, "errors": 1, "preflight": 0, "errorRate": 0.2, "chatRequests": 5, "chatErrors": 1, "chatErrorRate": 0.2 },
    "statuses": [{ "status": 200, "count": 37 }],
    "models": [{ "model": "particle", "requests": 12, "avgMs": 1900, "errorRate": 0 }],
    "errors": [{ "code": "hourly_ceiling", "count": 3, "lastAt": 1796366000000 }],
    "minutes": [{ "t": 1796366040000, "requests": 1, "ok": 1, "errors": 0, "avgMs": 1806 }]
  },
  "pool": [{ "label": "账号 1", "state": "ready", "cooldownLeftMs": 0, "credits": 4000 }]
}
```

- 总量/日序列/分维聚合来自 `store.stats`（按天持久化，重启不丢）；
- `runtime.*` 来自内存滚动窗口（默认 6 小时，**重启归零**），才有延迟分位与分钟线；
- 带 `model=` / `account=` / `key=` / `ok=` 过滤时，会额外返回 `filtered`
  （在保留的明细上现算，`source` 会注明只覆盖最近 N 条）；
- `recent15m` 里有两套错误率：`errorRate` 是全部，`chatErrorRate` 只算**真打了上游**的请求。
  预检失败（`invalid_api_key`、`model_disabled`）和调度失败（`no_account`）单列在 `preflight`，
  不参与健康度——否则一个客户端配错 key 就能把服务诊断刷成「50% 错误率」。

### `GET /api/ai/errors?includePlaybook=1`

```json
{
  "since": 1796280000000,
  "count": 4,
  "groups": [
    {
      "code": "model_requires_credits", "count": 4,
      "firstAt": 1796354000000, "lastAt": 1796354100000,
      "statuses": { "402": 4 },
      "models": { "solar-pro-4": 4 },
      "accounts": {},
      "playbook": { "level": "info", "title": "该模型需要付费额度（402）", "cause": "...", "fix": ["..."] }
    }
  ],
  "items": [
    { "ts": 1796354100000, "reqId": "d7d0...", "code": "model_requires_credits", "status": 402,
      "model": "solar-pro-4", "account": null, "ms": 0, "stream": false, "phase": "chat", "message": "..." }
  ],
  "runtime": [{ "code": "model_requires_credits", "count": 4 }]
}
```

`phase` 说明错误发生在哪一层：

| phase | 含义 |
|---|---|
| `preflight` | 进上游之前就被代理挡掉（key 无效、模型未开放、参数不对） |
| `scheduling` | 号池没有可用账号（`no_account` / `all_accounts_cooling`） |
| `chat` | 真打了上游，上游/网络给的错误 |

只有 `chat` 计入 `chatErrorRate`；`preflight` / `scheduling` 是调用方的问题，单独统计。

### `POST /api/ai/selftest`

```json
{
  "ok": true,
  "level": "ok",
  "totalMs": 6250,
  "summary": "全部通过",
  "steps": [
    { "step": "store:writable", "ok": true, "ms": 0, "critical": true, "detail": { "file": "...", "sizeBytes": 43873 } },
    { "step": "upstream:catalog", "ok": true, "ms": 310, "critical": true, "detail": { "models": 30, "latest": "0.6.30" } },
    { "step": "account:账号 1", "ok": true, "ms": 1324, "detail": { "tier": "new", "credits": 4000, "expiresAt": 1804085547000 } },
    { "step": "ads:impression", "ok": true, "ms": 1147, "detail": { "account": "账号 1" } },
    { "step": "chat:roundtrip", "ok": true, "ms": 2457, "critical": true,
      "detail": { "model": "particle-ai/particle-1", "usage": { "prompt_tokens": 89, "completion_tokens": 18 }, "costUsd": 0 } }
  ],
  "playbook": { "...": "失败步骤对应的手册" }
}
```

参数：`{ "accounts": 3, "chat": true, "model": "particle", "stream": false }`

- `critical` 为真的步骤（存储、目录、真实 chat）失败 ⇒ `ok: false`；
- 探测本身**不进统计**（它不算用户流量），但会占用一次账号并发坑位。

---

## 错误码手册（节选）

完整列表在 `GET /api/ai/playbook`（40 条），每个码都是 `{ level, title, cause, fix[] }`。

| code | 一句话 |
|---|---|
| `no_account` | 号池里没有可用账号（0 个 / 全停用 / 全过期） |
| `all_accounts_cooling` | 全在冷却，`retry-after` 告诉客户端等多久 |
| `unauthorized` | 账号 JWT 失效，已被自动停用 |
| `ads_required` | 广告曝光不足（上游拿广告挡免费额度），代理会自动重打曝光 |
| `concurrent` / `concurrent_session` | 每号 1 并发 / 4 个 session 坑，代理换号或 reset |
| `hourly_ceiling` / `daily_cap` | 上游小时 / 日上限，只能加号或等 |
| `credits_exhausted` | 每天 4000 credits 用完（北京时间 08:00 重置） |
| `model_requires_credits` | 付费模型，免费号用不了（402） |
| `model_disabled` / `model_not_allowed` | 被本地模型策略 / Key 白名单挡住 |
| `invalid_api_key` / `key_disabled` | 客户端拿错 key / key 被停用 |
| `key_concurrency_exceeded` | 该 key 的 `maxConcurrency` 已占满 |
| `queue_full` | 排队来不及，立刻 429 + `retry-after`（不是故障） |
| `conversation_owner_conflict` | 同一条对话被拆到了不同账号（409）。上游用 200 + 一段英文占位表达，usage 全零；代理已撤销亲和并换号，试遍仍不行才回 409 |
| `account_review` | 某号被上游拉去人工审查（403 `this account is under review`）。账号级问题：代理立即停用该号、清掉它的亲和绑定并换号重试，不影响其它号 |
| `server` / `http_502` / `timeout` | 上游 5xx 或超时 |
| `upstream_unavailable` | 连 freepi 都打不通 |

> `conversation_owner_conflict` 有个特别之处：上游对「对话被别的账号占用」**不给错误码**，而是回 `200` + `usage` 全零 + 那句话放在 `choices[0].message.content` 里。不识别的话，下游看到的是「模型答了一句英文政策」，统计里干干净净一条错都没有。代理的会话亲和（`settings.conversationAffinity`，默认开）就是为了让它不要发生。

---

## AI 用法示例

把下面这段丢给任意会调工具的模型，它就能自己巡检：

```
你是 freepi2api 的运维助手。先用 GET /api/ai 看接口目录，然后：
1. GET /api/ai/diagnose —— 如果有 findings，按每条 fix 里的步骤给出结论；
2. 需要细节时查 GET /api/ai/errors?includePlaybook=1 和 /api/ai/stats?days=1；
3. 怀疑上游/账号有问题时 POST /api/ai/selftest {"chat":true}；
4. 只根据返回的 JSON 说话，不要臆测；所有时间戳是毫秒 UTC。
认证：Authorization: Bearer <aiToken>
```

命令行体检（对运行中的实例）：

```bash
node scripts/probe-ai.mjs --selftest          # 全部接口 + 主动自检
node scripts/probe-ai.mjs --chat              # 顺带真发一次 /v1 请求验证统计链路
node scripts/probe-ai.mjs --token fpops-xxx   # 直接用诊断 Token，免登录
```

---

## 与 `/api/*` 的关系

| | `/api/*`（后台） | `/api/ai/*`（机器） |
|---|---|---|
| 认证 | 必须 cookie | cookie / aiToken / chat key |
| 形态 | 给页面渲染用 | 自描述、可过滤、带手册 |
| 结论 | 原始数据 | `diagnose` 直接给 level + 修复建议 |
| 探测 | 无 | `selftest` 逐项打上游 |

两者读同一份 `store`，不会互相干扰。
