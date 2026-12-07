#!/bin/sh
# freepi2api 容器入口：先把 mihomo 拉起来，再把 node 交出去。
#
# 为什么放在同一个容器里：出口代理只服务本进程 —— 每个账号走 127.0.0.1:<port>。
# 同一个网络命名空间里这件事是零成本的，拆成两个容器反而要额外处理容器名解析、
# 端口可达性、谁先起来。mihomo 在这里只当「多端口 http/socks 出口」（listeners），
# 不跑 TUN、不建网卡、不改路由，所以不需要任何特权。
#
# 进程模型：
#   - node 始终是前台主进程（exec 换过去，PID 不变）→ 容器日志、退出码、信号都按 node 来
#   - mihomo 后台跑，退出时由看护把它报上去，让容器整体重启，不留「node 活着但代理全废」
#   - 想用外面的 mihomo（不跑自带这份）：FP2A_MIHOMO=0，然后把后台的 API 地址改成外部的
set -eu

MIHOMO_BIN="${MIHOMO_BIN:-/usr/local/bin/mihomo}"
MIHOMO_DATA_DIR="${MIHOMO_DATA_DIR:-/data/mihomo}"
MIHOMO_CONFIG="${MIHOMO_CONFIG_PATH:-$MIHOMO_DATA_DIR/config.yaml}"
MIHOMO_TEMPLATE="${MIHOMO_CONFIG_TEMPLATE:-/app/deploy/mihomo.config.yaml}"
MIHOMO_API_URL="${MIHOMO_API_URL:-http://127.0.0.1:9090}"
# 控制器探活最多等几次（每次 500ms）。40 次 = 20s。机器慢可以调大。
MIHOMO_WAIT_TRIES="${FP2A_MIHOMO_WAIT_TRIES:-40}"
# 看护多久看一眼 mihomo 还活着没（秒）
MIHOMO_WATCH="${FP2A_MIHOMO_WATCH_SLEEP:-5}"

log() { echo "[entrypoint] $*" >&2; }

if [ "$#" -eq 0 ]; then
  log "没有要 exec 的命令（CMD 丢了？）"
  exit 64
fi

if [ "${FP2A_MIHOMO:-1}" = "0" ]; then
  log "FP2A_MIHOMO=0，不启动自带 mihomo，直接用外部出口"
  exec "$@"
fi

if [ ! -x "$MIHOMO_BIN" ]; then
  log "$MIHOMO_BIN 不存在或不可执行 —— 镜像构建阶段应该已经把二进制拷进来了"
  exit 70
fi

mkdir -p "$MIHOMO_DATA_DIR"

# 首次启动才写初始配置。之后这个文件归 freepi2api 管：后台点「同步节点」时它会
# 把带 listeners 的完整配置写到这里，再 PUT /configs 让 mihomo 立即加载。
# 两处保持同一份，好处是 mihomo 重启（或容器重启）后节点分配自动还在，不用重同步。
if [ ! -f "$MIHOMO_CONFIG" ]; then
  log "没有 $MIHOMO_CONFIG，用镜像里的初始配置生成一份"
  # 控制器端口跟 MIHOMO_API_URL 对齐，免得后台填了非 9090 的端口却连不上
  CTL_PORT="$(printf '%s' "$MIHOMO_API_URL" | sed -E 's#^.*:([0-9]+)/*$#\1#')"
  case "$CTL_PORT" in
    '' | *[!0-9]*) CTL_PORT=9090 ;;
  esac
  sed -E "s#^external-controller:.*#external-controller: 127.0.0.1:${CTL_PORT}#" \
    "$MIHOMO_TEMPLATE" >"$MIHOMO_CONFIG"
else
  log "复用已有的 $MIHOMO_CONFIG"
fi

log "启动 mihomo：-d $MIHOMO_DATA_DIR -f $MIHOMO_CONFIG"
"$MIHOMO_BIN" -d "$MIHOMO_DATA_DIR" -f "$MIHOMO_CONFIG" &
MIHOMO_PID=$!

# 看护：mihomo 一旦不是被我们自己停掉的，就把主进程也带走。
# $$ 在子 shell 里仍然是父 shell 的 PID，而 exec 不换 PID —— 所以这里打到的是 node。
(
  while kill -0 "$MIHOMO_PID" 2>/dev/null; do sleep "$MIHOMO_WATCH"; done
  log "mihomo 已退出，停掉主进程让容器重启（避免 node 活着但出口全废）"
  kill -TERM $$ 2>/dev/null || true
  sleep 5
  kill -KILL $$ 2>/dev/null || true
) &

# 等控制器就绪再交出去，最多 20s。超时也放行 —— 后台点「同步节点」时会重试，
# 这里卡住反而会让容器起不来。
node -e '
const base = (process.env.MIHOMO_API_URL || "http://127.0.0.1:9090").replace(/\/+$/, "");
const tries = Math.max(1, Number(process.env.FP2A_MIHOMO_WAIT_TRIES) || 40);
let n = 0;
const tick = async () => {
  try {
    const r = await fetch(base + "/version", { signal: AbortSignal.timeout(1500) });
    if (r.ok) { console.error("[entrypoint] mihomo 控制器已就绪：" + base); process.exit(0); }
  } catch {}
  if (++n >= tries) {
    console.error("[entrypoint] mihomo 控制器 " + (tries * 0.5) + "s 内未就绪，先放行（后台点「同步节点」会重试）");
    process.exit(0);
  }
  setTimeout(tick, 500);
};
tick();
' || log "控制器探活脚本自身出错，忽略"

log "交给主进程：$*"
exec "$@"