import { query } from '../db/pool.js';
import { clearAttempts, isRateLimited, recordAttempt } from './rate-limit.js';

/**
 * 跨 isolate / 多容器共享的 DB 限流（auth_rate_limits 表，固定窗口）。
 *
 * 此前登录/注册/找回全是进程内 Map：Workers 多 isolate、容器重启都清零，
 * 攻击者换连接即可绕过。计数落 DB 后所有实例共享同一窗口。
 * 原子性靠单条 INSERT ... ON CONFLICT DO UPDATE ... RETURNING
 * （PG 与 D1/SQLite 均支持；D1 通道 rowCount 不可靠，必须靠 RETURNING 行判定）。
 *
 * DB 不可用时回落进程内限流并告警——限流是防撞库闸门不是可用性闸门，
 * DB 挂了时登录本身也走不通，不应再叠一层 429 掩盖故障。
 * 表不在 schema-map 白名单内，/api/db 无法读写。
 */

interface RateRow {
  hit_count: number;
  reset_at: string;
}

/**
 * 记一次并判定是否放行：窗口内第 limit 次（含）放行，超过拒绝。
 * 与旧 allow(bucket,key,max) 同语义（命中即记录）。
 */
export async function hitRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): Promise<boolean> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const resetIso = new Date(now + windowMs).toISOString();
  try {
    const { rows } = await query<RateRow>(
      `INSERT INTO auth_rate_limits (bucket_key, hit_count, reset_at)
       VALUES (?, 1, ?)
       ON CONFLICT (bucket_key) DO UPDATE SET
         hit_count = CASE WHEN auth_rate_limits.reset_at <= ? THEN 1
                          ELSE auth_rate_limits.hit_count + 1 END,
         reset_at = CASE WHEN auth_rate_limits.reset_at <= ? THEN ?
                         ELSE auth_rate_limits.reset_at END
       RETURNING hit_count, reset_at`,
      [key, resetIso, nowIso, nowIso, resetIso],
    );
    const row = rows[0];
    if (!row) throw new Error('rate limit upsert returned no row');
    return Number(row.hit_count) <= limit;
  } catch (e: any) {
    console.warn('[rate-limit] DB 计数失败，回落进程内限流:', e?.message ?? String(e));
    if (isRateLimited(key, limit)) return false;
    recordAttempt(key, windowMs);
    return true;
  }
}

/** 只查是否已超限（不计数）。登录失败才计数的场景用。 */
export async function isRateLimitedDb(key: string, limit: number): Promise<boolean> {
  try {
    const { rows } = await query<RateRow>(
      'SELECT hit_count, reset_at FROM auth_rate_limits WHERE bucket_key = ? LIMIT 1',
      [key],
    );
    const row = rows[0];
    if (!row || row.reset_at <= new Date().toISOString()) return false;
    return Number(row.hit_count) >= limit;
  } catch (e: any) {
    console.warn('[rate-limit] DB 查询失败，回落进程内限流:', e?.message ?? String(e));
    return isRateLimited(key, limit);
  }
}

/** 记一次失败（与 isRateLimitedDb 配对）。 */
export async function recordAttemptDb(key: string, windowMs: number): Promise<void> {
  // 复用 hit 的原子计数，limit 传极大值表示只记不拦
  await hitRateLimit(key, Number.MAX_SAFE_INTEGER, windowMs);
}

/** 成功后清零（如登录成功）。 */
export async function clearAttemptsDb(key: string): Promise<void> {
  clearAttempts(key);
  try {
    await query('DELETE FROM auth_rate_limits WHERE bucket_key = ?', [key]);
  } catch (e: any) {
    console.warn('[rate-limit] DB 清零失败:', e?.message ?? String(e));
  }
}
