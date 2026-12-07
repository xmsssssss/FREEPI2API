# 单容器双进程：node + mihomo 跑在同一个容器里。
#
# 不是 sidecar。理由很实在 —— 出口代理要为「每号一个端口」服务，而 freepi2api
# 连这些端口只经过 127.0.0.1。同一个网络命名空间里，这件事零成本；拆成两个容器
# 反而要处理容器名解析、跨容器连不通、谁先起来的问题。
#
# 也不需要任何特权：mihomo 这里只当「多端口 socks/http 出口」（listeners），
# 不跑 TUN、不建虚拟网卡、不改系统路由，所以不需要 NET_ADMIN、不需要 privileged。

# ── 阶段 1：从官方 mihomo 镜像里把二进制抠出来 ──────────────────────
# 官方镜像里二进制的位置换过版本（/mihomo、/usr/local/bin/mihomo 都出现过），
# 所以不写死路径：构建时探测一次，探测不到就让 build 当场失败，而不是留在镜像里
# 等着运行时才发现「代理全废」。顺带把 -v 跑一遍，架构不匹配也在这里炸。
#
# 这么做还白拿一个好处：官方镜像是多架构的，COPY --from 会自动取本机架构，
# 不用自己下 amd64/arm64 两份、也不用校验 sha256。
FROM metacubex/mihomo:latest AS mihomo-bin
RUN set -eux; \
    mkdir -p /out; \
    for p in /mihomo /usr/local/bin/mihomo /usr/bin/mihomo /bin/mihomo; do \
      if [ -f "$p" ]; then cp "$p" /out/mihomo; break; fi; \
    done; \
    if [ ! -f /out/mihomo ]; then \
      f="$(find / -xdev -maxdepth 4 -type f -name 'mihomo' -perm -u+x 2>/dev/null | head -n1)"; \
      [ -n "$f" ] || { echo "没在官方镜像里找到 mihomo 二进制"; exit 1; }; \
      cp "$f" /out/mihomo; \
    fi; \
    chmod 755 /out/mihomo; \
    /out/mihomo -v

# ── 阶段 2：运行时 ─────────────────────────────────────────────────
# 零依赖：没有 npm install 阶段，镜像里只有 node 运行时 + mihomo + 源码
FROM node:22-alpine

# 时区只影响日志时间戳，统计的日切按 UTC（额度重置 = 北京时间 08:00）
ENV TZ=Asia/Shanghai \
    NODE_ENV=production \
    PORT=8899 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    MIHOMO_DATA_DIR=/data/mihomo \
    MIHOMO_API_URL=http://127.0.0.1:9090

WORKDIR /app

# 只装运行必需的：package.json + src + public（test/scripts/docs 在 .dockerignore 里）
COPY package.json ./
COPY src ./src
COPY public ./public
# 只带这一个脚本：忘了管理员密码时要在镜像里改 /data/store.json，
# 没有它就只能挂宿主目录进来跑。其余 scripts/ 仍不进镜像。
COPY scripts/reset-password.mjs ./scripts/reset-password.mjs

# 容器内 mihomo 的初始配置（只在首次启动时拷到 /data/mihomo/config.yaml）
COPY deploy/mihomo.config.yaml ./deploy/mihomo.config.yaml
COPY deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

# 阶段 1 抠出来的二进制。静态 Go 编译，alpine 上直接跑，不依赖 glibc。
COPY --from=mihomo-bin /out/mihomo /usr/local/bin/mihomo

# 以 node 用户跑：/data 必须提前建好并改归属，否则命名卷初始化时是 root，
# 写 store.json 会 EACCES（这是这类镜像最常见的翻车点）。
# /data/mihomo 也一起建好 —— mihomo 要在这里写 provider 缓存和 config.yaml。
#
# chmod 755 entrypoint 是必须的：Windows 上 checkout 的文件带不了执行位，
# 不显式改的话容器会以「permission denied」起不来。
RUN set -eux; \
    apk add --no-cache ca-certificates; \
    chmod 755 /usr/local/bin/docker-entrypoint.sh /usr/local/bin/mihomo; \
    /usr/local/bin/mihomo -v; \
    mkdir -p /data/mihomo; \
    chown -R node:node /app /data; \
    chmod 700 /data

USER node

VOLUME ["/data"]
EXPOSE 8899

# 用 node 自己探活，不额外装 curl
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8899)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# server.js 里监听 SIGTERM/SIGINT，刷盘后退出；compose 的 stop_grace_period 要留够时间
STOPSIGNAL SIGTERM

# entrypoint 先拉起 mihomo（后台）再 exec node —— node 仍然是前台主进程，
# 容器日志、退出码、信号全按 node 来。详见 deploy/docker-entrypoint.sh。
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]