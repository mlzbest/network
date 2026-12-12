/**
 * 进程内滑动窗口限流（登录/注册防撞库）。
 * 注意：Workers 多 isolate / 多容器下各算各的，只能抬高攻击成本，
 * 不是强保证；强限流需边缘层（Cloudflare Rate Limiting）或共享存储。
 */
interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();
const MAX_KEYS = 10_000;

function prune(now: number) {
  if (buckets.size <= MAX_KEYS) return;
  for (const [k, v] of buckets) {
    if (v.resetAt <= now) buckets.delete(k);
  }
}

/** 当前是否已超限（不计数）。 */
export function isRateLimited(key: string, limit: number): boolean {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) return false;
  return b.count >= limit;
}

/** 记一次失败/尝试。 */
export function recordAttempt(key: string, windowMs: number): void {
  const now = Date.now();
  prune(now);
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
  } else {
    b.count += 1;
  }
}

/** 成功后清零（如登录成功）。 */
export function clearAttempts(key: string): void {
  buckets.delete(key);
}
