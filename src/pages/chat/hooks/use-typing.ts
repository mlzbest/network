import { useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { Profile } from '@/api/profiles';
import { useProfilesStore } from '@/store/profiles-store';
import { bumpGuard } from '@/lib/page-guard';
import { logDbg, logWarn } from '@/lib/logger';
import { TYPING_THROTTLE_MS, TYPING_IDLE_MS } from '../constants';

interface UseTypingParams {
  userId: string | undefined;
  profileById: Record<string, Profile>;
  /** channel 引用：broadcast 需要在订阅后的同一 channel 上 emit（channel 本体仍由页面 Realtime effect 创建/订阅/退订） */
  chatChannelRef: MutableRefObject<any>;
  /** peerId 引用：typing 回调里判断事件来源是不是本会话对方（闭包内 peerId 可能滞后；该 ref 亦供页面在线 tick/profiles 事件共用） */
  peerIdRef: MutableRefObject<string | null>;
  realtimeConnectedRef: MutableRefObject<boolean>;
  genRef: MutableRefObject<number>;
}

/**
 * 功能⑥「正在输入…」瞬时信号（自 chat 页 index.tsx 原样抽出，语义不变）：
 * 对方 typing 状态 + 静默超时清理 + 本端广播发送节流，不落库、仅 Realtime broadcast。
 * selfhost 下 channel 为占位降级（on 空实现、send 返回 ok），本 hook 不感知后端差异。
 * 订阅注册仍由页面 Realtime effect 在原位置调用 registerTypingBroadcast
 *（channel 创建/门控/subscribe/unsubscribe 属 Realtime 本体，不在本轮抽取范围）。
 */
export function useTyping({ userId, profileById, chatChannelRef, peerIdRef, realtimeConnectedRef, genRef }: UseTypingParams) {
  // 对方是否在输入：由 typing 事件置 true，静默超时/收到消息/离开页面时置 false。
  const [peerTyping, setPeerTyping] = useState(false);
  // 静默到期计时器：超过 TYPING_IDLE_MS 没再收到信号就自动消失
  const typingIdleTimerRef = useRef<any>(null);
  // 本端发送节流：首次立即发、之后每 TYPING_THROTTLE_MS 最多一条，避免逐字符打广播
  const lastTypingSentAtRef = useRef(0);

  // 撤掉「正在输入…」并取消静默计时（stop 广播/收到对方消息/离开页面/订阅清理共用同一口径）
  const clearPeerTyping = () => {
    if (typingIdleTimerRef.current) {
      clearTimeout(typingIdleTimerRef.current);
      typingIdleTimerRef.current = null;
    }
    setPeerTyping(false);
  };

  // 功能⑥：接收对方的「正在输入」瞬时广播（不落库，仅 broadcast）。
  // ⚠️ 用标准 'broadcast' 事件而非自定义事件名：supabase-wechat-js 的 RealtimeChannel
  //    对未知 type 的 on() 注册行为不可验证，走官方文档明确支持的通道最稳妥。
  //    payload 自带 { name, data, ref }，按 name 过滤即可。
  // ⚠️ 必须在页面 effect 的 subscribe() 之前调用（与原内联注册同一位置、同一顺序）。
  const registerTypingBroadcast = (channel: any) => {
    channel.on('broadcast', { event: 'typing' }, (payload: any) => {
      const data = payload?.data as { from?: string; kind?: string } | undefined;
      const from = data?.from;
      if (!from || from === userId) return; // 只关心对方，忽略自己/异常来源
      if (from !== peerIdRef.current) return; // 非本会话对方，忽略
      const cur = useProfilesStore.getState().byId[from];
      if (cur?.hide_presence) {
        logDbg('[chat] 🙈 对方已隐藏在场状态，忽略其 typing 广播');
        return;
      }
      // 对方消息已发出 → 立刻撤指示（stop 不受任何门控，优先判定）
      if (data?.kind === 'stop') {
        clearPeerTyping();
        return;
      }
      logDbg('[chat] ✍️ 收到对方 typing 信号');
      setPeerTyping(true);
      bumpGuard(genRef.current);
      // 重置静默计时：超过窗口没有新信号就自动消失
      if (typingIdleTimerRef.current) clearTimeout(typingIdleTimerRef.current);
      typingIdleTimerRef.current = setTimeout(() => {
        setPeerTyping(false);
        typingIdleTimerRef.current = null;
      }, TYPING_IDLE_MS);
    });
  };

  // ===== 功能⑥：本端 typing 广播（不落库的瞬时信号）=====
  /**
   * kind='start' 受节流与「本人隐藏在场状态」门控；kind='stop' 必须无视两者——
   * 消息已发出却漏撤指示会让对方长时间挂着假的红点/文案。
   */
  const sendTypingSignal = (kind: 'start' | 'stop') => {
    const ch = chatChannelRef.current;
    const uid = userId;
    if (!ch || !uid || !realtimeConnectedRef.current) return; // 通道不可用时静默跳过
    const now = Date.now();
    if (kind === 'start') {
      if (profileById[uid]?.hide_presence) return;
      if (now - lastTypingSentAtRef.current < TYPING_THROTTLE_MS) return;
      lastTypingSentAtRef.current = now;
    } else {
      lastTypingSentAtRef.current = 0; // 发送后重置节流窗口，下一条消息可立即再报
    }
    try {
      void ch.send({
        type: 'broadcast',
        event: 'typing',
        payload: { from: uid, kind, at: now },
      });
    } catch (e) {
      logWarn('[chat] typing 广播发送失败(不影响使用):', e);
    }
  };

  const notifyPeerTyping = () => sendTypingSignal('start');

  return { peerTyping, clearPeerTyping, registerTypingBroadcast, sendTypingSignal, notifyPeerTyping };
}
