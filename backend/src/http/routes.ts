import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../auth/guard.js';
import { uploadObject, readObject, removeObject, publicUrl } from '../storage/index.js';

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
 * - 公开读保留（小程序图片/语音靠公开 URL 加载，签名 URL 另行规划），
 *   但响应带 nosniff + CSP sandbox，且类型只出白名单。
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
  app.get('/api/health', async () => ({ ok: true, ts: Date.now() }));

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
    if (res.error) return reply.code(500).send({ error: res.error.message });
    return reply.send({ data: { path: storedPath, publicUrl: publicUrl(bucket, storedPath) }, error: null });
  });

  // 公开读（头像 / 缩略图 / 聊天媒体）
  app.get('/api/storage/public/*', async (req, reply) => {
    const wildcard = (req.params as any)['*'] as string;
    // 形如 /api/storage/public/<bucket>/<path...>
    const match = `/${wildcard}`.match(/^\/([^/]+)\/(.+)$/);
    if (!match) return reply.code(400).send({ error: '路径格式错误' });
    const bucket = decodeURIComponent(match[1]);
    const path = decodeURIComponent(match[2]);
    if (!isValidBucket(bucket) || !normalizeClientPath(path)) {
      return reply.code(400).send({ error: '路径格式错误' });
    }
    const { buffer, error } = await readObject(bucket, path);
    if (error || !buffer) return reply.code(404).send({ error: '文件不存在' });
    // 不回放存储侧/客户端声明的类型，只按扩展名白名单出类型
    reply.header('Content-Type', EXT_MIME[extOf(path)] || 'application/octet-stream');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', 'sandbox');
    reply.header('Cache-Control', 'public, max-age=3600');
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
      if (error) return reply.code(500).send({ error: error.message });
    }
    return reply.send({ data: { removed: list.length }, error: null });
  });
}
