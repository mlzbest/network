import Taro from '@tarojs/taro';
import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveMediaUrl } from '@/lib/signed-media';

/**
 * 语音播放（自 chat 页 index.tsx 原样抽出，语义不变）。
 * InnerAudioContext 在本 hook 内创建/销毁（原与录音器同在一个挂载 effect，
 * 两者无依赖，拆开后挂载时序等价）。
 */
export function useVoicePlayer() {
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const innerAudioContextRef = useRef<any>(null);

  useEffect(() => {
    if (Taro.getEnv() === Taro.ENV_TYPE.WEAPP) {
      innerAudioContextRef.current = Taro.createInnerAudioContext();
    }
    return () => {
      if (innerAudioContextRef.current) {
        innerAudioContextRef.current.destroy();
      }
    };
  }, []);


  // ⚠️ useCallback：被 renderMessageContent（语音分支）引用，而 renderMessageContent 又要
  //    作为 prop 传给 memo 化的消息行——引用不稳会让所有语音气泡重渲染。
  const playVoice = useCallback((messageId: string, url: string) => {
    if (!innerAudioContextRef.current) return;

    // 如果正在播放同一条,则暂停
    if (playingVoiceId === messageId) {
      innerAudioContextRef.current.pause();
      setPlayingVoiceId(null);
      return;
    }

    // 停止之前的播放
    if (playingVoiceId) {
      innerAudioContextRef.current.stop();
    }

    // 播放新语音（地址经签名解析：开关关直通，开关开换短时签名 URL）
    setPlayingVoiceId(messageId);
    void resolveMediaUrl(url).then((resolved) => {
      if (!innerAudioContextRef.current) return;
      innerAudioContextRef.current.src = resolved || url;
      innerAudioContextRef.current.play();
    });

    innerAudioContextRef.current.onEnded(() => {
      setPlayingVoiceId(null);
    });

    innerAudioContextRef.current.onError(() => {
      setPlayingVoiceId(null);
      Taro.showToast({ title: '播放失败', icon: 'none' });
    });
  }, [playingVoiceId]);
  return { playingVoiceId, playVoice };
}
