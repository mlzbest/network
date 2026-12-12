/**
 * profiles 行白名单剥离。
 *
 * Realtime payload.new 是 WAL 全行，是否受列级 SELECT GRANT 过滤未经实测
 * （Supabase Realtime 按 RLS 行策略判定，列权限不保证过滤 payload）。
 * 此前 payload.new 直接 upsert 进 store 并落盘缓存：若服务端下发全行，
 * 他人 email/openid/unionid/recovery_token_hash 会进内存与本地存储。
 * 所有入 store / 入缓存的资料行先过白名单，只保留公开列。
 * 服务端根治方案（待平台验证）：publication 列限制或独立公开资料表/视图，
 * 见 docs 说明；客户端剥离是纵深防御，不替代服务端过滤。
 */
export const PROFILE_PUBLIC_FIELDS = [
  'id',
  'username',
  'nickname',
  'avatar_url',
  'created_at',
  'hide_presence',
  'last_active_at',
  'last_lat',
  'last_lng',
  'last_location_at',
  'last_login_at',
  'last_logout_at',
  'last_seen_boundary_at',
  'presence_at',
  'presence_state',
] as const;

const ALLOWED = new Set<string>(PROFILE_PUBLIC_FIELDS);

/** 只保留公开列；敏感列（email/openid/unionid/recovery_* 与 password_hash）一律剥离。 */
export function sanitizeProfileRow<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (ALLOWED.has(k)) out[k] = v;
  }
  return out as T;
}
