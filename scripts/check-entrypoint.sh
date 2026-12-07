#!/bin/sh
# 用 POSIX sh 真跑 deploy/docker-entrypoint.sh 的各条分支。
# 这是容器启动路径，没有 docker 时唯一能真实验证它的办法；CI 里也能跑。
#
#   sh scripts/check-entrypoint.sh
#
# 注意：输出一律重定向到文件，不能用 $(...) —— entrypoint 会把 mihomo 留在后台，
# 它继承着 stdout，命令替换会一直等不到 EOF 而挂住（这不是 entrypoint 的 bug，
# 容器里 stdout 是流，无所谓；但拿命令替换去抓输出就会踩这个坑）。
set -u
EP="$(pwd)/deploy/docker-entrypoint.sh"
TPL="$(pwd)/deploy/mihomo.config.yaml"
fail=0
ok() { echo "  ok   $*"; }
no() { echo "  FAIL $*"; fail=$((fail + 1)); }

if [ ! -f "$EP" ]; then
  echo "找不到 $EP —— 请在仓库根目录跑这个脚本"
  exit 1
fi

work=$(mktemp -d)
cleanup() {
  command -v pkill >/dev/null 2>&1 && pkill -f "sleep 67" >/dev/null 2>&1
  rm -rf "$work"
}
trap cleanup EXIT

# 假 mihomo：记录参数后长睡，让 entrypoint 认为它活着。sleep 的秒数故意取得怪
# 一点，方便收尾时精确清掉这些孤儿进程。
cat >"$work/fake-mihomo" <<'EOF'
#!/bin/sh
echo "FAKE-MIHOMO $*"
exec sleep 67
EOF
chmod +x "$work/fake-mihomo"

echo "── 1. FP2A_MIHOMO=0 直接交出去，不碰 mihomo ──"
o="$work/o1"
FP2A_MIHOMO=0 MIHOMO_BIN="$work/fake-mihomo" "$EP" sh -c 'echo MAIN' >"$o" 2>&1
grep -qF 'FP2A_MIHOMO=0' "$o" && ok '打印跳过提示' || no '缺跳过提示'
grep -qxF 'MAIN' "$o" && ok 'exec 了主命令' || no '没 exec 主命令'
grep -qF 'FAKE-MIHOMO' "$o" && no '不该启动 mihomo' || ok '没启动 mihomo'

echo "── 2. 首次启动：生成配置，控制器端口跟随 MIHOMO_API_URL ──"
d2="$work/d2"
o="$work/o2"
MIHOMO_BIN="$work/fake-mihomo" MIHOMO_DATA_DIR="$d2" MIHOMO_CONFIG_TEMPLATE="$TPL" \
  MIHOMO_API_URL='http://127.0.0.1:9191' FP2A_MIHOMO_WAIT_TRIES=1 "$EP" sh -c 'echo MAIN' >"$o" 2>&1
[ -f "$d2/config.yaml" ] && ok '生成了 config.yaml' || no '没生成配置'
grep -qxF 'external-controller: 127.0.0.1:9191' "$d2/config.yaml" \
  && ok '端口改成了 9191' || { no '端口没改对'; grep 'external-controller' "$d2/config.yaml" || true; }
grep -qF 'MATCH,DIRECT' "$d2/config.yaml" && ok '规则保留了' || no '规则丢了'
grep -qF 'FAKE-MIHOMO -d' "$o" && ok '起了 mihomo' || no '没起 mihomo'
grep -qF '未就绪' "$o" && ok '探活超时后放行（不是卡死）' || no '探活没放行'
grep -qF '交给主进程' "$o" && ok '最终 exec 了' || no '没 exec'
grep -qxF 'MAIN' "$o" && ok '主命令跑了' || no '主命令没跑'

echo "── 3. 已有配置：绝不覆盖（重启后节点分配要留着）──"
d3="$work/d3"
mkdir -p "$d3"
printf '# 上一次成功的完整配置\n' >"$d3/config.yaml"
o="$work/o3"
MIHOMO_BIN="$work/fake-mihomo" MIHOMO_DATA_DIR="$d3" MIHOMO_CONFIG_TEMPLATE="$TPL" \
  MIHOMO_API_URL='http://127.0.0.1:9192' FP2A_MIHOMO_WAIT_TRIES=1 "$EP" sh -c 'echo MAIN' >"$o" 2>&1
[ "$(cat "$d3/config.yaml")" = '# 上一次成功的完整配置' ] && ok '原样留着' || no '被覆盖了'
grep -qF '复用已有的' "$o" && ok '打印了复用提示' || no '缺复用提示'

echo "── 4. URL 里没写端口 → 回落到 9090 ──"
d4="$work/d4"
MIHOMO_BIN="$work/fake-mihomo" MIHOMO_DATA_DIR="$d4" MIHOMO_CONFIG_TEMPLATE="$TPL" \
  MIHOMO_API_URL='http://127.0.0.1' FP2A_MIHOMO_WAIT_TRIES=1 "$EP" sh -c 'echo MAIN' >"$work/o4" 2>&1
grep -qxF 'external-controller: 127.0.0.1:9090' "$d4/config.yaml" \
  && ok '回落到 9090' || { no '端口回落不对'; grep 'external-controller' "$d4/config.yaml" || true; }

echo "── 5. 二进制不在 → 退出 70，不留半启动状态 ──"
MIHOMO_BIN=/nonexistent/mihomo "$EP" sh -c 'echo SHOULD-NOT-RUN' >"$work/o5" 2>&1
[ $? -eq 70 ] && ok '退出码 70' || no "退出码不是 70"

echo "── 6. 没有命令 → 退出 64 ──"
MIHOMO_BIN="$work/fake-mihomo" "$EP" >"$work/o6" 2>&1
[ $? -eq 64 ] && ok '退出码 64' || no '退出码不是 64'

echo "── 7. mihomo 中途挂了 → 看护把主进程一起带走 ──"
cat >"$work/dying-mihomo" <<'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$work/dying-mihomo"
d7="$work/d7"
t0=$(date +%s)
FP2A_MIHOMO_WATCH_SLEEP=1 MIHOMO_BIN="$work/dying-mihomo" MIHOMO_DATA_DIR="$d7" \
  MIHOMO_CONFIG_TEMPLATE="$TPL" MIHOMO_API_URL='http://127.0.0.1:9199' FP2A_MIHOMO_WAIT_TRIES=1 \
  "$EP" sh -c 'sleep 30' >"$work/o7" 2>&1
rc=$?
el=$(($(date +%s) - t0))
[ "$rc" -ne 0 ] && ok "非正常退出（rc=$rc）" || no '不该 0 退出'
[ "$el" -lt 10 ] && ok "在 ${el}s 内收场，没有干等 sleep 30" || no "花了 ${el}s，看护没生效"
grep -qF 'mihomo 已退出' "$work/o7" && ok '看护报了原因' || no '看护没报原因'

echo
if [ "$fail" -eq 0 ]; then
  echo "entrypoint 全部分支通过"
  exit 0
else
  echo "entrypoint 有 $fail 项失败"
  exit 1
fi