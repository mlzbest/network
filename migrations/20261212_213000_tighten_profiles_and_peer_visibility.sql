-- 安全收紧（2026-12-12 代码审查高危 #4）：
-- 1) profiles 原 SELECT 策略 USING (true) 且无 TO 子句，anon/authenticated
--    可读全部列，包括后来新增的 email / recovery_token_hash / 位置列。
--    改为：行级仅 authenticated；列级只授公开列（email 仅 authenticated，
--    供已登录态登录回落查询；openid/unionid/recovery_* 不再授任何客户端角色，
--    service_role 不受影响，找回密码函数照常工作）。
--    前端已改为显式列查询（src/api/profiles.ts PROFILE_PUBLIC_COLUMNS），
--    不再 select('*')，因此列级收紧不会打死联系人列表/对端资料。
--    注意：未登录按用户名查 email 的回落（lookupSavedEmail）将拿不到 email，
--    前端已做容错返回空串，主登录链路（{username}@meoo.local）不受影响。
-- 2) profiles UPDATE 列级收紧：客户端只能改资料/状态列，
--    不能改 openid/unionid/recovery_*/username/id。
-- 3) login_events / user_location_history 原 USING (true) 全量可读；
--    改为仅本人或会话对方（产品功能：对方登录统计/位置轨迹）可读，
--    anon 不可读，任意第三方用户不可读。
-- 全部幂等：DROP POLICY IF EXISTS + REVOKE/GRANT 可重复执行。

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS users_select_profiles ON public.profiles;
CREATE POLICY users_select_profiles ON public.profiles
  FOR SELECT TO authenticated USING (true);

REVOKE SELECT ON public.profiles FROM anon, authenticated;
GRANT SELECT (
  id, username, nickname, avatar_url, created_at, hide_presence,
  last_active_at, last_lat, last_lng, last_location_at,
  last_login_at, last_logout_at, last_seen_boundary_at,
  presence_at, presence_state, email
) ON public.profiles TO authenticated;

REVOKE UPDATE ON public.profiles FROM anon, authenticated;
GRANT UPDATE (
  nickname, avatar_url, email, hide_presence,
  last_login_at, last_logout_at, last_seen_boundary_at, last_active_at,
  presence_state, presence_at, last_lat, last_lng, last_location_at
) ON public.profiles TO authenticated;

ALTER TABLE public.login_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS login_events_select_all ON public.login_events;
DROP POLICY IF EXISTS login_events_select_self_or_peer ON public.login_events;
CREATE POLICY login_events_select_self_or_peer ON public.login_events
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE (c.user1_id = auth.uid() AND c.user2_id = login_events.user_id)
         OR (c.user2_id = auth.uid() AND c.user1_id = login_events.user_id)
    )
  );

ALTER TABLE public.user_location_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS location_history_select_all ON public.user_location_history;
DROP POLICY IF EXISTS location_history_select_self_or_peer ON public.user_location_history;
CREATE POLICY location_history_select_self_or_peer ON public.user_location_history
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE (c.user1_id = auth.uid() AND c.user2_id = user_location_history.user_id)
         OR (c.user2_id = auth.uid() AND c.user1_id = user_location_history.user_id)
    )
  );
