import Taro from '@tarojs/taro';
import type { Profile } from '@/api/profiles';
import { sanitizeProfileRow } from './profile-sanitize';
import { logDbg, logWarn } from './logger';

/**
 * 用户资料的纯持久层：只负责把「id → 资料」映射读写到本地存储。
 * 业务判断（命中/补拉/去重）全部在 src/store/profiles-store.ts，这里不做任何逻辑。
 */

const CACHE_KEY = 'chat_profile_cache_v1';
/** 上次登录用户 id：与 auth-store 的 chat_last_uid_v1 同值，用于按账号隔离资料缓存 */
const LAST_UID_KEY = 'chat_last_uid_v1';

type ProfileMap = Record<string, Profile>;

/**
 * 模块级 memo：冷启动时 auth-store（拼过渡 user）与 profiles-store（hydrate byId）
 * 先后各读一次同一份缓存，旧实现两次同步读盘 + 两次全表 sanitize。
 * memo 带 uid 归属：归属与当前（上次）登录用户不一致即失效重读，
 * 登出 clearProfileCache / 落盘 persistProfileCache 同步更新，防切账号串号。
 * ⚠️ 返回的 map 与 memo 同引用，调用方只读（profiles-store upsert 走新对象合并，
 * 不原地改 byId），禁止原地 mutate 后指望落盘。
 */
let memo: { uid: string; map: ProfileMap } | null = null;

function readLastUid(): string {
  try {
    return Taro.getStorageSync(LAST_UID_KEY) || '';
  } catch {
    return '';
  }
}

/** 同步读取本地资料缓存（异常/无数据返回空对象）。
 * 缓存按账号隔离：若缓存归属的用户 ≠ 当前（或上次）登录用户，
 * 直接视为空——防止换账号冷启动时 hydrate 到别人的资料导致串号。 */
export function loadProfileCache(): ProfileMap {
  const currentUid = readLastUid();
  if (!currentUid) return {};
  if (memo && memo.uid === currentUid) return memo.map;
  try {
    const wrapper = Taro.getStorageSync(CACHE_KEY);
    // 兼容旧格式（裸 map，未按账号隔离）：无法判定归属，宁可丢弃也不冒串号风险
    if (!wrapper || typeof wrapper !== 'object' || !('uid' in wrapper)) {
      memo = { uid: currentUid, map: {} };
      return memo.map;
    }
    const { uid, map } = wrapper as { uid: string; map: ProfileMap };
    if (!uid || uid !== currentUid) {
      logDbg(`[profile-cache] ⚠️ 缓存归属(${uid.slice(0, 8)})≠当前用户(${currentUid.slice(0, 8)})，丢弃防串号`);
      memo = { uid: currentUid, map: {} };
      return memo.map;
    }
    if (map && typeof map === 'object') {
      // 存量缓存可能含旧版写入的敏感列，读时剥离
      const clean: ProfileMap = {};
      for (const [id, row] of Object.entries(map)) {
        if (row && typeof row === 'object') clean[id] = sanitizeProfileRow(row as any) as Profile;
      }
      memo = { uid: currentUid, map: clean };
      return memo.map;
    }
  } catch (e) {
    logWarn('[profile-cache] 读取缓存失败:', e);
    return {};
  }
  memo = { uid: currentUid, map: {} };
  return memo.map;
}

/** 整表覆盖写入（由 store 在完成合并后调用），静默失败不阻塞主流程。
 * 成功/失败都打日志——此前"每次进页都要等网络"的排查关键就在于写入是否真的落盘。 */
export function persistProfileCache(map: ProfileMap): void {
  const uid = readLastUid();
  if (!uid) return; // 登出后不落盘，防旧资料以空归属复活
  try {
    const clean: ProfileMap = {};
    for (const [id, row] of Object.entries(map)) clean[id] = sanitizeProfileRow(row as any) as Profile;
    Taro.setStorageSync(CACHE_KEY, { uid, map: clean });
    // 落盘成功同步刷新 memo：后续 load 直接命中新表，不再读盘
    memo = { uid, map: clean };
    logDbg(`[profile-cache] 💾 资料缓存已落盘 ${Object.keys(map).length} 份（归属用户: ${uid.slice(0, 8) || '未知'}）`);
  } catch (e) {
    logWarn('[profile-cache] ❌ 写入缓存失败（下次冷启动将无法秒出，需等网络）:', e);
  }
}

/** 登出时清空 */
export function clearProfileCache(): void {
  memo = null; // 登出/切账号失效，防旧账号资料经 memo 复活
  try {
    Taro.removeStorageSync(CACHE_KEY);
    logDbg('[profile-cache] 🧹 资料缓存已清空（登出）');
  } catch (e) {
    logWarn('[profile-cache] 清空缓存失败:', e);
  }
}
