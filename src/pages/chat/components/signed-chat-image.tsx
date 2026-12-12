import { View, Text, Image } from '@tarojs/components';
import { useSignedMediaUrl } from '@/lib/signed-media';

/**
 * 聊天图片气泡：经签名解析层取可加载地址（开关关时原样直通，零行为变化；
 * 开关开时先画同尺寸占位，换到短时签名 URL 再挂 Image，避免无签名请求
 * 403 后被 imgErrorIds 误标「加载失败」）。
 */
export default function SignedChatImage({
  url,
  onError,
  onClick,
}: {
  url: string;
  onError: () => void;
  onClick: () => void;
}) {
  const src = useSignedMediaUrl(url);
  if (!src) {
    return (
      <View
        className="rounded-lg bg-muted flex items-center justify-center"
        style={{ width: '160px', height: '120px' }}
      >
        <Text className="text-xs text-muted-foreground">加载中…</Text>
      </View>
    );
  }
  return (
    <Image
      src={src}
      mode="widthFix"
      lazy-load
      className="rounded-lg max-w-full"
      style={{ maxWidth: '200px' }}
      onError={onError}
      onClick={onClick}
    />
  );
}
