/**
 * 图片缩略图约定路径的后端镜像（纯逻辑，零依赖，可单测）。
 *
 * 前端 2.3.0 起发图/换头像时双传：原图 `<dir>/<name>.<ext>` 旁同目录
 * 落一份小图 `<dir>/<name>_thumb.jpg`（约定真源见前端
 * `src/lib/thumb-path.ts`，media_url / avatar_url 只存原图地址）。
 * 后端此前只在账号注销时按引用删原图，小图成无引用孤儿；本模块供
 * 注销清理按同一约定推导小图一并删除。
 *
 * 与前端推导的差异（删除侧收紧，防误删）：
 *  - 前端生产者只对图片调用推导，故前端函数本身不查扩展名；后端
 *    面对的是全部媒体引用（语音/文件/视频也在内），只对图片扩展名
 *    推导——如语音 `x.m4a` 不推导 `x_thumb.jpg`，那可能是另一张
 *    图片的小图，不属于这条语音。
 *  - 已是 `_thumb.jpg` 的路径不再推导（防 `_thumb_thumb` 自引用；
 *    该路径本身若被引用，仍按原图口径直接删除）。
 *  - 无扩展名/扩展名不在最后一段/空路径不推导。
 */

const THUMB_SUFFIX = '_thumb.jpg';
/** 双传小图只伴随图片原图（与前端上传图片类型 + 后端 EXT_MIME 图片段一致） */
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic', 'heif']);

/**
 * 存储相对路径 → 约定小图存储路径；无法/不应推导返回 null。
 * 入参应是已解码的存储路径（注销清理的 parseStorageRef 输出形态）。
 */
export function thumbPathForStoragePath(path: string | null | undefined): string | null {
  if (!path) return null;
  const clean = String(path).split(/[?#]/)[0].replace(/^\/+/, '');
  if (!clean || clean.toLowerCase().endsWith(THUMB_SUFFIX)) return null;
  const slash = clean.lastIndexOf('/');
  const dot = clean.lastIndexOf('.');
  // 扩展名必须在最后一段内且非空（如 `a.b/c`、`dir/name.` 都不推导）
  if (dot <= slash + 1 || dot === clean.length - 1) return null;
  if (!IMAGE_EXTS.has(clean.slice(dot + 1).toLowerCase())) return null;
  return `${clean.slice(0, dot)}${THUMB_SUFFIX}`;
}

export interface StorageRef {
  bucket: string;
  path: string;
}

/**
 * 媒体引用集 → 原图 + 约定小图引用集（按 bucket+path 去重，保序）。
 * 小图与原图同桶同目录，归属前缀不变，调用方原有的 uid 前缀过滤
 * 对展开后的小图同样成立。小图不存在时删除侧幂等成功（本地 unlink
 * 吞 ENOENT、R2 DELETE 不存在对象亦成功），无需预先探活。
 */
export function withThumbCompanions(refs: StorageRef[]): StorageRef[] {
  const seen = new Set<string>();
  const out: StorageRef[] = [];
  const push = (ref: StorageRef) => {
    const key = `${ref.bucket}\n${ref.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(ref);
  };
  for (const ref of refs) {
    push(ref);
    const thumbPath = thumbPathForStoragePath(ref.path);
    if (thumbPath) push({ bucket: ref.bucket, path: thumbPath });
  }
  return out;
}
