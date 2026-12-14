import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { query } from '../db/pool.js';
import {
  hashPassword,
  isBcryptHash,
  isScryptHash,
  verifyPassword,
  verifyPasswordDetailed,
} from './password.js';
import { signToken } from './jwt.js';
import { requireAuth, parseAuth } from './guard.js';
import { clearAttemptsDb, hitRateLimit, isRateLimitedDb, recordAttemptDb } from './rate-limit-db.js';
import { bumpTokenVersion, currentTokenVersion, revokeToken } from './token-version.js';
import { registerAccountRoutes } from './account.js';

interface ProfileRow {
  id: string;
  username: string | null;
  email: string | null;
  password_hash: string | null;
}

const PLACEHOLDER_SUFFIX = '@meoo.local';

/** 用户不存在时做哑校验用的随机格式哈希（不对应任何真实口令），拉平登录时延防枚举。 */
const DUMMY_PASSWORD_HASH =
  'scrypt$c0f92127e63143f68a2fefa2520f7fba$0a6610c63601ef5d1fb3bfbbe0a605e5e2cb03baa3832a910f785de9674fe70abc683f85774af7ddf0fa9b74435c806c2c2afee3d10ccb1035948da7845303aa';
const USERNAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]{2,20}$/;

function publicUser(p: ProfileRow) {
  // has_password：只暴露布尔，不外泄哈希本身。微信建号账号初始为 false，
  // 前端据此判定显示「设置密码」还是「修改密码」（换设备也不再误判）。
  return { id: p.id, email: p.email, username: p.username, has_password: !!p.password_hash };
}

async function issueSession(p: ProfileRow, authTime?: number, tv?: number) {
  const version = tv ?? (await currentTokenVersion(p.id));
  const token = signToken(p.id, p.username ?? p.email ?? p.id, authTime, version);
  return {
    session: {
      access_token: token,
      token_type: 'bearer',
      expires_in: 60 * 60 * 24 * 30,
      user: publicUser(p),
    },
    user: publicUser(p),
  };
}

async function resolveProfileByIdentifier(identifier: string): Promise<ProfileRow | null> {
  const { rows } = await query<ProfileRow>(
    'SELECT id, username, email, password_hash FROM profiles WHERE email = ? OR username = ? LIMIT 1',
    [identifier, identifier],
  );
  if (rows[0]) return rows[0];
  // 占位邮箱回落：{username}@meoo.local → 按 username 查
  if (identifier.endsWith(PLACEHOLDER_SUFFIX)) {
    const username = identifier.slice(0, -PLACEHOLDER_SUFFIX.length);
    const r2 = await query<ProfileRow>(
      'SELECT id, username, email, password_hash FROM profiles WHERE username = ? LIMIT 1',
      [username],
    );
    return r2.rows[0] ?? null;
  }
  return null;
}

/**
 * 登录口令校验（含 GoTrue bcrypt 迁移兼容）：
 * - 账号不存在 / 无密码 / 存储格式异常 → 对哑 scrypt 哈希做同等校验拉平
 *   时延，统一返回 false，登录层一律回 401 同一文案，防枚举；
 * - bcrypt 校验通过 → 透明升级为 scrypt 写回（带旧哈希条件，防并发
 *   改密被覆盖）；写回失败不阻断登录，下次登录再升级。
 */
async function checkLoginPassword(
  profile: ProfileRow | null,
  password: string,
): Promise<boolean> {
  const stored = profile?.password_hash;
  if (!profile || !stored || (!isBcryptHash(stored) && !isScryptHash(stored))) {
    await verifyPassword(password, DUMMY_PASSWORD_HASH).catch(() => false);
    return false;
  }
  const result = await verifyPasswordDetailed(password, stored);
  if (result.ok && result.needsUpgrade) {
    try {
      const upgraded = await hashPassword(password);
      await query('UPDATE profiles SET password_hash = ? WHERE id = ? AND password_hash = ?', [
        upgraded,
        profile.id,
        stored,
      ]);
    } catch (e: any) {
      console.warn('[auth] bcrypt→scrypt 升级写回失败（不影响本次登录）:', e?.message ?? String(e));
    }
  }
  return result.ok;
}

export async function authRouter(app: FastifyInstance) {
  // 注册（用户名 + 密码；邮箱默认占位 {username}@meoo.local）
  app.post('/api/auth/register', async (req, reply) => {
    const regKey = `register:${req.ip}`;
    if (!(await hitRateLimit(regKey, 30, 60 * 60 * 1000))) {
      return reply.code(429).send({ error: '注册尝试过于频繁，请稍后再试' });
    }
    const { username, password, email } = (req.body ?? {}) as {
      username?: string;
      password?: string;
      email?: string;
    };
    if (!username || !password) {
      return reply.code(400).send({ error: '用户名和密码必填' });
    }
    if (!USERNAME_RE.test(username)) {
      return reply.code(400).send({ error: '用户名需为 2-20 位字母/数字/下划线/中文' });
    }
    if (String(password).length < 6) {
      return reply.code(400).send({ error: '密码至少 6 位' });
    }
    // 邮箱收口：小写化 + 格式校验；占位后缀只允许自己的 {username}@meoo.local
    // （前端注册路径会带它），禁止抢占他人占位邮箱或伪造 wx 占位。
    const normalizedEmail = (email?.trim() || `${username}${PLACEHOLDER_SUFFIX}`).toLowerCase();
    const ownPlaceholder = `${username.toLowerCase()}${PLACEHOLDER_SUFFIX}`;
    if (normalizedEmail !== ownPlaceholder) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizedEmail)
        || normalizedEmail.endsWith(PLACEHOLDER_SUFFIX)
        || normalizedEmail.endsWith('@wx.local')) {
        return reply.code(400).send({ error: '邮箱格式不正确' });
      }
    }
    // 交叉撞车 + 大小写：username 与已有 email、email 与已有 username 都查，
    // 全部大小写不敏感，避免 login identifier 命中两行结果不确定。
    const exists = await query(
      `SELECT id FROM profiles
       WHERE lower(username) = lower(?) OR lower(email) = lower(?)
          OR lower(username) = lower(?) OR lower(email) = lower(?)`,
      [username, normalizedEmail, normalizedEmail, username],
    );
    if (exists.rowCount && exists.rowCount > 0) {
      return reply.code(409).send({ error: '用户名或邮箱已存在' });
    }
    const passwordHash = await hashPassword(password);
    const id = randomUUID();
    await query(
      `INSERT INTO profiles (id, username, email, password_hash, created_at)
       VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [id, username, normalizedEmail, passwordHash],
    );
    const profile: ProfileRow = {
      id,
      username,
      email: normalizedEmail,
      password_hash: passwordHash,
    };
    return reply.code(201).send({ data: await issueSession(profile, undefined, 0) });
  });

  // 登录（支持 email 或 {username}@meoo.local 占位）
  app.post('/api/auth/login', async (req, reply) => {
    const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
    if (!email || !password) {
      return reply.code(400).send({ error: '账号和密码必填' });
    }
    const loginKey = `login:${req.ip}:${email.trim().toLowerCase()}`;
    const loginIpKey = `login-ip:${req.ip}`;
    if ((await isRateLimitedDb(loginKey, 10)) || (await isRateLimitedDb(loginIpKey, 30))) {
      return reply.code(429).send({ error: '登录失败次数过多，请 15 分钟后再试' });
    }
    const profile = await resolveProfileByIdentifier(email.trim());
    const ok = await checkLoginPassword(profile, password);
    if (!profile || !ok) {
      await recordAttemptDb(loginKey, 15 * 60 * 1000);
      await recordAttemptDb(loginIpKey, 15 * 60 * 1000);
      return reply.code(401).send({ error: '账号或密码错误' });
    }
    await clearAttemptsDb(loginKey);
    // 顺带刷新 last_login_at（非阻塞，失败不影响登录）
    query('UPDATE profiles SET last_login_at = strftime(\'%Y-%m-%dT%H:%M:%SZ\',\'now\') WHERE id = ?', [profile.id]).catch(() => {});
    return reply.send({ data: await issueSession(profile) });
  });

  // 用户名 + 密码登录（服务端完成，不把真实邮箱回给未登录客户端）。
  // 前端占位邮箱 {username}@meoo.local 登录失败后的回落通道，与 legacy
  // Edge Function 的 username-login action 同形状。防枚举：用户不存在 /
  // 无密码（微信建号）/ 密码错误统一 401 同一文案，且不存在时也做一次
  // 哑口令校验拉平时延；IP+username 双维度限流。
  app.post('/api/auth/username-login', async (req, reply) => {
    const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
    if (!username || !password || !USERNAME_RE.test(username.trim())) {
      return reply.code(400).send({ error: '账号和密码必填' });
    }
    const name = username.trim();
    const ipKey = `username-login-ip:${req.ip}`;
    const userKey = `username-login:${req.ip}:${name.toLowerCase()}`;
    if ((await isRateLimitedDb(ipKey, 30)) || (await isRateLimitedDb(userKey, 10))) {
      return reply.code(429).send({ error: '登录失败次数过多，请 15 分钟后再试' });
    }
    const { rows } = await query<ProfileRow>(
      'SELECT id, username, email, password_hash FROM profiles WHERE username = ? LIMIT 1',
      [name],
    );
    const profile = rows[0] ?? null;
    const ok = await checkLoginPassword(profile, password);
    if (!profile || !ok) {
      await recordAttemptDb(ipKey, 15 * 60 * 1000);
      await recordAttemptDb(userKey, 15 * 60 * 1000);
      return reply.code(401).send({ error: '账号或密码错误' });
    }
    await clearAttemptsDb(userKey);
    query('UPDATE profiles SET last_login_at = strftime(\'%Y-%m-%dT%H:%M:%SZ\',\'now\') WHERE id = ?', [profile.id]).catch(() => {});
    return reply.send({ data: await issueSession(profile) });
  });

  // 当前会话（Bearered）
  app.get('/api/auth/session', async (req, reply) => {
    const user = await parseAuth(req);
    if (!user) return reply.send({ data: { session: null } });
    const { rows } = await query<ProfileRow>(
      'SELECT id, username, email, password_hash FROM profiles WHERE id = ?',
      [user.uid],
    );
    if (!rows[0]) return reply.send({ data: { session: null } });
    return reply.send({ data: { session: (await issueSession(rows[0], user.auth_time ?? user.iat, user.tv)).session } });
  });

  // 刷新令牌（Bearered，重新签发）
  app.post('/api/auth/refresh', async (req, reply) => {
    const user = await parseAuth(req);
    if (!user) return reply.code(401).send({ error: '未授权' });
    const { rows } = await query<ProfileRow>(
      'SELECT id, username, email, password_hash FROM profiles WHERE id = ?',
      [user.uid],
    );
    if (!rows[0]) return reply.code(401).send({ error: '用户不存在' });
    return reply.send({ data: await issueSession(rows[0], user.auth_time ?? user.iat, user.tv) });
  });

  // 修改密码（已登录）
  app.post('/api/auth/update-password', async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { password, currentPassword } = (req.body ?? {}) as {
      password?: string;
      currentPassword?: string;
    };
    if (!password || String(password).length < 6) {
      return reply.code(400).send({ error: '密码至少 6 位' });
    }
    if (!currentPassword) {
      return reply.code(400).send({ error: '请输入当前密码' });
    }
    const { rows } = await query<ProfileRow>(
      'SELECT id, username, email, password_hash FROM profiles WHERE id = ?',
      [user.uid],
    );
    if (!rows[0]) {
      return reply.code(401).send({ error: '用户不存在' });
    }
    // 旧密码在线猜测限流（持 token 前提下此前无限流）
    const pwdKey = `update-password:${user.uid}`;
    if (await isRateLimitedDb(pwdKey, 10)) {
      return reply.code(429).send({ error: '尝试次数过多，请 15 分钟后再试' });
    }
    // 微信建号账号 password_hash 为空：首次设密仅凭 Bearer 放行
    if (rows[0].password_hash && !(await verifyPassword(currentPassword, rows[0].password_hash))) {
      await recordAttemptDb(pwdKey, 15 * 60 * 1000);
      return reply.code(401).send({ error: '当前密码不正确' });
    }
    await clearAttemptsDb(pwdKey);
    const hash = await hashPassword(password);
    await query('UPDATE profiles SET password_hash = ? WHERE id = ?', [hash, user.uid]);
    // bump token 版本：其他设备/泄露的旧 token 立即失效；
    // 当前设备用新版本重签 session 返回，前端适配器据此换 token 不被踢下线。
    const tv = await bumpTokenVersion(user.uid);
    const issued = await issueSession({ ...rows[0], password_hash: hash }, user.auth_time ?? user.iat, tv);
    return reply.send({ data: { user: { id: user.uid }, session: issued.session } });
  });

  // 登出：吊销当前 token 的 jti（其他设备不受影响）；token 已失效也返回成功，
  // 前端照常清本地令牌，不因登出接口失败卡住退出流程。
  app.post('/api/auth/logout', async (req) => {
    const user = await parseAuth(req);
    if (user?.jti) {
      await revokeToken(user.jti, user.uid, user.exp).catch((e: any) =>
        console.warn('[auth] logout 吊销失败:', e?.message ?? String(e)),
      );
    }
    return { data: { ok: true } };
  });
  // 账号注销 + 数据导出（account.ts，匿名化语义）
  await registerAccountRoutes(app);
}
