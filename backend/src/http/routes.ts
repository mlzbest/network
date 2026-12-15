import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../auth/guard.js';
import { env } from '../env.js';
import { query } from '../db/pool.js';
import { uploadObject, readObjectRange, removeObject, publicUrl, proxyPublicUrl } from '../storage/index.js';
import { parseRangeHeader } from '../storage/range.js';
import {
  isKnownMediaBucket,
  mediaSigningMode,
  signMedia,
  signedUrlTtlSeconds,
  verifyMediaSignature,
} from '../storage/signing.js';

/**
 * 核心路由（健康探活 + 对象存储）。
 *
 * 单独抽出来是为了让 Node 入口（Fastify）和 Cloudflare Workers 入口
 * （轻量路由层）注册完全相同的 handler，避免两套实现漂移。
 *
 * 存储安全模型：
 * - 上传一律落到 `<uid>/<客户端路径>` 前缀下，客户端无法覆盖他人文件；
 *   响应里的 path/publicUrl 是带前缀的真实路径，前端须以它为准拼 URL。
 * - 删除只允许删自己 uid 前缀下的路径（历史扁平路径无法经 API 删除，
 *   需管理员在存储侧清理；前端当前并无删除调用）。
 * - Content-Type 由服务端按扩展名白名单决定，不信任客户端传入值；
 *   html/svg/js 等可执行类型不予放行，杜绝同域存储型 XSS。
 * - 公开读带 nosniff + CSP sandbox，类型只出白名单。签名 URL 已落地：
 *   已登录用户经 POST /api/storage/sign 批量换短时签名地址；公开读校验
 *   签名+过期。MEDIA_SIGNING_MODE=compat（默认）无签名仍可读只记日志，
 *   =enforce 时已知桶无签名 403（开启前置见 storage/signing.ts）。
 */

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 与 Fastify bodyLimit 12MiB（含 base64 膨胀）匹配

const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', heic: 'image/heic', heif: 'image/heif',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', aac: 'audio/aac', ogg: 'audio/ogg',
  pdf: 'application/pdf', txt: 'text/plain',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
};

/** 规范化客户端路径：拒绝穿越/绝对路径/反斜杠/空段，返回 null 表示非法。 */
function normalizeClientPath(raw: string): string | null {
  const p = String(raw ?? '').trim().replace(/^\/+/, '');
  if (!p || p.length > 512) return null;
  if (p.includes('\\') || p.includes('\0')) return null;
  const segs = p.split('/');
  if (segs.some((seg) => seg === '' || seg === '.' || seg === '..')) return null;
  return segs.join('/');
}

function isValidBucket(bucket: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(bucket);
}

function extOf(path: string): string {
  return path.split('.').pop()?.toLowerCase() || '';
}

export async function registerCoreRoutes(app: FastifyInstance): Promise<void> {
  // 真健康检查：DB 实查 SELECT 1（不通回 503，探活/部署验证据此判死），
  // 其余外部能力只报「是否已配置」布尔（不回任何密钥/地址细节），
  // 便于一眼看出 mail/asr/amap/wx 哪条链路还没配。
  app.get('/api/health', async (_req, reply) => {
    let db = false;
    try {
      await query('SELECT 1 AS ok');
      db = true;
    } catch (e: any) {
      console.error('[health] db check failed:', e?.message ?? String(e));
    }
    const checks = {
      db,
      storage: env.STORAGE_DRIVER !== 'r2'
        || Boolean(env.R2_ACCOUNT_ID && env.R2_BUCKET && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY),
      mail: Boolean(env.RESEND_API_KEY || env.RECOVERY_MAIL_API_URL || env.RECOVERY_SMTP_HOST),
      asr: Boolean((env.BAIDU_API_KEY && env.BAIDU_SECRET_KEY) || env.ASR_BASE_URL),
      amap: Boolean(env.AMAP_WEB_KEY),
      wx: Boolean(env.WX_APP_ID && env.WX_APP_SECRET),
    };
    return reply.code(db ? 200 : 503).send({ ok: db, ts: Date.now(), checks });
  });

  // 存储上传（Bearer 鉴权）
  app.post('/api/storage/upload', async (req, reply) => {
    // 必须验签，不能只看前缀：否则任意伪造 `Bearer x` 即可上传
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { bucket, path, contentBase64 } = (req.body ?? {}) as {
      bucket?: string;
      path?: string;
      contentBase64?: string;
      contentType?: string;
    };
    if (!bucket || !path || !contentBase64) {
      return reply.code(400).send({ error: '缺少 bucket / path / contentBase64' });
    }
    if (!isValidBucket(bucket)) {
      return reply.code(400).send({ error: 'bucket 名称非法' });
    }
    const clean = normalizeClientPath(path);
    if (!clean) return reply.code(400).send({ error: 'path 非法' });
    // base64 长度先行拦截，避免解码超大 payload
    if (contentBase64.length > Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 4) {
      return reply.code(413).send({ error: '文件过大' });
    }
    const buffer = Buffer.from(contentBase64, 'base64');
    if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
      return reply.code(413).send({ error: '文件为空或过大' });
    }
    // 类型由扩展名决定；白名单外（含 html/svg/js）一律 octet-stream 存储，
    // 公开读时也只会以 octet-stream + sandbox 返回，无法在同域执行。
    const contentType = EXT_MIME[extOf(clean)] || 'application/octet-stream';
    // 强制归属前缀：客户端传什么路径都落到自己 uid 目录下
    const storedPath = clean.startsWith(`${user.uid}/`) ? clean : `${user.uid}/${clean}`;
    const res = await uploadObject(bucket, storedPath, buffer, contentType);
    if (res.error) {
      console.error('[storage] upload failed:', res.error.message);
      return reply.code(500).send({ error: 'internal_error' });
    }
    return reply.send({ data: { path: storedPath, publicUrl: publicUrl(bucket, storedPath) }, error: null });
  });

  // 签名 URL 批量换取（Bearer 鉴权）：前端媒体加载前把历史公开 URL 的
  // bucket+path 批量换成短时签名地址。仅已知桶、路径规范化后才签，
  // 签名绑定 bucket+path+exp。注意：当前不校验请求者与文件的归属/会话
  // 关系（2 人应用 + 路径含随机名，登录态即门槛）；若将来多用户化，
  // 应在此按 messages 参与者关系收紧。
  app.post('/api/storage/sign', async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { items } = (req.body ?? {}) as { items?: Array<{ bucket?: string; path?: string }> };
    if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
      return reply.code(400).send({ error: 'items 数量需在 1~100 之间' });
    }
    const out = [];
    for (const item of items) {
      const bucket = String(item?.bucket ?? '');
      const clean = normalizeClientPath(String(item?.path ?? ''));
      if (!isValidBucket(bucket) || !isKnownMediaBucket(bucket) || !clean) {
        return reply.code(400).send({ error: 'bucket 或 path 非法' });
      }
      const signed = signMedia(bucket, clean);
      const encodedPath = clean.split('/').map(encodeURIComponent).join('/');
      const base = proxyPublicUrl(bucket, encodedPath);
      out.push({
        bucket,
        path: clean,
        url: `${base}?exp=${signed.exp}&sig=${signed.sig}`,
        expiresAt: signed.exp,
      });
    }
    return reply.send({
      data: { items: out, expiresIn: signedUrlTtlSeconds(), mode: mediaSigningMode() },
      error: null,
    });
  });

  // 公开读（头像 / 缩略图 / 聊天媒体）
  // 注意：本端点不支持图片 transform 参数（width/height/resize 一律忽略、
  // 原样返回原图）——Workers 无图片编解码库，CF Images/Resizing 需付费
  // 开通；前端 thumb-url 的 transform 只在 legacy Supabase 生效，selfhost
  // 下 getPublicUrl 适配器直接丢弃 transform。缩略图正解是上传时前端
  // canvas 双传小图（见任务评估），不要在这里假装缩放。签名只绑
  // bucket+path+exp，未来若加 transform 必须把参数纳入签名与缓存键，
  // 且 Range 请求与缩放结果不兼容（缩放响应只能 200 全量）。
  app.get('/api/storage/public/*', async (req, reply) => {
    const wildcard = (req.params as any)['*'] as string;
    // 形如 /api/storage/public/<bucket>/<path...>
    const match = `/${wildcard}`.match(/^\/([^/]+)\/(.+)$/);
    if (!match) return reply.code(400).send({ error: '路径格式错误' });
    let bucket: string;
    let path: string;
    try {
      bucket = decodeURIComponent(match[1]);
      path = decodeURIComponent(match[2]);
    } catch {
      return reply.code(400).send({ error: '路径格式错误' });
    }
    const clean = normalizeClientPath(path);
    if (!isValidBucket(bucket) || !clean || clean !== path) {
      return reply.code(400).send({ error: '路径格式错误' });
    }
    // 签名校验：带了 exp/sig 就必须验过（compat 下也不放行伪造/过期签名）；
    // 无签名时 compat 放行记日志、enforce 对已知桶拒绝。
    const q = (req.query ?? {}) as Record<string, unknown>;
    const hasSig = q.exp !== undefined || q.sig !== undefined;
    let signedOk = false;
    if (hasSig) {
      const verdict = verifyMediaSignature(bucket, clean, q.exp, q.sig);
      if (verdict !== 'ok') {
        return reply.code(403).send({ error: verdict === 'expired' ? '链接已过期' : '链接签名无效' });
      }
      signedOk = true;
    } else if (isKnownMediaBucket(bucket)) {
      if (mediaSigningMode() === 'enforce') {
        return reply.code(403).send({ error: '需要签名链接' });
      }
      console.warn(`[storage] unsigned public read bucket=${bucket} (compat mode)`);
    }
    // Range 分段读（语音拖动/大文件断点续传）：签名校验在前，区间在后
    const rangeSpec = parseRangeHeader(
      typeof req.headers.range === 'string' ? req.headers.range : undefined,
    );
    const ranged = await readObjectRange(bucket, clean, rangeSpec);
    if (ranged.notSatisfiable) {
      reply.header('Content-Range', `bytes */${ranged.total}`);
      reply.header('Accept-Ranges', 'bytes');
      return reply.code(416).send({ error: '请求区间不可满足' });
    }
    const { buffer, error } = ranged;
    if (error || !buffer) return reply.code(404).send({ error: '文件不存在' });
    // 不回放存储侧/客户端声明的类型，只按扩展名白名单出类型
    reply.header('Content-Type', EXT_MIME[extOf(clean)] || 'application/octet-stream');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', 'sandbox');
    // 签名内容是私有的：禁止共享缓存，浏览器缓存不超过签名剩余寿命
    if (signedOk) {
      const remain = Math.max(0, Number(q.exp) - Math.floor(Date.now() / 1000));
      reply.header('Cache-Control', `private, max-age=${Math.min(3600, remain)}`);
    } else {
      reply.header('Cache-Control', 'public, max-age=3600');
    }
    reply.header('Accept-Ranges', 'bytes');
    reply.header('Content-Length', String(buffer.length));
    if (rangeSpec) {
      reply.header('Content-Range', `bytes ${ranged.start}-${ranged.end}/${ranged.total}`);
      return reply.code(206).send(buffer);
    }
    return reply.send(buffer);
  });

  // 存储删除（Bearer 鉴权，与 Supabase Storage.remove(paths) 语义对齐）
  app.post('/api/storage/remove', async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { bucket, paths } = (req.body ?? {}) as { bucket?: string; paths?: string | string[] };
    if (!bucket || !paths) return reply.code(400).send({ error: '缺少 bucket / paths' });
    if (!isValidBucket(bucket)) return reply.code(400).send({ error: 'bucket 名称非法' });
    const list = (Array.isArray(paths) ? paths : [paths]).map(String);
    if (list.length === 0 || list.length > 50) {
      return reply.code(400).send({ error: 'paths 数量需在 1~50 之间' });
    }
    for (const raw of list) {
      const clean = normalizeClientPath(raw);
      // 只能删自己 uid 前缀下的文件
      if (!clean || !clean.startsWith(`${user.uid}/`)) {
        return reply.code(403).send({ error: '只能删除自己的文件' });
      }
      const { error } = await removeObject(bucket, clean);
      if (error) {
        console.error('[storage] remove failed:', error.message);
        return reply.code(500).send({ error: 'internal_error' });
      }
    }
    return reply.send({ data: { removed: list.length }, error: null });
  });
}
