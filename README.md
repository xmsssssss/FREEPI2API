# freepi2api

把 [freepi.ai](https://freepi.ai) 的免费 coding 模型额度，包成**标准 OpenAI API**，带**多账号号池（每号严格 1 并发）、冷却轮询、管理后台、账号导入导出、Token 统计**。

零依赖：只用 Node 内置模块，`npm install` 都不用跑。

```
OpenAI SDK / Cursor / Hermes / 自建服务
        │  POST /v1/chat/completions
        │  Authorization: Bearer fp-xxxx
        ▼
  freepi2api（本项目）
        │  ① 校验 API Key（RPM / 日配额 / 模型白名单）
        │  ② 号池取号（LRU，1 号 1 锁）
        │  ③ 补广告曝光（不补会被上游 403 / 假 200）
        │  ④ 透传
        ▼
  api.freepi.ai/v1/chat/completions
```

上游本身就是 OpenAI Chat Completions 协议，所以这活不是「协议翻译」，而是**鉴权包装 + 号池调度 + 广告曝光维持 + 错误归一化 + 统计**。

---

## 功能

### 你要的
| 需求 | 实现 |
|---|---|
| 多账号冷却轮询（1 号 1 并发） | `src/pool.js`：每号一把互斥锁，`hourly_ceiling`/`daily_cap` 等按错误码分档冷却，`concurrent_session` 自动 `POST /session/reset` 抢回会话坑并换 sessionId |
| 前端管理 | `public/`：概览 / 账号池 / API Keys / 用量 / 实时日志 / 设置，原生 JS，无构建 |
| 账号导入导出 | JSON 数组、`{"tokens":[...]}`、多行文本、整个导出文件都吃；坏输入逐条给拒绝原因；导出可选是否带 JWT；按 token 指纹自动去重 |
| OpenAI 协议对外 | `/v1/models`、`/v1/chat/completions`（含 SSE 流式），错误体也是 OpenAI 格式 |
| Token 统计 | 按天 / 模型 / 账号 / Key 四维聚合，入/出 tokens、真实上游成本（$）、成功率、耗时、最近请求记录 |
| 平台账号登录 | 后台点「＋ 浏览器连接」（浏览器已登录 freepi.ai 就一步）或「GitHub 设备码」，浏览器授权后自动入库，不用手抠 JWT |
| 账号启停 | 单个 / 批量启用停用、清冷却、重置会话、测试、删除 |
| 模型管理 | 三档开放策略（**默认只放免费档**）+ 逐模型开关；付费模型在代理层就挡掉，不白跑上游 |
| 给 AI 的接口 | `/api/ai/*`：自描述目录、`diagnose` 结论 + 修复建议、延迟分位、错误码手册、`selftest` 逐项探测；用诊断 Token 鉴权，不吃 cookie |

### 我作为开发者顺手加的
- **凭证识别层**（`src/token.js`）：把粘贴进来的东西分类成「能进号池的令牌」或「带原因的拒绝」——过期 JWT、被截断的 JWT、Clerk 60 秒会话 cookie 全部在入口拦下并给出下一步该点哪个按钮。
- **API Key 体系**：每把 key 独立 RPM、每日 token 配额、模型白名单；只存哈希，明文只显示一次。
- **在线调试**：后台选模型发一句话，直接验证账号/广告/模型链路，不用去开客户端。
- **上游自愈**：JWT 过期自动标记、401 自动停用该号、`concurrent_session` 自动 reset、假 200 自动重打曝光并换号重试。
- **失败快速返回**：号池空了立刻 503（4ms），全在冷却返回 429 + `Retry-After`，不再干等 25s。
- **模型目录热更新**：从 `/client-version` 拉 30 个模型 + 倍率 + `client-version` 版本号，10 分钟缓存，跟着上游走。
- **审计 + 实时日志**：登录、增删账号、改设置都留痕；日志走 SSE 推到前台。
- **统计不掺水**：非流式用上游真实 usage；流式自动补 `stream_options.include_usage` 抓 usage；实在拿不到才估，并打 `estimated` 标记。
- **诊断接口**（`src/ai.js` + `src/metrics.js`）：把「统计 / 报错 / 探测」三件事做成机器可读的 JSON，AI 读完能直接说「哪个号废了、该点哪里修」，不用你人肉对着日志猜。

---

## 快速开始

```bash
cd freepi2api
# 可选：cp .env.example .env 并改端口/密码
node src/server.js
```

首次启动会生成管理员密码并打印：

```
  ┌────────────────────────────────────────────────┐
  │  管理后台初始密码: xxxxxxxxxxxxxxxx            │
  └────────────────────────────────────────────────┘
  管理后台   http://127.0.0.1:8899/
  OpenAI 端点 http://127.0.0.1:8899/v1
```

（也可以用 `ADMIN_PASSWORD=你的密码 node src/server.js` 指定；默认端口 8899，冲突就改 `PORT`。）

### 1. 加账号（必须，否则号池是空的）

三种方式，任选：

**A. 浏览器连接（最省事）**：后台 →「账号池」→「＋ 浏览器连接」→ 弹出 `freepi.ai/connect#t=…` → 浏览器里点一下确认 → 自动入库。
不用再登 GitHub（浏览器里已登录 freepi.ai 就行）。

**B. GitHub 设备码**：后台 →「账号池」→「GitHub 设备码」→ 给设备码 → 打开 GitHub 授权 → 自动入库。

**C. 导入**：把导出文件（或一串 JWT）粘进「导入」。

底层就这几个端点（代理替你做了）：

```bash
# A 浏览器连接：先起会话，拿 connect_url 去浏览器确认，再轮询换 JWT
curl -X POST https://api.freepi.ai/auth/connect/start -H 'content-type: application/json' \
     -d '{"consent_version":"4","client":{"os":"win32","cli_version":"0.6.29"}}'
# → {session_id, poll_secret, confirm_code, connect_url:"https://freepi.ai/connect#t=...", expires_in:1800, interval:2}
curl -X POST https://api.freepi.ai/auth/connect/poll -H 'content-type: application/json' \
     -d '{"session_id":"...","poll_secret":"..."}'
# → {"status":"pending"} 反复轮询，直到 {"token":"eyJ..."}

# B 设备码
curl -X POST https://api.freepi.ai/auth/github/device -H 'content-type: application/json' -d '{"poll_secret":true}'
curl -X POST https://api.freepi.ai/auth/token -H 'content-type: application/json' \
     -d '{"session_id":"...","timezone":"Asia/Shanghai","locale":"zh-CN"}'
# → {"token":"eyJ..."}  一次性发放，90 天有效
```

> **⚠️ 不能贴浏览器 cookie。** `freepi.ai` 用的是 Clerk，`__session` 里那个 JWT 的 `iat`/`exp` 只差 **60 秒**（实测 `iat 1796306402 → exp 1796306462`），签发方 `clerk.freepi.ai`。浏览器每秒换新，存进号池立刻失效。导入时这类输入会被明确拒绝并告诉你改用 A 或 B，不会默默存成一个坏账号。

多号就重复几遍。号池的价值全在 `hourly_ceiling` —— 它按小时计，刷广告也解不开，只能换号顶。

### 2. 建 Key
后台 →「API Keys」→ 填名字 → 创建 → **完整 key 只显示这一次**。

### 3. 接入

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8899/v1
export OPENAI_API_KEY=fp-xxxxxxxx

curl $OPENAI_BASE_URL/chat/completions \
  -H "Authorization: Bearer $OPENAI_API_KEY" -H 'Content-Type: application/json' \
  -d '{"model":"particle","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

Python：
```python
from openai import OpenAI
c = OpenAI(base_url="http://127.0.0.1:8899/v1", api_key="fp-xxxxxxxx")
print(c.chat.completions.create(model="particle", messages=[{"role":"user","content":"hi"}]).choices[0].message.content)
```

Node：
```js
import OpenAI from 'openai';
const c = new OpenAI({ baseURL: 'http://127.0.0.1:8899/v1', apiKey: 'fp-xxxxxxxx' });
```

---

## 目录结构

```
freepi2api/
├─ src/
│  ├─ server.js   入口：路由挂载、静态、巡检、优雅退出
│  ├─ api.js      管理后台 API（认证/账号/Key/统计/日志/设置/调试）
│  ├─ ai.js       给 AI/运维的诊断接口（/api/ai/*）+ 错误码手册 + 诊断规则
│  ├─ metrics.js  运行时指标：延迟分位、错误码分布、分钟线（内存滚动窗口）
│  ├─ openai.js   对外 OpenAI 层（/v1/models、/v1/chat/completions、SSE）
│  ├─ pool.js     号池：1 号 1 锁、LRU/轮询/优先级、冷却、排队
│  ├─ freepi.js   上游客户端：connect/device flow、/me、chat、ads 三步、session reset、错误分类
│  ├─ token.js    凭证识别：JWT/cookie 分类、过期与 lifespan 判定、粘贴文本拆分
│  ├─ convo.js    会话亲和：对话指纹、占位识别、TTL/LRU 表、落盘恢复
│  ├─ stealth.js  拟人化：账号人格、冷却/曝光抖动、单号日上限
│  ├─ netproxy.js 最小代理客户端：CONNECT 隧道 + TLS，零依赖复刻 fetch 形状
│  ├─ mihomo.js   mihomo 联动：订阅→测速→listeners，给每个账号一个出口端口
│  ├─ store.js    JSON 持久化（原子写、防抖刷盘）、统计聚合、审计
│  └─ util.js     路由、cookie、scrypt、日志、SSE 辅助
├─ public/        管理后台（index.html / app.js / styles.css）
├─ docs/ai-api.md /api/ai 的完整说明（认证、返回样例、AI 用法）
├─ scripts/
│  ├─ smoke.mjs   端到端冒烟（不花额度也能验 80%）
│  ├─ probe-ai.mjs 把 /api/ai/* 全打一遍，可 --selftest / --chat
│  ├─ loadtest.mjs 并发压测：成功率 / 分位延迟 / 池内并发峰值 / queue_full 比例
│  ├─ scale-bench.mjs 号池规模压测：200 账号下 pump/pick/派发吞吐（纯内存）
│  ├─ check-image.mjs 没有 docker 也能验镜像：按 Dockerfile 的 COPY 复刻文件系统真跑一遍
│  ├─ check-entrypoint.sh 用 POSIX sh 真跑容器启动脚本的每条分支（需 sh，CI 可跑）
│  ├─ verify-connect.mjs 连接流程 + cookie 拒绝的现场验收
│  ├─ probe-conversation.mjs 单次判定：上游到底按什么认「同一条对话」（内容 vs sessionId）
│  ├─ probe-conv-hop.mjs 一条多轮对话穿过号池，看第几轮会撞「属于另一个账号」
│  ├─ probe-affinity-spread.mjs 多条不同对话并发进池，验证摊开与亲和命中
│  └─ check-ui.mjs 前端 action/id 一致性自检
├─ test/          node:test：假上游+并发断言（proxy）、凭证识别（token）、AI 接口（ai）、号池调度（concurrency）、存储（store）、会话亲和（convo）、拟人化（stealth）、mihomo 出口与代理隧道（mihomo）
├─ deploy/
│  ├─ mihomo.config.yaml     容器内 mihomo 的初始配置（首次启动生成，之后归后台管）
│  └─ docker-entrypoint.sh   先起 mihomo，等控制器就绪，再 exec node
├─ Dockerfile / docker-compose.yml 单副本部署（号池是内存态，不能多副本）；mihomo 编进同一个镜像
├─ data/store.json 运行时数据（600 权限，已在 .gitignore）
├─ data/requests.jsonl 请求明细（append-only，可随时删，不影响统计）
├─ data/affinity.json 会话亲和表（可删，删了等于让所有进行中的对话重新认号）
└─ MATERIALS.md   上游协议逆向笔记（端点/头/错误码/广告流程）
```

---

## 模型管理（默认只放免费档）

后台「模型」页。上游给 30 个模型，但只有 9 个是你的号真正跑得动的（3 个免费无限 + 6 个免费额度），另外 21 个 `premium_only` 需要买 premium credits，放出去只会 403。所以默认策略是 **`free_only`**：`/v1/models` 只列这 9 个，点名要付费模型直接 `403 model_disabled`，**不会白跑一趟上游**。

| 策略 | 效果 | 适用 |
|---|---|---|
| `free_only`（默认） | 只放 `free_unlimited` + `access:free` | 免费号池 |
| `all` | 30 个全放 | 你买了 premium credits |
| `none` | 只放手动勾选的 | 要精确控制对外清单 |

- **逐模型开关压过策略**：`open`/`close` 写进 `modelOverrides`，「跟随策略」把它清掉。付费模型想单独开一个也行，但如果号没额度，调用会拿到 `402 model_requires_credits`（代理把上游 403 翻译成 402 并保留原因）。
- **未知模型默认拒绝**：上游遇到不认识的 `model` 会**静默回落到 particle**，放行等于让你以为在跑别的模型。要放行去设置里开 `allowUnknownModels`。
- 批量操作：全部启用 / 清除手动设置（一键回到策略决定）。

```bash
curl -X PATCH $BASE/api/models/policy -d '{"policy":"free_only"}'        # 切策略
curl -X PATCH $BASE/api/models/solar-mini-4 -d '{"enabled":false}'       # 单模型关
curl -X PATCH $BASE/api/models/solar-mini-4 -d '{"enabled":null}'        # 回到策略
curl -X POST  $BASE/api/models/bulk -d '{"action":"reset","ids":["..."]}' # 批量
```

---

## 号池与冷却机制

**硬约束**：上游**单账号单并发**，第二条并发返回 429 `concurrent`；每账号最多 4 个会话坑，占满返回 `concurrent_session`（409/429），要 `POST /session/reset` 才能抢回。

| 上游错误 | 代理动作 | 默认冷却 |
|---|---|---|
| `concurrent` | 换号 | 1.5s |
| `concurrent_session` | 自动 reset + 换 sessionId，换号 | 2s |
| `hourly_ceiling` | 换号（刷广告无效） | 5min 或 `retry_after` |
| `daily_cap` / `global_cap` / `rolling_cap` | 换号 | 1h / 15min 或 `retry_after` |
| `credits_exhausted` | 换号 | 6h |
| `ads_required` | 重打广告曝光后重试 | 2s |
| `unauthorized` / 401 | **停用该号** | — |
| `account_review`（403 `this account is under review`） | **停用该号** + 清掉它的亲和绑定，换号 | 24h 且不再回池 |
| 5xx | 换号 | 8s |
| 超时 | 换号 | 6s |
| 「对话属于另一个账号」（200 + usage 全零） | 撤销亲和、换号；试遍仍不行 → 409 | — |

挑号策略（设置里可切）：`lru`（默认，最久没用先上，摊平消耗）/ `rr`（轮询）/ `priority`（按 `priority` 字段）。开启会话亲和时，同一条对话会先钉住原号，策略只对**新对话**生效。

**账号被审查（`account_review`）**：上游会把个别号标记成 under review，此后该号**一切** chat 都回 `403 this account is under review; contact support`。这是账号级问题，跟模型、参数、对话内容无关，所以代理不重试同一个号：立即 `enabled=false`（`disabledReason` 写明原因）、撤销它的亲和绑定、换下一个号。处理完人工去 freepi.ai 确认该号状态，再在后台重新启用。

> 这一条容易踩的坑：`403` 落在「其余 4xx」兜底里会被判成 fatal——账号被当作"无罪"放回 ready，`lastOkAt` 还会被刷新，接下来每次重试都撞同一个 403，错误明细里 `accountId` 全是 `null`，事后根本查不出是哪个号。现在 `classify()` 里给它单独一条规则，且在广告闸判断**之前**（否则 403 无 code 时会先被认成 `ads_required`）。

**广告曝光**：上游按 session 统计曝光，没曝光会 403 `ads_required`，甚至返回 `200 + 空内容 + prompt_tokens:0` 的假响应。代理每次请求前按 TTL（默认 900s）走完三步：`/ads/next?slot=banner` → `POST /ads/impression` → `GET imp_url`（仅 `*.trygravity.*`）。

---

## 拟人化（别让上游把整个号池认成一个程序）

号池能被识别，靠的不是"你用了多少"，而是**一堆号看起来像同一个东西**。上游手里至少有两类信号：

| 信号 | 例子 | 代理能做什么 |
|---|---|---|
| 「你是谁」 | 出口 IP、`x-client-os` / `x-client-arch`、时区 | 只做得到头，IP 只能靠代理池 |
| 「像不像程序」 | 冷却节奏、单号密度、曝光间隔 | 全部能做，见下 |

`src/stealth.js` 里落了四项，默认全开，后台「设置 → 拟人化」可调：

| 手段 | 做法 | 为什么 |
|---|---|---|
| **机器人格** | 每个账号按 `accountId` 哈希固定一套 `os/arch`：55% Windows、25% Apple Silicon、13% Intel Mac、7% Linux | 容器里 `process.platform` 恒为 `linux`，95 个号全报 `linux/x64` 就是"同一台机器"的明牌。人格确定性生成，重启不漂——人格漂移本身也是异常信号 |
| **单号日上限** | `dailyRequestCap` 默认 40 次/号/天，超了当"今天不可用"，按本地日切窗口 | 现场数据：95 个号里，一个号一天 24 次请求、82 万 prompt token，另 20 个号各 1 次。这种长尾是"非个人用量"的最强特征 |
| **冷却抖动** | `cooldownJitter` 默认 0.3，每次冷却在 ±30% 内随机（下限 40ms） | 精确的 1.5s / 2s / 8s 退避，每个号还都一样，等于把调度器指纹写在脸上 |
| **曝光间隔抖动** | `adsTtlJitter` 默认 0.25，TTL 在 900s±25% 内浮动 | 整齐地每 900s 打一次广告曝光，95 个号全对齐，就是一条心跳线 |

还有一个 `requestGapMs`（同号最短间隔），默认 **0 = 关闭**：号少时会明显降吞吐，号多（50+）才有意义。

**必须说清楚边界**：这些只降低"被看出来"的概率，**不改变你违反上游规则这件事**。最大的漏洞是出口 IP——95 个号走一个 IP，上面这些做得再像，上游按 IP 聚类一次就全露了。真要压住，只有两条路：每号独立出口（代理池按号绑定），或者别把单个人不可能达到的量堆上去。代码优化不了这一点。

代码层面还有个反直觉的原则：**分散必须自洽**。美国 IP 配 `ja-JP`、`win32` 配 `arm64`，比整齐划一更容易被揪出来。所以 `locale` / `timezone` 一律跟随全局设置，只分散跟出口 IP 无关的维度。

---

## 出口分离（mihomo）

拟人化之后剩下的那个洞就是 IP。这个功能把它补上：用 [mihomo](https://github.com/MetaCubeX/mihomo) 把一个机场订阅展开成 N 个端口，**每个端口固定走一个节点，每个账号绑一个端口**。

### mihomo 跑在哪

**直接装在应用容器里，跟 node 同一个容器。** 没有第二个容器，没有 sidecar。

- `Dockerfile` 是多阶段的：阶段 1 从官方镜像 `metacubex/mihomo:latest` 把二进制抠出来（不写死路径，构建时探测并跑一遍 `-v`，架构不匹配当场失败），阶段 2 是 `node:22-alpine` 把它 `COPY` 进来
- `deploy/docker-entrypoint.sh` 先把 mihomo 拉起来（后台），等控制器就绪，再 `exec node`。**node 始终是前台主进程**——容器日志、退出码、信号全按 node 来
- 出口代理只服务本进程：账号走 `127.0.0.1:<port>`。同一个网络命名空间里这件事零成本；拆两个容器反而要多处理容器名解析、端口可达性、谁先起来
- 只当多端口出口用（`listeners`），**不跑 TUN**，所以不需要 `NET_ADMIN`、不需要 privileged、不需要 `cap_add`
- 一个端口都不映射到宿主机

所以 `docker compose up -d --build` 之后就完事了，`MIHOMO_API_URL` 默认就是 `http://127.0.0.1:9090`。

顺带白拿一个好处：**配置会落盘**。mihomo 的 `PUT /configs` 只改内存，所以同步完的配置同时写进 `/data/mihomo/config.yaml`——正好是 entrypoint 交给它 `-f` 的那个文件。容器重启后读同一份，每号出口端口原样回来，不用回后台重同步。

> 落盘顺序是「先让 mihomo 接受，再写文件」：它认了才说明配置合法，反过来一旦被拒，重启就卡在这份坏配置上起不来。同步中途失败（比如测速全挂）也不会写入中间态。

**也可以接外部的 mihomo**：`FP2A_MIHOMO=0` 关掉自带那份，`apiUrl` 填它的 `external-controller`（跨机 `http://10.0.0.5:9090`），`proxyHost` 填本进程连它的主机名。这时 `listeners` 会自动绑 `0.0.0.0`（见下表）。

> 环境变量只在后台这几个字段「没被手动改过」时生效。改过之后重启不会被冲掉（`apiUrlTouched` / `proxyHostTouched` / `configPathTouched` 标记落盘）。

### 前置

- 自带的那份是 mihomo（Clash.Meta）**1.19+**——`listeners` 带 `proxy` 字段的版本才有这能力
- 订阅必须是 **clash YAML**（机场地址一般加 `&flag=clash`）。base64 分享链接不支持——那种格式得自己转协议，交给 mihomo 更省事
- 容器要能出网（拉订阅、连节点）

### 用法

后台「设置 → 出口（mihomo）」填**订阅地址**——这是唯一必须自己填的一项，其余都已预填成内置的地址——然后点**同步节点并分配**：

点完之后发生这些事：

```
1. 推一份最小配置 → mihomo 开始拉订阅
2. 等 /proxies 里出现节点（最多 45s）
3. 逐个 /proxies/:name/delay 测速，按延迟升序
4. 取前 N 个（N = 启用账号数，或用 Top N 覆盖）
5. 再推一份带 listeners 的配置 → 每个端口绑一个节点
6. 逐个探端口，确认真的能出去
7. 账号按 id 稳定排序，第 i 个号拿第 i 个端口
```

生成的配置长这样（每个节点套一个单成员 select 组，这样节点名里有什么怪字符都不用管）：

```yaml
proxy-providers:
  freepi-sub:
    type: http
    url: "https://.../sub?token=...&flag=clash"
    interval: 3600
    path: ./providers/freepi-sub.yaml
proxy-groups:
  - { name: fp-g-1, type: select, proxies: ["日本 02"] }
  - { name: fp-g-2, type: select, proxies: ["美国 03"] }
listeners:
  - { name: fp-l-1, type: mixed, listen: 127.0.0.1, port: 20001, proxy: fp-g-1 }
  - { name: fp-l-2, type: mixed, listen: 127.0.0.1, port: 20002, proxy: fp-g-2 }
rules:
  - MATCH,DIRECT
```

之后 `freepi.authed()` 里，账号有 `proxyPort` 就走那条 CONNECT 隧道（`src/netproxy.js`，零依赖自己实现的），没有就直连。**同号的广告曝光回连也走同一个出口**——chat 和曝光来自两个 IP 反而更可疑。

### 几个必须知道的点

| 事项 | 说明 |
|---|---|
| **会覆盖 mihomo 的运行配置** | 走 `PUT /configs` 的 `payload`。同步成功后同一份配置还会写到 `MIHOMO_CONFIG_PATH`（容器里是 `/data/mihomo/config.yaml`，跟 entrypoint 的 `-f` 是同一个文件），所以容器重启后节点分配自动回来 |
| **节点不够会短** | 订阅只有 5 个可用节点、你有 95 个号 → 前 5 个号分到端口，其余 94 个**仍然直连**。接口会回 `warning` 和 `short` 数字，不会硬塞重复节点 |
| **端口占用** | 起始端口 20001 往后顺延，号多就要一段连续端口。别和 mihomo 自己的 `mixed-port` 撞 |
| **出口主机与 listener 绑定** | `listeners` 的 `listen` 跟着 `proxyHost` 走：`proxyHost` 是回环（`127.0.0.1`/`localhost`/`::1`）就只绑 `127.0.0.1`，否则绑 `0.0.0.0` 好让别的机器连进来。内置部署两边都是回环 |
| **`external-controller` 只取端口** | `apiUrl` 的 hostname 是「本进程怎么找到它」，不等于「它该绑哪儿」，何况容器名它自己压根解析不了。所以：回环 → 绑 `127.0.0.1`，其余 → 绑 `0.0.0.0` |
| **mihomo 进程挂了** | entrypoint 里有看护：它退出就把主进程也带走，容器整体重启（`restart: unless-stopped`）。不会出现「node 活着但出口全废」这种静默状态 |
| **账号顺序稳定** | 按 `accountId` 字典序分配。账号列表抖动不会让某个号悄悄换出口——一条对话换 IP 比不换更容易被盯 |
| **隧道断了会怎样** | 已有连接是 keep-alive 的，短时间内还能用；新连接会失败，表现为上游请求报 `proxy_connect_failed`。`/api/mihomo/probe` 能立刻查出来 |

### 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/mihomo` | 当前配置 + 已分配的端口 |
| POST | `/api/mihomo/sync` | 拉订阅 → 测速 → 推配置 → 分配端口（可带 `{"mihomo":{...}}` 顺带改配置，`{"probe":false}` 跳过端口探测） |
| POST | `/api/mihomo/assign` | 用上次同步的节点重新分配（加了号之后用） |
| POST | `/api/mihomo/probe` | 逐个探已分配的端口 |
| DELETE | `/api/mihomo/assign` | 清空所有分配，回到直连 |

---

## 会话亲和（一条对话只能待在一个号上）

上游会把**一条对话绑在首次服务它的账号上**。换号继续这条对话，它不会给你错误码，而是回：

```
HTTP 200  content-length: 411
{"id":"chatcmpl-freepi-…","object":"chat.completion",
 "choices":[{"index":0,"message":{"role":"assistant",
   "content":"This conversation belongs to another free-pi account. Sharing or rotating accounts isn't allowed; use one account per person."},
   "finish_reason":"stop"}],
 "usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0}}
```

要点：**它是 200，usage 全零，那句话在 `content` 里**。当成正常补全透传下去，下游看到的就是「模型莫名其妙答了一句英文政策」，统计里也一条错都不会有。号池默认 `lru` 轮换，连续几轮天然会落到不同账号上——所以这个坑默认就会踩。

代理的处理（`src/convo.js`）：

| 环节 | 做法 |
|---|---|
| 判定 | 消息里**第一条 user 消息**归一化后哈希，作为这条对话的指纹 |
| 钉号 | 指纹 → 账号 ID，成功后记下；后续同一指纹只等这个号 |
| 冲突 | 认到那段占位 → `409 conversation_owner_conflict`，撤销亲和，换号再试 |
| 流式 | 请求 `stream:1` 时上游若回非 SSE（就是这种情况），在写出响应头**之前**认掉并重试；万一真的以 SSE 分片到达，响应头已发出无法改状态码，但会如实记账为失败 |
| 落盘 | `data/affinity.json`，TTL 120 分钟、上限 5000 条（LRU），重启后恢复——否则一重启所有进行中的对话都会撞占位 |

实测（5 个号、真实上游）：

```
同一条对话 8 轮     → 8/8 成功，全部落在同一个号，亲和命中率 0.875
5 条不同对话并发开    → 分散到 5 个号，无一次冲突
重启后再续上一轮      → 命中恢复的亲和（hits 1 / misses 0），仍落原号
```

**别把它关掉**：`settings.conversationAffinity = false` 会让同一条对话每轮都可能换号，代价就是上面那段占位。诊断接口会在关闭时直接给 `affinity_off` 告警。

指纹只取第一条 user 消息，所以客户端每轮重写 system 提示词、往后追加历史都不影响；但**换了开头就等于换了一条对话**，上游也是这么认的。

---

## 额度与成本（实测，2026-12-03，账号 tier=new）

一个"新号"的免费额度桶：`allowance_credits=4000` / 天，等价 `cap_usd_today=$0.30`，即 **1 credit ≈ $0.000075**。重置时间 `refill_at` 是 UTC 零点 = **北京时间每天 08:00**。

模型分三档，消耗差别是**数量级**的：

| 档位 | 模型 | 实测消耗 | 说明 |
|---|---|---|---|
| `free_unlimited` | `particle`、`deepseek-v4.1-flash`、`glm-5.3-flash` | **0**（4.4k 入 / 700 出都实测过） | 真正不扣额度，可以无限用 |
| `access: free` | `solar-mini-4`、`gpt-oss-20b`、`qwen3.7-flash`、`hy4-flash`、`ling-3.0/3.1-flash` | 扣 credits | 走 4000 credits/天 的桶，见下表 |
| `premium_only` | 其余 19 个（`deepseek-v4-pro`、`gpt-6.2-astra`、`solar-pro-4`…） | **503 `model_requires_credits`** | 要 `premium_credits` 或钱包余额，`wallet=0` 时完全不可用 |

`access: free` 那档的真实单价（按上游 `usage.cost` 与 `/me` 余额差双向核对，freepi 的收费 ≈ 上游成本 × 倍率）：

| 模型 | 实测 freepi 收费 | 等价 4000 credits 能跑 |
|---|---|---|
| `solar-mini-4` | 输入 ≈ $0.10/1M · 输出 ≈ $0.41/1M | ≈ 3.0M 输入 tokens ≈ 570 次 5k 上下文请求 |
| `gpt-oss-20b` | 输入 ≈ $0.037/1M · 输出 ≈ $0.18/1M | ≈ 8.1M 输入 tokens ≈ 1300 次 |
| `qwen3.7-flash` | 输入 ≈ $0.206/1M · 输出 ≈ $0.81/1M | ≈ 1.45M 输入 tokens ≈ 330 次 |

一波 39 次请求（30k 入 / 3.2k 出，混着免费模型）总共只花了 **38 credits ≈ $0.0029**。所以只要主力跑 `free_unlimited` 那三个，额度基本用不完；只有必须用 `access: free` 那几个时才需要盯着 4000/天。

**代理现在会记真实成本**：上游响应里带 `usage.cost`（OpenRouter 一系，免费模型没有该字段），代理把它写进每条请求记录和统计聚合，后台「概览 / 用量统计」直接显示 `今日上游成本` 和每模型成本。

> 小坑：`gpt-oss-20b` / `qwen3.7-flash` / `glm-5.3-flash` 是推理模型，输出先走 `reasoning` / `reasoning_content` 字段。`max_tokens` 给太小（比如 16）时，`content` 会是 `null` 或空串 —— 不是代理丢了内容，是思考过程把预算吃完了。给到 200 以上就正常出字。

---

## 管理后台走查

- **概览**：今日请求/tokens/成功率/上游成本、号池状态、模型目录（含倍率）、在线调试框。
- **账号池**：状态（可用 / 占用 / 冷却 / 停用 / 过期）、今日额度、剩余冷却、最近错误、测试、重置会话、启停、删除、批量操作、导入导出。
- **模型**：三档开放策略 + 30 个模型的逐条开关，标出档位、倍率、当前依据（策略 / 手动 / 下架）。
- **API Keys**：创建（名字 / 模型白名单 / RPM / 日配额）、启停、删除、接入示例。
- **用量统计**：7/14/30 天堆叠柱图（入/出 tokens）、按模型 / 账号 / Key 三张表（含真实上游成本）、最近请求明细（含量估算标记）。
- **实时日志**：SSE 推送，可暂停滚动。
- **设置**：上游地址、默认模型、号池策略、换号次数、超时、广告 TTL、九档冷却时间、流式 usage 采集、密码修改、清空统计。

---

## HTTP 接口

对外（需 `Authorization: Bearer fp-...`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/models` | OpenAI 模型列表（含 `free` / `usage_x` / `access` 扩展字段） |
| POST | `/v1/chat/completions` | 流式 / 非流式；错误体为 OpenAI 格式 |
| GET | `/healthz` | 健康检查（无鉴权） |

管理（需登录 cookie）：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/auth/setup` \| `/api/auth/login` \| `/api/auth/logout` | 认证 |
| GET | `/api/overview` | 概览聚合 |
| GET/PATCH/DELETE | `/api/accounts[/:id]` | 账号 |
| POST | `/api/accounts/connect/start` \| `/api/accounts/connect/poll` | 浏览器连接登录（已登录 freepi.ai 一键授权） |
| POST | `/api/accounts/device/start` \| `/api/accounts/device/poll` | device flow 登录 |
| POST | `/api/accounts/import` · GET `/api/accounts/export?secrets=1` | 导入导出 |
| POST | `/api/accounts/:id/test[?chat=1&model=]` \| `/reset-session` \| `/api/accounts/bulk` | 运维（`chat=1` 会真发一次最小 chat —— `/me` 全绿的号也可能被风控拦住） |
| GET/POST/PATCH/DELETE | `/api/keys[/:id]` | API Key |
| GET | `/api/models` | 模型目录 + 开放状态（含策略与覆盖） |
| PATCH | `/api/models/policy` · `/api/models/:id` · POST `/api/models/bulk` | 模型开放策略 / 单模型开关 / 批量 |
| GET | `/api/stats?days=7` · `/api/requests` | 统计与明细 |
| POST | `/api/stats/reset` | 清空统计 |
| GET | `/api/logs` · `/api/logs/stream` | 日志 / SSE |
| GET/PATCH | `/api/settings` | 设置 |
| POST | `/api/debug/chat` | 在线调试 |

---

## 给 AI 的诊断接口（`/api/ai/*`）

后台是给人看的，这套是给**模型 / agent / 巡检脚本**用的。它不吃 cookie，`Authorization: Bearer <诊断 Token>` 就能调，返回纯 JSON，还自带「结论」和「错误码手册」。完整说明见 [docs/ai-api.md](docs/ai-api.md)。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/ai` | 自描述目录：全部接口 + 参数 + 约定（AI 先调这个） |
| GET | `/api/ai/health?probe=1` | 进程 / 存储 / 号池 / 目录 / 上游快照 |
| GET | `/api/ai/diagnose` | 一键诊断：`level` + `findings[]`（含 `fix[]`）+ `checks[]` |
| GET | `/api/ai/stats?days=1` | 统计：总量、日序列、按模型/账号/Key、**延迟分位 p50/p95/p99**、分钟线 |
| GET | `/api/ai/errors` | 报错明细 + 按 code 聚合 + 中文手册，支持 `since`/`code`/`model`/`account` |
| GET | `/api/ai/requests` · `/requests/:reqId` | 明细过滤分页；用响应头 `x-request-id` 反查单条 |
| GET | `/api/ai/logs?level=warn` | 结构化日志过滤 |
| GET | `/api/ai/playbook` | 错误码手册（36 条：是什么 / 为什么 / 怎么修） |
| GET | `/api/ai/dump` | 一次性打包，给 AI 单次 ingest |
| POST | `/api/ai/selftest` | 逐项探测：存储 → 目录 → 每号 `/me` → 广告 → 真实 chat |
| POST | `/api/ai/token` | 重置诊断 Token |

```bash
# 拿目录（诊断 Token 在后台「AI 接口」页复制）
curl -s http://127.0.0.1:8899/api/ai -H "Authorization: Bearer fpops-..."

# 一句话诊断
curl -s http://127.0.0.1:8899/api/ai/diagnose -H "Authorization: Bearer fpops-..."
# → {"level":"ok","summary":"没有发现异常","findings":[],"checks":[...]}
```

几个设计上值得说明的点：

- **预检失败也进统计**。`invalid_api_key` / `model_disabled` / `no_account` 这些在进上游之前就被挡掉的请求，以前只回个 400/403 就没了，现在带 `phase: "preflight"|"scheduling"` 落进统计——排查「我的客户端为什么一直 403」时，这才是第一现场。
- **延迟分位只在内存里**。`store.stats` 是按天持久化的桶，没有分位；分钟级时间线和 p95 放在 `src/metrics.js` 的滚动窗口里（默认 6 小时，重启归零），所以 `/api/ai/stats` 会把「持久化的总量」和「本次进程的延迟」分开给出，不混着骗人。
- **`selftest` 不计入统计**。它是探测、不是用户流量，但它确实会占一次账号并发坑位，也确实会烧一次额度（`chat:false` 可以只探账号不烧）。
- **诊断不出主意就不算诊断**。每个 finding 都带 `fix[]`，每条错误码都在手册里有 `cause` 和 `fix`，AI 读完可以直接照着说，不用自己编。

后台也有对应页面：左侧「AI 接口」，能看当前 `level`、逐条 finding、错误码 TOP、跑主动自检、复制/重置 Token。

---

## 测试

```bash
npm test              # 132 项：proxy 端到端 + 凭证识别 + AI 接口 + 号池调度 + 存储 + 会话亲和 + 拟人化 + mihomo
node scripts/smoke.mjs        # 对运行中的实例做 14 项冒烟
node scripts/probe-ai.mjs     # 把 /api/ai/* 全打一遍（--selftest / --chat）
node scripts/loadtest.mjs     # 并发压测（默认 20 并发，用 0 消耗的 particle）
node scripts/scale-bench.mjs  # 号池规模压测（200 账号，纯内存不打上游）
node scripts/check-image.mjs  # 没 docker 也能验镜像能不能跑起来
node scripts/check-ui.mjs     # 前端 data-act / id 一致性
```

`npm test` 会起一个**假上游**（完整模拟 `/client-version`、`/me`、ads 三步、流式与非流式 chat、401），再拉起真实服务，覆盖：

- `/v1/models` 由目录合成 + key 鉴权
- 非流式透传（content + usage）
- 流式 SSE 逐块透传 + 从 `data:` 里抓 usage
- 统计四维聚合
- **每号严格 1 并发**：4 个并发请求，假上游记录每 token 的 in-flight 峰值，断言恒为 1
- 401 账号自动停用 + 换号兜住
- **403 `account_review`**：肇事号被停用（`disabledReason` 写明被审查）、换号后请求成功、失败记录里 `accountId` 不再丢
- `POST /api/accounts/:id/test?chat=1`：`/me` 正常但 chat 403 的审查号能被探出来并当场停用
- 号池空 → 503 且 < 2s（不干等 25s）
- 未知模型 400（不静默回落）/ Key 模型白名单 403
- 模型策略：默认只放免费档、覆盖压过策略、付费模型在代理层就挡掉、`model_requires_credits` 不跨号重试也不冷却账号
- 导出含 JWT、重复导入按指纹去重
- 设置可改、冷却值生效、`stealth` 默认开启且越界值被钳
- `classify()` 错误码映射、`looksFake200()` 假 200 识别

`test/stealth.test.mjs` 单独覆盖拟人化：人格确定性/分摊（容器里不该全报 linux）、抖动落在区间且可注入
随机源、单号日上限按本地日切窗口、冷却抖动开关、同号最短间隔。

`test/mihomo.test.mjs` 用假 mihomo API + 假 CONNECT 代理 + 假目标站点跑通整条链：配置生成（provider 段、
单成员 select 组、listener 引用组名、特殊字符转义）、`external-controller` 与 `listeners` 的绑定地址按可达性
选择、`/version` 的 meta 校验、secret 错误映射、连不上时的 `mihomo_unreachable`、sync 的「测速→取最快 N→
两次 reload」、节点不够时 `short`、测速全挂、配置原子落盘（临时文件不残留、写不进去只告警）、
成功才落盘而失败不盖掉旧配置、代理隧道的 GET/POST/响应头/`proxyFetch` 回退。

`test/ai.test.mjs` 单独覆盖诊断接口：未认证一律 401、aiToken 独立鉴权、chat key 只读（`selftest` 403）、
预检失败进统计且带 `phase`、按 `x-request-id` 反查、`diagnose` 的 findings/checks、
`playbook` 查单码、`dump` 结构、`selftest` 全绿、以及把 `freepiBaseUrl` 指到死端口时 `selftest` 能判出上游故障。

`smoke.mjs` 默认打 `http://127.0.0.1:8899`，可用 `BASE=` / `ADMIN_PASSWORD=` 覆盖。其中 device flow 会真打一次上游（创建待授权会话，不消耗额度）。

---

## 并发与限流

上游的硬约束是**每个账号同一时刻只能有 1 个在飞请求**（打第二发直接 `429 concurrent`），
外加每号 4 个 session 坑位。所以这个代理的能力上限不是 CPU，而是 `账号数 ÷ 单请求耗时`。

调度器为此做了四件事：

1. **每号严格 1 并发**：`busy` 集合 + `activeSince`，锁在 `lease.release()` 里释放，任何路径（含异常、客户端断开）都保证释放。
2. **排队 + 准入控制**：没空号时进 FIFO 队列，最多等 `poolWaitMs`（默认 25s）。关键改进是**来得及才排**：按当前队列深度 ÷ 可用账号数 × 平均占用时长估 ETA，估出来超过等待上限就立刻回 `429 queue_full` + `retry-after`，不让客户端白等一轮再收 503。全都在冷却时 ETA 里会加上最快的解冻时间，不会算出 0 骗人进队列。
3. **跨重试共享预算**：`maxAttempts` 次换号共用一份 `poolWaitMs` 预算（`retryBudgetMs` 可单独设），以前是每轮各等 25s，最坏 75s。
4. **单 key 并发上限**：`maxConcurrency`（默认 0=不限），防止一个客户端把号池占满。

实测（5 个账号，`particle` 模型，0 消耗）：

| 并发 | 改进前 | 改进后 |
|---|---|---|
| 20 | 20/20 成功 · p50 4.5s | 20/20 成功 · p50 4.5s |
| 60 | 60/60 成功 · p50 7.7s | 60/60 成功 · p50 9.5s（随上游抖动） |
| 120 | **66/120 成功**，54 个**等满 25s** 后 `503 pool_timeout`，无 `retry-after` | **65/120 成功**，55 个在 **71ms** 内 `429 queue_full` + `retry-after: 25s`；墙钟 30.4s → 19.6s |

也就是说：**在号池容量内（≤约 60 并发 / 5 号）能全部兜住，超出容量的部分从「挂 25 秒再失败」变成「立刻说清楚什么时候再来」。**

自己压一遍：

```bash
node scripts/loadtest.mjs --password 你的密码 --concurrency 60 --rounds 3
node scripts/loadtest.mjs --concurrency 120          # 找拐点
```

输出会带 `池内并发峰值 x/5`（应恒等于账号数，超过就说明锁漏了）和 `队列峰值`。

### 200 个账号时要注意什么

号池规模变了，有三处会跟着放大，都已经处理：

| 项 | 5 个号时 | 200 个号时 | 处理方式 |
|---|---|---|---|
| 派发开销 | 每个 waiter 各扫一遍账号，忽略不计 | 2000 排队 × 200 账号 = **单次 pump 5.4ms 卡在事件循环上** | 改成每轮只算一次候选集 → **0.005ms（快 1100 倍）** |
| 账号巡检 | 每 5 分钟全查一遍（2 秒） | 一轮 2 分半、每轮 200 次上游 `/me`，等于常驻在跑 | 改成每 60s 查一小批「最久没查且超 30 分钟」的号，并发 3 |
| 概览渲染 | 5 行没什么 | 200 行 × 每 6s 整表重绘 | 只渲染前 30 个，其余去「账号池」页 |
| 队列上限 | 5×12=60 | 200×12=2400 个挂起连接 | 硬上限 1024（`poolMaxQueue` 可覆盖） |

自己验证（纯内存，不打上游）：

```bash
node scripts/scale-bench.mjs                        # 200 账号 / 2000 排队
node scripts/scale-bench.mjs --accounts 500 --waiters 5000
```

另外几个 200 个号才会显现的量级，动手前先算一遍：

- **上游并发上限 = 账号数 = 200**。单号 1 并发这条不会因为加号而变松，但同 IP 打 200 路并发可能触发上游自身的人机/IP 限流，建议先加到 50 观察 `/api/ai/errors` 的 `dominant code` 再往上加。
- **额度**：200 × 4000 credits/天 ≈ 80 万 credits/天（约 $60/天的上游算力），`refill_at` 是北京时间 08:00。免费模型（`particle` 等 3 个）不消耗 credits，只有中间那 6 个 `access:free` 的会烧。
- **广告曝光**：每个号每 15 分钟要一次曝光，200 个号 ≈ 800 次/小时 × 2~3 个上游往返 ≈ 2000 次/小时的纯后台流量。这部分和 chat 共用单号并发槽，所以号越多，`ensureAds` 占槽的影响反而越不明显（摊到更多号上）。
- **`/me` 巡检**：新逻辑约 7 次/分钟，和号池大小基本无关。

---

## 部署

**Docker Compose（推荐）**

```bash
export ADMIN_PASSWORD='换成你的密码'   # 不设则随机生成并打印到容器日志
docker compose up -d --build
docker compose logs -f
```

`docker-compose.yml` 里已经处理好的几件事：

| 项 | 为什么 |
|---|---|
| `deploy.replicas: 1` | 号池的「每号 1 并发」状态在**进程内存**里。两个副本 = 同一个上游账号被两边各打一发 → 上游 429 `concurrent`，而且互相看不见对方 |
| `volumes: freepi2api-data:/data` | 账号、Key、统计全在 `store.json` 一个文件里，务必用命名卷，别用匿名卷 |
| `stop_grace_period: 20s` | `SIGTERM` 后服务先拒掉排队、等在飞请求跑完、刷盘，再退出；默认 10s 可能不够 |
| `logging: max-size 10m × 3` | 日志走 stdout，由 docker 自己轮转，不然磁盘会被吃满 |
| `init: true` | entrypoint 先起 mihomo 再 `exec node`。node 是 PID 1 的替代者，但 mihomo 是它之前 fork 出来的兄弟进程，收尸要靠一层 init——不加会攒僵尸 |
| `healthcheck` | 容器内 `node -e fetch('/healthz')`，不额外装 curl |
| `start_period: 25s` | entrypoint 最多等 mihomo 控制器 20s 才交出去，探活得让过这段 |

镜像本身也是非 root 跑的（`USER node`，`/data` 预建并 chown）。如果改成 **bind mount**（`./data:/data`），要自己 `chown 1000:1000 ./data`，否则写 `store.json` 会 EACCES。

`mihomo` 就在这个镜像里（多阶段构建从 `metacubex/mihomo` 抠二进制过来），不需要额外的服务或镜像。

手工 `docker run` 等价写法：

```bash
docker build -t freepi2api .
docker run -d --name freepi2api -p 8899:8899 -v freepi2api-data:/data \
  --init -e ADMIN_PASSWORD=你的密码 freepi2api
```

`--init` 别省。不想用自带那份 mihomo 时加 `-e FP2A_MIHOMO=0`。

**没有 docker 也能验镜像**（按 Dockerfile 的 `COPY` + `.dockerignore` 复刻出容器里到底有什么，在里面真跑一遍，并把 `HEALTHCHECK` 那条命令原样执行）：

```bash
node scripts/check-image.mjs   # 启动 / healthz / DATA_DIR 可写 / 健康检查退出码
                               # + 单容器双进程结构（entrypoint、mihomo 二进制、配置模板、CRLF 检查）
```

**容器启动脚本单独验**（用 POSIX sh 真跑 `deploy/docker-entrypoint.sh` 的每条分支：首次生成配置、
已有配置不覆盖、端口回落、二进制缺失、看护把主进程带走……）：

```bash
sh scripts/check-entrypoint.sh
```

> 它必须用 `sh` 跑，Windows 原生没有。有 WSL / Linux / macOS 就行，CI 里也能直接跑。

**systemd**：见 `deploy/freepi2api.service`（已带 `UMask=0077`、`ProtectSystem` 等收紧项）。

**Windows 后台常驻**（离开终端也不停，崩了有栈可看）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start-bg.ps1 -Port 8899
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\stop-bg.ps1
```

`start-bg.ps1` 用 `UseShellExecute + Hidden` 拉起独立进程（别用 `Start-Process -Redirect*`，PS 5.1 会因为环境里同时有 `HTTP_PROXY`/`http_proxy` 直接抛异常），并把 PID 写进 `logs/server.pid`。

**日志落盘**：设 `LOG_FILE=logs/server.log` 即可，服务会把 banner 和所有 `INFO/WARN/ERROR` 追加进去（追加流，不阻塞事件循环）。默认不写文件，只打 stdout。

```bash
LOG_FILE=logs/server.log node src/server.js
```

---

## 数据与安全

- 账号、Key、设置、统计在 `data/store.json`（权限 600，已 gitignore）；**请求明细单独写在 `data/requests.jsonl`**（append-only，超过 4×`requestRetention` 行会重写成最后 N 条）。
- 账号 JWT 明文、Key 只存 sha256、管理员密码 scrypt。
- JWT 绑定你的 GitHub 账号，**泄漏等于把额度送人**；导出默认带 JWT，分享前用「导出（不含密钥）」。
- 后台默认监听 `0.0.0.0:8899`。放公网请自行套 TLS 反代 + 改强密码。
- 登录失败 5 次锁 IP 60s；会话 cookie `HttpOnly + SameSite=Strict`。
- 代理本身**不落库请求内容**，只记 token 数与状态。

---

## 常见故障

| 现象 | 原因 / 处理 |
|---|---|
| 导入报「Clerk 浏览器会话令牌」 | 你贴的是浏览器 cookie，`__session` 只有 60 秒寿命，天生不能存 → 改用「＋ 浏览器连接」 |
| 导入报「既不像 JWT 也不像 cookie」 | 粘的内容被截断/带了多余字符 → 只复制 `eyJ…` 那一段，或直接导导出文件 |
| 下游收到一句英文 `This conversation belongs to another free-pi account…` | 这条对话在上游被别的号占了。确认 `settings.conversationAffinity` 是开的；确认客户端每轮都带着**同样的开头**；偶发在重启后第一轮属正常，代理会自愈。实在卡住就新建一条对话 |
| 503 `no_account` | 号池空或全停用 → 加号 / 启用 |
| 403 `model_disabled` | 该模型没开对外 → 后台「模型」页切换策略或单独开这个模型 |
| 402 `model_requires_credits` | 上游说这模型要 premium credits；代理不会因此冷却账号 |
| 400 `model_not_found` | 模型名不认识（错误信息里会列出当前可用的），或要开 `allowUnknownModels` |
| 429 `all_accounts_cooling` | 全在冷却，响应头 `retry-after` 是秒数 |
| 403 `ads_required` 反复 | 广告曝光拿不到 → 后台点「测试」看 `/me`，或跑一次官方 CLI 恢复 |
| 全部 401 | JWT 过期（90 天）→ 重新 GitHub 登录 |
| `/v1/models` 502 | 上游 `/client-version` 不通 → 检查网络 / `FREEPI_BASE_URL` |
| 流式 tokens 记 0 | 客户端自己传了 `stream_options` 且没 `include_usage` → 设置里保持「流式补 usage」开启 |
| 端口占用 | `PORT=9000 node src/server.js` |
| 本机请求莫名打到别的服务 | 这台机器开着 `NODE_USE_ENV_PROXY=1` + `HTTP_PROXY=127.0.0.1:7897`，Node 会把 `127.0.0.1` 的请求也塞给代理 → 跑脚本前 `NO_PROXY=127.0.0.1,localhost` 或 `NODE_USE_ENV_PROXY=0` |

---

## 已知限制 / 路线图

- 单进程内存态（会话、RPM 计数、等待队列、每号并发锁）→ 多实例要外置存储，暂不支持；Docker 因此固定 `replicas: 1`。
- **Clerk cookie 不能当凭证**：`__refresh_*` 那套刷新流程要浏览器指纹 + bot 保护，代理不碰；长效 JWT 只能由 connect / device flow 签发。
- 只代理 chat completions；`/v1/embeddings`、`/v1/images` 上游没有。
- 假 200 的识别是启发式（`prompt_tokens=0` + 空内容），上游改花样可能需要跟着调。
- 流式请求一旦回了 200 头就没法换号重试（只能中断），非流式才能安全重试。
- **`store.json` 的落盘是异步的**：快照里不含请求明细，实测 27KB 时 stringify 0.24ms + 后台异步写 2.5ms，事件循环上只花那 0.24ms。关机走同步 `store.close()`，保证退出前一定在盘上。
- **拟人化管不了出口 IP**：号池共享一个 IP 时，人格和抖动做得再像，上游按 IP 聚类一次就能把整个池子串起来。每号独立出口走 mihomo（见上节，mihomo 已编进镜像，只需要自己有一份 clash 订阅）。
- 路线图：账号分组 / 按时段限流 / Prometheus 指标 / 多用户分权。

---

## 免责声明

上游协议来自对 `free-pi-cli` 的逆向与实测（见 `MATERIALS.md`），仅供学习与个人技术实验。把 CLI 会话包成 API 可能违反 free-pi.ai 的 ToS；上游随时可能改协议、加闸、下架，本项目不担保可用性。需要稳定通道请用官方 CLI 或付费方案。本项目与 free-pi、Cloudflare 及上游模型供应商无关联、无背书。

MIT License.
