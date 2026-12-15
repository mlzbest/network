import Taro from '@tarojs/taro';
import { useRef, useState } from 'react';
import { abandonGuard } from '@/lib/page-guard';
import { reportPresence } from '@/lib/presence';
import { markChatExit } from '@/lib/secret-entry';
import { logDbg } from '@/lib/logger';

/**
 * 隐藏出口连点（自 chat 页 index.tsx 原样抽出，语义不变）：
 * 顶栏名称连点 3 次 / 返回键连点 3 次，单向 reLaunch 回 ping 页。
 */
export function useExitTripleClick() {
  const [hiddenClickCount, setHiddenClickCount] = useState(0);
  // 顶部「聊天对象名称」连点计数（连续3次单向 reLaunch 回 ping 页）
  const [nameClickCount, setNameClickCount] = useState(0);
  const nameClickTimerRef = useRef<any>(null);
  const hiddenClickTimerRef = useRef<any>(null);


  // 顶部「聊天对象名称」连点计数处理(连续3次单向返回Ping页)
  // ⚠️ reLaunch 会销毁整个页面栈，本页实例连同 genRef/闭包一起消失，
  //    因此不存在「回到本页后残留旧计数」的问题，无需额外清理。
  const handleNameTripleClick = () => {
    const newCount = nameClickCount + 1;
    logDbg(`[chat] 名称区连点次数: ${newCount}`);
    setNameClickCount(newCount);

    // 2 秒内未继续点击则计数归零
    if (nameClickTimerRef.current) {
      clearTimeout(nameClickTimerRef.current);
    }
    nameClickTimerRef.current = setTimeout(() => {
      logDbg('[chat] 名称区连点计数器重置');
      setNameClickCount(0);
    }, 2000);

    if (newCount >= 3) {
      logDbg('[chat] 触发隐藏功能: 名称区连点3次, 单向返回Ping页面');
      setNameClickCount(0);
      if (nameClickTimerRef.current) {
        clearTimeout(nameClickTimerRef.current);
      }
      Taro.showToast({ title: '返回网络检测', icon: 'success', duration: 1500 });
      setTimeout(() => {
        logDbg('[chat] 🚪 [EXIT_NAME_TRIPLE_CLICK] 主动离开本页, 废弃计时起点');
        markChatExit(); // 打退场点：下一次进入聊天页的登录统计窗口从这里起算
        reportPresence('offline'); // 退回 ping 页 = 不在线（必须在 reLaunch 前发起）
        abandonGuard();
        Taro.reLaunch({ url: '/pages/ping/index' });
      }, 500);
    }
  };

  // 隐藏按钮点击处理(连续3次返回Ping页)
  const handleHiddenClick = () => {
    const newCount = hiddenClickCount + 1;
    logDbg(`[chat] 隐藏按钮点击次数: ${newCount}`);
    setHiddenClickCount(newCount);

    // 清除之前的定时器
    if (hiddenClickTimerRef.current) {
      clearTimeout(hiddenClickTimerRef.current);
    }

    // 设置2秒内重置计数器
    hiddenClickTimerRef.current = setTimeout(() => {
      logDbg('[chat] 隐藏按钮计数器重置');
      setHiddenClickCount(0);
    }, 2000);

    // 达到3次点击
    if (newCount >= 3) {
      logDbg('[chat] 触发隐藏功能: 返回Ping页面');
      setHiddenClickCount(0);
      if (hiddenClickTimerRef.current) {
        clearTimeout(hiddenClickTimerRef.current);
      }
      Taro.showToast({ title: '返回网络检测', icon: 'success', duration: 1500 });
      setTimeout(() => {
        logDbg('[chat] 🚪 [EXIT_HIDDEN_CLICK] 主动离开本页, 废弃计时起点');
        markChatExit(); // 打退场点：下一次进入聊天页的登录统计窗口从这里起算
        reportPresence('offline'); // 退回 ping 页 = 不在线（必须在 reLaunch 前发起）
        abandonGuard();
        Taro.reLaunch({ url: '/pages/ping/index' });
      }, 500);
    }
  };
  return { handleNameTripleClick, handleHiddenClick };
}
