import { useCallback, useEffect, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { readRecentEmojis, pushRecentEmoji } from '@/lib/recent-emojis';
import { logDbg } from '@/lib/logger';

interface UseEmojiPanelParams {
  userId: string | undefined;
  inputValue: string;
  setInputValue: Dispatch<SetStateAction<string>>;
  inputSelection: number | null;
  setInputSelection: Dispatch<SetStateAction<number | null>>;
  onUserAction: () => void;
}

/**
 * 表情面板状态 + 最近表情 + 表情插入（自 chat 页 index.tsx 原样抽出，语义不变）。
 * 面板本体 JSX 与键盘/面板互斥开合仍在页面（与键盘预算同一处补偿）。
 */
export function useEmojiPanel({ userId, inputValue, setInputValue, inputSelection, setInputSelection, onUserAction }: UseEmojiPanelParams) {
  const [showEmojiPanel, setShowEmojiPanel] = useState(false);
  /**
   * 最近使用过的表情（最新的在前，最多 6 个 = 面板顶部一行）。
   * ⚠️ 按 uid 隔离存储（见 `@/lib/recent-emojis`）：表情使用习惯是个人数据，
   *    换账号后看到上一个人的最近表情属于串号。
   * ⚠️ 初值给空数组而不是同步读存储：`user` 在首帧可能还没就绪，
   *    真正的 hydrate 放在下方依赖 `user?.id` 的 effect 里。
   */
  const [recentEmojis, setRecentEmojis] = useState<string[]>([]);
  // 最近表情按 uid 隔离：必须等 user 就绪后再读，否则读到的是空 key 下的记录。
  // ⚠️ 依赖 user?.id 而不是空数组：冷启动时 user 由过渡态切到真实账号会换 id，
  //    此时要重新 hydrate，否则会一直显示上一个账号的最近表情。
  useEffect(() => {
    const list = readRecentEmojis(userId);
    setRecentEmojis(list);
    logDbg(`[chat] 😊 最近表情已加载: ${list.length} 个`);
  }, [userId]);
  /**
   * 表情面板点击：**只把表情插入输入框，不直接发送**（用户要求）。
   * ⚠️ 旧实现是点一下立刻 `sendMessage(..., 'emoji')` 发出去，用户反馈「选表情就发出去了」——
   *    表情应当和打字一样先进入输入框，由用户自己决定什么时候按发送。
   * ⚠️ 插入位置取光标处（`selectionStart`），没有光标信息时追加到末尾；
   *    插入后把光标移到表情之后，连续点多个表情能按顺序接上。
   * ⚠️ 不关闭面板：用户通常要连选几个表情，关掉就得重新点开。
   */
  const onPickEmoji = useCallback((emoji: string) => {
    logDbg(`[chat] 😊 表情面板选中: ${emoji}`);
    const prev = inputValue;
    const pos = typeof inputSelection === 'number' ? inputSelection : prev.length;
    const next = prev.slice(0, pos) + emoji + prev.slice(pos);
    setInputValue(next);
    setInputSelection(pos + emoji.length);
    onUserAction(); // 用户操作，重置120秒计时起点
    // 记入「最近使用」：pushRecentEmoji 直接返回更新后的完整列表，省一次读存储。
    // ⚠️ 不 await、不 try/catch：本地存储失败不该影响「表情已插入输入框」这个主流程。
    const updated = pushRecentEmoji(userId, emoji);
    setRecentEmojis(updated);
    logDbg(`[chat] 表情已插入输入框: ${emoji}（长度 ${prev.length} → ${next.length}），最近表情 ${updated.length} 个`);
  }, [inputValue, inputSelection, userId, onUserAction]);
  return { showEmojiPanel, setShowEmojiPanel, recentEmojis, onPickEmoji };
}
