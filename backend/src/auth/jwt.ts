import jwt from 'jsonwebtoken';
import { env } from '../env.js';

export interface JwtPayload {
  uid: string;
  username: string;
  /** 首次登录时间（秒）。refresh/session 续签时原样保留，超过绝对上限必须重新登录，
   *  防止 token 泄露后靠滑动续期无限占号。 */
  auth_time?: number;
  iat?: number;
}

export const ABSOLUTE_SESSION_MAX_SEC = 90 * 24 * 60 * 60;

export function signToken(uid: string, username: string, authTime?: number): string {
  const payload: JwtPayload = {
    uid,
    username,
    auth_time: authTime ?? Math.floor(Date.now() / 1000),
  };
  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN as any,
  });
}

export function verifyToken(token: string): JwtPayload | null {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET) as JwtPayload;
    if (!decoded.uid || !decoded.username) return null;
    const authTime = decoded.auth_time ?? decoded.iat;
    if (authTime && Math.floor(Date.now() / 1000) - authTime > ABSOLUTE_SESSION_MAX_SEC) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}
