-- 收回 profiles.email 的客户端读权限（2026-12-12 优化第 4 项）。
--
-- 背景：20261212_213000 把 email 列授给 authenticated（供登录回落查真实
-- 邮箱），等于任何已登录用户可批量读全体真实邮箱；未登录直查回落也已
-- 删除。登录回落改为服务端通道（legacy: set-account-email Edge Function
-- 的 username-login action；selfhost: POST /api/auth/username-login），
-- 服务端以 service_role / 直连 DB 定位邮箱并完成登录，只回 session，
-- email 明文不出服务端。本人邮箱展示走 session user.email，不读本列；
-- 前端 PROFILE_PUBLIC_COLUMNS 本就不含 email，联系人/资料读取不受影响。
--
-- ⚠️ 部署顺序（不可颠倒）：
--   1) 先部署新 Edge Function（set-account-email 含 username-login）/
--      新 backend；
--   2) 再发布新前端（auth.ts 已改走服务端通道、删除直查）；
--   3) 最后跑本 migration。
--   旧前端在 migration 后：占位邮箱登录不受影响，仅「已改真实邮箱的
--   账号用用户名登录」的回落会失败（直查被拒→统一报账号或密码错误），
--   需更新到新前端；这正是顺序要求的原因。
--
-- 方案取舍：列级 GRANT 无法按行区分「本人可读 email、他人不可」。
-- 本人读自己 email 的唯一产品需求是展示，session user.email 已满足，
-- 故直接整列收回，不引入公开列视图/RPC（少一层 PostgREST 暴露面）。
-- UPDATE(email) 保留：改邮箱双写 profiles.email 仍需客户端写本人行
-- （行级 UPDATE 策略限定本人），写权限不构成读泄露。
-- 残留：Realtime postgres_changes 的 payload 可能含整行（含 email），
-- 列级权限不作用于 WAL 载荷——此为既有平台行为（recovery_* 同样），
-- 如需根治应改用 Realtime Broadcast/服务端过滤，另行规划。
--
-- 幂等：REVOKE/GRANT 可重复执行；含 213000 的公开列清单（去 email），
-- 即使 213000 未跑过，本文件也能把 SELECT 收敛到公开列。

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

REVOKE SELECT ON public.profiles FROM anon, authenticated;
GRANT SELECT (
  id, username, nickname, avatar_url, created_at, hide_presence,
  last_active_at, last_lat, last_lng, last_location_at,
  last_login_at, last_logout_at, last_seen_boundary_at,
  presence_at, presence_state
) ON public.profiles TO authenticated;

-- 显式再收一次 email 列（防历史单独 GRANT 残留）
REVOKE SELECT (email) ON public.profiles FROM anon, authenticated;
