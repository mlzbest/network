import Taro from '@tarojs/taro';
import { useEffect, useRef, useState } from 'react';

/**
 * 输入草稿（自 chat 页 index.tsx 原样抽出，语义不变）。
 * 按「用户+会话」存本地：切会话/被守卫踢回/切后台不丢，发送清空即删。
 */
export function useChatDraft(userId: string | undefined, conversationId: string) {
  const [inputValue, setInputValue] = useState('');
  // 输入草稿按「用户+会话」存本地：切会话/被守卫踢回/切后台不丢，发送清空即删。
  const draftKey = userId && conversationId ? `chat_draft_${userId}_${conversationId}` : '';
  const draftHydratedRef = useRef('');
  useEffect(() => {
    if (!draftKey || draftHydratedRef.current === draftKey) return;
    draftHydratedRef.current = draftKey;
    try {
      const saved = Taro.getStorageSync(draftKey);
      if (typeof saved === 'string' && saved) {
        setInputValue((prev) => (prev ? prev : saved));
      }
    } catch { /* ignore */ }
  }, [draftKey]);
  useEffect(() => {
    if (!draftKey || draftHydratedRef.current !== draftKey) return;
    const timer = setTimeout(() => {
      try {
        if (inputValue) Taro.setStorageSync(draftKey, inputValue);
        else Taro.removeStorageSync(draftKey);
      } catch { /* ignore */ }
    }, 400);
    return () => clearTimeout(timer);
  }, [inputValue, draftKey]);
  return { inputValue, setInputValue };
}
