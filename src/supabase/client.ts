/**
 * 客户端入口（双栈：legacy / selfhost）。
 *
 *  - `legacy`（默认）：Meoo Cloud Supabase 网关。账号体系是「用户名 + 密码 +
 *    `{username}@meoo.local` 占位邮箱」，历史数据 / RLS / Storage / Realtime
 *    都在这条栈上。
 *  - `selfhost`：自建 Node + Postgres 后端（backend/ 目录），经
 *    `selfhost-client.ts` 适配成同一 Supabase 形状，业务代码零改动。
 *
 * 历史上的 WorkBuddy Cloud（`VITE_AUTH_BACKEND=cloud`）分支已删除：其 signUp
 * 强制 OTP、无法承载纯账密注册，从未真正启用。旧 env 若仍写 `cloud`，这里
 * 回落 legacy 并 warn，避免误切后整站不可用。承载层（functions-cloud/）是
 * 独立的外部能力网关（ASR / SMTP / 诊断 / 逆地理），不受影响：仍通过
 * `VITE_CLOUD_FN_BASE_URL` 调用，未配置时回落 `${supabaseUrl}/functions/v1/*`。
 *
 * 平台差异：weapp 构建里 `@supabase/supabase-js` 被 alias 成 `supabase-wechat-js`
 * （见 config/index.ts），会自动使用 wx.request / wx storage / wx.connectSocket，
 * 因此这里无需手写小程序 polyfill；`realtime-socket-patch.ts` 也会重新生效。
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from './types';
import { selfhostClient } from './selfhost-client';

declare global {
  interface ImportMetaEnv {
    readonly VITE_SUPABASE_URL?: string;
    readonly VITE_SUPABASE_ANON_KEY?: string;
    readonly VITE_ONEDAY_APP_ID?: string;
    readonly VITE_SUPABASE_AUTH_STORAGE_KEY?: string;
    /**
     * 鉴权后端选择：
     *  - `legacy`（默认）：Meoo Cloud Supabase 网关，支持「用户名 + 密码」注册/登录
     *  - `selfhost`：自建 Node + Postgres 后端（backend/ 目录），彻底脱离 Meoo Cloud
     *  - `cloud`：已删除的历史值，运行时回落 legacy 并 warn
     */
    readonly VITE_AUTH_BACKEND?: 'legacy' | 'selfhost' | 'cloud';
    /** selfhost 模式下后端 API 根地址（如 http://localhost:4000 或生产域名） */
    readonly VITE_SELFHOST_API_BASE?: string;
    /**
     * Task #8/#9：承载层网关 URL（TCB / Cloudflare Workers 部署后填入）。
     * 配置后 4 类外部依赖能力（ASR / SMTP 找回密码 / 网络诊断 / 逆地理）
     * 走承载层，未配置时各调用点自动回落到 `${supabaseUrl}/functions/v1/*`。
     */
    readonly VITE_CLOUD_FN_BASE_URL?: string;
    /** selfhost 媒体签名 URL 前端开关：'1'/'true' 启用，默认关（见 lib/signed-media.ts） */
    readonly VITE_MEDIA_SIGNED_URLS?: string;
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }
}

function requirePublicEnv(value: string | undefined, name: string): string {
  if (!value) {
    throw new Error(`[Meoo Cloud] Missing environment variable: ${name}`);
  }
  return value;
}

/** 当前鉴权后端。旧值 `cloud` 已删除，回落 legacy 并 warn。 */
export const AUTH_BACKEND: 'legacy' | 'selfhost' = (() => {
  const raw = import.meta.env.VITE_AUTH_BACKEND as string | undefined;
  if (raw === 'selfhost') return 'selfhost';
  if (raw && raw !== 'legacy') {
    console.warn(
      `[client] VITE_AUTH_BACKEND=${raw} 已不支持（cloud 分支已删除），回落 legacy。`,
    );
  }
  return 'legacy';
})();

export const isSelfhost = AUTH_BACKEND === 'selfhost';

// ─── 兼容导出：旧业务文件仍 import 这些，保持签名不变 ───────────────────────
// ⚠️ 这里必须取旧的 VITE_SUPABASE_URL / ANON_KEY：`supabaseUrl` 同时是承载层
// 未配置时 `/functions/v1/*` 的回落基础，指向别的域名会让 ASR / 找回密码等
// 能力打到不存在的路径上。
// selfhost 模式下这些 legacy 变量无需存在（整条链路走自建后端），给占位空串。
export const projectUrlId = isSelfhost
  ? ''
  : requirePublicEnv(import.meta.env.VITE_ONEDAY_APP_ID, 'VITE_ONEDAY_APP_ID');

export const supabaseUrl = isSelfhost
  ? (import.meta.env.VITE_SELFHOST_API_BASE ?? '')
  : requirePublicEnv(import.meta.env.VITE_SUPABASE_URL, 'VITE_SUPABASE_URL');

export const supabaseAnonKey = isSelfhost
  ? ''
  : requirePublicEnv(import.meta.env.VITE_SUPABASE_ANON_KEY, 'VITE_SUPABASE_ANON_KEY');

const supabaseAuthStorageKey = import.meta.env.VITE_SUPABASE_AUTH_STORAGE_KEY;

export function getSupabaseUrl(): string {
  return supabaseUrl;
}

// ─── Task #8/#9：承载层 URL 解析（优先 VITE_CLOUD_FN_BASE_URL，回落旧网关）──────

/** TCB 承载层网关根（尾部无斜杠），未配置时返回 null */
export function getCloudFnBaseUrl(): string | null {
  const raw = import.meta.env.VITE_CLOUD_FN_BASE_URL;
  return raw ? raw.replace(/\/+$/, '') : null;
}

/**
 * 解析某类承载层能力的调用 URL：
 *  - 已配置 VITE_CLOUD_FN_BASE_URL → `${base}/${fnName}`
 *  - 未配置 → 回落到旧的 `${supabaseUrl}/functions/v1/${legacyFnName}`
 */
export function resolveCloudFnUrl(fnName: string, legacyFnName: string): string {
  const base = getCloudFnBaseUrl();
  if (base) return `${base}/${fnName}`;
  return `${supabaseUrl}/functions/v1/${legacyFnName}`;
}

// ─── legacy 模式：真实 SupabaseClient ───────────────────────────────────────

/**
 * 构造 Meoo Cloud Supabase 客户端。
 *
 * `OneDay-App-Id` 是网关的必需头：**缺了它 `/auth/v1/signup` 会返回空 400**
 * （实测），加上后 `{username}@meoo.local` + 密码注册、`grant_type=password`
 * 登录、`user_metadata.username` 写入 profiles 全部正常。supabase-js 的
 * `global.headers` 会同时作用到 auth / rest / storage / functions 四类请求。
 */
function createLegacyClient(): SupabaseClient<Database> {
  return createClient<Database>(supabaseUrl, supabaseAnonKey, {
    global: {
      headers: { 'OneDay-App-Id': projectUrlId },
    },
    auth: {
      autoRefreshToken: true,
      persistSession: true,
      detectSessionInUrl: false,
      ...(supabaseAuthStorageKey ? { storageKey: supabaseAuthStorageKey } : {}),
    },
  });
}

/**
 * 业务统一入口。legacy 下是真 SupabaseClient（含完整 Realtime），
 * selfhost 下是自建后端适配器（cast 成同一类型，业务代码零改动）。
 */
export const supabase: SupabaseClient<Database> = isSelfhost
  ? (selfhostClient as unknown as SupabaseClient<Database>)
  : createLegacyClient();
