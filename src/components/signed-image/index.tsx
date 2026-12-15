import { Image } from '@tarojs/components';
import type { CSSProperties } from 'react';
import { useThumbFirstMediaUrl } from '@/lib/signed-media';

/**
 * 头像/缩略图等小图的签名解析版 Image（小图优先、失败降级原图）。
 * - 未传 fallbackUrl：url 视为原图（头像），selfhost 下先试约定小图
 *   （`_thumb.jpg` 双传产物），404/失败自动降级原图；
 * - 传了 fallbackUrl：url 视为已算好的小图（会话列表），失败降级
 *   fallbackUrl 原图，绝不裂图/消失。
 * 签名开关关时原样直通；开关开时小图与原图同样批量换签，先不挂
 * Image（调用方容器已有 bg-secondary 占位底色），避免无签名请求
 * 403 后被 errorIds 误标加载失败。候选全部失败才回调 onError。
 */
export default function SignedImage({
  url,
  fallbackUrl,
  className,
  style,
  onError,
}: {
  url: string;
  fallbackUrl?: string;
  className?: string;
  style?: CSSProperties;
  onError?: () => void;
}) {
  const { src, handleError } = useThumbFirstMediaUrl(url, fallbackUrl);
  if (!src) return null;
  return (
    <Image
      src={src}
      lazy-load
      className={className}
      mode="aspectFill"
      style={style}
      onError={() => {
        if (!handleError()) onError?.();
      }}
    />
  );
}
