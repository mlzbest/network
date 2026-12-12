import { createHash } from 'node:crypto';
import { env } from '../env.js';

/**
 * 找回验证码哈希（v2）：以服务端密钥为 pepper 做带盐哈希，存 `v2:<hex>`。
 * 6 位数字码空间仅 10^6，无盐 sha256 一旦哈希泄露可秒级离线还原；
 * pepper 取 JWT_SECRET（部署必填、仅服务端持有），无需新增环境变量。
 * 校验时兼容旧版无盐哈希（过渡期存量验证码，TTL 仅 10 分钟）。
 * 注意：轮换 JWT_SECRET 会使未过期的验证码失效，用户重新获取即可。
 * （自 edge/routes.ts 抽出为纯模块，供单元测试直接覆盖 pepper 兼容路径。）
 */
function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

export function recoveryCodeHash(code: string): string {
  return `v2:${sha256Hex(`recovery:v2:${env.JWT_SECRET}:${code}`)}`;
}

export function recoveryCodeMatches(stored: string, code: string): boolean {
  const want = stored.startsWith('v2:') ? recoveryCodeHash(code) : sha256Hex(code);
  return stored.toLowerCase() === want.toLowerCase();
}
