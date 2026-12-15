import Taro from '@tarojs/taro';
import { useCallback, useEffect, useRef, useState } from 'react';
import { uploadToSupabase, publicMediaUrl } from '@/lib/upload';
import { startWechatAsr, hasWechatAsr } from '@/lib/wechat-asr';
import type { WechatAsrSession } from '@/lib/wechat-asr';
import { logDbg, logWarn, logErr } from '@/lib/logger';

interface UseVoiceRecorderParams {
  conversationId: string;
  sendMessage: (conversationId: string, content: string, contentType?: 'voice', mediaUrl?: string) => Promise<unknown>;
  fetchMessages: (conversationId: string) => Promise<void>;
  onUserAction: () => void;
  onFocusInput: () => void;
  onAsrTranscript: (mediaUrl: string, text: string) => void;
}

/**
 * 录音 + 语音上传发送（自 chat 页 index.tsx 原样抽出，语义不变）：
 * 格式降级 wav/m4a/mp3、回包实际格式校正、同声传译免密识别句柄。
 */
export function useVoiceRecorder({ conversationId, sendMessage, fetchMessages, onUserAction, onFocusInput, onAsrTranscript }: UseVoiceRecorderParams) {
  const [isRecording, setIsRecording] = useState(false);
  const [recordingDuration, setRecordingDuration] = useState(0);
  const recorderManagerRef = useRef<any>(null);
  /**
   * 录音格式降级档位（onError 只注册一次，必须用 ref 承载跨回调状态）：
   * 0 = wav 优先（百度原生接受，PCM 无编码兼容问题）
   * 1 = 本机 wav 不可用 → m4a
   * 2 = m4a 也不可用/被忽略 → mp3（保底能发出去，但百度不接受 mp3，仅影响转文字）
   */
  const formatTierRef = useRef(0);
  /** 当前录音器实际使用的格式：onError 降级与上传扩展名反解都以此为准 */
  const recordFormatRef = useRef<'wav' | 'm4a' | 'mp3'>('wav');
  // 本次录音的「微信同声传译」识别句柄（免密通道）：录音开始时创建、onStop 时取最终文本落本机缓存。
  // 用 ref 而非 state——识别中间结果不参与渲染，避免每次回调都触发整列表重绘。
  const wechatAsrRef = useRef<WechatAsrSession | null>(null);
  const recordingTimerRef = useRef<any>(null);

  useEffect(() => {
    if (Taro.getEnv() === Taro.ENV_TYPE.WEAPP) {
      recorderManagerRef.current = Taro.getRecorderManager();

      recorderManagerRef.current.onStop((res: any) => {
        setIsRecording(false);
        setRecordingDuration(0);
        if (recordingTimerRef.current) {
          clearInterval(recordingTimerRef.current);
        }

        // ⚠️ 「无法发送语音」的直接根因之一：部分机型/基础库在极短录音、或录音被系统
        // 打断时 onStop 回包 tempFilePath 为空串。旧代码不做任何校验，直接把空路径丢给
        // 上传函数 → readFile fail → 用户只看到一句「发送失败」。这里显式拦截并给出
        // 可读原因，同时打日志留证。
        const rawPath = typeof res?.tempFilePath === 'string' ? res.tempFilePath : '';
        logDbg(`[chat] 🎙️ 录音结束: path=${rawPath || '(空)'} duration=${res?.duration ?? '?'}ms`);
        if (!rawPath) {
          logWarn('[chat] ⚠️ onStop 未返回音频文件路径，终止发送');
          Taro.showToast({ title: '没录到声音，请按住再说', icon: 'none' });
          return;
        }

        // **以微信实际回包的文件名为准**（决定性一步）：部分安卓机型会**忽略** start 里请求的
        // `format:'m4a'`，回包仍是 xxx.mp3。若继续按启动参数命名成 .m4a，云函数拿到的就是
        // 「扩展名 m4a、内容 mp3」的假 m4a —— 百度识别必然报格式错误，用户永远转不出文字。
        // 取路径末段并剥掉查询串（形如 `http://tmp/xxx.mp3?token=` 时 split('.').pop() 会脏）。
        const baseName = decodeURIComponent(rawPath.split(/[?#]/)[0].split('/').pop() || '');
        const realExt = /\.([a-z0-9]{2,4})$/i.exec(baseName)?.[1]?.toLowerCase() || '';
        const uploadPath = rawPath;
        if (realExt === 'wav' || realExt === 'm4a' || realExt === 'mp3') {
          if (realExt !== recordFormatRef.current) {
            logWarn(
              `[chat] ⚠️ 录音回包实际格式(${realExt})与启动请求(${recordFormatRef.current})不一致，按实际格式命名`,
            );
            recordFormatRef.current = realExt;
          }
        } else if (realExt) {
          // 未知后缀（如部分机型回 .aac/.amr）：保留原判定并打日志，避免把非法扩展名写进存储路径
          logWarn(`[chat] ⚠️ 录音回包后缀(${realExt})不在支持列表，仍按启动格式(${recordFormatRef.current})命名`);
        }

        // 先取走本次录音的免密识别结果（同声传译插件），再交给上传流程。
        // 必须在 handleUploadVoice 之前 finish()：插件 stop 后还会补发最后一包，
        // 但为不阻塞发送我们只取当前累计值——漏掉半句可接受，卡住发送不可接受。
        const asrText = wechatAsrRef.current ? wechatAsrRef.current.finish() : '';
        wechatAsrRef.current = null;

        // 上传语音文件
        handleUploadVoice(uploadPath, res.duration ?? 0, asrText);
      });

      recorderManagerRef.current.onError((err: any) => {
        const errMsg = String(err?.errMsg || err?.message || err || '');
        logErr(`[chat] ❌ 录音错误: ${errMsg}`);
        setIsRecording(false);
        setRecordingDuration(0);
        // 录音失败时同步撤掉识别会话，避免残留句柄把上一句文本误配到下一条消息
        if (wechatAsrRef.current) {
          wechatAsrRef.current.finish();
          wechatAsrRef.current = null;
        }
        // 安全隐藏loading(可能未显示)
        try { Taro.hideLoading(); } catch {}
        // 机型兼容：部分基础库不支持当前请求的编码（start 不抛异常、只在录音阶段报
        // invalid format）。按 wav → m4a → mp3 逐级降档，用户重新按住即可。
        // ⚠️ 必须用 ref 而不是闭包变量——onError 只注册一次，闭包里的标记不会随新录音重置。
        // 已到最低档 mp3 还报错就是真故障，不再误导用户「换个格式试试」。
        const TIERS: Array<'wav' | 'm4a' | 'mp3'> = ['wav', 'm4a', 'mp3'];
        const curIdx = TIERS.indexOf(recordFormatRef.current);
        if (/format|codec|m4a|wav/i.test(errMsg) && curIdx >= 0 && curIdx < TIERS.length - 1) {
          const nextFmt = TIERS[curIdx + 1];
          formatTierRef.current = curIdx + 1;
          logWarn(`[chat] 🎙️ 本机不支持 ${recordFormatRef.current} 录音，后续改用 ${nextFmt}（mp3 仅影响转文字，不影响发送）`);
          Taro.showToast({ title: `本机型不支持该音频格式，已切换，请重新按住录音`, icon: 'none', duration: 2500 });
          return;
        }
        Taro.showToast({ title: '录音失败', icon: 'none' });
      });
    }

  }, []);

  const handleUploadVoice = async (tempFilePath: string, duration: number, asrText = '') => {
    if (!conversationId) return;
    // 本次语音在列表里的消息 id：识别文本要按它落本机缓存，供「转文字」秒开。
    // 走 store 返回值拿不到（sendMessage 在 store 内部生成 tempId），故发送后从 messages 里
    // 按 media_url 反查——上传成功即 publicUrl 唯一，不会撞车。
    let voiceMediaUrl = '';
    try {
      Taro.showLoading({ title: '发送中...' });

      // 构造 MiniProgramFileInput 对象。**扩展名/MIME 必须跟真实录音格式一致**：
      // 存储路径按 name 的扩展名生成，云函数 handleAsr 也据此（并结合字节嗅探）判定百度识别的
      // format 字段（百度只接受 pcm/wav/amr/m4a）。硬编码会与「onError 降级 mp3」「机型忽略
      // format 请求」冲突——把 mp3 存成 .m4a 后播放与识别都因容器/编码不符而失败。
      // 扩展名取 recordFormatRef：onStop 已用**微信实际回包的文件名**校正过它（部分安卓机型会
      // 忽略 start 请求的 m4a、实际回 mp3），所以这里就是本次音频的真实容器。
      // 不在此处再从 tempFilePath 反解后缀：路径可能带查询串，split('.').pop() 会得到脏后缀。
      const realExt = recordFormatRef.current; // 'wav' | 'm4a' | 'mp3'（已按实际回包校正）
      if (!tempFilePath.toLowerCase().split(/[?#]/)[0].endsWith(`.${realExt}`)) {
        logWarn(`[chat] ⚠️ 录音回包路径与期望格式(${realExt})不匹配，仍按已校正格式命名: ${tempFilePath}`);
      }
      const audioMime = realExt === 'mp3' ? 'audio/mpeg' : realExt === 'wav' ? 'audio/wav' : 'audio/mp4';
      const file = {
        name: `voice-${Date.now()}.${realExt}`,
        type: audioMime,
        size: 0, // 小程序环境不需要 size
        tempFilePath,
      };

      // 使用统一的上传函数(自动处理小程序/Web环境)
      logDbg(`[chat] 🎙️ 语音开始上传: file=${file.name} mime=${file.type} src=${tempFilePath}`);
      const result = await uploadToSupabase(file, { bucket: 'chat-media' });

      if (!result.success) {
        logErr(`[chat] ❌ 语音上传失败: ${String(result.error)} path=${file.name}`);
        throw new Error(result.error || '上传失败');
      }
      logDbg(`[chat] ✅ 语音已存入 chat-media: ${String(result.data?.path)}`);

      // 获取公开 URL
      const publicUrl = publicMediaUrl('chat-media', result.data.path);
      voiceMediaUrl = publicUrl;

      // 发送消息
      await sendMessage(conversationId, `[${Math.ceil(duration / 1000)}s]`, 'voice', publicUrl);
      onUserAction(); // 用户操作，重置120秒计时起点
      // 发送后刷新列表(滚底由 messages.length 变化 effect 统一处理)
      await fetchMessages(conversationId);
      logDbg('[chat] 语音消息发送完成,列表已刷新,交由自动滚底 effect 跟随最新消息');

      // 免密通道（微信同声传译）的识别结果：交页面按 media_url 反查消息行后
      // 落本机缓存（只写本机，绝不进 messages.content；语义见页面 onAsrTranscript）。
      if (asrText && voiceMediaUrl) {
        onAsrTranscript(voiceMediaUrl, asrText);
      }

      Taro.hideLoading();
      Taro.showToast({ title: '发送成功', icon: 'success' });
      // 发送后保持焦点
      onFocusInput();
    } catch (e: any) {
      logErr('上传语音失败:', e);
      // 安全隐藏loading(可能未显示)
      try { Taro.hideLoading(); } catch {}
      Taro.showToast({ title: e.message || '发送失败', icon: 'none' });
    }
  };

  const onStartRecording = useCallback(() => {
    if (isRecording) return;

    if (Taro.getEnv() !== Taro.ENV_TYPE.WEAPP) {
      Taro.showToast({ title: '请在小程序中使用', icon: 'none' });
      return;
    }

    setIsRecording(true);
    setRecordingDuration(0);

    // 启动计时器
    recordingTimerRef.current = setInterval(() => {
      setRecordingDuration((prev) => prev + 1);
    }, 1000);

    // 开始录音。**首选 wav**：百度短语音识别只接受 pcm/wav/amr/m4a，而 m4a 还额外要求
    // AAC-LC + CBR 24000-96000 + brand mp42:0；真机日志实测部分安卓机型会**忽略**
    // `format:'m4a'` 请求、实际回包 mp3（云函数拿到 ctype=audio/mpeg），这类语音无论怎么
    // 命名都送不进百度 → 用户永远看到 415。wav 是 PCM 无编码分支，微信 RecorderManager
    // 与百度两侧都原生支持，是唯一能绕开该死结的容器。
    // 代价如实说明：wav 体积大（16000Hz×16bit×60s ≈ 1.9MB），但远小于云端 8MB 上限。
    // 机型兼容兜底：少数基础库不支持 wav，逐级降档 wav → m4a → mp3，
    // 保证「发得出去」永远优先于「转得了文字」。
    const FORMAT_TIERS: Array<'wav' | 'm4a' | 'mp3'> = ['wav', 'm4a', 'mp3'];
    const startRecorder = (fmt: 'wav' | 'm4a' | 'mp3') => {
      recordFormatRef.current = fmt;
      logDbg(`[chat] 🎙️ 录音器启动: format=${fmt} rate=16000 ch=1 bitrate=48000`);
      recorderManagerRef.current.start({
        duration: 60000, // 最长60秒
        sampleRate: 16000,
        numberOfChannels: 1,
        encodeBitRate: 48000,
        format: fmt,
      });
    };
    // onError 已把本机判定为高档格式不可用 → 直接从更低档起步，不再重复撞墙
    let tier = Math.min(formatTierRef.current, FORMAT_TIERS.length - 1);
    let started = false;
    let lastErr: unknown = null;
    while (tier < FORMAT_TIERS.length && !started) {
      try {
        startRecorder(FORMAT_TIERS[tier]);
        formatTierRef.current = tier;
        started = true;
      } catch (e) {
        lastErr = e;
        logWarn(`[chat] ⚠️ ${FORMAT_TIERS[tier]} 启动录音器失败，尝试降档:`, e);
        tier += 1;
      }
    }
    if (!started) {
      logErr('[chat] ❌ 所有录音格式均启动失败:', lastErr);
      setIsRecording(false);
      if (recordingTimerRef.current) {
        clearInterval(recordingTimerRef.current);
        recordingTimerRef.current = null;
      }
      Taro.showToast({ title: '录音启动失败', icon: 'none' });
    }

    // 同步启动「微信同声传译」免密识别：必须在 start 之后调用，插件靠录音器的音频流工作。
    // 拿不到插件（未配 APPID / 未授权）时返回 null，静默跳过——语音照常发送，
    // 只是这条没有现成文本，长按仍可按需走云端识别（需已配置 Key）。
    wechatAsrRef.current = startWechatAsr(recorderManagerRef.current);
    if (!wechatAsrRef.current && hasWechatAsr()) {
      logDbg('[chat] 🎙️ 本次录音未能启动免密识别，将仅保存语音不预转文字');
    }

    // 安全显示toast(可能因权限问题失败)
    try {
      Taro.showToast({ title: '正在录音...', icon: 'none', duration: 60000 });
    } catch {}
  }, [isRecording]);

  const onStopRecording = useCallback(() => {
    if (!isRecording) return;
    if (recordingTimerRef.current) {
      clearInterval(recordingTimerRef.current);
    }
    recorderManagerRef.current.stop();
    Taro.hideToast();
  }, [isRecording]);

  const onSendVoice = useCallback(() => {
    logDbg('[chat] 语音按钮被点击, isRecording:', isRecording);
    if (isRecording) {
      onStopRecording();
    } else {
      onStartRecording();
    }
  }, [isRecording, onStopRecording, onStartRecording]);
  return { isRecording, recordingDuration, onStopRecording, onSendVoice };
}
