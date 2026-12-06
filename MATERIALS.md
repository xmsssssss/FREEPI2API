# freepi2api · 开工前的材料清单

> 参考实现：<https://github.com/pingmike2/freepi2api>（MIT，Cloudflare Worker，单文件零依赖）
> 上游：`api.freepi.ai`（free-pi 官方后端，协议由 `free-pi-cli` 逆向得出）
> 本文档状态：**材料统计阶段，尚未写业务代码**。已实测项标 ✅，推测/待验证标 ⚠️。

---

## 0. 参考实现干了什么（我们要复刻的动作）

```
OpenAI SDK ──POST /v1/chat/completions──▶ 我们（Worker / Node）
                                            │ 1 校验自己的 WORKER_API_KEY
                                            │ 2 从号池取一个 freepi JWT
                                            │ 3 打一次广告曝光（否则 403 ads_required）
                                            │ 4 透传到 api.freepi.ai/v1/chat/completions
                                            ▼
                                      api.freepi.ai（单账号单并发）
```

上游**本身就是 OpenAI Chat Completions 协议**，所以这活不是「协议翻译」，而是：**鉴权包装 + 号池/限流调度 + 广告曝光维持 + 错误码归一化 + 模型目录合成**。这五点就是全部工程量。

---

## 1. 已实测到的上游事实（可直接当材料用）

| 项 | 实测结果 | 状态 |
|---|---|---|
| 基址 | `https://api.freepi.ai`（CLI 内可用 `FREEPI_BASE_URL` 覆盖，`main-sw1bdq8m.js:7004`） | ✅ |
| `GET /client-version` | **无需鉴权**，200，返回 `min:0.6.28` / `latest:0.6.29` / `latest_dsh_plugin_version` + **完整 29 条模型目录**（`id/name/free/access/usage_x/section/stats_id`）+ `fusion:{planner,executor}` | ✅ 已抓全量 JSON |
| `GET /v1/models` | **404**（上游没有 OpenAI 风格的 models 端点）→ 我们自己的 `/v1/models` 必须**由 `/client-version` 合成** | ✅ |
| `POST /auth/github/device` | 无需鉴权，200，返回 `session_id / user_code / verification_uri / interval:5 / expires_in:899` | ✅ 实跑过 |
| `POST /auth/connect/start` | 无需鉴权，200，返回 `session_id(uuid) / poll_secret / token(43字符不透明) / confirm_code("XXXX-XXXX") / connect_url("https://freepi.ai/connect#t=<token>") / expires_in:1800 / interval:2` | ✅ 实跑过（2026-12-03） |
| `POST /auth/connect/poll` | 无需鉴权，`{session_id, poll_secret}` → 未授权时 `200 {"status":"pending"}`；授权后返回 `{token}`。错误码：403 `denied`/`consent_required`、410 `expired`、409 `already_used` | ✅ 实跑过 |
| `POST /auth/guest` | **403**（需设备指纹或已关闸）→ 游客白嫖这条路走不通 | ✅ 实跑过 |
| `GET /me` 带 Clerk 的 `__session` | 401（空 body），与垃圾 token 的 401 无法区分 → 上游不接受 Clerk 会话令牌 | ✅ 实跑过 |
| `POST /v1/chat/completions`（无 token） | 401 `{"code":"unauthorized","message":"missing bearer token","error":{...,"type":"free_pi_error"}}` | ✅ |
| `GET /ads/next?slot=banner`（无 token） | 401，同上结构 | ✅ |
| `GET /usage` | **404** → 额度端点不是 `/usage`，CLI 用的是 `GET /me` | ✅ |
| `GET /me` 额度字段 | `allowance_credits:4000` / `remaining_credits_today` / `cap_usd_today:0.3` / `remaining_usd_today` / `credit_usd`(钱包) / `premium_credits` / `refill_at`(UTC 零点) / `tier:"new"`。实测 **1 credit ≈ $0.000075**，4000 credits ≡ $0.30 | ✅ |
| 上游 `usage.cost` | OpenRouter 一系响应带 `usage.cost` + `cost_details.upstream_inference_cost`；`particle`/`glm-5.3-flash` 没有该字段。freepi 的实际扣费 ≈ 上游 cost × 倍率（solar 10×、qwen 6.2×、gpt-oss 2.1×） | ✅ |
| 推理模型字段 | `gpt-oss-20b`/`qwen3.7-flash` 把思考放在 `message.reasoning`、`reasoning_details[]`；`glm-5.3-flash` 放 `reasoning_content`。`max_tokens` 太小时 `content` 为 null/空 | ✅ |
| 付费模型的拒绝 | 对 `premium_only` 模型请求 → **403** `{"code":"model_requires_credits","message":"This model needs premium credits…"}`。注意它也是 403，不能和 `ads_required` 混为一谈（混了会把好号全冷却） | ✅ 实跑过 |
| 未知模型的静默回落 | 传 `model:"no-such-model-xyz"` → **200**，但响应里 `model` 变成 `particle-ai/particle-1`。上游不报错，直接回落到默认模型 → 代理必须自己拒绝未知模型 | ✅ 实跑过 |
| 模型目录规模 | 30 个：3 个 `free_unlimited` + 6 个 `access:free` + 21 个 `premium_only`（2026-12-03 快照） | ✅ |
| `POST /session/reset` | 端点存在（无 token 时 401） | ✅ |

### 从 `free-pi-cli@0.6.30` 反出的协议常量（本地已解包，见 `_materials/cli/package/dist/`）

| 常量 | 值 / 说明 | 出处 |
|---|---|---|
| `CONSENT_VERSION` | `"4"` | `main-sw1bdq8m.js:18311` |
| 设备登录 | `POST /auth/github/device` → `{poll_secret:true}` | `:17397` |
| 同意书 | `POST /auth/consent` `{session_id, consent_version, ...attribution}` | `:17414` |
| 游客态 | `POST /auth/guest` `{consent_version,...}` ← **不登 GitHub 也能跑小额试用** | `:17441` |
| 换 token | `POST /auth/token` `{session_id, timezone, locale}` | `:17538` |
| 浏览器连接 | `POST /auth/connect/start` → 拿 `connect_url` 让用户在浏览器确认 → `POST /auth/connect/poll` `{session_id, poll_secret}`（`pollForToken` 传 `endpoint:"/auth/connect/poll"`） | `:17414-17425`、`:18764` |
| 会话重置 | `POST /session/reset` | `:19078` |
| 账号信息 | `GET /me`（额度/credits/consent_version/guest 标记） | `:7601` |
| 当前同意书 | `POST /me/consent` `{consent_version}` | `:17649` |
| 聊天 | `${base}/v1/chat/completions`，`api:"openai-completions"` | `:6141-6163` |
| 聊天必带头 | `Authorization: Bearer <JWT>`、`x-session-id`、`x-client-version` | `:6163` |
| 广告 1 | `GET /ads/next?slot=banner`，头：`x-session-id`、`x-turn-id`、`x-client-version`、`x-client-os`、`x-client-arch`、`x-ad-layout:2`、`x-client-timezone`、`x-client-locale`、`x-ad-trigger`、`x-freepi-ad-context`(可 opt-out) | `:7371-7409` |
| 广告 2 | `POST /ads/impression` `{ad_id, click_token, imp_fired:true}` | `:7591` |
| 广告 3 | `GET <imp_url>`（仅允许 `*.trygravity.ai/.com`） | `:7561-7577` |
| 广告 token 头 | `x-freepi-ad-token` | `:5495` |
| 其他 `x-freepi-*` 头 | `notice` / `cost-exp` / `signin-exp` / `tool-meta` / `compacted` / `tool-errors` / `subagent` / `remote-turn` / `features:choice-prompts` | 多处 |
| 模型默认 | `particle`（目录 `default_model`）；CLI 内部 `MODEL_ID="deepseek/deepseek-v4-flash"` | `:6139` |
| 上下文窗口表 | 按 model id 硬编码，deepseek 系 1.05M，`UNKNOWN_MODEL_WINDOW` 兜底 | `:6130-6138` |

### 上游限流/错误码表（决定号池调度逻辑）

`limit` 字段枚举：`hourly_ceiling`｜`daily_cap`｜`rolling_cap`｜`global_cap`｜`queue_wait`｜`concurrent`｜`concurrent_session`｜`guest_allowance`（`:5815-5824`）
其他 `code`：`ads_required`｜`credits_exhausted`｜`consent_required`｜`unauthorized`｜`github_signin`
字段：`lane`(fast/slow)｜`retry_after_seconds`｜`clears_at`｜`remaining_credits_today`｜`hourly_ceiling`｜`prompt`

> 关键结论（决定项目形态）：**账号级单并发**（第二条并发 429 `concurrent`）、**最多 4 个会话坑**（`concurrent_session`，占满 30 分钟才释放，可 `POST /session/reset` 抢回）、**`hourly_ceiling` 只能换号解**、**`ads_required` 按 session 计曝光**（没曝光会被 200 假响应「out of date」骗过客户端，`prompt_tokens:0`）。

---

## 2. 材料清单（按「必须先拿到」排序）

### A. 账号与凭证材料 —— 没有这些什么都跑不起来

| # | 材料 | 获取方式 | 谁出 | 状态 |
|---|---|---|---|---|
| A1 | GitHub 账号（≥30 天，否则拿不到开户奖励额度） | 自己的 | 你 | ⬜ |
| A2 | freepi JWT（90 天有效，**一次性发放，丢了只能重新授权**） | 三步：device → `github.com/login/device` 授权 → 轮询 `/auth/token` | 你（我可以写好脚本） | ⬜ |
| A3 | 号池：N 个账号的 JWT（N≥2 才有意义，专治 `hourly_ceiling`） | 每个号走一遍 A2 | 你 | ⬜ |
| A4 | 客户端密钥 `WORKER_API_KEY` | 自定义随机串 | 我生成 | ⬜ |
| A5 | 存储方式：`wrangler secret` / `.dev.vars`（本地、入 .gitignore） | — | 我 | ⬜ |

> 判定：A2 用 `POST /auth/github/device` + `{"session_id","timezone","locale"}` 轮询即可，**已实测端点活着**，不需要你的 GitHub 密码、不需要 OAuth app、不需要 cookie。
>
> 更省事的是 A2'：`POST /auth/connect/start` 拿 `connect_url`，**浏览器里已登录 freepi.ai 的用户点一下确认**，`/auth/connect/poll` 就会吐 JWT —— 不用在 GitHub 再输设备码。已实装为后台「＋ 浏览器连接」。
>
> ⚠️ 反例（2026-12-03 实测）：从浏览器直接复制 cookie **不行**。`freepi.ai` 由 Clerk 托管会话，`__session` 里的 JWT `iat=1796306402 / exp=1796306462`，寿命 **60 秒**，签发方 `https://clerk.freepi.ai`；`__refresh_*` 刷新要走 Clerk 前端 API（带 bot 保护），代理不应碰。`GET /me` 带该 token 返回 401，与垃圾 token 无差别。

### B. 上游协议材料 —— 大部分已经拿到，只剩边角

| # | 材料 | 现状 |
|---|---|---|
| B1 | 基址 + 6 个鉴权端点 + 3 个广告端点 + `/me` | ✅ 全部定位，含请求体字段 |
| B2 | 必带头集合（含广告专用头） | ✅ 已抄出 |
| B3 | `CONSENT_VERSION` 当前值 `4` | ✅（但**会变**，需要启动时从 `/client-version` 或 `/me` 自校准） |
| B4 | 模型目录字段语义（`usage_x` 倍率 / `section:"defense"` / `access`） | ✅ 已抓真样本 |
| B5 | 完整错误码 → OpenAI error 映射表 | ⚠️ 参考实现只给了一部分文案，需**用真 JWT 打一遍**收集真实响应体 |
| B6 | 真实 200 响应体结构（是否 100% 标准 OpenAI、SSE 是否带 `data: [DONE]`、有无私有字段） | ⚠️ **待有 token 后实测**（唯一的硬缺口） |
| B7 | 「假 200」识别规则（`ads_required` 时返回 200 + `prompt_tokens:0`） | ⚠️ 需实测确认触发条件 |
| B8 | 日额度真实数值与重置时区（README 说 15000 credits / UTC 零点，CLI 显示按 ET 回填） | ⚠️ 冲突，**待实测** |
| B9 | 协议版本漂移监控方式（`min/latest` 来自 `/client-version`） | ✅ 已有，落成启动自检 |

### C. 运行与部署材料

| # | 材料 | 备注 | 状态 |
|---|---|---|---|
| C1 | Cloudflare 账号 + Workers 免费额度 | 参考实现路线；免费 10 万请求/天够个人用 | ⬜ 你确认 |
| C2 | `wrangler`（或 `npx wrangler`，免装） | 部署/secret/tail 全靠它 | ⬜ |
| C3 | 自定义域（可选但强烈建议） | `*.workers.dev` 在部分 ISP 被拦（error 1042），需绑自有域 | ⬜ 你有域名就上 |
| C4 | 备选运行时 | 若不想上 CF：Node 22+/Bun 单文件 + 反代（VPS/家里盒子），代码同一套抽象 | ⬜ 待选 |

### D. 代码骨架材料（我们自己的仓库）

```
freepi2api/
├─ src/
│  ├─ index.js        # 入口：路由 /v1/chat/completions /v1/models /v1/usage /healthz
│  ├─ auth.js         # device flow → JWT → /auth/token 轮询；consent 提交
│  ├─ pool.js         # 号池：顺序/冷却/错误分类/换号、/session/reset 自愈
│  ├─ ads.js          # 三步曝光（next → impression → imp_url）
│  ├─ upstream.js     # 透传、SSE 转发、错误归一化、假200识别
│  └─ catalog.js      # /client-version → OpenAI /v1/models 合成 + 倍率表
├─ wrangler.toml      # 无 secrets
├─ .dev.vars.example  # 本地模板，真文件不入库
├─ .gitignore
├─ README.md          # 中文为主，坑列表标题即答案
├─ CONTRIBUTING.md    # 沿用参考实现的三条硬约束
├─ LICENSE            # MIT
└─ test/
   ├─ probe.mjs       # 上游探针（无需 token 的部分先跑通）
   └─ smoke.mjs       # 最小 1 条消息 + max_tokens 限制的端到端
```

硬约束（沿用参考实现，我认为都对，建议保留）：**单文件/零依赖**、**密钥永不入库**、**协议改动必须有 curl 实测依据**。

### E. 测试与观测材料

| # | 材料 | 用途 |
|---|---|---|
| E1 | `node --check` + `wrangler dev` 本地环 | 语法/路由自测 |
| E2 | 无 token 探针（`/client-version`、401 形状） | 不花额度就能验证 80% 代码 |
| E3 | 有 token 最小探针（1 条消息，`max_tokens:8`） | 验证 200 / SSE / 错误码，成本≈几十 credits |
| E4 | `wrangler tail` 实时日志 | 排 403/429 |
| E5 | 自身 `/v1/usage`（号池每个号的 remaining/lane/limit） | 运维面板，参考实现有，值得照做 |
| E6 | OpenAI SDK 客户端（python/node 各一个 10 行脚本） | 验收「真的是标准 API」 |

### F. 客户端对接材料

| # | 材料 |
|---|---|
| F1 | `base_url` 指向我们的 Worker，`api_key` = `WORKER_API_KEY` |
| F2 | 模型 id 映射表（上游 id 直接用，如 `particle` / `deepseek-v4.1-flash` / `solar-pro-4`；未知 id 上游会落回 `deepseek-v4-flash`） |
| F3 | `stream:true` 的 SSE 透传验证（不经缓冲、不改 chunk） |
| F4 | 倍率提示：`usage_x` 高的一发就把日额度烧光（ultrafast 类 ~200x），README 里要写死 |
| F5 | 我们自己 DSH 的接入点：`dsh` 侧 provider 配置（`base_url` + key + 模型清单） |

### G. 合规与风险材料（写进 README，不写就等着被问）

- 上游 ToS/Privacy 摘要：会话内容会进训练、可能转售；**别塞密钥和客户代码**。
- 我们的 Worker **不落库、不留日志**（与参考实现一致）。
- JWT 绑定你的 GitHub 账号，泄漏=额度送人。
- 上游随时可加闸/改协议；`min/latest` 自检 + 明确「不担保可用性」。

---

## 3. 需要你拍板的 6 件事（拍完我就开工写代码）

1. **部署形态**：Cloudflare Worker（照参考实现）/ 还是 Node 单文件跑 VPS + 我这边直接给你可跑的 `npm start`？
2. **账号数**：先 1 个号跑通（最省事），还是一上来就做号池（代码量 +30%，但抗 `hourly_ceiling`）？
3. **是否有域名**：没有就先用 `*.workers.dev`，被 1042 拦了再说。
4. **要不要 guest 通道**：`/auth/guest` 可以完全不登 GitHub 拿小额试用，适合先验证协议——要不要我把它做成 `GUEST_MODE=1`。
5. **默认模型**：`particle`（官方 default，free_unlimited）还是 `deepseek-v4.1-flash`（也是 free_unlimited，1.05M 上下文）？
6. **是否顺手做 DSH 侧接入**：把 Worker 配成 DSH 的一个 provider（这样你在 DSH 里就能选 freepi 的模型），还是先只要裸 API？

---

## 4. 里程碑（确认后按此推进）

| 阶段 | 产出 | 需要材料 | 不花额度？ |
|---|---|---|---|
| M0 | `test/probe.mjs`：跑通 `/client-version`、device flow、401 形状 | 无 | ✅ 不花 |
| M1 | 单号透传：`/healthz` + `/v1/models` + `/v1/chat/completions`（非流式） | A2 | 少量 |
| M2 | 流式 SSE + 错误码归一化 + 假 200 识别 | A2 + B5/B6/B7 实测 | 少量 |
| M3 | 号池 + `/session/reset` 自愈 + `/v1/usage` | A3 | 少量 |
| M4 | 广告三步内置 + `CONSENT_VERSION` 自校准 + 版本漂移告警 | A2 | 少量 |
| M5 | README/坑列表 + OpenAI SDK 双语言验收 | 全部 | 少量 |

---

## 5. 本地已有材料（已落盘，可直接用）

- `_materials/fpcli.tgz` — `free-pi-cli@0.6.30` 官方包（500 KB）
- `_materials/cli/package/dist/main-sw1bdq8m.js` — 主 bundle，**协议逆向的一手依据**（25.6k 行，含全部端点/头/错误码/同意书版本）
- `_materials/cli/package/dist/index-jpkh3qmw.js` — CLI 参数与 `FREEPI_BASE_URL` 等 env 定义
- 实测记录：`/client-version` 全量 JSON、device flow 响应、各端点 401/404 形状（见本文档第 1 节）

> 结论：**协议材料已经够开工了**，唯一硬缺口是「有 JWT 之后的真实 200/SSE 响应体」，那个必须等你给 A2。
