import { isSelfhost, supabase } from '@/supabase/client';
import { logWarn } from './logger';
import { parseSelfhostStorageUrl, thumbPathForStoragePath } from './thumb-path';
import { publicMediaUrl } from './upload';

/**
 * 会话列表缩略图地址生成：把消息的 media_url（原图公开直链）换成小图地址。
 *
 * - selfhost：存储忽略 transform 参数（原样回原图），小图靠发图端
 *   canvas 双传的约定路径（lib/thumb-path：`<name>_thumb.jpg`），
 *   这里推导小图路径再经 publicMediaUrl 生成地址（禁止手拼）。
 *   旧消息没有小图时该地址会 404，消费侧（SignedImage fallbackUrl）
 *   自动降级原图，不裂图。
 * - legacy：Supabase storage transform 服务端缩放本就可用，维持
 *   getPublicUrl({ transform }) 64×64 cover（展示 32px × 2 倍屏）；
 *   legacy 不双传（冻结），也不推导约定小图。
 * - 跨栈历史 URL（selfhost 模式下的 legacy 直链等）：返回空串，
 *   调用方降级原图直链，避免拼出错误栈的地址。
 *
 * ⚠️ 全程纯同步、不发网络请求；任何解析失败都返回空串，由调用方降级回原图 URL，
 * 绝不能因为缩略图优化反而让列表画不出图。
 */

/** legacy transform 缩略图边长（展示 32px × 2 倍屏） */
const THUMB_SIZE = 64;

const LEGACY_MARKER = '/storage/v1/object/public/';

/** 已生成过的 url → thumb 映射，避免每次渲染重复解析（同一批会话反复重渲染时省正则开销） */
const cache = new Map<string, string>();

/**
 * 生成列表缩略图地址。入参是 messages.media_url（或本地缓存快照里的同名字段）。
 * 返回空串表示「无法生成」，调用方应退回原图 URL 或不画缩略图。
 */
export function buildThumbUrl(mediaUrl: string | null | undefined): string {
  if (!mediaUrl) return '';
  const hit = cache.get(mediaUrl);
  if (hit !== undefined) return hit;

  let thumb = '';
  try {
    const selfhostParsed = parseSelfhostStorageUrl(mediaUrl);
    if (selfhostParsed) {
      if (isSelfhost) {
        const thumbPath = thumbPathForStoragePath(selfhostParsed.path);
        thumb = thumbPath ? publicMediaUrl(selfhostParsed.bucket, thumbPath) : '';
      }
      // legacy 模式下看到 selfhost 直链：不拼 legacy 栈地址，降级原图
    } else if (mediaUrl.includes(LEGACY_MARKER)) {
      if (!isSelfhost) {
        const rest = mediaUrl.slice(mediaUrl.indexOf(LEGACY_MARKER) + LEGACY_MARKER.length);
        const clean = rest.split('?')[0].split('#')[0];
        const slash = clean.indexOf('/');
        if (slash > 0 && slash < clean.length - 1) {
          const { data } = supabase.storage
            .from(clean.slice(0, slash))
            .getPublicUrl(clean.slice(slash + 1), {
              transform: { width: THUMB_SIZE, height: THUMB_SIZE, resize: 'cover' },
            });
          thumb = data?.publicUrl || '';
        }
      }
      // selfhost 模式下看到 legacy 直链：适配器会丢 transform 且拼错栈，降级原图
    }
    // 外链/裸路径等非直链形态：不猜，返回空串降级原图
  } catch (e) {
    logWarn('[thumb-url] ⚠️ 生成缩略图地址失败，调用方将降级:', e);
    thumb = '';
  }
  cache.set(mediaUrl, thumb);
  return thumb;
}
