import { View, Text } from '@tarojs/components';
import Taro from '@tarojs/taro';
import { useEffect, useState, type ReactNode } from 'react';
import { getWindowInfo } from '@/lib/system-info';

/**
 * 共用顶栏（custom 导航栏自绘）：状态栏避让 + 胶囊右留白 + 44px 返回热区 + 居中标题。
 * 此前各页各写一份，高度口径不一（paddingTop +12/+16/+48、返回键 24~32px）。
 * 统一口径：顶栏内容行高 44px，paddingTop = 状态栏高 + 4px（标题行与胶囊行大致同高），
 * 返回键 44×44 热区（图标仍 24px，视觉不变）。
 * variant='bar'：bg-card + 下边框整行（login/chat 式）；variant='plain'：透明无边框（ping/batch-diag 式）。
 * 无 onBack 时左侧留等宽占位，标题仍居中。
 */
export default function TopBar({
  title,
  onBack,
  right,
  variant = 'bar',
}: {
  title: string;
  onBack?: () => void;
  right?: ReactNode;
  variant?: 'bar' | 'plain';
}) {
  const sysInfo = getWindowInfo();
  const statusBarHeight = sysInfo.statusBarHeight ?? 20;
  const isWeapp = Taro.getEnv() === Taro.ENV_TYPE.WEAPP;
  // 胶囊右留白 = 屏宽 - 胶囊左缘 + 8。getMenuButtonBoundingClientRect 在 H5 会 reject
  // Promise（同步 try-catch 捕不到），故仅微信端调用，H5 回退固定留白。
  const [capsuleRightPadding, setCapsuleRightPadding] = useState(96);
  useEffect(() => {
    if (!isWeapp) return;
    try {
      const rect = Taro.getMenuButtonBoundingClientRect();
      const winW = sysInfo.windowWidth;
      if (rect && typeof rect.left === 'number' && rect.left > 0 && winW > 0) {
        setCapsuleRightPadding(Math.round(winW - rect.left + 8));
      }
    } catch {
      /* 回退固定留白 */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isWeapp]);

  const shell =
    variant === 'bar'
      ? 'relative w-full flex flex-row items-center px-3 bg-card border-b border-border'
      : 'relative w-full flex flex-row items-center';
  return (
    <View
      className={shell}
      style={{
        paddingTop: `${statusBarHeight + 4}px`,
        paddingRight: `${capsuleRightPadding}px`,
        minHeight: `${statusBarHeight + 48}px`,
      }}
    >
      {onBack ? (
        <View
          className="w-11 h-11 flex items-center justify-center shrink-0 -ml-2 active:opacity-60"
          onClick={onBack}
        >
          <View className="i-lucide-chevron-left w-6 h-6 text-foreground" />
        </View>
      ) : (
        <View className="w-11 h-11 shrink-0 -ml-2" />
      )}
      <Text
        className="absolute left-0 right-0 text-center text-lg font-bold text-foreground pointer-events-none truncate"
        style={{ paddingLeft: `${capsuleRightPadding}px`, paddingRight: `${capsuleRightPadding}px` }}
      >
        {title}
      </Text>
      {right ? <View className="ml-auto shrink-0">{right}</View> : null}
    </View>
  );
}
