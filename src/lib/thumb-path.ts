/**
 * 图片缩略图「前端双传」约定路径（纯逻辑，零依赖，可单测）。
 *
 * 背景：selfhost 存储忽略 transform 参数（原样回原图），Workers 无图片库、
 * CF Images 需付费。改由发图端同批用 canvas 产 320px 小图一并上传，
 * 消费侧按约定路径推导小图地址优先加载，失败降级原图。无 DB 字段、
 * 无后端改动，media_url / avatar_url 仍只存原图地址。
 *
 * 路径约定（生产者与消费侧共用本模块推导，禁止各处手拼）：
 *   原图存储路径 `<dir>/<name>.<ext>` → 小图 `<dir>/<name>_thumb.jpg`
 *   例：`<uid>/1730000000000-a1b2c3.jpg` → `<uid>/1730000000000-a1b2c3_thumb.jpg`
 *       `<uid>/av400-1730000000000-a1b2c3.jpg` → `..._thumb.jpg`（头像同规则）
 * - 同目录同前缀：selfhost 服务端强制 `<uid>/` 归属前缀，原图回包路径已含
 *   uid；小图以推导路径上传时服务端见 uid 前缀原样落点，不会再叠一层。
 * - 扩展名恒 `.jpg`：canvas 导出恒 JPEG（原图可能是 png/gif/webp，
 *   小图是静态首帧 JPEG，点击预览仍看原图）。
 * - 不撞名：原图名是时间戳+随机串，小图名由其唯一推导；仅当另一原图
 *   恰好名为 `<name>_thumb.jpg` 才会撞（随机串相同概率可忽略），
 *   且上传 upsert=false，撞名只会让小图 best-effort 失败降级原图。
 * - 已是 `_thumb.jpg` 的路径不再推导（防 `_thumb_thumb` 与自引用）。
 *
 * 启用范围：仅 selfhost。legacy 冻结且 Supabase transform 服务端缩放
 * 本就可用（会话列表），legacy 不双传、消费侧也不推导小图，
 * 避免对不存在的小图发 404 请求；legacy 发图/看图行为零变化。
 */

/** 小图最长边（px）：聊天图泡显示宽 160px，高清屏 2x 需 320px 才不发软
 *  （2.3.0 的 160px 在真机略软，2.4.0 提到 320）；中位字节约从 2.9KB
 *  涨到 ~9KB，仍只有 1280 原图（中位 65.6KB）的约 14%，流量收益保留
 *  大部分。旧消息的 160 小图同路径继续可用，新发图覆盖为 320。 */
export const THUMB_MAX_SIDE = 320;
/** 小图 JPEG 质量：小尺寸下 0.78 与原图 0.8 观感无差，字节更省。 */
export const THUMB_QUALITY = 0.78;

const THUMB_SUFFIX = '_thumb.jpg';
/** selfhost 公开直链标记：只有这种形态的 URL 才推导小图 */
const SELFHOST_MARKER = '/api/storage/public/';

/**
 * 存储相对路径 → 小图存储路径。入参是上传回包的真实落点路径
 * （selfhost 含 `<uid>/` 前缀）。无法推导（无扩展名/已是小图/空）返回 null，
 * 调用方据此跳过双传或降级原图。
 */
export function thumbPathForStoragePath(path: string | null | undefined): string | null {
  if (!path) return null;
  const clean = String(path).split(/[?#]/)[0].replace(/^\/+/, '');
  if (!clean || clean.toLowerCase().endsWith(THUMB_SUFFIX)) return null;
  const slash = clean.lastIndexOf('/');
  const dot = clean.lastIndexOf('.');
  // 扩展名必须在最后一段内且非空（如 `a.b/c`、`dir/name.` 都不推导）
  if (dot <= slash + 1 || dot === clean.length - 1) return null;
  return `${clean.slice(0, dot)}${THUMB_SUFFIX}`;
}

/** 是否已是约定小图路径/URL（消费侧防重复推导、生产者防自引用） */
export function isThumbPath(pathOrUrl: string | null | undefined): boolean {
  if (!pathOrUrl) return false;
  return String(pathOrUrl).split(/[?#]/)[0].toLowerCase().endsWith(THUMB_SUFFIX);
}

/**
 * 从 selfhost media_url 反解 `{ bucket, path }`；非该形态
 * （legacy 直链/外链/本地临时路径）返回 null。保留原始编码段，
 * 推导小图后交 publicMediaUrl 生成地址（禁止手拼域名部分）。
 */
export function parseSelfhostStorageUrl(
  raw: string | null | undefined,
): { bucket: string; path: string } | null {
  if (!raw) return null;
  const at = raw.indexOf(SELFHOST_MARKER);
  if (at < 0) return null;
  const rest = raw.slice(at + SELFHOST_MARKER.length).split(/[?#]/)[0];
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  return { bucket: rest.slice(0, slash), path: rest.slice(slash + 1) };
}

/**
 * 消费侧候选地址序列（纯判定，单测覆盖）：
 * - 显式 fallbackUrl（会话列表已算好的小图/transform 地址 + 原图）：
 *   `[url, fallbackUrl]`，两者相同则只留一份；
 * - 否则 selfhost 原图 URL → `[小图URL, 原图URL]`（小图经 buildThumb
 *   回调生成，生产代码传 publicMediaUrl，单测传假造函数）；
 * - legacy/外链/已是小图/非 selfhost → `[原图URL]`，不发注定 404 的请求。
 * 空 URL 返回空数组（调用方画占位）。
 */
export function thumbCandidates(
  url: string | null | undefined,
  opts: {
    selfhost: boolean;
    fallbackUrl?: string | null;
    buildThumbUrl?: (bucket: string, thumbPath: string) => string;
  },
): string[] {
  if (!url) return [];
  if (opts.fallbackUrl) {
    return opts.fallbackUrl === url ? [url] : [url, opts.fallbackUrl];
  }
  if (!opts.selfhost || !opts.buildThumbUrl) return [url];
  const parsed = parseSelfhostStorageUrl(url);
  if (!parsed) return [url];
  const thumbPath = thumbPathForStoragePath(parsed.path);
  if (!thumbPath) return [url];
  const thumbUrl = opts.buildThumbUrl(parsed.bucket, thumbPath);
  return thumbUrl && thumbUrl !== url ? [thumbUrl, url] : [url];
}

/**
 * 小图失败负缓存（会话内）：旧消息/旧头像没有小图，首次 404 后记住，
 * 同会话内重挂载直接用原图，不再重复发 404。代价：小图若在本次会话
 * 中途才补传成功（如生产者超时后后台传完），本会话仍看原图，
 * 下次冷启动恢复——降级方向安全（原图永远可看）。
 * 上限 500 条 FIFO 淘汰，防长会话无界增长。
 */
const MAX_FAILED_THUMBS = 500;
const failedThumbs = new Set<string>();

export function markThumbFailed(thumbUrl: string): void {
  if (!thumbUrl) return;
  if (failedThumbs.size >= MAX_FAILED_THUMBS && !failedThumbs.has(thumbUrl)) {
    const oldest = failedThumbs.values().next().value;
    if (oldest) failedThumbs.delete(oldest);
  }
  failedThumbs.add(thumbUrl);
}

export function isThumbFailed(thumbUrl: string): boolean {
  return failedThumbs.has(thumbUrl);
}

/** 候选序列的起始下标：首选小图已知失败则直接从原图开始。 */
export function initialThumbStage(candidates: string[]): number {
  if (candidates.length > 1 && isThumbFailed(candidates[0])) return 1;
  return 0;
}
