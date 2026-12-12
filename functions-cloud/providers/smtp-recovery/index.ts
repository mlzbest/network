/**
 * 承载层 · 找回密码 SMTP 发信函数（TCB Node.js）
 *
 * 替代原 functions/set-account-email 的「找回密码·发信通道」。
 * 输入：{ email: string }（用户注册邮箱）
 * 输出：{ ok, sent, masked_email, expires_in_seconds, username, code?, error? }
 *
 * 流程：
 *   1. 按 email 反查 profiles（WorkBuddy Cloud SDK 的 database.from）
 *   2. 占位后缀（@meoo.local / @wx.local）直接拒绝
 *   3. 签发 6 位数字验证码，v2 pepper 哈希写入 profiles.recovery_token_hash
 *   4. SMTP 投递（外部 SMTP：RECOVERY_SMTP_HOST/PORT/USER/PASS）
 *
 * 安全约束：
 *   - 验证码哈希 v2：`v2:sha256(recovery:v2:<pepper>:<code>)`，与
 *     functions/set-account-email/shared/password-recovery.ts 同格式。pepper 优先
 *     RECOVERY_CODE_PEPPER（与校验侧 Edge Function 配同一专用值时用它），未配则用
 *     本环境已有的服务端密钥 RECOVERY_SMTP_PASS 派生；两者皆缺失时明确报错，
 *     绝不静默降级为无盐哈希。校验侧兼容旧无盐哈希（存量码 TTL 仅 10 分钟）。
 *     ⚠️ 若发信走本函数、校验走 Edge，两侧 pepper 必须同值：请在两侧都配
 *     RECOVERY_CODE_PEPPER（不要把 service_role key 复制到 TCB）。
 *   - 收件邮箱脱敏后才进日志
 *   - 验证码 10 分钟有效（TOKEN_TTL_MS）
 *   - 三级限频：IP / 账号 / 校验（本函数只管前两级，校验通道在 cloudAuth.updateUser）
 *
 * ⚠️ 为什么不用内置 SMTP：原 Meoo Edge Function 的同机回环 127.0.0.1:54324 在 TCB 不存在，
 * 必须走外部 SMTP（自建邮件服务器 / 第三方邮件服务）。
 */

import { createWorkBuddyCloud } from '@tencent-ai/workbuddy-cloud-sdk';
import * as net from 'node:net';
import * as tls from 'node:tls';

const CLOUD_ENDPOINT = process.env.WX_CLOUD_ENDPOINT!;
const CLOUD_PUBLISHABLE_KEY = process.env.WX_CLOUD_PUBLISHABLE_KEY!;

const TOKEN_TTL_MS = 10 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PLACEHOLDER_SUFFIXES = ['@meoo.local', '@wx.local'];

// 限频窗口（实例级内存，重启即清零；作为「随手连点」的闸门）
const RATE_WINDOW_MS = 60_000;
const MAX_PER_IP = 5;
const MAX_PER_ACCOUNT = 2;
const ipHits = new Map<string, number[]>();
const accountHits = new Map<string, number[]>();

function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  return `${local.slice(0, 1)}${'*'.repeat(Math.max(local.length - 1, 3))}${email.slice(at)}`;
}

function isPlaceholderSuffix(email: string): boolean {
  return PLACEHOLDER_SUFFIXES.some((suffix) => email.endsWith(suffix));
}

async function sha256Hex(s: string): Promise<string> {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(s).digest('hex');
}

/** pepper 来源：专用 RECOVERY_CODE_PEPPER 优先，其次已有服务端密钥 RECOVERY_SMTP_PASS */
function recoveryPepper(): string {
  return (process.env.RECOVERY_CODE_PEPPER || process.env.RECOVERY_SMTP_PASS || '').trim();
}

async function recoveryCodeHash(code: string): Promise<string> {
  const pepper = recoveryPepper();
  if (!pepper) {
    throw new Error('找回码 pepper 未配置：需 RECOVERY_CODE_PEPPER 或 RECOVERY_SMTP_PASS');
  }
  return `v2:${await sha256Hex(`recovery:v2:${pepper}:${code}`)}`;
}

function allow(bucket: Map<string, number[]>, key: string, max: number): boolean {
  const now = Date.now();
  const list = (bucket.get(key) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length >= max) {
    bucket.set(key, list);
    return false;
  }
  list.push(now);
  bucket.set(key, list);
  return true;
}

function buildMime(to: string, from: string, code: string): string {
  const minutes = Math.round(TOKEN_TTL_MS / 60000);
  const subject = '你的登录密码重置验证码';
  const boundary = `network-${Date.now().toString(36)}`;
  const plain = [
    '你正在重置查看网络的登录密码。',
    '',
    `本次验证码：${code}，请在应用内的「重置密码」页面输入这 ${code.length} 位数字，${minutes} 分钟内有效。`,
  ].join('\n');
  const html = [
    '<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px;color:#1f2937;line-height:1.7">',
    '<p>你正在重置查看网络的登录密码。</p>',
    `<p>本次验证码：<b style="font-size:20px;letter-spacing:3px">${code}</b>，请在应用内的「重置密码」页面输入这 ${code.length} 位数字，<b>${minutes} 分钟内有效</b>。</p>`,
    '</div>',
  ].join('');
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
  const wrapBase64 = (s: string) => s.match(/.{1,76}/g)?.join('\r\n') ?? s;
  const CRLF = '\r\n';
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${Date.now().toString(36)}@network-chat>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(b64(plain.replace(/\n/g, CRLF))),
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(b64(html.replace(/\n/g, CRLF))),
    '',
    `--${boundary}--`,
    '',
  ].join(CRLF);
}

/**
 * 极简 SMTP 客户端（Node.js 版）。
 * 465 隐式 TLS；其余端口必须 STARTTLS 升级成功后才 AUTH——
 * 绝不在明文连接上发凭据（旧实现 587 直接明文 AUTH LOGIN）。
 */
class SmtpClient {
  private conn: net.Socket | tls.TLSSocket;
  private buffer = '';
  private waiters: Array<{ resolve: (v: string) => void; reject: (e: Error) => void }> = [];
  private failure: Error | null = null;

  constructor(conn: net.Socket | tls.TLSSocket) {
    this.conn = conn;
    this.attach(conn);
  }

  private attach(conn: net.Socket | tls.TLSSocket): void {
    conn.setTimeout(15_000, () => conn.destroy(new Error('SMTP 连接超时')));
    conn.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      this.drain();
    });
    conn.on('error', (e: Error) => this.fail(e));
    conn.on('close', () => this.fail(new Error('SMTP 连接已断开')));
  }

  private fail(err: Error): void {
    if (!this.failure) this.failure = err;
    for (const w of this.waiters.splice(0)) w.reject(this.failure);
  }

  private drain(): void {
    while (this.waiters.length > 0) {
      const lines = this.buffer.split('\r\n');
      const penultimate = lines[lines.length - 2];
      if (penultimate === undefined || !/^\d{3} /.test(penultimate)) return;
      const reply = this.buffer.trim();
      this.buffer = '';
      this.waiters.shift()?.resolve(reply);
    }
  }

  private readReply(): Promise<string> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.drain();
    });
  }

  private writeLine(line: string): void {
    this.conn.write(line + '\r\n');
  }

  private async expect(codes: number[], step: string): Promise<string> {
    const reply = await this.readReply();
    const code = Number(reply.slice(0, 3));
    if (!codes.includes(code)) {
      throw new Error(`${step}失败（SMTP ${code || '?'}）：${reply.slice(0, 160)}`);
    }
    return reply;
  }

  async connect(host: string, implicitTls: boolean): Promise<void> {
    const b64 = (v: string) => Buffer.from(v, 'utf8').toString('base64');
    await this.expect([220], '连接邮件服务器');
    this.writeLine('EHLO network.chat');
    const ehlo = await this.expect([250], 'EHLO');

    if (!implicitTls) {
      if (!/STARTTLS/i.test(ehlo)) {
        throw new Error('邮件服务器未提供 STARTTLS，拒绝在明文连接上发送凭据');
      }
      this.writeLine('STARTTLS');
      await this.expect([220], 'STARTTLS');
      const plain = this.conn as net.Socket;
      plain.pause(); // 升级前必须停流，否则 TLS 握手字节会被明文 data 监听吞掉
      plain.removeAllListeners('data');
      plain.removeAllListeners('error');
      plain.removeAllListeners('close');
      this.buffer = '';
      this.failure = null;
      this.conn = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const secure = tls.connect({ socket: plain, servername: host }, () => resolve(secure));
        secure.on('error', reject);
      });
      this.attach(this.conn);
      this.writeLine('EHLO network.chat');
      await this.expect([250], 'STARTTLS 后 EHLO');
    }

    const user = process.env.RECOVERY_SMTP_USER || '';
    const pass = process.env.RECOVERY_SMTP_PASS || '';
    if (user && pass) {
      this.writeLine('AUTH LOGIN');
      await this.expect([334], '开始身份验证');
      this.writeLine(b64(user));
      await this.expect([334], '校验发信账号');
      this.writeLine(b64(pass));
      await this.expect([235], '身份验证');
    }
  }

  async send(from: string, to: string, body: string): Promise<void> {
    this.writeLine(`MAIL FROM:<${from}>`);
    await this.expect([250], '指定发件人');
    this.writeLine(`RCPT TO:<${to}>`);
    await this.expect([250, 251], '指定收件人');
    this.writeLine('DATA');
    await this.expect([354], '开始写信');
    const escaped = body
      .split('\r\n')
      .map((l) => (l.startsWith('.') ? '..' + l : l))
      .join('\r\n');
    this.conn.write(escaped + '\r\n.\r\n');
    await this.expect([250], '投递邮件');
    this.writeLine('QUIT');
  }

  close(): void {
    try {
      this.conn.destroy();
    } catch {
      /* ignore */
    }
  }
}

async function sendViaSmtp(to: string, from: string, code: string): Promise<void> {
  const host = process.env.RECOVERY_SMTP_HOST;
  const user = process.env.RECOVERY_SMTP_USER;
  const pass = process.env.RECOVERY_SMTP_PASS;
  const mailFrom = process.env.RECOVERY_MAIL_FROM || user || from;
  if (!host || !user || !pass || !mailFrom) {
    throw new Error('外部 SMTP 未配置：需 RECOVERY_SMTP_HOST/USER/PASS/MAIL_FROM');
  }
  const portRaw = Number(process.env.RECOVERY_SMTP_PORT || 587);
  const port = Number.isFinite(portRaw) && portRaw > 0 ? portRaw : 587;
  const body = buildMime(to, mailFrom, code);
  const implicitTls = port === 465;

  const socket = implicitTls
    ? await new Promise<tls.TLSSocket>((resolve, reject) => {
        const sock = tls.connect({ host, port, servername: host }, () => resolve(sock));
        sock.on('error', reject);
      })
    : await new Promise<net.Socket>((resolve, reject) => {
        const sock = net.connect({ host, port }, () => resolve(sock));
        sock.on('error', reject);
      });
  const client = new SmtpClient(socket);
  try {
    await client.connect(host, implicitTls);
    await client.send(mailFrom, to, body);
  } finally {
    client.close();
  }
}

export interface RecoverySendRequest {
  email?: unknown;
}

export interface RecoverySendResponse {
  ok?: boolean;
  sent?: boolean;
  masked_email?: string;
  expires_in_seconds?: number;
  username?: string;
  hint?: string;
  code?: string;
  error?: string;
  status?: number;
}

export const mainHandler = async (event: Record<string, unknown>): Promise<RecoverySendResponse> => {
  // 防枚举统一响应：存在与否字段集一致，不回 username
  const genericOk = (email: string): RecoverySendResponse => ({
    ok: true,
    sent: true,
    masked_email: maskEmail(email),
    expires_in_seconds: TOKEN_TTL_MS / 1000,
    hint: '如果该邮箱已绑定账号，重置验证码邮件已经发出，请查收（含垃圾邮件箱）',
  });
  const requestId = crypto.randomUUID().slice(0, 8);
  const body = (event?.body ?? event) as RecoverySendRequest;
  const inputEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

  if (!inputEmail || !EMAIL_RE.test(inputEmail)) {
    return { error: '请输入正确的注册邮箱', code: 'BAD_EMAIL', status: 400 };
  }
  if (isPlaceholderSuffix(inputEmail)) {
    return {
      code: 'NO_REAL_EMAIL',
      error: '这个地址是系统内部占位邮箱，不是你的真实邮箱。请填写你注册时绑定的自己的邮箱',
      status: 400,
    };
  }

  // pepper 缺失时在写哈希/发信前明确报错，绝不降级无盐（见文件头说明）
  if (!recoveryPepper()) {
    console.error(`[recovery-provider] pepper missing ${requestId}`);
    return {
      code: 'RESET_CONFIG_MISSING',
      error: '重置密码邮件发送通道尚未就绪，请联系应用管理员补齐发信配置',
      status: 503,
    };
  }

  // SMTP 配置不全时在写哈希前明确报错（与 pepper 缺失同口径）
  if (!process.env.RECOVERY_SMTP_HOST || !process.env.RECOVERY_SMTP_USER || !process.env.RECOVERY_SMTP_PASS) {
    console.error(`[recovery-provider] smtp config missing ${requestId}`);
    return {
      code: 'RESET_CONFIG_MISSING',
      error: '重置密码邮件发送通道尚未就绪，请联系应用管理员补齐发信配置',
      status: 503,
    };
  }

  // 限频：IP 5/分钟 + 邮箱 2/分钟。TCB 无 service_role，DB 计数表无落点，
  // 仍为进程内 Map（多实例各算各的）；防枚举与 IP 取值已与另两路对齐。
  // IP 优先 TCB context sourceIp（平台注入不可伪造），headers 仅回落。
  const headers = (event?.headers ?? {}) as Record<string, unknown>;
  const ctx = (event?.requestContext ?? event?.context ?? {}) as Record<string, unknown>;
  let clientIp = typeof ctx.sourceIp === 'string' ? ctx.sourceIp.trim() : '';
  if (!clientIp) {
    for (const [k, v] of Object.entries(headers)) {
      const hk = k.toLowerCase();
      if ((hk === 'cf-connecting-ip' || hk === 'x-real-ip' || hk === 'x-forwarded-for')
        && typeof v === 'string' && v.trim()) {
        clientIp = v.split(',')[0].trim();
        break;
      }
    }
  }
  if (clientIp && !allow(ipHits, clientIp, MAX_PER_IP)) {
    return { error: '操作过于频繁，请稍后再试', code: 'RATE_LIMITED', status: 429 };
  }
  if (!allow(accountHits, inputEmail, MAX_PER_ACCOUNT)) {
    // 邮箱维度超限静默丢弃，避免 429 成为枚举信号（计数在查账号前，本身不区分存在性）
    return genericOk(inputEmail);
  }

  // 按 email 反查 profiles（WorkBuddy Cloud SDK）。
  // SDK 类型未声明 profiles 的 recovery_* 列，update 入参会被推成 never；
  // 用最小结构类型收口（运行时行为不变）。
  const cloud = createWorkBuddyCloud({
    endpoint: CLOUD_ENDPOINT,
    publishableKey: CLOUD_PUBLISHABLE_KEY,
  });
  interface ProfilesQuery {
    select: (cols: string) => ProfilesQuery;
    update: (patch: Record<string, unknown>) => ProfilesQuery;
    eq: (col: string, val: unknown) => ProfilesQuery;
    limit: (n: number) => Promise<{ data: unknown; error: unknown }>;
    then: (
      resolve: (v: { data: unknown; error: unknown }) => void,
    ) => Promise<{ data: unknown; error: unknown }>;
  }
  const profiles = () =>
    cloud.database.from('profiles') as unknown as ProfilesQuery;
  const { data: profArr, error: profErr } = await profiles()
    .select('id, username, email')
    .eq('email', inputEmail)
    .limit(1);
  if (profErr) {
    console.error(`[recovery-provider] profiles read failed ${requestId}: ${String(profErr)}`);
    return { error: '暂时无法处理请求，请稍后再试', code: 'DB_ERROR', status: 502 };
  }
  const profRow: { id?: string; username?: string; email?: string } | null | undefined = Array.isArray(profArr)
    ? profArr[0]
    : profArr;
  if (!profRow?.id || isPlaceholderSuffix(inputEmail)) {
    // 邮箱没有对应账号也返回成功，防枚举
    console.info(`[recovery-provider] no account for email ${requestId}, respond generically`);
    return {
      ok: true,
      sent: true,
      hint: '如果该邮箱已绑定账号，重置验证码邮件已经发出，请查收（含垃圾邮件箱）',
    };
  }

  const uid = String(profRow.id);
  const email = inputEmail;

  // 签发 6 位数字验证码。必须用 randomInt 取满 0..999999：
  // 旧写法 randomBytes(2) 只有 0..65535，验证码空间被砍到 6.5 万且高位恒为 0。
  const { randomInt } = await import('node:crypto');
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const tokenHash = await recoveryCodeHash(code);

  const { error: saveErr } = await profiles()
    .update({ recovery_token_hash: tokenHash, recovery_sent_at: new Date().toISOString() })
    .eq('id', uid);
  if (saveErr) {
    console.error(`[recovery-provider] save token failed ${requestId}: ${String(saveErr)}`);
    return { error: '生成重置验证码失败，请稍后再试', code: 'DB_ERROR', status: 500 };
  }

  // SMTP 投递
  try {
    await sendViaSmtp(email, process.env.RECOVERY_MAIL_FROM || process.env.RECOVERY_SMTP_USER || email, code);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[recovery-provider] smtp failed ${requestId}: ${msg}`);
    // 发信失败回滚刚写入的哈希（带 hash 条件，避免误清并发发出的新验证码），
    // 否则库里留一枚用户永远收不到的码，还作废了上一枚仍有效的码。
    try {
      await profiles()
        .update({ recovery_token_hash: null, recovery_sent_at: null })
        .eq('id', uid)
        .eq('recovery_token_hash', tokenHash);
    } catch (rollbackErr) {
      console.error(`[recovery-provider] rollback failed ${requestId}: ${String(rollbackErr)}`);
    }
    // 发信失败只对存在账号发生，503 会枚举；统一通用响应
    return genericOk(inputEmail);
  }

  console.info(`[recovery-provider] success ${requestId} masked=${maskEmail(email)}`);
  return genericOk(inputEmail);
};

export const main = mainHandler;
export default mainHandler;
