import Taro from '@tarojs/taro';
import { useEffect, useState } from 'react';
import { isSelfhost, supabase, supabaseUrl } from '@/supabase/client';
import { logDbg, logWarn } from './logger';

/**
 * 媒体签名 URL 前端解析层（selfhost 路径，开关默认关）。
 *
 * 开关：构建 env `VITE_MEDIA_SIGNED_URLS=1`（且 VITE_AUTH_BACKEND=selfhost）
 * 才启用；关闭时所有函数原样返回入参，行为与历史公开直链完全一致。
 *
 * 启用后：把历史 media_url（/api/storage/public/{bucket}/{path}）反解出
 * bucket+path，批量（30ms 窗口合并）经鉴权接口 POST /api/storage/sign
 * 换短时签名 URL，缓存到过期前 60 秒自动失效重换。换取失败回落原 URL
 * （双读兼容：后端 compat 模式下仍可读；enforce 模式下会 403 并打 warn，
 * 属部署配置错误而非静默降级）。
 *
 * 已接线：聊天图片气泡、语音播放、文件打开、头像（chat 行/chats 列表/
 * profile，经 components/signed-image）、会话列表缩略图。
 * 后端 MEDIA_SIGNING_MODE=enforce 前置条件已满足（前端开
 * VITE_MEDIA_SIGNED_URLS=1 发布后观察 compat 日志无无签名请求再切）。
 * legacy 模式下本层恒直通（Supabase storage 公开桶不在本项范围）。
 */

export const SIGNED_MEDIA_ENABLED =
  isSelfhost && ['1', 'true'].includes(String(import.meta.env.VITE_MEDIA_SIGNED_URLS ?? ''));

const PUBLIC_MARKER = '/api/storage/public/';
const REFRESH_MARGIN_SEC = 60;
const BATCH_WINDOW_MS = 30;

interface CacheEntry {
  url: string;
  exp: number; // 秒
}

const cache = new Map<string, CacheEntry>();

/** 登出/切账号时清空：签名 URL 在 TTL 内仍可读，不应跨账号残留 */
export function clearSignedMediaCache(): void {
  cache.clear();
}

/** 从 selfhost 公开直链反解 bucket+path；非该形态（legacy/外链/已签名）返回 null 直通。 */
export function parseSelfhostMediaUrl(raw: string): { bucket: string; path: string } | null {
  const at = raw.indexOf(PUBLIC_MARKER);
  if (at < 0) return null;
  const rest = raw.slice(at + PUBLIC_MARKER.length).split('?')[0].split('#')[0];
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  try {
    return {
      bucket: decodeURIComponent(rest.slice(0, slash)),
      path: rest.slice(slash + 1).split('/').map(decodeURIComponent).join('/'),
    };
  } catch {
    return null;
  }
}

function cacheKey(bucket: string, path: string): string {
  return `${bucket}\n${path}`;
}

function freshHit(bucket: string, path: string): string | null {
  const hit = cache.get(cacheKey(bucket, path));
  if (hit && hit.exp - REFRESH_MARGIN_SEC > Date.now() / 1000) return hit.url;
  return null;
}

interface Pending {
  bucket: string;
  path: string;
  resolve: (url: string | null) => void;
}

let pending: Pending[] = [];
let batchTimer: ReturnType<typeof setTimeout> | null = null;

async function flushBatch(): Promise<void> {
  batchTimer = null;
  const batch = pending;
  pending = [];
  // 同 bucket+path 去重，一次请求最多 100 项（后端上限），超出分片
  const uniq = new Map<string, Pending[]>();
  for (const p of batch) {
    const k = cacheKey(p.bucket, p.path);
    uniq.set(k, [...(uniq.get(k) ?? []), p]);
  }
  const items = [...uniq.values()].map((list) => ({ bucket: list[0].bucket, path: list[0].path }));
  try {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw new Error('无登录态');
    for (let i = 0; i < items.length; i += 100) {
      const chunk = items.slice(i, i + 100);
      const res = await Taro.request<{
        data?: { items?: Array<{ bucket: string; path: string; url: string; expiresAt: number }> };
        error?: string;
      }>({
        url: `${supabaseUrl}/api/storage/sign`,
        method: 'POST',
        header: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        data: { items: chunk },
        timeout: 15000,
      });
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(res.data?.error || `签名接口返回 ${res.statusCode}`);
      }
      for (const item of res.data?.data?.items ?? []) {
        // 后端返回相对 URL 时补齐基址（未配 PUBLIC_BASE_URL 的部署）
        const url = /^https?:\/\//i.test(item.url) ? item.url : `${supabaseUrl}${item.url}`;
        cache.set(cacheKey(item.bucket, item.path), { url, exp: item.expiresAt });
      }
    }
    logDbg(`[signed-media] 🔏 批量换签名 ${items.length} 项`);
  } catch (e) {
    logWarn('[signed-media] ⚠️ 换签名失败，回落原公开 URL（enforce 模式下将 403）:', e);
  }
  for (const [k, list] of uniq) {
    const hit = cache.get(k);
    const url = hit && hit.exp > Date.now() / 1000 ? hit.url : null;
    list.forEach((p) => p.resolve(url));
  }
}

function requestSigned(bucket: string, path: string): Promise<string | null> {
  return new Promise((resolve) => {
    pending.push({ bucket, path, resolve });
    if (!batchTimer) batchTimer = setTimeout(() => void flushBatch(), BATCH_WINDOW_MS);
  });
}

/**
 * 把一条 media_url 解析为可加载地址：开关关/非 selfhost 直链原样返回；
 * 开关开则换签名 URL（缓存命中直接返回），失败回落原 URL。
 */
export async function resolveMediaUrl(raw: string | null | undefined): Promise<string> {
  if (!raw) return '';
  if (!SIGNED_MEDIA_ENABLED) return raw;
  const parsed = parseSelfhostMediaUrl(raw);
  if (!parsed) return raw;
  const hit = freshHit(parsed.bucket, parsed.path);
  if (hit) return hit;
  const signed = await requestSigned(parsed.bucket, parsed.path);
  return signed ?? raw;
}

/**
 * React hook 版：开关关时同步返回原 URL（零行为变化）；开关开时先返回
 * 空串（调用方画占位，避免先拿无签名 URL 请求出 403 触发错误态），
 * 换到签名后返回签名 URL。过期前由下一次挂载/入参变化自然重换。
 */
export function useSignedMediaUrl(raw: string | null | undefined): string {
  const needsSigning = SIGNED_MEDIA_ENABLED && !!raw && !!parseSelfhostMediaUrl(raw);
  const [resolved, setResolved] = useState<string>(() => {
    if (!raw) return '';
    if (!needsSigning) return raw;
    const parsed = parseSelfhostMediaUrl(raw)!;
    return freshHit(parsed.bucket, parsed.path) ?? '';
  });
  useEffect(() => {
    if (!raw) {
      setResolved('');
      return;
    }
    if (!needsSigning) {
      setResolved(raw);
      return;
    }
    let alive = true;
    void resolveMediaUrl(raw).then((url) => {
      if (alive) setResolved(url);
    });
    return () => {
      alive = false;
    };
  }, [raw, needsSigning]);
  return resolved;
}
