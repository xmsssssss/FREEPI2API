# 零依赖：不需要 npm install 阶段，镜像里只有 node 运行时 + 源码
FROM node:22-alpine

# 时区只影响日志时间戳，统计的日切按 UTC（额度重置 = 北京时间 08:00）
ENV TZ=Asia/Shanghai \
    NODE_ENV=production \
    PORT=8899 \
    HOST=0.0.0.0 \
    DATA_DIR=/data

WORKDIR /app

# 只装运行必需的：package.json + src + public（test/scripts/docs 在 .dockerignore 里）
COPY package.json ./
COPY src ./src
COPY public ./public

# 以 node 用户跑：/data 必须提前建好并改归属，否则命名卷初始化时是 root，
# 写 store.json 会 EACCES（这是这类镜像最常见的翻车点）
RUN mkdir -p /data \
    && chown -R node:node /app /data \
    && chmod 700 /data

USER node

VOLUME ["/data"]
EXPOSE 8899

# 用 node 自己探活，不额外装 curl
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8899)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# server.js 里监听 SIGTERM/SIGINT，刷盘后退出；compose 的 stop_grace_period 要留够时间
STOPSIGNAL SIGTERM
CMD ["node", "src/server.js"]
