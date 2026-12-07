// 拟人化 / 去指纹。
//
// 上游能看到的信号有两类：一是「你是谁」（IP、client 头、时区），二是
// 「你像不像程序」（冷却节奏、单号密度、行为规律）。IP 只能靠代理池解决，
// 这里处理第二类——让 95 个号在上游眼里不像是同一个二进制在跑。
//
// 关键原则：**分散必须自洽**。一个美国 IP 配 ja-JP 语言、win32 配 arm64，
// 比整齐划一更容易被揪出来。所以这里只分散「跟出口 IP 无关」的维度
// （os / arch / 节奏），locale 和 timezone 一律跟随全局设置。
import crypto from 'node:crypto';

// 桌面端真实分布：Windows 是绝对主力，macOS 第二，Linux 极少。
// 容器里 process.platform 恒为 linux —— 95 个号全报 linux 就是明牌。
const PROFILES = [
  { os: 'win32', arch: 'x64' }, //  0-54  Windows
  { os: 'darwin', arch: 'arm64' }, // 55-79  Apple Silicon
  { os: 'darwin', arch: 'x64' }, // 80-92  Intel Mac
  { os: 'linux', arch: 'x64' }, // 93-99  少数 Linux 用户
];

/**
 * 每个账号一套固定「人格」。确定性：同一个 accountId 永远得到同一套，
 * 重启、重新导入都不会变——人格漂移本身就是异常信号。
 */
export function personaFor(accountId) {
  const id = String(accountId || '');
  const h = crypto.createHash('sha1').update(id).digest();
  const n = h[0] % 100;
  let p = PROFILES[0];
  if (n >= 93) p = PROFILES[3];
  else if (n >= 80) p = PROFILES[2];
  else if (n >= 55) p = PROFILES[1];
  return { os: p.os, arch: p.arch, seed: n };
}

/** 稳定伪随机 [0,1)：同一个 (seed,salt) 永远同值，用来给号一个固定"节奏偏好" */
export function stableFloat(seed, salt) {
  const h = crypto.createHash('sha1').update(`${seed}:${salt}`).digest();
  return h.readUInt32BE(0) / 0xffffffff;
}

/**
 * 给等待时间加抖动。比例按 ms 本身算，但下限 40ms——
 * 否则 1500ms 抖成 1450/1580 这种仍然肉眼可见的规律。
 */
export function jitter(ms, ratio = 0.3, rand = Math.random) {
  const v = Number(ms);
  if (!Number.isFinite(v) || v <= 0) return v;
  const r = Math.max(0, Math.min(1, Number(ratio) || 0));
  if (r === 0) return v; // 显式要求不抖，就别加下限
  const spread = Math.max(40, v * r);
  const out = Math.round(v - spread + rand() * spread * 2);
  return Math.max(40, out);
}

/** 在 [min,max] 里取一个整数 */
export function randBetween(min, max, rand = Math.random) {
  const a = Math.ceil(Math.min(min, max));
  const b = Math.floor(Math.max(min, max));
  if (b <= a) return a;
  const pick = a + Math.floor(Math.max(0, Math.min(0.999999, rand())) * (b - a + 1));
  return Math.min(b, pick);
}

/** 取本地日键，用来做「每号每日请求上限」的计数窗口 */
export function localDayKey(t = Date.now()) {
  const d = new Date(t);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export const DEFAULTS = {
  enabled: true,
  cooldownJitter: 0.3, // 冷却时间上下浮动 30%
  adsTtlJitter: 0.25, // 广告曝光 TTL 上下浮动 25%
  dailyRequestCap: 40, // 单号每天最多 40 次（0 = 不限）
  requestGapMs: 800, // 同一个号两次 chat 之间至少隔这么久（0 = 不限）
};