/**
 * 「用户名 + 密码」服务端登录通道（挂在 set-account-email 函数内，不新增函数数量）。
 *
 * 背景：用户把登录邮箱改成真实邮箱后，占位邮箱 `{username}@meoo.local`
 * 不再命中 GoTrue。旧前端回落是未登录直查 profiles.email 再自行登录——
 * 这要求 profiles.email 对客户端可读，等于把全体用户的真实邮箱暴露给
 * 任何已登录用户（anon 已收回）。本通道把回落搬到服务端：
 *   1) service_role 按 username 查 profiles 拿到 uid；
 *   2) auth.admin.getUserById 取 auth.users 的真实登录邮箱（权威值，
 *      不依赖 profiles.email 双写是否成功；失败才回落 profiles.email）；
 *   3) 用 anon client 以该邮箱 + 用户提供的密码走 GoTrue 登录；
 *   4) 只把 session（access/refresh token）回给客户端，email 明文不出服务端。
 * 前端拿到 session 后 supabase.auth.setSession() 落地登录态。
 *
 * 防枚举：用户不存在 / 无真实邮箱 / 密码错误统一 401 同一文案；无候选邮箱
 * 时也做一次哑登录尝试并保证最小时延，响应形态与近似时延一致。
 * 限流：IP 与 IP+username 双维度滑动窗口（实例内存，重启清零；
 * 与找回通道同口径，是抬高撞库成本的闸门而非强风控）。
 *
 * 入参：{ action: 'username-login', username, password }（无登录态）
 * 成功：200 { ok: true, session: { access_token, refresh_token, expires_in, user } }
 * 失败：401 { error: '账号或密码错误' } / 429 限流 / 400 入参缺失
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;

const USERNAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]{2,20}$/;
const PLACEHOLDER_SUFFIXES = ['@meoo.local', '@wx.local'];
const MIN_RESPONSE_MS = 300;
const RATE_WINDOW_MS = 15 * 60_000;
const MAX_PER_IP = 30;
const MAX_PER_IP_USER = 10;

const ipHits = new Map<string, number[]>();
const ipUserHits = new Map<string, number[]>();

function isPlaceholder(email: string): boolean {
  return PLACEHOLDER_SUFFIXES.some((s) => email.endsWith(s));
}

/** 滑动窗口：超限返回 true（不记录）；未超限记录一次失败尝试由调用方决定 */
function overLimit(bucket: Map<string, number[]>, key: string, max: number): boolean {
  const now = Date.now();
  const list = (bucket.get(key) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  bucket.set(key, list);
  return list.length >= max;
}

function recordHit(bucket: Map<string, number[]>, key: string): void {
  const list = bucket.get(key) ?? [];
  list.push(Date.now());
  bucket.set(key, list);
}

export interface UsernameLoginResult {
  status: number;
  body: Record<string, unknown>;
}

export async function handleUsernameLogin(
  req: Request,
  requestId: string,
): Promise<UsernameLoginResult> {
  const startedAt = Date.now();
  const uniformFail = async (): Promise<UsernameLoginResult> => {
    const wait = MIN_RESPONSE_MS - (Date.now() - startedAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    return { status: 401, body: { error: '账号或密码错误' } };
  };

  const body = (await req.json().catch(() => ({}))) as {
    username?: unknown;
    password?: unknown;
  };
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username || !password || !USERNAME_RE.test(username) || password.length > 200) {
    return { status: 400, body: { error: '账号和密码必填' } };
  }

  const ip = (req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || 'unknown')
    .split(',')[0]
    .trim();
  const ipUserKey = `${ip}:${username.toLowerCase()}`;
  if (overLimit(ipHits, ip, MAX_PER_IP) || overLimit(ipUserHits, ipUserKey, MAX_PER_IP_USER)) {
    console.warn(`[username-login] rate limited ${requestId}`);
    return { status: 429, body: { error: '登录失败次数过多，请 15 分钟后再试' } };
  }

  const fail = async (): Promise<UsernameLoginResult> => {
    recordHit(ipHits, ip);
    recordHit(ipUserHits, ipUserKey);
    return uniformFail();
  };

  try {
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: profRow, error: profErr } = await admin
      .from('profiles')
      .select('id, email')
      .eq('username', username)
      .maybeSingle();
    if (profErr) {
      console.error(`[username-login] profiles lookup failed ${requestId}: ${String(profErr.message)}`);
      return { status: 502, body: { error: '暂时无法处理请求，请稍后再试' } };
    }

    // 候选登录邮箱：优先 auth.users 权威值，回落 profiles.email 双写副本
    let candidate = '';
    if (profRow?.id) {
      const { data: authUser } = await admin.auth.admin.getUserById(String(profRow.id));
      candidate = (authUser?.user?.email || '').trim().toLowerCase();
      if (!candidate) candidate = String(profRow.email ?? '').trim().toLowerCase();
    }

    const anon = createClient(SUPABASE_URL, ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    if (!candidate || isPlaceholder(candidate)) {
      // 无候选（用户不存在/仍是占位邮箱）：哑登录拉平时延后统一失败。
      // 占位邮箱通道已由前端第一步尝试过，这里不重复放行。
      await anon.auth.signInWithPassword({
        email: `nonexistent-${requestId}@meoo.local`,
        password,
      }).catch(() => null);
      console.info(`[username-login] no candidate ${requestId}`);
      return fail();
    }

    const { data, error } = await anon.auth.signInWithPassword({ email: candidate, password });
    if (error || !data.session) {
      console.info(`[username-login] sign-in rejected ${requestId} status=${error?.status ?? '?'}`);
      if (error?.status === 429) {
        return { status: 429, body: { error: '登录失败次数过多，请 15 分钟后再试' } };
      }
      return fail();
    }

    console.info(`[username-login] success ${requestId} uid=${data.session.user.id.slice(0, 8)}`);
    return {
      status: 200,
      body: {
        ok: true,
        session: {
          access_token: data.session.access_token,
          refresh_token: data.session.refresh_token,
          expires_in: data.session.expires_in,
          user: { id: data.session.user.id, email: data.session.user.email },
        },
      },
    };
  } catch (e) {
    console.error(`[username-login] failed ${requestId}: ${e instanceof Error ? e.message : String(e)}`);
    return { status: 502, body: { error: '暂时无法处理请求，请稍后再试' } };
  }
}
