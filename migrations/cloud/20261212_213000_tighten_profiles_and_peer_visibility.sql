-- 云端兼容版（方案 A：身份经 profiles.openid = auth.uid() 映射）
-- 生成自：migrations/20261212_213000_tighten_profiles_and_peer_visibility.sql
--
-- 与 legacy 版差异：
-- - openid 列保留 authenticated SELECT：cloud-adapter 的
--   getCloudBusinessUserId 靠 select id,openid + eq(openid) 做身份映射。
-- - 本人判定改为 user_id IN (SELECT id FROM profiles WHERE openid = auth.uid())；
--   对方判定在 conversations 上同样经 openid 映射。
-- - recovery_token_hash/recovery_sent_at/unionid 不再授客户端角色：
--   src/cloud-fn-adapter/set-account-email.cloud.ts 的客户端校验通道
--   （尚未接线）若要启用，必须先移到服务端，不能靠前端读哈希比对。

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS users_select_profiles ON public.profiles;
CREATE POLICY users_select_profiles ON public.profiles
  FOR SELECT TO authenticated USING (true);

REVOKE SELECT ON public.profiles FROM anon, authenticated;
GRANT SELECT (
  id, username, nickname, avatar_url, created_at, hide_presence,
  last_active_at, last_lat, last_lng, last_location_at,
  last_login_at, last_logout_at, last_seen_boundary_at,
  presence_at, presence_state, email, openid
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
    user_id IN (SELECT id FROM public.profiles WHERE openid = auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.conversations c
      JOIN public.profiles me ON me.openid = auth.uid()
      WHERE (c.user1_id = me.id AND c.user2_id = login_events.user_id)
         OR (c.user2_id = me.id AND c.user1_id = login_events.user_id)
    )
  );

ALTER TABLE public.user_location_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS location_history_select_all ON public.user_location_history;
DROP POLICY IF EXISTS location_history_select_self_or_peer ON public.user_location_history;
CREATE POLICY location_history_select_self_or_peer ON public.user_location_history
  FOR SELECT TO authenticated
  USING (
    user_id IN (SELECT id FROM public.profiles WHERE openid = auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.conversations c
      JOIN public.profiles me ON me.openid = auth.uid()
      WHERE (c.user1_id = me.id AND c.user2_id = user_location_history.user_id)
         OR (c.user2_id = me.id AND c.user1_id = user_location_history.user_id)
    )
  );
