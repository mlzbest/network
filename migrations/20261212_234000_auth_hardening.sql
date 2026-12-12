-- ============================================================================
-- 认证加固（2026-12-12）：跨实例限流计数 / 改邮箱验证码 / email 列写收回 /
-- 注册 username 形态校验 / 真实邮箱唯一。
--
-- 背景：
--   1. 找回密码限流此前是 Edge Function 进程内 Map，多实例/冷启动即清零。
--      改为 auth_rate_limits 表 + SECURITY DEFINER RPC 原子计数（仅 service_role
--      可执行，Edge 函数调用；RPC/表缺失时函数回落进程内限流，部署顺序安全）。
--   2. 改邮箱此前不验证新邮箱归属，且客户端可直写 profiles.email 绕过。
--      改为两步验证码（email_change_codes 待验证表），并收回客户端
--      UPDATE(email) 列权限，profiles.email 只由服务端确认后写。
--   3. legacy 注册服务端不校验 username 形态：含 . / - / + 或超长用户名可
--      注册成功却进不了 username-login/找回通道。触发器 + NOT VALID 约束
--      双路拦截新数据（存量行不回溯校验，避免迁移被历史数据卡死）。
--   4. profiles.email 真实邮箱加大小写不敏感唯一索引（占位邮箱除外），
--      防抢占/重复污染找回定位。⚠️ 若存量已有重复真实邮箱，本文件会在
--      该索引处失败：先查 SELECT lower(email), count(*) FROM profiles
--      WHERE email NOT LIKE '%@meoo.local' AND email NOT LIKE '%@wx.local'
--      GROUP BY 1 HAVING count(*) > 1，清理后再执行。
--
-- 幂等：可重复执行。部署顺序：先部署新版 Edge Function + 前端，再跑本文件
-- （旧前端改邮箱双写 profiles.email 在收回列权限后仅告警，不影响主流程；
--  新前端两步验证依赖 email_change_codes 表，须与本文件同批上线）。
-- ============================================================================

-- 1) 跨实例限流计数表（仅 service_role，经 RPC 访问）
CREATE TABLE IF NOT EXISTS public.auth_rate_limits (
  bucket_key text PRIMARY KEY,
  hit_count  integer NOT NULL DEFAULT 0,
  reset_at   timestamptz NOT NULL
);
ALTER TABLE public.auth_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.auth_rate_limits FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.auth_rate_limit_hit(
  p_key text,
  p_limit integer,
  p_window_seconds integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_count integer;
BEGIN
  INSERT INTO public.auth_rate_limits (bucket_key, hit_count, reset_at)
  VALUES (p_key, 1, now() + make_interval(secs => p_window_seconds))
  ON CONFLICT (bucket_key) DO UPDATE SET
    hit_count = CASE WHEN public.auth_rate_limits.reset_at <= now() THEN 1
                     ELSE public.auth_rate_limits.hit_count + 1 END,
    reset_at = CASE WHEN public.auth_rate_limits.reset_at <= now()
                    THEN now() + make_interval(secs => p_window_seconds)
                    ELSE public.auth_rate_limits.reset_at END
  RETURNING hit_count INTO v_count;
  RETURN v_count <= p_limit;
END;
$$;
REVOKE ALL ON FUNCTION public.auth_rate_limit_hit(text, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.auth_rate_limit_hit(text, integer, integer)
  TO service_role;

-- 2) 改邮箱待验证验证码（仅 service_role）
CREATE TABLE IF NOT EXISTS public.email_change_codes (
  user_id   uuid PRIMARY KEY,
  new_email text NOT NULL,
  code_hash text NOT NULL,
  sent_at   timestamptz NOT NULL,
  attempts  integer NOT NULL DEFAULT 0
);
ALTER TABLE public.email_change_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.email_change_codes FROM anon, authenticated;

-- 3) 收回客户端 profiles.email 写权限（改邮箱只能走服务端两步验证）
REVOKE UPDATE (email) ON public.profiles FROM anon, authenticated;

-- 4) username 形态：新行约束（NOT VALID 不校验存量）
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'profiles_username_format'
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_username_format
      CHECK (username IS NULL OR username ~ '^[A-Za-z0-9_一-龥]{2,20}$')
      NOT VALID;
  END IF;
END $$;

-- 注册触发器同步校验（微信建号分支不涉及 username，不受影响）
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_username text := NEW.raw_user_meta_data ->> 'username';
BEGIN
  IF NEW.raw_user_meta_data ->> 'provider' = 'wechat_miniprogram' THEN
    INSERT INTO public.profiles (id, openid, unionid, nickname)
    VALUES (NEW.id, NEW.raw_user_meta_data ->> 'openid', NEW.raw_user_meta_data ->> 'unionid', NEW.raw_user_meta_data ->> 'nickname')
    ON CONFLICT (id) DO NOTHING;
  ELSE
    IF v_username IS NULL OR v_username !~ '^[A-Za-z0-9_一-龥]{2,20}$' THEN
      RAISE EXCEPTION 'invalid username format';
    END IF;
    INSERT INTO public.profiles (id, username)
    VALUES (NEW.id, v_username)
    ON CONFLICT (id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

-- 5) 真实邮箱大小写不敏感唯一（占位邮箱除外）
CREATE UNIQUE INDEX IF NOT EXISTS profiles_real_email_lower_unique
  ON public.profiles (lower(email))
  WHERE email IS NOT NULL
    AND email NOT LIKE '%@meoo.local'
    AND email NOT LIKE '%@wx.local';
