import { create } from 'zustand';
import Taro from '@tarojs/taro';
import { logDbg } from '../lib/logger';

/**
 * 主题状态（深色模式基础设施）。
 *
 * - preference：用户偏好 system/light/dark，持久化到本地存储（设备级设置，
 *   不绑账号、换账号不串；登出也不清，见 auth-store 登出清理清单不含本 key）。
 * - resolved：实际生效的 light/dark（preference=system 时取系统主题）。
 * - 渲染侧分工：system 时页面根节点不加 class，靠 app.css 的
 *   @media (prefers-color-scheme: dark) 零 JS 跟随；手动 light/dark 时根节点加
 *   .theme-light/.theme-dark 重定义 token（更近祖先继承压过媒体查询）。
 * - 模块加载即同步读缓存初始化，首帧渲染前 preference/resolved 已确定，无闪烁；
 *   app.tsx 模块顶层调 initTheme() 注册系统主题变化监听（幂等）。
 */

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const THEME_PREFERENCE_KEY = 'theme-preference';

function readPreference(): ThemePreference {
  try {
    const v = Taro.getStorageSync(THEME_PREFERENCE_KEY);
    return v === 'light' || v === 'dark' || v === 'system' ? v : 'system';
  } catch {
    return 'system';
  }
}

function writePreference(p: ThemePreference): void {
  try {
    Taro.setStorageSync(THEME_PREFERENCE_KEY, p);
  } catch {
    // 静默失败：本次会话内仍生效，仅不持久化
  }
}

/**
 * 同步读系统主题。H5 走 matchMedia；小程序走 getAppBaseInfo().theme
 * （需 app.config darkmode: true 才有值），再回退 getSystemInfoSync().theme。
 * 全部 try/catch + typeof 门控：H5 端 Taro 同步 API 可能不存在或抛错。
 */
function readSystemTheme(): ResolvedTheme {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
  } catch {
    // 继续走 Taro 路径
  }
  try {
    const taro = Taro as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>;
    for (const api of ['getAppBaseInfo', 'getSystemInfoSync']) {
      const fn = taro[api];
      if (typeof fn !== 'function') continue;
      const r = fn.call(Taro) as { theme?: unknown } | null;
      if (r?.theme === 'dark' || r?.theme === 'light') return r.theme;
    }
  } catch {
    // 读不到系统主题时回退浅色（与历史单主题行为一致）
  }
  return 'light';
}

function resolveTheme(preference: ThemePreference, systemTheme: ResolvedTheme): ResolvedTheme {
  return preference === 'system' ? systemTheme : preference;
}

/**
 * H5 端同步 documentElement：data-theme 恒为 resolved（供 JS/CSS 选择器读），
 * class 仅手动偏好时挂 .theme-dark/.theme-light，system 时移除、交给媒体查询。
 * 小程序端无 document，直接跳过（页面根 class 由 useThemeClass 负责）。
 */
function applyH5Document(preference: ThemePreference, resolved: ResolvedTheme): void {
  try {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const el = document.documentElement;
    el.dataset.theme = resolved;
    el.classList.toggle('theme-dark', preference === 'dark');
    el.classList.toggle('theme-light', preference === 'light');
    el.style.colorScheme = resolved;
  } catch {
    // DOM 不可用时静默，页面根 class 仍生效
  }
}

interface ThemeState {
  preference: ThemePreference;
  systemTheme: ResolvedTheme;
  resolved: ResolvedTheme;
  setPreference: (p: ThemePreference) => void;
  /** 系统主题变化回调（initTheme 注册的监听调用，业务勿直接调） */
  setSystemTheme: (t: ResolvedTheme) => void;
}

const initialPreference = readPreference();
const initialSystemTheme = readSystemTheme();

export const useThemeStore = create<ThemeState>((set, get) => ({
  preference: initialPreference,
  systemTheme: initialSystemTheme,
  resolved: resolveTheme(initialPreference, initialSystemTheme),
  setPreference: (p) => {
    writePreference(p);
    const resolved = resolveTheme(p, get().systemTheme);
    set({ preference: p, resolved });
    applyH5Document(p, resolved);
    logDbg(`[theme] 🎨 外观偏好 → ${p}（生效 ${resolved}）`);
  },
  setSystemTheme: (t) => {
    const { preference } = get();
    const resolved = resolveTheme(preference, t);
    set({ systemTheme: t, resolved });
    applyH5Document(preference, resolved);
    logDbg(`[theme] 🎨 系统主题 → ${t}（偏好 ${preference}，生效 ${resolved}）`);
  },
}));

// 模块加载即同步落 H5 documentElement，首帧前确定，避免深色用户开屏闪白
applyH5Document(initialPreference, resolveTheme(initialPreference, initialSystemTheme));

let themeInitialized = false;

/**
 * 注册系统主题变化监听（app.tsx 模块顶层调用，幂等）：
 * - 小程序：Taro.onThemeChange（API 不存在/抛错时 try/catch 兜底，
 *   此时系统切换靠冷启动 readSystemTheme + CSS 媒体查询跟随）；
 * - H5：matchMedia('(prefers-color-scheme: dark)') change 监听。
 * preference=system 时 resolved 随系统更新；手动偏好时只更新 systemTheme 备查。
 */
export function initTheme(): void {
  if (themeInitialized) return;
  themeInitialized = true;
  const { preference, resolved } = useThemeStore.getState();
  applyH5Document(preference, resolved);
  logDbg(`[theme] 🎨 主题初始化 preference=${preference} resolved=${resolved}`);

  try {
    const onThemeChange = (
      Taro as unknown as Record<string, ((cb: (res: { theme?: unknown }) => void) => void) | undefined>
    ).onThemeChange;
    if (typeof onThemeChange === 'function') {
      onThemeChange.call(Taro, (res) => {
        if (res?.theme === 'dark' || res?.theme === 'light') {
          useThemeStore.getState().setSystemTheme(res.theme);
        }
      });
    }
  } catch (e) {
    logDbg('[theme] ⚠️ onThemeChange 注册失败，系统切换靠媒体查询/冷启动跟随:', e);
  }

  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const onChange = (e: { matches: boolean }) =>
        useThemeStore.getState().setSystemTheme(e.matches ? 'dark' : 'light');
      if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
      else if (typeof mq.addListener === 'function') mq.addListener(onChange);
    }
  } catch (e) {
    logDbg('[theme] ⚠️ matchMedia 监听注册失败:', e);
  }
}

/** 页面根节点 class：手动偏好才挂，system 时为空串（CSS 媒体查询接管） */
export function useThemeClass(): string {
  const preference = useThemeStore((s) => s.preference);
  return preference === 'dark' ? 'theme-dark' : preference === 'light' ? 'theme-light' : '';
}

/** 实际生效主题，供 JS 颜色消费者（canvas/map 绘制色、原生 API 配色等）按主题选色 */
export function useResolvedTheme(): ResolvedTheme {
  return useThemeStore((s) => s.resolved);
}
