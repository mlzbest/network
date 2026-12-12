import { Image } from '@tarojs/components';
import type { CSSProperties } from 'react';
import { useSignedMediaUrl } from '@/lib/signed-media';

/**
 * 头像/缩略图等小图的签名解析版 Image。
 * 签名开关关时原样直通（零行为变化）；开关开时先不挂 Image（调用方容器
 * 已有 bg-secondary 占位底色），换到短时签名 URL 再渲染，避免无签名
 * 请求 403 后被 errorIds 误标加载失败。批量换签+缓存由 signed-media 层
 * 统一处理，多头像同帧只发一次请求。
 */
export default function SignedImage({
  url,
  className,
  style,
  onError,
}: {
  url: string;
  className?: string;
  style?: CSSProperties;
  onError?: () => void;
}) {
  const src = useSignedMediaUrl(url);
  if (!src) return null;
  return (
    <Image
      src={src}
      lazy-load
      className={className}
      mode="aspectFill"
      style={style}
      onError={onError}
    />
  );
}
