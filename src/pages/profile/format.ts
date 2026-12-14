/**
 * profile 页纯函数/版本解析（自 index.tsx 抽出，低风险拆分第一步）：
 * 显示名、首字、关于版本号真源解析。无 hooks/JSX；resolveAppVersion 只读
 * Taro 账号信息且自带环境门控，行为与原内联实现一致。
 */
import Taro from '@tarojs/taro';
import { formatVersionLabel } from '@/lib/app-release';
import { logWarn } from '@/lib/logger';

export function getDisplayName(user: { user_metadata?: { nickname?: string; username?: string } } | null): string {
  const meta = user?.user_metadata ?? {};
  return meta.nickname || meta.username || '微信用户';
}

export function getInitial(name: string): string {
  return name.charAt(0) || '?';
}

/**
 * 「关于」里的版本号真源解析（按可信度从高到低取第一个可用值）：
 * ① 微信小程序后台的**实际发布版本号** —— `getAccountInfoSync().miniProgram.version`
 *    （仅正式版返回，形如 `64`；开发版与体验版该字段为空字符串）
 * ② 兜底 `APP_RELEASE_VERSION`（构建期注入，真源是 src/lib/app-release.ts 的 CHANGELOG
 *    顶部条目，由 config/app-version.cjs 解析并同步到 package.json）。
 * ⚠️ 为什么不直接用 package.json 的 version：那个值历史上长期停在脚手架占位、从不递增。
 *    现在它由构建脚本自动对齐 CHANGELOG，所以两者等价；前端统一读注入常量，避免运行时
 *    依赖文件读取。正式版仍以微信回包为准。
 * ⚠️ 展示格式统一走 `formatVersionLabel`（大写 V + 纯数字发布序号，如 `V64`）——
 *    与更新日志条目同源同格式，避免两处前缀/大小写不一致。
 * ⚠️ Taro 类型里 miniProgram 只有 appId/envVersion/version 三字段，真机透传的其它字段
 *    需先断言再取用。
 *
 * ⚠️ **必须先按环境门控，不能只靠 try/catch**（H5 预览实测踩过）：
 *    `Taro.getAccountInfoSync()` 在 H5 端**返回 rejected Promise**（errMsg:
 *    `getAccountInfoSync:fail 暂时不支持 API`），同步 try/catch **捕不到**，
 *    会冒成 `unhandledrejection` → 控制台 `Uncaught Object`。
 *    与 `getMenuButtonBoundingClientRect` 是同一类坑（见 AGENTS.md 自绘导航栏条目），
 *    统一做法：先用 `Taro.getEnv() === Taro.ENV_TYPE.WEAPP` 门控，非小程序端直接走兜底分支。
 */
export function resolveAppVersion(): { text: string; source: string; raw: string } {
  const fallback = { text: formatVersionLabel(APP_RELEASE_VERSION), source: '构建版本', raw: APP_RELEASE_VERSION };
  // 非微信小程序端（H5 预览 / 其它端）没有账号信息接口，直接兜底，避免 rejected Promise 冒成未捕获异常
  if (Taro.getEnv() !== Taro.ENV_TYPE.WEAPP) return fallback;
  try {
    const info = Taro.getAccountInfoSync();
    const mp = info?.miniProgram as { appId?: string; envVersion?: string; version?: string } | undefined;
    const envVersion = mp?.envVersion ?? '';
    const released = (mp?.version ?? '').trim();
    if (released) return { text: formatVersionLabel(released), source: '微信正式版', raw: released };
    return {
      text: formatVersionLabel(APP_RELEASE_VERSION),
      source: envVersion === 'develop' ? '开发版(构建版本)' : '构建版本',
      raw: APP_RELEASE_VERSION,
    };
  } catch (e) {
    logWarn('[profile] 读取小程序账号信息失败，版本号回退发布版本常量:', e);
    return fallback;
  }
}
