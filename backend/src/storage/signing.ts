import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { env } from '../env.js';

/**
 * 媒体短时签名 URL（selfhost 路径）。
 *
 * 背景：/api/storage/public/* 此前完全公开，拿到 URL 的任何人可永久读取
 * 聊天图片/语音/文件。签名模式下，已登录用户凭 bucket+path 向
 * POST /api/storage/sign 换取短时（默认 10 分钟）签名 URL，公开读端点
 * 校验 HMAC 签名与过期时间；签名绑定 bucket+path+exp，篡改任一即失效。
 *
 * 强制程度由 env MEDIA_SIGNING_MODE 控制：
 *  - compat（默认）：无签名仍可读（只记日志），保证现网旧客户端/历史
 *    media_url 不被打死；但带了签名就必须验过，伪造/过期签名一律拒绝。
 *  - enforce：已知桶无签名直接 403。前端头像/缩略图/聊天媒体均已接
 *    签名（src/lib/signed-media.ts），开启前确认前端构建已开
 *    VITE_MEDIA_SIGNED_URLS=1 并已发布到用户，再切 enforce。
 *
 * 密钥：由现有 JWT_SECRET 派生（sha256 域分离），不新增必填 env；
 * 轮换 JWT_SECRET 会同时使存量签名失效（TTL 本就短，可接受）。
 */

export type MediaSigningMode = 'compat' | 'enforce';

export function mediaSigningMode(): MediaSigningMode {
  return env.MEDIA_SIGNING_MODE === 'enforce' ? 'enforce' : 'compat';
}

export function signedUrlTtlSeconds(): number {
  const ttl = env.MEDIA_SIGNED_URL_TTL_SECONDS;
  return Number.isFinite(ttl) && ttl >= 60 && ttl <= 3600 ? Math.floor(ttl) : 600;
}

/** 允许签名的已知桶（env 可覆盖，逗号分隔）。未知桶拒绝签名，
 *  enforce 模式下也只对已知桶强制，避免误伤其它用途的公开文件。 */
export function knownMediaBuckets(): Set<string> {
  const raw = (env.MEDIA_SIGNED_BUCKETS || 'chat-media').trim();
  return new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
}

export function isKnownMediaBucket(bucket: string): boolean {
  return knownMediaBuckets().has(bucket);
}

function signingKey(): Buffer {
  return createHash('sha256').update(`media-signing:v1:${env.JWT_SECRET}`).digest();
}

function signature(bucket: string, path: string, exp: number): string {
  return createHmac('sha256', signingKey())
    .update(`v1\n${bucket}\n${path}\n${exp}`)
    .digest('base64url');
}

export interface SignedMedia {
  bucket: string;
  path: string;
  exp: number;
  sig: string;
}

/** 为 bucket+path 签发 exp/sig（调用方负责路径规范化与桶白名单校验）。 */
export function signMedia(bucket: string, path: string, nowSec = Math.floor(Date.now() / 1000)): SignedMedia {
  const exp = nowSec + signedUrlTtlSeconds();
  return { bucket, path, exp, sig: signature(bucket, path, exp) };
}

export type VerifyResult = 'ok' | 'expired' | 'invalid';

/** 校验签名：exp 必须是整数秒、未过期，sig 必须与 bucket+path+exp 绑定一致。 */
export function verifyMediaSignature(
  bucket: string,
  path: string,
  expRaw: unknown,
  sigRaw: unknown,
  nowSec = Math.floor(Date.now() / 1000),
): VerifyResult {
  const exp = typeof expRaw === 'string' ? Number(expRaw) : NaN;
  const sig = typeof sigRaw === 'string' ? sigRaw : '';
  if (!Number.isInteger(exp) || exp <= 0 || !sig || sig.length > 128) return 'invalid';
  const expected = signature(bucket, path, exp);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return 'invalid';
  if (exp <= nowSec) return 'expired';
  return 'ok';
}
