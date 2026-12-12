-- 云端兼容版（方案 A：身份经 profiles.openid = auth.uid() 映射）
-- 生成自：migrations/20261212_223000_revoke_profiles_email_select.sql
--
-- 与 legacy 版差异：openid 列保留 authenticated SELECT（cloud-adapter
-- 身份映射依赖，见 cloud 版 20261212_213000 头注释）；email 同样收回。
-- 部署顺序同 legacy 版：先新函数/backend → 新前端 → 最后本 migration。
-- 幂等：REVOKE/GRANT 可重复执行。

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

REVOKE SELECT ON public.profiles FROM anon, authenticated;
GRANT SELECT (
  id, username, nickname, avatar_url, created_at, hide_presence,
  last_active_at, last_lat, last_lng, last_location_at,
  last_login_at, last_logout_at, last_seen_boundary_at,
  presence_at, presence_state, openid
) ON public.profiles TO authenticated;

REVOKE SELECT (email) ON public.profiles FROM anon, authenticated;
