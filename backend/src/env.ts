import { z } from 'zod';

// .env 文件的加载由各 Node 入口（launch.ts / db/init.ts / 脚本）负责，
// 这样 Workers bundle 不会把 dotenv 及其 fs 依赖一起打进去。

/** 空串与未设置同等对待，避免 compose 传 `""` 时 zod 校验失败。 */
const textWithDefault = (def: string) =>
  z.preprocess((v) => (v === '' || v == null ? def : v), z.string());

const positiveInt = (def: number) =>
  z.preprocess(
    (v) => (v === '' || v == null ? def : v),
    z.coerce.number().int().positive(),
  );

const schema = z
  .object({
    DATABASE_URL: z.string().optional(),
    JWT_SECRET: z.string().min(16, 'JWT_SECRET 至少 16 位'),
    JWT_EXPIRES_IN: z.string().default('30d'),
    PORT: z.coerce.number().default(4000),
    // 仅当 backend 位于可信反代（仓库 Caddyfile，XFF 由 Caddy 覆写为 remote_host）
    // 之后才设 true，此时 req.ip 取 X-Forwarded-For 首段做限流键。
    // 直连公网时必须保持 false，否则客户端可伪造 XFF 绕过限流。
    TRUST_PROXY: z.preprocess(
      (v) => v === true || v === 'true' || v === '1',
      z.boolean(),
    ),
    CORS_ORIGINS: z.string().default('*'),
    STORAGE_DRIVER: z.enum(['local', 'r2']).default('local'),
    STORAGE_LOCAL_DIR: z.string().default('uploads'),
    // Cloudflare R2（STORAGE_DRIVER=r2 时必填前四项）
    R2_ACCOUNT_ID: z.string().optional(),
    R2_BUCKET: z.string().optional(),
    R2_ACCESS_KEY_ID: z.string().optional(),
    R2_SECRET_ACCESS_KEY: z.string().optional(),
    // 公开域：绑定自定义域后可直出永久 URL；留空则走后端代理读取
    R2_PUBLIC_URL: z.string().optional(),
    // 覆盖默认 endpoint（本地 S3 mock / 其它 S3 兼容服务）
    R2_ENDPOINT: z.string().optional(),
    R2_REGION: textWithDefault('auto'),
    R2_TIMEOUT_MS: positiveInt(15_000),
    // 对外可访问的基址（如 https://api.example.com）。用于把上传后的相对路径
    // 拼成绝对 URL——小程序无法加载相对路径的图片。未配置时返回相对路径。
    PUBLIC_BASE_URL: z.string().optional(),
    // 媒体签名 URL：compat（默认，无签名仍可读）| enforce（已知桶无签名 403）。
    // 密钥由 JWT_SECRET 派生，不新增必填项。开启 enforce 前见 storage/signing.ts 头注释。
    MEDIA_SIGNING_MODE: z.preprocess(
      (v) => (v === '' || v == null ? 'compat' : v),
      z.enum(['compat', 'enforce']),
    ),
    MEDIA_SIGNED_URL_TTL_SECONDS: positiveInt(600),
    // 允许签名/强制签名的桶，逗号分隔
    MEDIA_SIGNED_BUCKETS: textWithDefault('chat-media'),
    // 可选：Meoo Cloud 老库连接串，仅用于 pg_dump 同步提示（不进运行时逻辑）
    MEOO_DATABASE_URL: z.string().optional(),
    // 找回密码发信通道。Workers Free 无 TCP socket，SMTP 不可用，必须走 HTTP 邮件 API。
    // auto：Resend key → 自定义 HTTP endpoint → SMTP；http：强制自定义端点；smtp：强制 SMTP。
    MAIL_DRIVER: z.preprocess(
      (v) => (v === '' || v == null ? 'auto' : v),
      z.enum(['auto', 'http', 'smtp']),
    ),
    // Resend（https://resend.com）：只需 API key，纯 fetch 即可。
    RESEND_API_KEY: z.string().optional(),
    // 可覆盖默认 https://api.resend.com/emails，便于走代理或本地 mock。
    RESEND_API_URL: z.string().optional(),
    // 通用 HTTP 邮件网关：POST JSON { from, to, subject, text, html, code, ttl_minutes }
    RECOVERY_MAIL_API_URL: z.string().optional(),
    RECOVERY_MAIL_API_KEY: z.string().optional(),
    RECOVERY_MAIL_TIMEOUT_MS: positiveInt(15_000),
    RECOVERY_MAIL_FROM: z.string().optional(),
    // 外部 SMTP（465 隐式 TLS / 其它端口 STARTTLS），仅 Node / VPS 可用。
    RECOVERY_SMTP_HOST: z.string().optional(),
    RECOVERY_SMTP_PORT: z.coerce.number().optional(),
    RECOVERY_SMTP_USER: z.string().optional(),
    RECOVERY_SMTP_PASS: z.string().optional(),
    // 微信小程序登录（jscode2session 所需，可选）
    WX_APP_ID: z.string().optional(),
    WX_APP_SECRET: z.string().optional(),
    // ── 外部能力（原承载层/Edge 函数迁入 backend，全部可选、缺配时对应端点
    //    如实返回未配置，不影响其余功能）──
    // 语音转文字：百度短语音识别优先（AK+SK 成对），否则 OpenAI 兼容
    // /audio/transcriptions（ASR_BASE_URL 须命中 edge/asr.ts 的 https 白名单）。
    BAIDU_API_KEY: z.string().optional(),
    BAIDU_SECRET_KEY: z.string().optional(),
    ASR_BASE_URL: z.string().optional(),
    ASR_API_KEY: z.string().optional(),
    ASR_MODEL: z.string().optional(),
    // 逆地理编码：高德 Web 服务 Key（不配 → 501，前端降级显示坐标）
    AMAP_WEB_KEY: z.string().optional(),
    // 网络诊断 multiprobe 的 17CE 增强源 token（可选，Globalping 主源免 key）
    PROBE_17CE_TOKEN: z.string().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.STORAGE_DRIVER !== 'r2') return;
    const required = [
      'R2_ACCOUNT_ID',
      'R2_BUCKET',
      'R2_ACCESS_KEY_ID',
      'R2_SECRET_ACCESS_KEY',
    ] as const;
    for (const name of required) {
      if (!val[name]?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [name],
          message: `STORAGE_DRIVER=r2 时 ${name} 必填`,
        });
      }
    }
    if (val.R2_PUBLIC_URL && !/^https?:\/\//i.test(val.R2_PUBLIC_URL)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['R2_PUBLIC_URL'],
        message: 'R2_PUBLIC_URL 必须是完整 http(s) URL',
      });
    }
    if (val.R2_ENDPOINT && !/^https?:\/\//i.test(val.R2_ENDPOINT)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['R2_ENDPOINT'],
        message: 'R2_ENDPOINT 必须是完整 http(s) URL',
      });
    }
    for (const [name, value] of [
      ['RESEND_API_URL', val.RESEND_API_URL],
      ['RECOVERY_MAIL_API_URL', val.RECOVERY_MAIL_API_URL],
    ] as const) {
      if (value && !/^https?:\/\//i.test(value)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [name],
          message: `${name} 必须是完整 http(s) URL`,
        });
      }
    }
  });

// Cloudflare Workers 没有 Node 进程环境：Worker 入口在动态 import 后端之前，
// 把 bindings 注入 globalThis.__DETECT_ENV__，这里合并后统一校验。
// Node 路径没有该注入，行为与改造前完全一致。
const injected = (globalThis as Record<string, unknown>).__DETECT_ENV__ as
  | Record<string, string | undefined>
  | undefined;
const source = injected ? { ...process.env, ...injected } : process.env;

const parsed = schema.safeParse(source);
if (!parsed.success) {
  console.error('[env] 环境变量校验失败：', parsed.error.flatten().fieldErrors);
  throw new Error('env validation failed');
}

// 数据库通道二选一：Workers 注入 D1 绑定（__DETECT_D1__），或提供 DATABASE_URL
// （Node / VPS / PGlite 本地路径）。两者皆无则无法建库连接。
const hasD1 = Boolean((globalThis as Record<string, unknown>).__DETECT_D1__);
if (!hasD1 && !String(parsed.data.DATABASE_URL || '').trim()) {
  console.error('[env] 缺少数据库连接：Workers 路径需注入 D1 绑定，'
    + 'Node 路径需设置 DATABASE_URL');
  throw new Error('env validation failed: no database channel');
}

export const env = parsed.data;

export const corsOrigins = env.CORS_ORIGINS.split(',').map((s) => s.trim());
