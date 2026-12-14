import Taro from '@tarojs/taro';
import { isSelfhost, supabaseUrl } from '@/supabase/client';
import { getSelfhostToken } from '@/supabase/selfhost-client';

/**
 * 账号注销 + 数据导出（selfhost 后端 /api/auth/export、/api/auth/delete-account）。
 * legacy 模式无对应后端接口，明确抛错由 UI 提示，不假装成功。
 */

async function accountRequest<T>(
  path: string,
  method: 'GET' | 'POST',
  body?: Record<string, unknown>,
): Promise<T> {
  if (!isSelfhost) {
    throw new Error('当前后端模式暂不支持此功能，请切换到自建后端后重试');
  }
  const res = await Taro.request({
    url: `${supabaseUrl.replace(/\/+$/, '')}${path}`,
    method: method as any,
    header: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getSelfhostToken()}`,
    },
    data: body as any,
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

/** 导出本人全部数据（资料/消息/位置/步数/登录事件），返回 JSON 文本。 */
export async function exportMyData(): Promise<string> {
  const data = await accountRequest<unknown>('/api/auth/export', 'GET');
  return JSON.stringify(data, null, 2);
}

/**
 * 注销账号（后端匿名化：资料/位置/步数/登录事件清除，对方会话记录保留
 * 但发送者匿名化，全部登录态失效）。密码账号必须验密码；
 * 微信建号无密码账号靠 confirm 标记 + UI 二次确认。
 */
export async function deleteMyAccount(password: string): Promise<void> {
  await accountRequest('/api/auth/delete-account', 'POST', {
    password,
    confirm: 'DELETE_ACCOUNT',
  });
}
