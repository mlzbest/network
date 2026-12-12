import { query } from '../db/pool.js';

/**
 * Token 吊销（selfhost JWT 此前纯本地校验，登出/改密都不失效，最长可用 90 天）：
 *
 * - auth_token_versions：每用户一个版本号，JWT 带 tv claim。
 *   改密 / 找回重置时 bump 版本 → 所有旧 token（tv 不等）立即失效。
 *   旧 token 无 tv claim 按 0 处理，无行按 0 处理，存量会话平滑过渡。
 * - revoked_tokens：logout 只吊销当前 token 的 jti，不踢其他设备。
 *
 * 校验每请求查 DB 太重：5 秒进程内缓存（本机 bump/revoke 同步更新缓存，
 * 其他 isolate 最多 5 秒后感知）。两表均不在 schema-map 白名单内。
 */

const CACHE_TTL_MS = 5_000;
const versionCache = new Map<string, { version: number; at: number }>();
const revokedCache = new Map<string, number>(); // jti -> 缓存时刻

export async function currentTokenVersion(uid: string): Promise<number> {
  const hit = versionCache.get(uid);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.version;
  const { rows } = await query<{ version: number }>(
    'SELECT version FROM auth_token_versions WHERE user_id = ? LIMIT 1',
    [uid],
  );
  const version = rows[0] ? Number(rows[0].version) : 0;
  versionCache.set(uid, { version, at: Date.now() });
  return version;
}

/** 改密/找回重置后调用：旧 token 全失效，返回新版本号（给当前设备重签 session）。 */
export async function bumpTokenVersion(uid: string): Promise<number> {
  const nowIso = new Date().toISOString();
  const { rows } = await query<{ version: number }>(
    `INSERT INTO auth_token_versions (user_id, version, updated_at)
     VALUES (?, 1, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       version = auth_token_versions.version + 1,
       updated_at = ?
     RETURNING version`,
    [uid, nowIso, nowIso],
  );
  const version = rows[0] ? Number(rows[0].version) : 1;
  versionCache.set(uid, { version, at: Date.now() });
  return version;
}

/** logout：只吊销当前 token（jti），顺带清理过期吊销记录。 */
export async function revokeToken(jti: string, uid: string, expSec?: number): Promise<void> {
  if (!jti) return;
  const expiresAt = new Date((expSec ?? Math.floor(Date.now() / 1000) + 30 * 86400) * 1000).toISOString();
  await query(
    `INSERT INTO revoked_tokens (jti, user_id, expires_at) VALUES (?, ?, ?)
     ON CONFLICT (jti) DO NOTHING`,
    [jti, uid, expiresAt],
  );
  revokedCache.set(jti, Date.now());
  await query('DELETE FROM revoked_tokens WHERE expires_at <= ?', [new Date().toISOString()])
    .catch(() => {});
}

/**
 * token 是否仍有效（版本匹配且未被 logout 吊销）。
 * DB 查询失败时 fail-closed 返回 false：DB 挂了业务路由也走不通，
 * 放行只会让已吊销 token 在故障窗口复活。
 */
export async function isTokenCurrent(
  uid: string,
  tv: number | undefined,
  jti: string | undefined,
): Promise<boolean> {
  try {
    if (jti) {
      const cachedAt = revokedCache.get(jti);
      if (cachedAt && Date.now() - cachedAt < CACHE_TTL_MS) return false;
      const { rows } = await query<{ jti: string }>(
        'SELECT jti FROM revoked_tokens WHERE jti = ? LIMIT 1',
        [jti],
      );
      if (rows[0]) {
        revokedCache.set(jti, Date.now());
        return false;
      }
    }
    const current = await currentTokenVersion(uid);
    return (tv ?? 0) === current;
  } catch (e: any) {
    console.warn('[auth] token 版本校验 DB 失败，拒绝放行:', e?.message ?? String(e));
    return false;
  }
}
