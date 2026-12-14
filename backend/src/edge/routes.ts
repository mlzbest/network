import type { FastifyInstance } from 'fastify';
import { randomInt, randomUUID } from 'node:crypto';
import { query } from '../db/pool.js';
import { env } from '../env.js';
import { requireAuth, parseAuth } from '../auth/guard.js';
import { hashPassword } from '../auth/password.js';
import { signToken } from '../auth/jwt.js';
import { hitRateLimit } from '../auth/rate-limit-db.js';
import { bumpTokenVersion, currentTokenVersion } from '../auth/token-version.js';
import { getMailConfig, sendRecoveryCode } from './mail.js';
import { recoveryCodeHash, recoveryCodeMatches } from './recovery-code.js';
import { isBlockedHostname, normalizeHostname, resolvesToBlocked } from './ssrf.js';
import { isDiagnoseItem, runDiagnoseItem } from './diagnose.js';
import { reverseGeocode } from './geocode.js';
import { handleStepsQuery, handleStepsSync } from './steps.js';
import { handleAsr } from './asr.js';
import { readObject } from '../storage/index.js';

/**
 * 原 Meoo Edge Functions 的自建后端等价实现。
 *
 * 挂在与旧网关相同的路径 `/functions/v1/<name>`：前端在 selfhost 模式下
 * `supabaseUrl = VITE_SELFHOST_API_BASE`，原有 `${supabaseUrl}/functions/v1/set-account-email`
 * 等调用 URL 一字不改即可命中本路由（net-diagnose / ai-chat 仍走承载层或 Edge 回落）。
 *
 * 迁移的函数：
 * - set-account-email：改登录邮箱 + 找回密码（发验证码 / 校验改密）双通道
 * - wx-mp-login：微信小程序 code → openid → 自建账号 + JWT 会话
 * - net-diagnose：分层网络诊断九项 + 逆地理（action=geocode-reverse）
 *   + 微信运动步数（action=steps-sync/steps-query，见 steps.ts）
 * - ai-chat：语音转文字 ASR（{ asr: true, audioUrl | audioBase64 }，见 asr.ts）
 *
 * selfhost 前端在 resolveCloudFnUrl 里恒打本后端这些兼容路径，
 * 不再依赖 VITE_CLOUD_FN_BASE_URL 承载层（legacy 行为不变）。
 */

const TOKEN_TTL_MS = 10 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const USERNAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]{1,64}$/;
const PLACEHOLDER_SUFFIXES = ['@meoo.local', '@wx.local'];

function isPlaceholderSuffix(email: string): boolean {
  return PLACEHOLDER_SUFFIXES.some((s) => email.endsWith(s));
}

function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  return `${local.slice(0, 1)}${'*'.repeat(Math.max(local.length - 1, 3))}${email.slice(at)}`;
}

// 限频：DB 计数跨 isolate/多容器共享（auth_rate_limits），不再是进程内 Map。
const RATE_WINDOW_MS = 60_000;
const MAX_PER_IP = 5;
const MAX_PER_ACCOUNT = 2;
const MAX_VERIFY_PER_ACCOUNT = 8;

interface ProfileRow {
  id: string;
  username: string | null;
  email: string | null;
  recovery_token_hash: string | null;
  recovery_sent_at: string | null;
  /** 仅 wx-mp-login 查询带出，用于回 has_password 布尔（不外泄哈希） */
  password_hash?: string | null;
}

// ─── 找回密码：发送验证码 ─────────────────────────────────────────────────────
async function recoverySend(
  inputEmail: string,
  ip: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  // 防枚举：无论账号是否存在，响应字段集完全一致（masked_email 由输入邮箱
  // 本地推导、恒带 expires_in_seconds、不再回 username）。
  const genericOk = () => ({
    status: 200,
    body: {
      ok: true,
      sent: true,
      masked_email: maskEmail(inputEmail),
      expires_in_seconds: TOKEN_TTL_MS / 1000,
      hint: '如果该邮箱已绑定账号，重置验证码邮件已经发出，请查收（含垃圾邮件箱）',
    },
  });

  if (!inputEmail || !EMAIL_RE.test(inputEmail)) {
    return { status: 400, body: { error: '请输入正确的注册邮箱' } };
  }
  if (isPlaceholderSuffix(inputEmail)) {
    return {
      status: 400,
      body: {
        code: 'NO_REAL_EMAIL',
        error: '这个地址是系统内部占位邮箱，不是你的真实邮箱。请填写你注册时绑定的自己的邮箱',
      },
    };
  }
  if (!(await hitRateLimit(`recovery-send-ip:${ip}`, MAX_PER_IP, RATE_WINDOW_MS))) {
    return { status: 429, body: { error: '操作过于频繁，请稍后再试' } };
  }
  // 发信配置检查放在查账号之前：配置缺失对所有邮箱一致 503，不构成枚举信号
  const mailCfg = getMailConfig();
  if (!mailCfg) {
    return {
      status: 503,
      body: {
        code: 'RESET_CONFIG_MISSING',
        error: '重置密码邮件发送通道尚未就绪，请联系应用管理员补齐发信配置',
      },
    };
  }

  const { rows } = await query<ProfileRow>(
    'SELECT id, username, email, recovery_token_hash, recovery_sent_at FROM profiles WHERE email = ? LIMIT 1',
    [inputEmail],
  );
  const account = rows[0];
  if (!account) {
    // 不存在也做等量哈希计算拉平时延，响应与成功完全一致
    recoveryCodeHash(String(randomInt(0, 1_000_000)).padStart(6, '0'));
    return genericOk();
  }
  if (!(await hitRateLimit(`recovery-send-acct:${account.id}`, MAX_PER_ACCOUNT, RATE_WINDOW_MS))) {
    // 账号维度超限静默丢弃（仍回通用成功），避免 429 本身成为枚举信号
    return genericOk();
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const tokenHash = recoveryCodeHash(code);
  await query(
    'UPDATE profiles SET recovery_token_hash = ?, recovery_sent_at = strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') WHERE id = ?',
    [tokenHash, account.id],
  );

  const sent = await sendRecoveryCode(
    { to: inputEmail, from: mailCfg.from, code, ttlMinutes: Math.round(TOKEN_TTL_MS / 60000) },
    mailCfg,
  );
  if (!sent.ok) {
    // 回滚到「无待验证验证码」状态；带 hash 条件避免误清并发发出的新验证码。
    try {
      await query(
        'UPDATE profiles SET recovery_token_hash = NULL, recovery_sent_at = NULL WHERE id = ? AND recovery_token_hash = ?',
        [account.id, tokenHash],
      );
    } catch (rollbackErr: any) {
      console.error('[recovery] rollback failed:', rollbackErr?.message ?? String(rollbackErr));
    }
    // 发信失败只对存在账号发生，返回 502 会枚举；统一通用成功，失败细节进日志
    console.error(`[recovery] ${sent.driver} send failed:`, sent.message);
    return genericOk();
  }

  return genericOk();
}

// ─── 找回密码：校验验证码并改密 ──────────────────────────────────────────────
async function recoveryVerify(
  inputToken: string,
  inputUsername: string,
  inputEmail: string,
  newPassword: string,
  ip: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!/^\d{4,10}$/.test(inputToken)) {
    return { status: 400, body: { error: '验证码格式不正确，请输入邮件中的数字验证码' } };
  }
  if (newPassword.length < 6) {
    return { status: 400, body: { error: '新密码至少 6 位' } };
  }
  if (newPassword.length > 72) {
    return { status: 400, body: { error: '新密码过长（最多 72 个字符）' } };
  }
  // 新前端按邮箱定位（发码响应不再泄露 username）；旧前端仍可传 username 兼容
  const byEmail = Boolean(inputEmail && EMAIL_RE.test(inputEmail));
  if (!byEmail && (!inputUsername || !USERNAME_RE.test(inputUsername))) {
    return { status: 400, body: { error: '会话信息已失效，请重新获取验证码' } };
  }
  if (!(await hitRateLimit(`recovery-verify-ip:${ip}`, MAX_PER_IP * 2, RATE_WINDOW_MS))) {
    return { status: 429, body: { error: '操作过于频繁，请稍后再试' } };
  }

  const { rows } = byEmail
    ? await query<ProfileRow>(
        'SELECT id, username, email, recovery_token_hash, recovery_sent_at FROM profiles WHERE email = ? LIMIT 1',
        [inputEmail],
      )
    : await query<ProfileRow>(
        'SELECT id, username, email, recovery_token_hash, recovery_sent_at FROM profiles WHERE username = ? LIMIT 1',
        [inputUsername],
      );
  const prof = rows[0];
  if (!prof) {
    // 与验证码错误同响应，防用户名/邮箱枚举
    return { status: 400, body: { error: '验证码不正确，请核对邮件后重试' } };
  }
  if (!(await hitRateLimit(`recovery-verify-acct:${prof.id}`, MAX_VERIFY_PER_ACCOUNT, RATE_WINDOW_MS))) {
    // 尝试超限直接作废当前验证码，TTL 内不能继续猜
    await query(
      'UPDATE profiles SET recovery_token_hash = NULL, recovery_sent_at = NULL WHERE id = ?',
      [prof.id],
    ).catch(() => {});
    return { status: 429, body: { error: '验证码尝试次数过多，请重新获取验证码' } };
  }

  let hit = false;
  let expired = false;
  if (prof.recovery_token_hash) {
    hit = recoveryCodeMatches(prof.recovery_token_hash, inputToken);
    const sentAt = prof.recovery_sent_at ? new Date(prof.recovery_sent_at).getTime() : 0;
    if (hit && (!sentAt || Date.now() - sentAt > TOKEN_TTL_MS)) {
      hit = false;
      expired = true;
    }
  }
  if (!hit) {
    return {
      status: 400,
      body: {
        error: expired ? '验证码已过期，请重新获取' : '验证码不正确，请核对邮件后重试',
      },
    };
  }

  const hash = await hashPassword(newPassword);
  await query(
    'UPDATE profiles SET password_hash = ?, recovery_token_hash = NULL, recovery_sent_at = NULL WHERE id = ?',
    [hash, prof.id],
  );
  // 找回重置后旧 token 全部失效（防被盗会话在改密后继续可用）
  await bumpTokenVersion(prof.id).catch((e: any) =>
    console.warn('[recovery] bump token version failed:', e?.message ?? String(e)),
  );
  return { status: 200, body: { ok: true, reset: true } };
}

// ─── 修改登录邮箱（Bearer，两步：发码到新邮箱 → 验证码确认）──────────────────
// 此前填什么改什么、不验证新邮箱归属，可抢占他人邮箱污染找回定位。
// 待验证状态存 email_change_codes（独立表，不与找回码共用字段）。
async function updateEmail(
  uid: string,
  newEmail: string,
  emailCode: string,
  ip: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!newEmail) return { status: 400, body: { error: '请输入新的邮箱地址' } };
  if (newEmail.length > 254) return { status: 400, body: { error: '邮箱地址过长（最多 254 个字符）' } };
  if (!EMAIL_RE.test(newEmail)) {
    return { status: 400, body: { error: '邮箱格式不正确，请检查是否形如 name@example.com' } };
  }
  if (isPlaceholderSuffix(newEmail)) {
    return { status: 400, body: { error: '请填写你自己的真实邮箱，不要用系统内部地址' } };
  }

  const { rows } = await query('SELECT email FROM profiles WHERE id = ?', [uid]);
  const current = (rows[0]?.email || '').trim().toLowerCase();
  if (newEmail === current) {
    return { status: 400, body: { error: '新邮箱与当前邮箱相同，无需修改' } };
  }
  const taken = await query('SELECT id FROM profiles WHERE lower(email) = ? AND id <> ?', [newEmail, uid]);
  if (taken.rows.length > 0) {
    return { status: 409, body: { error: '该邮箱已被其他账号使用，请换一个邮箱' } };
  }

  // 第一步：无验证码 → 发码到新邮箱
  if (!emailCode) {
    if (!(await hitRateLimit(`email-change-send:${uid}`, MAX_PER_ACCOUNT, RATE_WINDOW_MS))
      || !(await hitRateLimit(`email-change-send-ip:${ip}`, MAX_PER_IP, RATE_WINDOW_MS))) {
      return { status: 429, body: { error: '操作过于频繁，请一分钟后再试' } };
    }
    const mailCfg = getMailConfig();
    if (!mailCfg) {
      return {
        status: 503,
        body: { code: 'RESET_CONFIG_MISSING', error: '邮件发送通道尚未就绪，请联系应用管理员补齐发信配置' },
      };
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const codeHash = recoveryCodeHash(code);
    await query(
      `INSERT INTO email_change_codes (user_id, new_email, code_hash, sent_at, attempts)
       VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 0)
       ON CONFLICT (user_id) DO UPDATE SET
         new_email = excluded.new_email, code_hash = excluded.code_hash,
         sent_at = excluded.sent_at, attempts = 0`,
      [uid, newEmail, codeHash],
    );
    const sent = await sendRecoveryCode(
      { to: newEmail, from: mailCfg.from, code, ttlMinutes: Math.round(TOKEN_TTL_MS / 60000), purpose: 'email-change' },
      mailCfg,
    );
    if (!sent.ok) {
      await query('DELETE FROM email_change_codes WHERE user_id = ? AND code_hash = ?', [uid, codeHash]).catch(() => {});
      console.error(`[email-change] ${sent.driver} send failed:`, sent.message);
      return { status: 502, body: { error: '邮件发送失败，请稍后重试或联系管理员' } };
    }
    return {
      status: 200,
      body: { ok: true, pending: true, masked_email: maskEmail(newEmail), expires_in_seconds: TOKEN_TTL_MS / 1000 },
    };
  }

  // 第二步：验证码确认
  if (!/^\d{4,10}$/.test(emailCode)) {
    return { status: 400, body: { error: '验证码格式不正确，请输入邮件中的数字验证码' } };
  }
  const pending = await query<{ new_email: string; code_hash: string; sent_at: string; attempts: number }>(
    'SELECT new_email, code_hash, sent_at, attempts FROM email_change_codes WHERE user_id = ? LIMIT 1',
    [uid],
  );
  const row = pending.rows[0];
  if (!row || row.new_email !== newEmail) {
    return { status: 400, body: { error: '请先获取验证码，或确认新邮箱与发码时一致' } };
  }
  if (Number(row.attempts) >= MAX_VERIFY_PER_ACCOUNT) {
    await query('DELETE FROM email_change_codes WHERE user_id = ?', [uid]).catch(() => {});
    return { status: 429, body: { error: '验证码尝试次数过多，请重新获取验证码' } };
  }
  await query('UPDATE email_change_codes SET attempts = attempts + 1 WHERE user_id = ?', [uid]);
  const sentAt = new Date(row.sent_at).getTime();
  if (!sentAt || Date.now() - sentAt > TOKEN_TTL_MS) {
    return { status: 400, body: { error: '验证码已过期，请重新获取' } };
  }
  if (!recoveryCodeMatches(row.code_hash, emailCode)) {
    return { status: 400, body: { error: '验证码不正确，请核对邮件后重试' } };
  }
  await query('UPDATE profiles SET email = ? WHERE id = ?', [newEmail, uid]);
  await query('DELETE FROM email_change_codes WHERE user_id = ?', [uid]).catch(() => {});
  return { status: 200, body: { ok: true, email: newEmail, placeholder_email: null } };
}

// ─── 路由挂载 ────────────────────────────────────────────────────────────────
export async function edgeRouter(app: FastifyInstance) {
  // 等价原 set-account-email Edge Function（路径与响应形状兼容）
  app.post('/functions/v1/set-account-email', async (req, reply) => {
    const requestId = randomUUID().slice(0, 8);
    try {
      const body = (req.body ?? {}) as {
        email?: unknown;
        username?: unknown;
        token?: unknown;
        password?: unknown;
        email_code?: unknown;
      };
      const inputEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const inputUsername = typeof body.username === 'string' ? body.username.trim() : '';
      const inputToken = typeof body.token === 'string' ? body.token.trim() : '';
      const newPassword = typeof body.password === 'string' ? body.password : '';

      const bearer = await parseAuth(req);
      const emailCode = typeof body.email_code === 'string' ? body.email_code.trim() : '';
      const isRecoveryVerify = inputToken !== '';
      const isRecoverySend = inputEmail !== '' && !bearer;

      // IP 只取 req.ip：Workers 由 cf-connecting-ip 注入，Node 由 trustProxy
      // 配置决定是否信 XFF（见 env.ts TRUST_PROXY），不再无条件读伪造头。
      const ip = req.ip || 'unknown';
      if (isRecoveryVerify) {
        const result = await recoveryVerify(inputToken, inputUsername, inputEmail, newPassword, ip);
        return reply.code(result.status).send(result.body);
      }
      if (isRecoverySend) {
        const result = await recoverySend(inputEmail, ip);
        return reply.code(result.status).send(result.body);
      }

      const user = await requireAuth(req, reply);
      if (!user) return;
      const result = await updateEmail(user.uid, inputEmail, emailCode, ip);
      console.info(
        `[set-account-email] ${requestId} uid=${user.uid.slice(0, 8)} status=${result.status}`,
      );
      return reply.code(result.status).send(result.body);
    } catch (error: any) {
      console.error(`[set-account-email] failed ${requestId}:`, error?.message ?? String(error));
      return reply.code(500).send({ error: 'internal_error', requestId });
    }
  });

  // 等价原 wx-mp-login Edge Function（selfhost：直接签发 JWT，无需 verifyOtp）
  app.post('/functions/v1/wx-mp-login', async (req, reply) => {
    const requestId = randomUUID().slice(0, 8);
    try {
      const appid = env.WX_APP_ID;
      const secret = env.WX_APP_SECRET;
      if (!appid || !secret) {
        return reply.code(503).send({
          code: 'WX_CONFIG_MISSING',
          error: '微信登录尚未配置：请在后端 .env 配置 WX_APP_ID 和 WX_APP_SECRET',
        });
      }

      if (!(await hitRateLimit(`wx-login-ip:${req.ip || 'unknown'}`, 30, RATE_WINDOW_MS))) {
        return reply.code(429).send({ error: '操作过于频繁，请稍后再试' });
      }
      const { code } = (req.body ?? {}) as { code?: string };
      if (!code || typeof code !== 'string') {
        return reply.code(400).send({ error: '缺少 wx.login 返回的 code 参数' });
      }

      // 1) code → openid（jscode2session）
      const wxUrl =
        `https://api.weixin.qq.com/sns/jscode2session` +
        `?appid=${encodeURIComponent(appid)}` +
        `&secret=${encodeURIComponent(secret)}` +
        `&js_code=${encodeURIComponent(code)}` +
        `&grant_type=authorization_code`;
      const wxRes = await fetch(wxUrl);
      const wxData = (await wxRes.json()) as {
        openid?: string;
        unionid?: string;
        errcode?: number;
        errmsg?: string;
      };
      if (wxData.errcode || !wxData.openid) {
        console.warn(
          `[wx-mp-login] wechat failed ${requestId} errcode=${wxData.errcode ?? 'missing_openid'} errmsg=${String(wxData.errmsg ?? '').slice(0, 120)}`,
        );
        return reply.code(400).send({
          error: `微信登录失败: ${wxData.errmsg || 'unknown'}`,
          errcode: wxData.errcode,
        });
      }
      const { openid, unionid } = wxData;

      // 2) 按 openid 找账号；没有则建（email 用 {openid}@wx.local 占位，与原体系一致）
      const { rows } = await query<ProfileRow>(
        'SELECT id, username, email, recovery_token_hash, recovery_sent_at, password_hash FROM profiles WHERE openid = ? LIMIT 1',
        [openid],
      );
      let profile = rows[0];
      if (!profile) {
        const id = randomUUID();
        const email = `${openid}@wx.local`;
        const username = `wx_${openid.slice(0, 10)}`;
        await query(
          'INSERT INTO profiles (id, username, email, openid, unionid, created_at) VALUES (?, ?, ?, ?, ?, strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\'))',
          [id, username, email, openid, unionid ?? null],
        );
        profile = {
          id,
          username,
          email,
          recovery_token_hash: null,
          recovery_sent_at: null,
          password_hash: null,
        };
      } else if (unionid && !profile.email?.includes('@wx.local')) {
        // 已有账号补充 unionid（非必须）
        await query('UPDATE profiles SET unionid = ? WHERE id = ?', [unionid, profile.id]).catch(() => {});
      }

      // 3) 直接签发会话（自建后端无 magiclink/verifyOtp 环节）
      const token = signToken(profile.id, profile.username ?? profile.email ?? profile.id, undefined, await currentTokenVersion(profile.id));
      console.info(
        `[wx-mp-login] success ${requestId} uid=${profile.id.slice(0, 8)} created=${!rows[0]} durationMs=ok`,
      );
      return reply.send({
        session: {
          access_token: token,
          token_type: 'bearer',
          user: { id: profile.id, email: profile.email, username: profile.username, has_password: !!profile.password_hash },
        },
        user_id: profile.id,
        openid,
        unionid: unionid ?? null,
      });
    } catch (error: any) {
      console.error(`[wx-mp-login] failed ${requestId}:`, error?.message ?? String(error));
      return reply.code(500).send({ error: 'internal_error', requestId });
    }
  });

  // 等价原 net-diagnose Edge Function：诊断九项 + action 分发（逆地理/步数）。
  // ping 页未登录入口保留可用：诊断/逆地理只按 IP 做 DB 限流、不要求登录；
  // 步数通道在 steps.ts 内做 JWT 身份闸门。
  app.post('/functions/v1/net-diagnose', async (req, reply) => {
    const requestId = randomUUID().slice(0, 8);
    try {
      const body = (req.body ?? {}) as {
        host?: unknown;
        item?: unknown;
        action?: unknown;
        lat?: unknown;
        lng?: unknown;
      };
      const action = typeof body.action === 'string' ? body.action : '';
      const ip = req.ip || 'unknown';

      if (action === 'geocode-reverse') {
        if (!(await hitRateLimit(`geocode:ip:${ip}`, 60, RATE_WINDOW_MS))) {
          return reply.code(429).send({ ok: false, error: '地图服务请求过于频繁，请稍后再试' });
        }
        const result = await reverseGeocode(body.lat, body.lng, { apiKey: env.AMAP_WEB_KEY });
        return reply.code(result.status).send(result.body);
      }

      if (action === 'steps-sync' || action === 'steps-query') {
        // 步数是个人健康数据：JWT 身份闸门（body.user_id 不可信，steps.ts 内再核对）
        const user = await parseAuth(req);
        if (!user) {
          return reply.code(401).send({ error: '未登录或身份不匹配' });
        }
        if (!(await hitRateLimit(`steps:ip:${ip}`, 60, RATE_WINDOW_MS))
          || !(await hitRateLimit(`steps:uid:${user.uid}`, 30, RATE_WINDOW_MS))) {
          return reply.code(429).send({ error: '步数请求过于频繁，请稍后再试' });
        }
        const result = action === 'steps-query'
          ? await handleStepsQuery(body as Record<string, unknown>, user.uid)
          : await handleStepsSync(body as Record<string, unknown>, user.uid, {
              wxAppId: env.WX_APP_ID,
              wxAppSecret: env.WX_APP_SECRET,
            });
        return reply.code(result.status).send(result.body);
      }

      const host = typeof body.host === 'string' ? body.host : '';
      const item = typeof body.item === 'string' ? body.item : '';
      if (!host) {
        return reply.code(400).send({ error: '缺少 host 参数' });
      }
      if (!/^[a-zA-Z0-9.\-:/[\]]+$/.test(host)) {
        return reply.code(400).send({ error: '无效的域名或IP格式' });
      }
      if (!isDiagnoseItem(item)) {
        return reply.code(400).send({ error: `不支持的检测项: ${item}` });
      }
      // SSRF：字面量/主机名 + DoH 解析后校验（防 rebinding），见 ssrf.ts
      if (isBlockedHostname(host) || (await resolvesToBlocked(host))) {
        return reply.code(400).send({ error: '不允许探测内网/保留地址' });
      }
      // DB 限流：全量诊断一轮 9 项并行、批量多目标可达数十次，IP 上限 180/分钟；
      // 同一 IP+目标 90/分钟防单目标锤打（与原进程内限流同口径，改 DB 跨 isolate）。
      if (!(await hitRateLimit(`diag:ip:${ip}`, 180, RATE_WINDOW_MS))
        || !(await hitRateLimit(`diag:target:${ip}:${normalizeHostname(host)}`, 90, RATE_WINDOW_MS))) {
        return reply.code(429).send({ error: '诊断请求过于频繁，请稍后再试' });
      }
      const result = await runDiagnoseItem(host, item, { probe17ceToken: env.PROBE_17CE_TOKEN });
      console.info(
        `[net-diagnose] ${requestId} item=${item} host=${host} status=${result.status} ${result.durationMs}ms`,
      );
      return reply.send(result);
    } catch (error: any) {
      console.error(`[net-diagnose] failed ${requestId}:`, error?.message ?? String(error));
      return reply.code(500).send({ error: 'internal_error', requestId });
    }
  });

  // 等价原 ai-chat Edge Function 的 asr 分支（文本通道已随 AI 功能下线，
  // 非 asr 请求一律 400）。selfhost 比 legacy 多一道 JWT 闸门：ASR 消耗
  // 第三方配额且支持 base64 直传，不再做匿名开放代理；前端本就带 session token。
  app.post('/functions/v1/ai-chat', async (req, reply) => {
    const requestId = randomUUID().slice(0, 8);
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.asr !== true) {
        return reply.code(400).send({ error: '仅支持语音识别请求（{ asr: true, audioUrl }）' });
      }
      const user = await parseAuth(req);
      if (!user) {
        return reply.code(401).send({ error: '未授权或登录已过期' });
      }
      const ip = req.ip || 'unknown';
      if (!(await hitRateLimit(`asr:ip:${ip}`, 60, RATE_WINDOW_MS))
        || !(await hitRateLimit(`asr:uid:${user.uid}`, 30, RATE_WINDOW_MS))) {
        return reply.code(429).send({ error: '识别请求太频繁，稍等一会儿再试' });
      }
      const result = await handleAsr(body, {
        config: {
          baiduApiKey: env.BAIDU_API_KEY,
          baiduSecretKey: env.BAIDU_SECRET_KEY,
          asrBaseUrl: env.ASR_BASE_URL,
          asrApiKey: env.ASR_API_KEY,
          asrModel: env.ASR_MODEL,
          r2PublicUrl: env.R2_PUBLIC_URL,
        },
        readOwnObject: async (bucket, path) => {
          const { buffer, error } = await readObject(bucket, path);
          return { buffer: buffer ? new Uint8Array(buffer) : null, error };
        },
      });
      console.info(`[ai-chat] ${requestId} asr status=${result.status}`);
      return reply.code(result.status).send(result.body);
    } catch (error: any) {
      console.error(`[ai-chat] failed ${requestId}:`, error?.message ?? String(error));
      return reply.code(500).send({ error: 'internal_error', requestId });
    }
  });
}
