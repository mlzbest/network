import { View, Text } from '@tarojs/components';
import Taro from '@tarojs/taro';
import { useEffect, useState } from 'react';

/**
 * 全局断网感知条：onNetworkStatusChange + 初次 getNetworkType。
 * Taro 小程序每页是独立 Page 实例，app.tsx 的组件树不包裹页面，
 * 故以组件形式挂到各主页（ping/chats/chat/profile/login/batch-diag/location-track）。
 * 克制呈现：仅断网时在底部居中显示一条小 pill，不遮挡内容、不拦截点击；
 * 恢复联网自动消失，不弹 toast 打扰。
 * bottom：距底偏移（px），默认 96；chat 页键盘/表情面板打开时传入底部栈上方位置，
 * 避免 pill 被面板/键盘盖住，其余页不传、行为不变。
 */
export default function OfflineBar({ bottom = 96 }: { bottom?: number } = {}) {
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    let alive = true;
    try {
      Taro.getNetworkType({
        success: (res) => {
          if (alive) setOffline(res.networkType === 'none');
        },
        fail: () => {},
      });
    } catch {
      /* H5 等环境不支持时静默 */
    }
    const handler = (res: { isConnected: boolean }) => {
      if (alive) setOffline(!res.isConnected);
    };
    try {
      Taro.onNetworkStatusChange(handler);
    } catch {
      /* 不支持时静默 */
    }
    return () => {
      alive = false;
      try {
        Taro.offNetworkStatusChange(handler);
      } catch {
        /* ignore */
      }
    };
  }, []);
  if (!offline) return null;
  return (
    <View
      className="fixed left-0 right-0 z-50 flex items-center justify-center pointer-events-none"
      style={{ bottom: `${bottom}px` }}
    >
      <View className="flex flex-row items-center gap-2 rounded-full px-4 py-2 bg-destructive">
        <View className="i-lucide-wifi-off w-4 h-4 text-destructive-foreground" />
        <Text className="text-xs text-destructive-foreground">当前无网络连接，恢复后自动重连</Text>
      </View>
    </View>
  );
}
