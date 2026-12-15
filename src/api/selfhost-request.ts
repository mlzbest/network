import Taro from '@tarojs/taro';
import { isSelfhost, supabaseUrl } from '@/supabase/client';
import { getSelfhostToken } from '@/supabase/selfhost-client';

/**
 * selfhost 专用端点（/api/conversation-prefs、/api/messages/search 等）
 * 的统一请求口：Bearer 鉴权 + { data, error } 解包 + 错误文案归一化。
 * legacy 冻结：新能力只做 selfhost，legacy 下直接抛错由调用方降级
 * （隐藏入口），不假装成功、也不做本地存储双写（两套语义必然漂移）。
 */
export async function selfhostRequest<T>(
  path: string,
  method: 'GET' | 'POST',
  body?: Record<string, unknown>,
): Promise<T> {
  if (!isSelfhost) {
    throw new Error('当前后端模式暂不支持此功能');
  }
  const res = await Taro.request({
    url: `${supabaseUrl.replace(/\/+$/, '')}${path}`,
    method: method as any,
    header: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getSelfhostToken()}`,
    },
    data: body as any,
    timeout: 15000,
  });
  const payload = (res.data ?? {}) as any;
  if (res.statusCode >= 400) {
    throw new Error(
      (typeof payload?.error === 'string' ? payload.error : payload?.error?.message)
        || `请求失败(${res.statusCode})`,
    );
  }
  return payload?.data as T;
}
