import Taro from '@tarojs/taro';
import { useCallback, useEffect, useState } from 'react';
import type { MutableRefObject } from 'react';
import { transcribeVoice } from '@/api/asr';
import type { Message } from '@/api/messages';
import { hasWechatAsr } from '@/lib/wechat-asr';
import { readTranscript, readTranscripts, writeTranscript } from '@/lib/voice-transcript-cache';
import {
  TRANSCRIPT_FONT_LABEL,
  readExpandedIds,
  readTranscriptFontScale,
  writeExpandedIds,
  writeTranscriptFontScale,
} from '@/lib/transcript-ui-prefs';
import type { TranscriptFontScale } from '@/lib/transcript-ui-prefs';
import { logDbg, logWarn } from '@/lib/logger';

interface UseVoiceTranscriptParams {
  messages: Message[];
  userId: string | undefined;
  genRef: MutableRefObject<number>;
  onUserAction: () => void;
}

/**
 * 语音转文字（自 chat 页 index.tsx 原样抽出，语义不变）：
 * 识别/展开收起/字号/复制降级/冷启动 hydrate，结果只存本机缓存。
 */
export function useVoiceTranscript({ messages, userId, genRef, onUserAction }: UseVoiceTranscriptParams) {
  // ===== 语音转文字（仅本机可见，结果落本地缓存，不写回 messages）=====
  /** 已识别出的文字：msgId → text（含冷启动从缓存 hydrate 的历史结果） */
  const [transcripts, setTranscripts] = useState<Record<string, string>>({});
  /** 正在识别的消息 id（同一时刻只允许一条在跑，避免连点重复请求） */
  const [transcribingId, setTranscribingId] = useState<string | null>(null);
  /** 已展开转写文本的消息 id 集合（默认折叠，点一下才显示；用户手动开合过则跨会话记忆） */
  const [expandedTranscripts, setExpandedTranscripts] = useState<Set<string>>(new Set());
  /** 转写正文字号档位（全局偏好，进页时从本地读一次） */
  const [transcriptFont, setTranscriptFont] = useState<TranscriptFontScale>('base');
  /** 剪贴板被拒时的降级：页面内可选中文本弹层内容（非空即显示） */
  const [transcriptCopyText, setTranscriptCopyText] = useState('');
  // 转写块的字号是全局偏好：进页读一次（useState 初值只在挂载时取，此处用 effect 兼容热重载场景）
  useEffect(() => {
    setTranscriptFont(readTranscriptFontScale());
  }, []);
  // ===== 语音转文字：识别 / 展开收起 / 冷启动 hydrate =====
  /**
   * 点「转文字」：先查本地缓存（命中即秒开展开），未命中才请求云函数。
   * 结果只写本机缓存，**绝不写回 messages.content**——那条字段对语音消息存的是时长串
   * `[12s]`，会话列表摘要要靠它算「[语音] 0:12」，改写会直接砸掉时长显示。
   */
  const handleTranscribe = useCallback(async (msgId: string) => {
    const target = messages.find((m) => m.id === msgId);
    const url = target?.media_url;
    if (!url) {
      Taro.showToast({ title: '这条语音还没有上传完成', icon: 'none' });
      return;
    }
    const gen = genRef.current;
    // 已有结果：只做展开/收起切换，不再发请求
    const cached = transcripts[msgId] || readTranscript(userId, msgId);
    if (cached) {
      logDbg('[chat] 🎙️ 转文字命中缓存，直接切换展开:', msgId);
      if (!transcripts[msgId]) setTranscripts((prev) => ({ ...prev, [msgId]: cached }));
      setExpandedTranscripts((prev) => {
        const next = new Set(prev);
        if (next.has(msgId)) next.delete(msgId);
        else next.add(msgId);
        return next;
      });
      onUserAction();
      return;
    }
    if (transcribingId) {
      Taro.showToast({ title: '上一条还在识别中，稍等一下', icon: 'none' });
      return;
    }

    // 免密插件只能识别「正在录的音频」，识别不了已入库的历史语音。
    // 本机有插件能力时先给一句诚实说明，避免用户反复点同一个坏掉的云端通道。
    if (hasWechatAsr()) {
      Taro.showModal({
        title: '这条语音暂时转不了',
        content: '微信同声传译只能在录音当场识别，已经发出的语音（含对方发来的）无法回头转写。以后你录的每条语音都会自动带上文字。',
        showCancel: false,
        confirmText: '知道了',
      }).catch(() => {});
      onUserAction();
      return;
    }

    logDbg('[chat] 🎙️ 开始语音识别:', msgId);
    // 重试场景：先清掉上一次的失败文案，避免展开块里残留「⚠️」被误认成结果
    setTranscripts((prev) => {
      if (!prev[msgId]) return prev;
      const next = { ...prev };
      delete next[msgId];
      return next;
    });
    setTranscribingId(msgId);
    setExpandedTranscripts((prev) => new Set(prev).add(msgId));
    onUserAction();
    try {
      const text = await transcribeVoice(url);
      // 代次已变（用户离开/页面重建）→ 丢弃回包，不污染新实例
      if (genRef.current !== gen) {
        logDbg('[chat] 🎙️ 识别回包已过代次，丢弃');
        return;
      }
      if (!text) {
        setExpandedTranscripts((prev) => {
          const next = new Set(prev);
          next.delete(msgId);
          return next;
        });
        Taro.showToast({ title: '没听清内容，再试试别条？', icon: 'none' });
        return;
      }
      setTranscripts((prev) => ({ ...prev, [msgId]: text }));
      writeTranscript(userId, msgId, text);
      logDbg(`[chat] ✅ 语音识别完成: ${text.length} 字`);
    } catch (e) {
      if (genRef.current !== gen) return;
      const message = e instanceof Error ? e.message : '识别失败，请重试';
      logWarn('[chat] ⚠️ 语音识别失败:', message);
      // 失败时保留展开块，在里面显示错误文案 + 重试入口，比一闪而过的 toast 更好读
      setTranscripts((prev) => ({ ...prev, [msgId]: `⚠️ ${message}` }));
      setExpandedTranscripts((prev) => new Set(prev).add(msgId));
    } finally {
      if (genRef.current === gen) setTranscribingId(null);
    }
  }, [messages, transcripts, transcribingId, userId, genRef, onUserAction]);

  /**
   * 折叠/展开某条语音的转写文本。
   * `remember` 为真表示这是**用户主动**的开合（区别于免密识别成功后的默认展开），
   * 只有主动操作才写入记忆，避免把系统行为当成用户偏好带到下次进入会话。
   */
  const toggleTranscript = useCallback((msgId: string, remember = true) => {
    setExpandedTranscripts((prev) => {
      const next = new Set(prev);
      if (next.has(msgId)) next.delete(msgId);
      else next.add(msgId);
      if (remember) writeExpandedIds(userId, next);
      return next;
    });
    onUserAction();
  }, [userId, onUserAction]);

  /** 字号档位切换：点击即循环「小 → 标准 → 大」，落本地后全局生效 */
  const cycleTranscriptFont = useCallback(() => {
    const order: TranscriptFontScale[] = ['sm', 'base', 'lg'];
    const idx = order.indexOf(transcriptFont);
    const next = order[(idx + 1) % order.length];
    setTranscriptFont(next);
    writeTranscriptFontScale(next);
    Taro.showToast({ title: `字号已设为${TRANSCRIPT_FONT_LABEL[next]}`, icon: 'none' });
    onUserAction();
  }, [transcriptFont, onUserAction]);

  /**
   * 复制转写文本。真机常见 errno 112（隐私指引未声明「读取剪贴板」），
   * 被拒时不静默失败，而是降级打开页面内 `<Text selectable>` 弹层让用户长按手动复制
   * ——与 ping 页结论复制、批量诊断复制同款兜底。
   */
  const copyTranscript = useCallback((text: string) => {
    const pure = text.replace(/^⚠️\s*/, '');
    if (!pure) return;
    Taro.setClipboardData({
      data: pure,
      success: () => {
        logDbg('[chat] 📋 转写文本已复制');
        Taro.showToast({ title: '已复制文字', icon: 'success' });
      },
      fail: (err) => {
        logDbg('[chat] setClipboardData fail:', err, '→ 打开可选中文本降级弹层');
        setTranscriptCopyText(pure);
      },
    });
    onUserAction();
  }, [onUserAction]);

  // 冷启动 hydrate：把本会话语音消息里已缓存的转写一次性读出来备好
  // （默认仍折叠，只是数据先到位，点开展开时无需等网络）
  useEffect(() => {
    if (!userId || messages.length === 0) return;
    const voiceIds = messages.filter((m) => m.content_type === 'voice').map((m) => m.id);
    if (voiceIds.length === 0) return;
    const map = readTranscripts(userId, voiceIds);
    const known = Object.keys(map);
    if (known.length === 0) return;
    setTranscripts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of known) {
        if (!next[id]) {
          next[id] = map[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    // 展开记忆只恢复「仍然有效」的 id：与本次 hydrate 出的转写取交集，
    // 顺带让已删除/撤回消息的残留记录自然淘汰，不必额外清理。
    const remembered = readExpandedIds(userId);
    if (remembered.size > 0) {
      const valid = new Set(known.filter((id) => remembered.has(id)));
      if (valid.size > 0) {
        setExpandedTranscripts((prev) => {
          const next = new Set(prev);
          valid.forEach((id) => next.add(id));
          return next;
        });
        logDbg(`[chat] ⚡ 已恢复 ${valid.size} 条语音转写的展开状态`);
      }
    }
    logDbg(`[chat] ⚡ 已从本地缓存 hydrate ${known.length}/${voiceIds.length} 条语音转写`);
  }, [userId, messages]);

  /**
   * 录音期免密识别结果落位：写入转写表并默认展开。
   * 不写展开记忆——系统行为不是用户偏好（原 handleUploadVoice 内同款语义）。
   */
  const applyAsrTranscript = useCallback((msgId: string, text: string) => {
    setTranscripts((prev) => ({ ...prev, [msgId]: text }));
    setExpandedTranscripts((prev) => new Set(prev).add(msgId));
  }, []);

  return {
    transcripts, transcribingId, expandedTranscripts, transcriptFont,
    transcriptCopyText, setTranscriptCopyText,
    handleTranscribe, toggleTranscript, cycleTranscriptFont, copyTranscript,
    applyAsrTranscript,
  };
}
