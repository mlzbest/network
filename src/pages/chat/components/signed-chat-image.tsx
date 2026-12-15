import { View, Text, Image } from '@tarojs/components';
import { useThumbFirstMediaUrl } from '@/lib/signed-media';

/**
 * 聊天图片气泡：小图优先（selfhost 约定 `_thumb.jpg` 双传产物，
 * 160px），旧消息无小图 404/加载失败自动降级原图，绝不裂图；
 * 点击预览仍由父组件用原图 media_url 打开。地址经签名解析层
 * （开关关时原样直通；开关开时小图与原图同样批量换签，先画同尺寸
 * 占位，避免无签名请求 403 后被 imgErrorIds 误标「加载失败」）。
 * 候选全部失败才回调 onError 标记加载失败。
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
  const { src, handleError } = useThumbFirstMediaUrl(url);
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
      onError={() => {
        if (!handleError()) onError();
      }}
      onClick={onClick}
    />
  );
}
