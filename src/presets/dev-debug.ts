import Taro from '@tarojs/taro';
import { logDbg, logErr } from '@/lib/logger';

/**
 * 小程序调试工具
 * 在开发版/体验版自动开启调试模式
 * 支持微信小程序
 */
export function devDebug() {
  const env = Taro.getEnv();
  if (env === Taro.ENV_TYPE.WEAPP) {
    try {
      const accountInfo = Taro.getAccountInfoSync();
      const envVersion = accountInfo.miniProgram.envVersion;
      logDbg('[Debug] envVersion:', envVersion);

      if (envVersion !== 'release') {
        Taro.setEnableDebug({ enableDebug: true });
      }
    } catch (error) {
      logErr('[Debug] 开启调试模式失败:', error);
    }
  }
}
