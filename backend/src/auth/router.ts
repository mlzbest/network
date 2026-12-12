import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { query } from '../db/pool.js';
import { hashPassword, verifyPassword } from './password.js';
import { signToken, verifyToken } from './jwt.js';
import { requireAuth } from './guard.js';
import { clearAttempts, isRateLimited, recordAttempt } from './rate-limit.js';

interface ProfileRow {
  id: string;
  username: string | null;
  email: string | null;
  password_hash: string;
}

const PLACEHOLDER_SUFFIX = '@meoo.local';

/** 用户不存在时做哑校验用的随机格式哈希（不对应任何真实口令），拉平登录时延防枚举。 */
const DUMMY_PASSWORD_HASH =
  'scrypt$c0f92127e63143f68a2fefa2520f7fba$0a6610c63601ef5d1fb3bfbbe0a605e5e2cb03baa3832a910f785de9674fe70abc683f85774af7ddf0fa9b74435c806c2c2afee3d10ccb1035948da7845303aa';
const USERNAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]{2,20}$/;

function publicUser(p: ProfileRow) {
  return { id: p.id, email: p.email, username: p.username };
}

function issueSession(p: ProfileRow, authTime?: number) {
  const token = signToken(p.id, p.username ?? p.email ?? p.id, authTime);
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

export async function authRouter(app: FastifyInstance) {
  // 注册（用户名 + 密码；邮箱默认占位 {username}@meoo.local）
  app.post('/api/auth/register', async (req, reply) => {
    const regKey = `register:${req.ip}`;
    if (isRateLimited(regKey, 30)) {
      return reply.code(429).send({ error: '注册尝试过于频繁，请稍后再试' });
    }
    recordAttempt(regKey, 60 * 60 * 1000);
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
    const normalizedEmail = email?.trim() || `${username}${PLACEHOLDER_SUFFIX}`;
    const exists = await query('SELECT id FROM profiles WHERE username = ? OR email = ?', [
      username,
      normalizedEmail,
    ]);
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
    return reply.code(201).send({ data: issueSession(profile) });
  });

  // 登录（支持 email 或 {username}@meoo.local 占位）
  app.post('/api/auth/login', async (req, reply) => {
    const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
    if (!email || !password) {
      return reply.code(400).send({ error: '账号和密码必填' });
    }
    const loginKey = `login:${req.ip}:${email.trim().toLowerCase()}`;
    if (isRateLimited(loginKey, 10)) {
      return reply.code(429).send({ error: '登录失败次数过多，请 15 分钟后再试' });
    }
    const profile = await resolveProfileByIdentifier(email.trim());
    if (!profile) {
      recordAttempt(loginKey, 15 * 60 * 1000);
      return reply.code(401).send({ error: '账号或密码错误' });
    }
    const ok = await verifyPassword(password, profile.password_hash);
    if (!ok) {
      recordAttempt(loginKey, 15 * 60 * 1000);
      return reply.code(401).send({ error: '账号或密码错误' });
    }
    clearAttempts(loginKey);
    // 顺带刷新 last_login_at（非阻塞，失败不影响登录）
    query('UPDATE profiles SET last_login_at = strftime(\'%Y-%m-%dT%H:%M:%SZ\',\'now\') WHERE id = ?', [profile.id]).catch(() => {});
    return reply.send({ data: issueSession(profile) });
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
    if (isRateLimited(ipKey, 30) || isRateLimited(userKey, 10)) {
      return reply.code(429).send({ error: '登录失败次数过多，请 15 分钟后再试' });
    }
    const { rows } = await query<ProfileRow>(
      'SELECT id, username, email, password_hash FROM profiles WHERE username = ? LIMIT 1',
      [name],
    );
    const profile = rows[0] ?? null;
    // 不存在/无密码时对哑哈希做同等 scrypt 校验，避免时延枚举
    const ok = profile?.password_hash
      ? await verifyPassword(password, profile.password_hash)
      : await verifyPassword(password, DUMMY_PASSWORD_HASH).then(() => false);
    if (!profile || !ok) {
      recordAttempt(ipKey, 15 * 60 * 1000);
      recordAttempt(userKey, 15 * 60 * 1000);
      return reply.code(401).send({ error: '账号或密码错误' });
    }
    clearAttempts(userKey);
    query('UPDATE profiles SET last_login_at = strftime(\'%Y-%m-%dT%H:%M:%SZ\',\'now\') WHERE id = ?', [profile.id]).catch(() => {});
    return reply.send({ data: issueSession(profile) });
  });

  // 当前会话（Bearered）
  app.get('/api/auth/session', async (req, reply) => {
    const user = parseBearer(req);
    if (!user) return reply.send({ data: { session: null } });
    const { rows } = await query<ProfileRow>(
      'SELECT id, username, email, password_hash FROM profiles WHERE id = ?',
      [user.uid],
    );
    if (!rows[0]) return reply.send({ data: { session: null } });
    return reply.send({ data: { session: issueSession(rows[0], user.auth_time ?? user.iat).session } });
  });

  // 刷新令牌（Bearered，重新签发）
  app.post('/api/auth/refresh', async (req, reply) => {
    const user = parseBearer(req);
    if (!user) return reply.code(401).send({ error: '未授权' });
    const { rows } = await query<ProfileRow>(
      'SELECT id, username, email, password_hash FROM profiles WHERE id = ?',
      [user.uid],
    );
    if (!rows[0]) return reply.code(401).send({ error: '用户不存在' });
    return reply.send({ data: issueSession(rows[0], user.auth_time ?? user.iat) });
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
    // 微信建号账号 password_hash 为空：首次设密仅凭 Bearer 放行
    if (rows[0].password_hash && !(await verifyPassword(currentPassword, rows[0].password_hash))) {
      return reply.code(401).send({ error: '当前密码不正确' });
    }
    const hash = await hashPassword(password);
    await query('UPDATE profiles SET password_hash = ? WHERE id = ?', [hash, user.uid]);
    return reply.send({ data: { user: { id: user.uid } } });
  });

  // 登出（无状态 JWT，仅返回成功；前端清本地令牌）
  app.post('/api/auth/logout', async () => ({ data: { ok: true } }));
}

function parseBearer(req: { headers: Record<string, unknown> }): { uid: string; username: string; auth_time?: number; iat?: number } | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  const payload = verifyToken(token);
  if (!payload) return null;
  return { uid: payload.uid, username: payload.username, auth_time: payload.auth_time, iat: payload.iat };
}
