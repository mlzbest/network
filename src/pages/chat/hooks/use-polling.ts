import { useRef } from 'react';
import type { MutableRefObject } from 'react';
import Taro from '@tarojs/taro';
import { useAuthStore } from '@/store/auth-store';
import { useMessagesStore } from '@/store/messages-store';
import { supabaseUrl, isSelfhost } from '@/supabase/client';
import { getSelfhostToken } from '@/supabase/selfhost-client';
import * as messagesApi from '@/api/messages';
import type { Message } from '@/api/messages';
import { isWhereAck, isWhereCommand } from '@/lib/where-command';
import { logDbg, logErr } from '@/lib/logger';

interface WhereHandlers {
  handleWhereCommand: (msg: Message) => Promise<void>;
  handleWhereAck: (msg: Message) => Promise<void>;
}

interface UsePollingParams {
  conversationId: string;
  userId: string | undefined;
  /** 最近一条对方消息的服务端时间戳(ms)：Realtime INSERT 与轮询共写，轮询游标取它与末条消息的较大者 */
  lastPeerMsgAtRef: MutableRefObject<number>;
  receiveMessage: (msg: Message) => void;
  markAsRead: (conversationId: string) => Promise<void>;
}

/**
 * Realtime 降级轮询（自 chat 页 index.tsx 原样抽出，语义不变）：
 * 自适应退避 800ms→1.5s→3s→5s、status cursor、消息/回执合并、serverTime 游标推进
 * 全部逐字搬移；启动/停止仍由页面 Realtime effect 在原位置调用
 * （subscribe 失败→startPolling，订阅成功/退订→stopPolling）。
 * where 暗号处理本体留在页面（与定位/发送/隐藏链路强耦合，回归面大，不在本轮抽取范围），
 * 本 hook 只经 whereHandlersRef 拿到页面每帧登记的处理器，startPolling 时快照一份。
 */
export function usePolling({ conversationId, userId, lastPeerMsgAtRef, receiveMessage, markAsRead }: UsePollingParams) {
  const pollingTimerRef = useRef<any>(null); // 轮询计时器(Realtime降级方案)
  const statusCursorRef = useRef(''); // 回执轮询游标（服务端时刻），限界 statusChanges 流量
  // where 处理器登记处：页面在 handleWhereCommand/handleWhereAck 定义后每帧赋值（同 peerIdRef 先例）
  const whereHandlersRef = useRef<WhereHandlers | null>(null);

  // 停止轮询：返回此前是否确有计时器在跑，供页面保留原有「停止轮询」日志口径
  const stopPolling = (): boolean => {
    if (!pollingTimerRef.current) return false;
    clearTimeout(pollingTimerRef.current);
    pollingTimerRef.current = null;
    return true;
  };

  // 轮询函数:定期检查新消息和已读状态(Realtime降级方案)
  // 优化：单次 /api/poll 请求同时返回新消息+状态变更，自适应间隔（活跃时快、空闲时慢）
  const startPolling = () => {
    // where 处理器快照：与原内联实现捕获「effect 那次渲染的 handler」同口径，轮询期间不随重渲染漂移
    const whereHandlers = whereHandlersRef.current;
    if (pollingTimerRef.current) {
      clearTimeout(pollingTimerRef.current);
    }
    let tickCount = 0;
    let currentInterval = 800; // 初始 800ms，快速catch-up
    logDbg('[chat] 🔄 启动轮询模式,自适应间隔(800ms→5s 空闲退避)');
    const doPoll = async () => {
      if (!conversationId || !userId) return;
      try {
        const user_id = useAuthStore.getState().user?.id;
        if (!user_id) return;

        const currentMessages = useMessagesStore.getState().messages;
        const lastKnownAt = currentMessages.length > 0
          ? new Date(currentMessages[currentMessages.length - 1].created_at).getTime()
          : 0;
        const cursor = Math.max(lastKnownAt, lastPeerMsgAtRef.current);

        // selfhost：单次 /api/poll 同时拿新消息+状态变更（须带 Bearer，此前漏带恒 401）；
        // legacy：/api/poll 不存在（此前恒 404），改走 PostgREST 增量查询两路并行。
        // status 游标限界回执流量，服务端 serverTime 为下一轮游标。
        let peerNew: any[] = [];
        let statusChanges: any[] = [];
        if (isSelfhost) {
          const res = await Taro.request({
            url: `${supabaseUrl}/api/poll`,
            method: 'POST',
            header: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${getSelfhostToken()}`,
            },
            data: {
              conversation_id: conversationId,
              since_iso: new Date(cursor - 2000).toISOString(),
              status_since_iso: statusCursorRef.current || undefined,
            },
          });
          const pollData = res.data?.data;
          peerNew = pollData?.newMessages ?? [];
          statusChanges = pollData?.statusChanges ?? [];
          if (pollData?.serverTime) statusCursorRef.current = pollData.serverTime;
        } else {
          const sinceIso = new Date(cursor - 2000).toISOString();
          const statusSince = statusCursorRef.current || undefined;
          const pollStartedAt = new Date().toISOString();
          [peerNew, statusChanges] = await Promise.all([
            messagesApi.listPeerMessagesSince(conversationId, user_id, sinceIso),
            messagesApi.listMyChangedMessages(conversationId, user_id, statusSince),
          ]);
          statusCursorRef.current = pollStartedAt;
        }

        if (peerNew.length > 0) {
          const knownIds = new Set(useMessagesStore.getState().messages.map((m) => m.id));
          const fresh = peerNew.filter((m) => !knownIds.has(m.id));
          if (fresh.length > 0) {
            const firstSentAt = new Date(fresh[0].created_at).getTime();
            logDbg('[chat] 轮询发现对方新消息:', fresh.length, '条, 接收延迟(ms):', Date.now() - firstSentAt);
            fresh.forEach((m) => {
              receiveMessage(m);
              lastPeerMsgAtRef.current = Math.max(lastPeerMsgAtRef.current, new Date(m.created_at).getTime());
              if (isWhereCommand(m)) {
                void whereHandlers?.handleWhereCommand(m);
              } else if (isWhereAck(m)) {
                void whereHandlers?.handleWhereAck(m);
              }
            });
            markAsRead(conversationId);
            currentInterval = 800; // 收到消息，重置为快速轮询
          }
        }

        // 状态变更：送达/已读/撤回
        if (statusChanges.length > 0) {
          const changeMap = new Map(statusChanges.map((m) => [m.id, m]));
          // statusChanges 含自己回执 + 对方撤回（见 backend /api/poll 与
          // listMyChangedMessages），合并时双方消息都认——只认自己会让
          // 对方撤回在 selfhost 轮询下永远不同步（旧缺陷）。
          let hasStatusChange = false;
          latestLoop: for (const cm of useMessagesStore.getState().messages) {
            const remote = changeMap.get(cm.id);
            if (remote && (remote.delivered_at !== cm.delivered_at || remote.read_at !== cm.read_at || remote.revoked_at !== cm.revoked_at)) {
              hasStatusChange = true;
              break latestLoop;
            }
          }
          if (hasStatusChange) {
            logDbg('[chat] 轮询检测到送达/已读/撤回状态变化');
            useMessagesStore.setState({
              messages: useMessagesStore.getState().messages.map((m) => {
                const remote = changeMap.get(m.id);
                return remote ? { ...m, delivered_at: remote.delivered_at, read_at: remote.read_at, revoked_at: remote.revoked_at } : m;
              }),
            });
          }
        }

        // 自适应退避：有变化保持 800ms；连续无变化逐级放宽 1.5s→3s→5s，
        // 空闲请求量从约 40 次/分钟降到约 12 次/分钟，收到消息立即回快速档。
        tickCount++;
        if (peerNew.length === 0 && statusChanges.length === 0) {
          if (tickCount >= 20) currentInterval = 5000;
          else if (tickCount >= 10) currentInterval = 3000;
          else if (tickCount >= 5) currentInterval = 1500;
        } else {
          tickCount = 0;
          currentInterval = 800;
        }
      } catch (e) {
        logErr('[chat] 轮询失败:', e);
      }
    };
    // 自适应间隔轮询
    const scheduleNext = () => {
      doPoll().finally(() => {
        pollingTimerRef.current = setTimeout(scheduleNext, currentInterval) as any;
      });
    };
    scheduleNext();
  };

  return { startPolling, stopPolling, whereHandlersRef };
}
