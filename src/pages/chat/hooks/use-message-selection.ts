import Taro from '@tarojs/taro';
import { useCallback, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { canRevoke } from '@/api/messages';
import type { Message } from '@/api/messages';
import { hasWechatAsr } from '@/lib/wechat-asr';
import { useThemeStore } from '@/store/theme-store';
import { logDbg, logErr } from '@/lib/logger';

interface UseMessageSelectionParams {
  messages: Message[];
  userId: string | undefined;
  nowTick: number;
  handleTranscribe: (msgId: string) => Promise<void>;
  setReplyTo: Dispatch<SetStateAction<Message | null>>;
  onFocusInput: () => void;
  onUserAction: () => void;
  deleteMessage: (messageId: string) => Promise<void>;
  revokeMessage: (messageId: string) => Promise<void>;
}

/**
 * 长按菜单 + 多选删除（自 chat 页 index.tsx 原样抽出，语义不变）。
 * forwardImageRef/quoteSummaryRef/startWhereWaitRef 随本 hook 返回：
 * 页面在对应函数定义后把最新实现挂到 ref 上（避 TDZ 的原有机制不变）。
 */
export function useMessageSelection({ messages, userId, nowTick, handleTranscribe, setReplyTo, onFocusInput, onUserAction, deleteMessage, revokeMessage }: UseMessageSelectionParams) {
  const [selectMode, setSelectMode] = useState(false); // 长按进入的多选删除模式
  const [selectedIds, setSelectedIds] = useState<string[]>([]); // 已勾选的消息id
  const longPressTimerRef = useRef<any>(null); // 长按计时器
  const pendingLongPressRef = useRef<string | null>(null); // 长按已触发但抬手click未消费的消息id
  const longPressFiredRef = useRef(false); // 本次触摸是否已触发长按
  // 长按图片消息时暂存其 media_url，供操作菜单「发送图片给朋友」转发用
  const longPressImageUrlRef = useRef('');


  // ===== 长按多选删除 =====
  const exitSelectMode = useCallback(() => {
    logDbg('[chat] 退出多选删除模式');
    setSelectMode(false);
    setSelectedIds([]);
  }, []);

  const toggleMessageSelect = useCallback((messageId: string) => {
    setSelectedIds((prev) => {
      const next = prev.includes(messageId)
        ? prev.filter((id) => id !== messageId)
        : [...prev, messageId];
      logDbg('[chat] 勾选消息:', messageId, '当前已选数量:', next.length);
      return next;
    });
  }, []);

  // 触摸开始:650ms后触发长按,弹出多选确认菜单。
  // 【防误触】手指移动超过10px(滚动/滑动)立即取消长按判定——
  // 之前500ms纯计时,滚动时手指在任何消息上停顿都会误弹菜单。
  const touchStartPosRef = useRef<{ x: number; y: number } | null>(null);
  // ⚠️ messages 的 ref 镜像：onMsgTouchStart 要作为 prop 传给 memo 化的消息行，
  //    若把 messages 放进依赖数组，每来一条新消息所有行的 touch 回调都会换引用 → memo 全失效。
  //    用 ref 读最新值，回调本身保持 useCallback([]) 稳定。
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  // ⚠️ handleForwardImage / handleRevoke 声明在本函数之后：依赖数组在渲染时立即求值，
  //    直接列进去会触发 TS2448（TDZ）。用 ref 持有最新引用，回调本身保持稳定。
  const forwardImageRef = useRef<(url: string) => void>(() => {});
  const revokeRef = useRef<(messageId: string) => void>(() => {});
  const quoteSummaryRef = useRef<(msg: Message) => string>(() => '');
  const startWhereWaitRef = useRef<() => void>(() => {});
  const onMsgTouchStart = useCallback((e: any, msgId: string) => {
    // 长按热区已收窄到气泡/勾选框,但事件仍会冒泡到行层——多选模式内
    // 点空白处只该退出多选,绝不能再弹操作菜单
    if (selectMode) return;
    pendingLongPressRef.current = null;
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    const t = e?.touches?.[0];
    touchStartPosRef.current = t ? { x: t.clientX, y: t.clientY } : null;
    longPressTimerRef.current = setTimeout(() => {
      // 长按达成后抬手仍会补发一次click,置pending标记供行内消费(多选未开启时也会被ScrollView兜底消费)
      pendingLongPressRef.current = 'longpress';
        logDbg('[chat] 长按消息触发,弹出操作菜单:', msgId);
      const target = messagesRef.current.find((m) => m.id === msgId);
      // 仅自己的、对方未读、发送2分钟内的消息提供「撤回」项（服务端条件UPDATE做最终兜底）
      void nowTick; // 依赖当前计时,确保倒计时到期后本闭包重建
      const revocable = !!target && target.sender_id === userId && canRevoke(target);
      // 图片消息长按额外提供「发送图片给朋友」转发项：把同一张已上传图片作为新消息再发一条
      const isImageMsg = !!target && target.content_type === 'image' && !!target.media_url;
      longPressImageUrlRef.current = isImageMsg ? (target?.media_url as string) : '';
      // 语音消息长按提供「转文字」：结果只存本机（见 voice-transcript-cache），对方不可见
      const isVoiceMsg = !!target && target.content_type === 'voice' && !!target.media_url;
      // 菜单文案随本机能力变化：免密插件可用时，历史语音当场转不了就说清「以后录的会自动转」，
      // 避免用户反复点同一个坏掉的云端通道。
      const transcribeLabel = hasWechatAsr() ? '转文字（限新录音）' : '转文字';
      const items = [
        '回复',
        ...(isImageMsg ? ['发送图片给朋友'] : []),
        ...(isVoiceMsg ? [transcribeLabel] : []),
        ...(revocable ? ['撤回'] : []),
        '多选删除消息',
      ];
      Taro.vibrateShort({ type: 'light' }).catch(() => {});
      Taro.showActionSheet({
        itemList: items,
        // 原生 ActionSheet 不吃 CSS 变量，按 systemTheme 选值（原生层只跟随系统，手动偏好不影响原生弹层底色）（=--popover-foreground 两套值）
        itemColor: useThemeStore.getState().systemTheme === 'dark' ? '#e4e4e7' : '#3f3f46',
        success: (res) => {
          const label = items[res.tapIndex];
          if (label === '回复') {
            // 进入引用回复：展示引用条并聚焦输入框
            if (target) {
              logDbg('[chat] 用户选择回复消息:', target.id);
              setReplyTo(target);
              onFocusInput();
            }
          } else if (label === '发送图片给朋友') {
            if (longPressImageUrlRef.current) {
              void forwardImageRef.current(longPressImageUrlRef.current);
            }
          } else if (label === transcribeLabel) {
            logDbg('[chat] 用户选择语音转文字:', msgId);
            void handleTranscribe(msgId);
          } else if (label === '撤回') {
            logDbg('[chat] 用户选择撤回消息:', msgId);
            revokeRef.current(msgId);
          } else if (label === '多选删除消息') {
            // 用户主动点菜单确认后才进入多选模式,此时不消费任何click,无需pending标记
            logDbg('[chat] 用户确认进入多选删除模式');
            setSelectMode(true);
          } else {
            logDbg('[chat] 用户取消,不进入任何模式');
          }
        },
        fail: () => {
          logDbg('[chat] ActionSheet被关闭,不进入任何模式');
        },
      });
    }, 650);
  }, [selectMode, userId, nowTick, handleTranscribe, setReplyTo, onFocusInput]);

  // ⚠️ 这两个是纯函数（只读 ref，不依赖任何 state），useCallback([]) 固定引用，
  //    否则消息行 memo 会因为 touch 回调每次换引用而全部失效。
  const onMsgTouchMove = useCallback((e: any) => {
    const start = touchStartPosRef.current;
    const t = e?.touches?.[0];
    if (!start || !t) return;
    const dx = Math.abs(t.clientX - start.x);
    const dy = Math.abs(t.clientY - start.y);
    if ((dx > 10 || dy > 10) && longPressTimerRef.current) {
      logDbg(`[chat] 手指移动(${Math.round(dx)},${Math.round(dy)}px),取消长按判定`);
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const onMsgTouchEnd = useCallback(() => {
    touchStartPosRef.current = null;
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  // 多选模式下点击消息行:切换勾选。
  // 【根因】小程序/Taro里子元素onClick默认继续冒泡到ScrollView,
  // 会被ScrollView的"点空白退出多选"逻辑误判并exitSelectMode,
  // 表现为"刚勾上第2条就自动取消"。必须显式stopPropagation阻断冒泡。
  const lastToggleRef = useRef<{ id: string; time: number }>({ id: '', time: 0 });
  const onMsgTapInSelectMode = useCallback((messageId: string, e?: any) => {
    // 关键:无论后续走哪条分支,先阻断向ScrollView的冒泡
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    if (!selectMode) return;
    // 长按刚触发(弹菜单)的消息,其抬手补发的click直接消费掉,不进入toggle逻辑。
    // 同步复位longPressFiredRef,防止其它层再次误判。
    if (pendingLongPressRef.current !== null) {
      pendingLongPressRef.current = null;
      longPressFiredRef.current = false;
      logDbg('[chat] 消费长按后的误触click:', messageId);
      return;
    }
    // 一次物理触摸可能派发多次click(行内+残留),400ms同id去重作为最后防线。
    const now = Date.now();
    if (lastToggleRef.current.id === messageId && now - lastToggleRef.current.time < 400) {
      logDbg('[chat] 同一消息400ms内重复toggle,已去重:', messageId);
      return;
    }
    lastToggleRef.current = { id: messageId, time: now };
    logDbg('[chat] 点击消息行,切换勾选(已阻断冒泡):', messageId);
    toggleMessageSelect(messageId);
  }, [selectMode, toggleMessageSelect]);

  // 全选/取消全选
  const handleToggleSelectAll = () => {
    if (selectedIds.length === messages.length) {
      logDbg('[chat] 取消全选');
      setSelectedIds([]);
    } else {
      logDbg('[chat] 全选消息,数量:', messages.length);
      setSelectedIds(messages.map((m) => m.id));
    }
  };

  // 删除已勾选的消息(软删除,仅自己视图消失)。
  // 【防误删】点删除先弹二次确认,避免多选模式下顺手点错直接删掉。
  const handleDeleteSelected = () => {
    if (selectedIds.length === 0) {
      Taro.showToast({ title: '请先选择消息', icon: 'none' });
      return;
    }
    const count = selectedIds.length;
    logDbg('[chat] 点击删除按钮,弹出二次确认,数量:', count);
    Taro.showModal({
      title: '确认删除',
      content: `确定删除选中的 ${count} 条消息吗？仅从你的记录中移除。`,
      confirmText: '删除',
      // 原生 Modal 不吃 CSS 变量：浅色保留原红，深色提亮一档（=--destructive 深色值）
      confirmColor: useThemeStore.getState().systemTheme === 'dark' ? '#f87171' : '#e64340',
      success: async (res) => {
        if (!res.confirm) {
          logDbg('[chat] 用户取消删除');
          return;
        }
        logDbg('[chat] 确认删除选中消息,数量:', count);
        try {
          Taro.showLoading({ title: '删除中...', mask: true });
          for (const id of selectedIds) {
            await deleteMessage(id);
          }
          Taro.hideLoading();
          Taro.showToast({ title: `已删除${count}条`, icon: 'success', duration: 1200 });
          exitSelectMode();
          onUserAction(); // 用户操作，重置120秒计时起点
        } catch (e) {
          try { Taro.hideLoading(); } catch (_) {}
          logErr('[chat] 删除选中消息失败:', e);
          Taro.showToast({ title: (e as Error).message || '删除失败', icon: 'none' });
        }
      },
      fail: () => {
        logDbg('[chat] 确认弹窗打开失败');
      },
    });
  };

  // 撤回自己发送且对方未读的消息(二次确认后执行,双方替换为撤回占位)
  const handleRevoke = useCallback((messageId: string) => {
    Taro.showModal({
      title: '撤回消息',
      content: '仅可撤回对方未读的消息，撤回后双方均不可见。',
      confirmText: '撤回',
      // 原生 Modal 不吃 CSS 变量：浅色保留原红，深色提亮一档（=--destructive 深色值）
      confirmColor: useThemeStore.getState().systemTheme === 'dark' ? '#f87171' : '#e64340',
      success: async (res) => {
        if (!res.confirm) return;
        try {
          await revokeMessage(messageId);
          logDbg('[chat] 消息撤回成功:', messageId);
          Taro.showToast({ title: '已撤回', icon: 'success', duration: 1200 });
          onUserAction(); // 用户操作，重置120秒计时起点
        } catch (e) {
          logErr('[chat] 撤回消息失败:', e);
          Taro.showToast({ title: (e as Error).message || '撤回失败', icon: 'none' });
        }
      },
    });
  }, [revokeMessage, onUserAction]);
  // 把最新实现挂到 ref 上（onMsgTouchStart 通过 ref 调用，避免依赖数组 TDZ）
  revokeRef.current = handleRevoke;
  return {
    selectMode, selectedIds, exitSelectMode, toggleMessageSelect,
    onMsgTouchStart, onMsgTouchMove, onMsgTouchEnd, onMsgTapInSelectMode,
    handleToggleSelectAll, handleDeleteSelected,
    pendingLongPressRef, longPressFiredRef,
    forwardImageRef, quoteSummaryRef, startWhereWaitRef,
  };
}
