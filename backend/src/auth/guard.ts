import type { FastifyRequest, FastifyReply } from 'fastify';
import { verifyToken, type JwtPayload } from './jwt.js';
import { isTokenCurrent } from './token-version.js';

export interface AuthedUser {
  uid: string;
  username: string;
  tv?: number;
  jti?: string;
  exp?: number;
  auth_time?: number;
  iat?: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthedUser;
  }
}

/**
 * 从 Authorization: Bearer <jwt> 解析并校验当前用户：
 * 签名/过期/90 天绝对上限（本地）+ token 版本与 logout 吊销（DB，5s 缓存）。
 * 校验失败返回 null（由各路由自行决定是否 401），便于「可选鉴权」场景。
 */
export async function parseAuth(req: FastifyRequest): Promise<AuthedUser | null> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  const payload: JwtPayload | null = verifyToken(token);
  if (!payload) return null;
  if (!(await isTokenCurrent(payload.uid, payload.tv, payload.jti))) return null;
  return {
    uid: payload.uid,
    username: payload.username,
    tv: payload.tv,
    jti: payload.jti,
    exp: payload.exp,
    auth_time: payload.auth_time,
    iat: payload.iat,
  };
}

/** 强制鉴权：未登录/已吊销直接 401。 */
export async function requireAuth(req: FastifyRequest, reply: FastifyReply): Promise<AuthedUser | null> {
  const user = await parseAuth(req);
  if (!user) {
    reply.code(401).send({ error: '未授权或登录已过期', code: 'unauthorized' });
    return null;
  }
  req.user = user;
  return user;
}
