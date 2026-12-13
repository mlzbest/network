import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import bcrypt from 'bcryptjs';

const scryptAsync = promisify(scrypt);

/**
 * 口令存储格式：
 *   - 现行：scrypt$<saltHex>$<hashHex>（注册 / 改密 / 找回重置写入）
 *   - 迁移兼容：GoTrue（Supabase Auth）的 bcrypt 哈希，形如
 *     $2a$10$<22 位盐><31 位摘要>（共 60 字符）。数据迁移时从源库
 *     auth.users.encrypted_password 原样写入 profiles.password_hash，
 *     登录校验通过后透明升级为 scrypt 并写回（见 router.ts 的
 *     upgradePasswordHashIfNeeded），升级后不再走 bcrypt 路径。
 *
 * bcrypt 校验用 bcryptjs（纯 JS，无 native 依赖，可进 Workers bundle；
 * 源码约 41KB，gzip 后约 12KB 量级）。CPU：cost=10 本地实测约 125ms
 * 纯 CPU —— Workers Free 的单请求 CPU 预算远小于此，迁移后每个老账号
 * 首次登录可能撞 CPU 上限被截断，这是已知风险（见
 * docs/cloudflare-migration.md「bcrypt 兼容与 CPU」）：升级成功后即
 * 回到原生 scrypt 路径；若首次登录被截断，重试或走找回密码重置
 * （重置直接写 scrypt，不经 bcrypt）。
 */

/** 存储格式：scrypt$<saltHex>$<hashHex> */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = (await scryptAsync(password, salt, 64)) as Buffer;
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/**
 * GoTrue bcrypt 哈希的严格形状：$2a$ / $2b$ / $2y$ + 两位 cost + 53 位
 * bcrypt base64（22 位盐 + 31 位摘要），总长 60。
 * cost 上限 16：GoTrue 默认 10；异常高 cost 只可能是脏数据/投毒，
 * 直接判格式异常，避免一次登录烧掉数秒 CPU（DoS 面）。
 */
const BCRYPT_RE = /^\$2[aby]\$(0[4-9]|1[0-6])\$[./A-Za-z0-9]{53}$/;

export function isBcryptHash(stored: string | null | undefined): boolean {
  return typeof stored === 'string' && BCRYPT_RE.test(stored);
}

export function isScryptHash(stored: string | null | undefined): boolean {
  if (!stored) return false;
  const [scheme, saltHex, hashHex] = stored.split('$');
  return (
    scheme === 'scrypt' &&
    /^[0-9a-fA-F]+$/.test(saltHex ?? '') &&
    /^[0-9a-fA-F]+$/.test(hashHex ?? '') &&
    (saltHex?.length ?? 0) % 2 === 0 &&
    (hashHex?.length ?? 0) % 2 === 0
  );
}

async function verifyScrypt(password: string, stored: string): Promise<boolean> {
  const [, saltHex, hashHex] = stored.split('$');
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  // 现行格式固定 64 字节摘要；长度不符视为格式异常（防截断哈希被当有效校验）
  if (salt.length === 0 || expected.length !== 64) return false;
  const actual = (await scryptAsync(password, salt, 64)) as Buffer;
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export interface PasswordVerifyResult {
  ok: boolean;
  /** 校验通过且存储的是旧 bcrypt 哈希时为 true，调用方应升级写回 scrypt */
  needsUpgrade: boolean;
}

/**
 * 统一口令校验：scrypt 现行格式与 GoTrue bcrypt 迁移格式都认；
 * 格式异常 / 未知 scheme 一律返回 ok=false（不抛错、不泄露差异），
 * 登录层据此统一回 401，防账号枚举。
 */
export async function verifyPasswordDetailed(
  password: string,
  stored: string | null | undefined,
): Promise<PasswordVerifyResult> {
  if (!stored) return { ok: false, needsUpgrade: false };
  if (isBcryptHash(stored)) {
    try {
      // bcryptjs 的 compare 内部做常量时间比较；$2y$ 与 $2a$/$2b$ 同算法。
      const ok = await bcrypt.compare(password, stored);
      return { ok, needsUpgrade: ok };
    } catch {
      return { ok: false, needsUpgrade: false };
    }
  }
  if (isScryptHash(stored)) {
    try {
      return { ok: await verifyScrypt(password, stored), needsUpgrade: false };
    } catch {
      return { ok: false, needsUpgrade: false };
    }
  }
  return { ok: false, needsUpgrade: false };
}

export async function verifyPassword(
  password: string,
  stored: string | null | undefined,
): Promise<boolean> {
  return (await verifyPasswordDetailed(password, stored)).ok;
}
