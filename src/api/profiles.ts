import { supabase } from '@/supabase/client';
import type { Database } from '@/supabase/types';
import { takeSecretEntry } from '@/lib/secret-entry';
import { logDbg, logWarn } from '../lib/logger';

export {
  reportLastLocation,
  backfillLocationHistory,
  resolvePlaceName,
  listAllLocationHistory,
  backfillLocationNames,
  reportLoginLocation,
  listLocationHistoryBetween,
  summarizeLocationHistory,
  pickLastLocation,
} from './profiles-location';
export type { LocationHistoryRow, LocationHistorySummary } from './profiles-location';

export type Profile = Database['public']['Tables']['profiles']['Row'];

/**
 * profiles 公开列清单（与 migration 20261212_213000 的列级 GRANT 对齐）。
 * 禁止 select('*')：email/openid/unionid/recovery_* 已收回客户端 SELECT 权限，
 * select('*') 会被 PostgREST 整单拒绝。email 仅在本人资料场景单独查询。
 */
export const PROFILE_PUBLIC_COLUMNS =
  'id,username,nickname,avatar_url,created_at,hide_presence,last_active_at,last_lat,last_lng,last_location_at,last_login_at,last_logout_at,last_seen_boundary_at,presence_at,presence_state';

/** 获取所有用户资料（用于用户列表选人发起聊天） */
export async function listProfiles(): Promise<Profile[]> {
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select(PROFILE_PUBLIC_COLUMNS)
      .order('created_at', { ascending: false });
    if (error) {
      logWarn('查询用户列表失败，降级为空数组:', error.message);
      return [];
    }
    return (data ?? []) as unknown as Profile[];
  } catch (err) {
    // 云服务不可用(502/网络错误)时降级处理
    logWarn('查询用户列表异常，降级为空数组:', err);
    return [];
  }
}

/**
 * 按 id 批量拉取资料的唯一网络出口。
 * 注意：本函数只负责"打网络拿数据"，缓存与去重由 src/store/profiles-store.ts 统一负责，
 * 业务侧请调用 store 的 ensure/refresh，不要直接用这里的结果自行维护状态。
 */
export async function fetchProfilesByIds(ids: string[], force = false): Promise<Profile[]> {
  const uniq = Array.from(new Set(ids.filter(Boolean)));
  if (uniq.length === 0) return [];
  const { data, error } = await supabase
    .from('profiles')
    .select(PROFILE_PUBLIC_COLUMNS)
    .in('id', uniq);
  if (error) throw new Error(`查询用户资料失败: ${error.message}`);
  logDbg(`[profiles] 🌐 拉取 ${data?.length ?? 0}/${uniq.length} 份资料${force ? '（强制刷新）' : ''}`);
  return (data ?? []) as unknown as Profile[];
}

/**
 * 按用户名精确查一份资料（隐藏命令 `check <用户名> ...` 的入口）。
 *
 * profiles.username 有唯一约束且基础资料允许所有登录用户读；位置/在线
 * 私有列由后端按会话关系剥离（陌生账号读不到、会话对方可读）。
 * 查不到返回 null（而不是抛错）——命令通道要把「用户不存在」当成一种正常结果展示，
 * 抛错会让页面弹 toast，而隐藏命令的语义是「把结果打在结果区里」。
 */
export async function fetchProfileByUsername(username: string): Promise<Profile | null> {
  const name = username.trim();
  if (!name) return null;
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select(PROFILE_PUBLIC_COLUMNS)
      .eq('username', name)
      .limit(1);
    if (error) {
      logWarn('[profiles] 按用户名查询失败:', error.message);
      return null;
    }
    return (data?.[0] ?? null) as unknown as Profile | null;
  } catch (err) {
    logWarn('[profiles] 按用户名查询异常:', err);
    return null;
  }
}

/** 更新自己的资料（昵称、头像、在线状态可见性；邮箱走 auth.updateEmail 两步验证，客户端无写权限） */
export async function updateProfile(
  id: string,
  input: { nickname?: string; avatar_url?: string; hide_presence?: boolean },
): Promise<Profile> {
  const { data, error } = await supabase
    .from('profiles')
    .update(input)
    .eq('id', id)
    .select(PROFILE_PUBLIC_COLUMNS)
    .single();
  if (error) throw new Error(`更新资料失败: ${error.message}`);
  if (!data) throw new Error('更新资料失败：可能被 RLS 策略拦截');
  return data as unknown as Profile;
}

// 记录登录/下线时间的节流窗口：onAuthStateChange 在冷启动 getSession、
// INITIAL_SESSION、TOKEN_REFRESHED 等场景会多次触发，同一账号 60 秒内只写一次库。
// 之所以从 5 分钟缩短到 60 秒：为了「实时感知」——登录后约 1 分钟内即可被对方看到，
// 同时仍足以吸收 token 刷新风暴，不会打爆数据库。
const LOGIN_THROTTLE_MS = 60 * 1000;
let lastLoginRecordedAt = 0;
let lastLoginRecordedUid = '';

/**
 * 「本进程内是否已为某账号记过一次上线」的闸门。
 *
 * 【为什么需要】用户口径是「打开小程序就算上线一次」，而冷启动恢复会话
 * （`INITIAL_SESSION` / `getSession`）正是「打开小程序」这个动作本身。
 * 但同一进程内 token 刷新、切后台回前台也会反复触发 auth 回调，
 * 若每次都计数，「上线次数」会退化成「设备保活次数」。
 *
 * 所以口径定为：**每个进程生命周期内，每个账号最多计 1 次冷启动上线**。
 * 用户杀掉小程序再打开 = 新进程 = 再计 1 次，符合「打开一次算一次」的直觉。
 *
 * ⚠️ 与 `api/auth.ts` 的 `countedUids` 是**两个不同维度**的闸门，不能合并：
 *    - `countedUids`：防「同一次登录被 getSession + INITIAL_SESSION 双回调算两次」
 *    - 本闸门：防「同一进程内 token 刷新/切后台被算成多次上线」
 *    前者在 SIGNED_OUT 时清空，后者只在进程重启时自然清空。
 */
const coldStartCountedUids = new Set<string>();

/**
 * 把 profiles 的登录相关字段按「是否暗号进入」写库，并 `.select()` 回读校验受影响行。
 * 拆成私有函数的原因：冷启动恢复会话时 INITIAL_SESSION 与 getSession 会几乎同时回调，
 * 若两处各自 UPDATE + INSERT，同一笔暗号额度会被消费两次、产生两条重复 login_events。
 * @param withBoundary 是否同值重置统计分界（true=暗号进入 → 计数清零重算）
 * @param withEvent    是否追加一条 login_events（false=只刷活跃度）
 */
async function writeLoginFields(
  id: string,
  stamp: string,
  opts: { withBoundary: boolean; withEvent: boolean },
): Promise<{ ok: boolean; boundary: string | null; message?: string }> {
  const patch = opts.withBoundary
    ? { last_login_at: stamp, last_seen_boundary_at: stamp }
    : { last_login_at: stamp };
  const { data, error } = await supabase
    .from('profiles')
    .update(patch)
    .eq('id', id)
    .select('id,last_login_at,last_seen_boundary_at')
    .maybeSingle();
  if (error) return { ok: false, boundary: null, message: error.message };
  if (!data) return { ok: false, boundary: null, message: 'RLS拦截或资料行缺失' };
  if (opts.withEvent) {
    const { error: insErr } = await supabase.from('login_events').insert({ user_id: id });
    if (insErr) logWarn('[profiles] 记录登录事件失败(不影响使用):', insErr.message);
  }
  return { ok: true, boundary: data.last_seen_boundary_at ?? null };
}

/**
 * 记录本人最近一次登录/恢复会话的时间（供聊天列表展示对方在线近况）。
 *
 * 【计数口径】「上线一次」= 用户打开小程序并到达真实登录态，共两条来源：
 *   1. **冷启动**：本进程内该账号第一次到达真实登录态（`coldStartCountedUids` 闸门）。
 *      用户杀掉小程序再打开 = 新进程 = 再计 1 次，符合「打开一次算一次」的直觉。
 *   2. **暗号进入**：ping 页输暗号 / login 页账密或微信一键登录时由
 *      `lib/secret-entry.markSecretEntry()` 打点，`takeSecretEntry()` 命中即计一次。
 *
 * ⚠️ 同一进程内的 token 刷新、切后台回前台**不计数**——它们会反复触发 auth 回调，
 *    若都算，「上线次数」会退化成「设备保活次数」。靠 `coldStartCountedUids` 闸住。
 * ⚠️ 旧实现只认暗号进入，导致一直靠 session 恢复使用的账号（实测 `xiao`）
 *    `login_events` 恒为 0、`last_seen_boundary_at` 恒为 null，用户看到的就是
 *    「上线次数统计还是不对」。
 * 未计数时仍更新 last_login_at（属活跃度信息，不是登录次数），保持「最近在线」准确。
 * @param allowCount 调用方（api/auth）的 uid 级一次性闸门：同一进程内第二次到达的
 *                   真实登录态传 false，即使有暗号额度也不重复计数（防 getSession 与
 *                   INITIAL_SESSION 双回调把一次进入算成两次）。
 * 静默失败：这是附属信息，绝不能影响登录主流程。
 */
export async function recordLastLogin(id: string, allowCount = true): Promise<void> {
  const now = Date.now();
  // 先判定额度再判节流：takeSecretEntry 是消费式（读后即焚），不能被节流窗口吞掉——
  // 若命中暗号却因 60 秒节流直接 return，这次进入就永久丢额度了。
  const bySecret = allowCount && takeSecretEntry();
  /**
   * 冷启动上线：本进程内该账号第一次到达真实登录态。
   *
   * 【为什么冷启动也要计数】用户口径是「打开小程序就算上线一次」。旧实现只认
   * 「暗号进入聊天区」，导致一直靠 session 恢复使用的账号（实测 `xiao`）
   * `login_events` 恒为 0、`last_seen_boundary_at` 恒为 null——用户看到的就是
   * 「上线次数统计还是不对」。
   *
   * ⚠️ 必须用 `coldStartCountedUids` 闸门：同一进程内 token 刷新、切后台回前台
   *    都会再次走到这里，不闸住就会把「设备保活」算成「上线」。
   * ⚠️ 与 `bySecret` 是「或」关系：暗号进入时额度已消费，冷启动闸门可能也已用过，
   *    两者任一命中都算一次，但**同一次调用只写一条事件**（下面分支互斥）。
   */
  const byColdStart = allowCount && !coldStartCountedUids.has(id);
  if (byColdStart) coldStartCountedUids.add(id);
  const shouldCount = bySecret || byColdStart;
  const throttled = lastLoginRecordedUid === id && now - lastLoginRecordedAt < LOGIN_THROTTLE_MS;
  // 关键证据日志：排查「上线次数一直是 0」时先看这一行——
  // bySecret=false 且 byColdStart=false 说明既没暗号打点、本进程也已计过。
  logDbg(
    `[profiles] 🔑 登录计数判定: bySecret=${bySecret} byColdStart=${byColdStart} shouldCount=${shouldCount} throttled=${throttled} allowCount=${allowCount} uid=${id.slice(0, 8)}`,
  );
  if (!shouldCount && throttled) {
    logDbg('[profiles] ⏭ 非计数进入且命中节流窗口, 跳过');
    return;
  }
  try {
    // 用服务端时间戳避免本机时钟偏差；RLS 沿用 users_update_own_profile（仅本人可改）。
    const stamp = new Date(now).toISOString();
    if (shouldCount && throttled) {
      // 极端情况：60 秒内刚写过，又计了一次。为遵守「一次进入计一次」，
      // 单独补一条事件（不动分界、不重复 UPDATE profiles），量极小可接受。
      logDbg('[profiles] ⏭ 命中节流窗口但本次应计数，仅补记一条登录事件');
      const { error: insErr } = await supabase.from('login_events').insert({ user_id: id });
      if (insErr) logWarn('[profiles] 补记登录事件失败(不影响使用):', insErr.message);
      return;
    }
    if (shouldCount) {
      const r = await writeLoginFields(id, stamp, { withBoundary: true, withEvent: true });
      if (!r.ok) {
        logWarn(`[profiles] 登录记录未生效(不影响使用): ${r.message}`);
        return;
      }
      lastLoginRecordedAt = now;
      lastLoginRecordedUid = id;
      // 关键证据日志：打出本次登录时刻与服务端回读的分界值，用于核对计数是否真的落库
      logDbg(
        `[profiles] ✅ 已计入上线次数(${bySecret ? '暗号进入' : '冷启动'}) loginAt=${stamp} boundary=${r.boundary ?? 'null'}`,
      );
      return;
    }
    const r = await writeLoginFields(id, stamp, { withBoundary: false, withEvent: false });
    if (!r.ok) {
      logWarn(`[profiles] 记录最近登录时间未生效(不影响使用): ${r.message}`);
      return;
    }
    lastLoginRecordedAt = now;
    lastLoginRecordedUid = id;
    // 关键降噪日志：非计数进入（token 刷新/切后台）只刷活跃度，明确不计数
    logDbg(`[profiles] 🌙 非计数进入(auth事件) → 仅更新 last_login_at=${stamp}，不计上线次数`);
  } catch (err) {
    logWarn('[profiles] 记录最近登录时间异常(不影响使用):', err);
  }
}

// 下线时间独立节流（与登录分开计时，互不干扰）
let lastLogoutRecordedAt = 0;
let lastLogoutRecordedUid = '';

/**
 * 记录本人主动退出登录的时间（供聊天列表把对方显示为「离线 · 刚刚」）。
 * 静默失败：绝不能阻塞登出主流程。
 * ⚠️ 仅在 SIGNED_OUT（主动退出）时调用；切后台/杀进程不会触发，属已知限制。
 */
export async function recordLogout(id: string): Promise<void> {
  const now = Date.now();
  if (lastLogoutRecordedUid === id && now - lastLogoutRecordedAt < LOGIN_THROTTLE_MS) {
    logDbg('[profiles] ⏭ 下线时间记录命中节流窗口, 跳过');
    return;
  }
  try {
    const { data, error } = await supabase
      .from('profiles')
      .update({ last_logout_at: new Date(now).toISOString(), last_seen_boundary_at: new Date(now).toISOString() })
      .eq('id', id)
      .select('id');
    if (error) {
      logWarn('[profiles] 记录下线时间失败(不影响使用):', error.message);
      return;
    }
    if (!data || data.length === 0) {
      logWarn('[profiles] 记录下线时间未生效(可能被 RLS 拦截或资料行缺失)');
      return;
    }
    lastLogoutRecordedAt = now;
    lastLogoutRecordedUid = id;
    logDbg('[profiles] ✅ 已记录下线时间');
  } catch (err) {
    logWarn('[profiles] 记录下线时间异常(不影响使用):', err);
  }
}

/** 页面级在场状态三态（共享契约下沉到 api 层，避免 lib/presence ↔ api/auth 循环依赖）。 */
export type PresenceState = 'online' | 'away' | 'offline';

/**
 * 上报本人页面级在场状态（三态：online / away / offline）。
 * 由 `lib/presence.ts` 的 reportPresence 在生命周期点调用，本函数只负责落库。
 *
 * ⚠️ 写 profiles 沿用现有 RLS：所有人可读（users_select_profiles）、仅本人可写
 *    （users_update_own_profile），无需新策略。
 * ⚠️ 必须 `.select('id')` 回读校验受影响行数——RLS 无匹配策略时 PostgREST 不报错、
 *    只返回 0 行，光判 error 会误报成功。
 * 静默失败：附属信息，绝不阻塞页面切换主流程。
 */
export async function reportPresenceState(
  id: string,
  state: PresenceState,
  stamp: string,
): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from('profiles')
      .update({ presence_state: state, presence_at: stamp })
      .eq('id', id)
      .select('id');
    if (error) {
      logWarn('[profiles] 上报在场状态失败(不影响使用):', error.message);
      return false;
    }
    if (!data || data.length === 0) {
      logWarn(`[profiles] 上报在场状态未生效(可能被 RLS 拦截或资料行缺失): ${state}`);
      return false;
    }
    logDbg(`[profiles] ✅ 在场状态已落库: ${state} @ ${stamp}`);
    return true;
  } catch (err) {
    logWarn('[profiles] 上报在场状态异常(不影响使用):', err);
    return false;
  }
}

/**
 * 轻量心跳：把「最后活跃时间」写进 profiles.last_active_at。
 * 由 app.tsx 的 App 级心跳定时器在前台每 45 秒调用一次；回前台瞬间也会立即补写。
 * 切后台时微信冻结 JS 定时器、杀进程时代码根本不执行——所以「停止写入」本身就是
 * 离线信号，展示端按超时（约 2 分钟）推断离线，无需也无法收到显式下线通知。
 * 静默失败：附属信息，绝不阻塞主流程。
 */
export async function recordHeartbeat(id: string): Promise<void> {
  const now = Date.now();
  try {
    const { data, error } = await supabase
      .from('profiles')
      .update({ last_active_at: new Date(now).toISOString() })
      .eq('id', id)
      .select('id');
    if (error) {
      logWarn('[profiles] 心跳上报失败(不影响使用):', error.message);
      return;
    }
    if (!data || data.length === 0) {
      logWarn('[profiles] 心跳上报未生效(可能被 RLS 拦截或资料行缺失)');
      return;
    }
    logDbg('[profiles] 💓 心跳已上报');
  } catch (err) {
    logWarn('[profiles] 心跳上报异常(不影响使用):', err);
  }
}

/**
 * 登录统计窗口：本用户「上次退回 ping 页」→「本次从 ping 页进入聊天区」之间的区间。
 * - fromAt 为空（首次使用/清缓存）→ 不设下限，退化为全部历史。
 * - toAt   为空（无有效进入打点）→ 不设上限，等价于「到现在为止」。
 */
export interface LoginWindow {
  fromAt: string | null;
  toAt: string | null;
}

/**
 * 对方登录统计：在我离开聊天区的窗口内，TA 登录了几次、最后一次是什么时候，
 * 以及历次登录时刻（loggedAts，按 logged_at 倒序——首条即最新）。
 * loggedAts 供聊天页「登录明细」弹层逐条展示；列表页只用 count/lastLoggedAt。
 * recentLoggedAt：窗口终点**之后**最近一次登录时刻——用于「我停留期间 TA 又登录了」
 * 的实时感知（此时页面直接显示「已在线」，不再展示窗口次数）。
 */
export interface PeerLoginStats {
  count: number;
  lastLoggedAt: string | null;
  loggedAts: string[];
  recentLoggedAt: string | null;
}

/**
 * 查询「我在离开聊天区期间，对方登录了几次 + 最后登录详细时间」。
 * 口径：`fromAt < logged_at <= toAt` 的 login_events 事件（fromAt = 上次退回 ping 页时刻，
 * toAt = 本次暗号进入时刻），两端都可选。
 * ⚠️ 只取 logged_at 一列倒序拉回前端计数（单用户事件量极小），避免依赖 COUNT+聚合的复杂查询；
 * 同时把 `> toAt` 的第一条留作 recentLoggedAt 供在线判定。
 * 静默失败：附属信息，异常时返回 null 让页面不渲染该行。
 */
export async function fetchPeerLoginStats(
  peerId: string,
  win: LoginWindow,
): Promise<PeerLoginStats | null> {
  if (!peerId) return null;
  try {
    const query = supabase.from('login_events').select('logged_at').eq('user_id', peerId);
    if (win.fromAt) query.gt('logged_at', win.fromAt);
    // 不设上限时会拿到「到现在为止」的全部事件，此时窗口内/窗口后无法区分 → recent 置空
    if (win.toAt) query.lte('logged_at', win.toAt);
    const { data, error } = await query.order('logged_at', { ascending: false });
    if (error) {
      logWarn('[profiles] 查询对方登录统计失败(不影响使用):', error.message);
      return null;
    }
    const rows = data ?? [];
    const recent = win.toAt ? await fetchLatestLoginAfter(peerId, win.toAt) : null;
    return {
      count: rows.length,
      lastLoggedAt: rows.length > 0 ? (rows[0].logged_at as string) : null,
      loggedAts: rows.map((r) => r.logged_at as string),
      recentLoggedAt: recent,
    };
  } catch (err) {
    logWarn('[profiles] 查询对方登录统计异常(不影响使用):', err);
    return null;
  }
}

/** 取某人在 toAt 之后的最新一条登录时刻（limit 1，倒序）；失败静默返回 null */
async function fetchLatestLoginAfter(peerId: string, toAt: string): Promise<string | null> {
  try {
    const { data, error } = await supabase
      .from('login_events')
      .select('logged_at')
      .eq('user_id', peerId)
      .gt('logged_at', toAt)
      .order('logged_at', { ascending: false })
      .limit(1);
    if (error || !data || data.length === 0) return null;
    return (data[0].logged_at as string) ?? null;
  } catch {
    return null;
  }
}

/**
 * 某人在指定时间区间内的上线统计（隐藏命令 `check <用户名> stats` 用）。
 *
 * 【为什么 count 与 lastLoggedAt 一起返回】用户看「上线次数」时几乎必然接着问
 * 「最后一次是什么时候」，两次请求拆开会让结果区出现「次数已出、时间还在转」的
 * 半成品状态；一次查询同时拿到两者，渲染层可以一次性出结果。
 */
export interface PeerLoginRangeStats {
  count: number;
  lastLoggedAt: string | null;
}

/**
 * 统计某人在 `[startIso, endIso]` 内登录了几次、最后一次是什么时候。
 *
 * 【为什么用 count + head 而不是把 logged_at 全拉回来数】
 * 与 `countMessagesBetween` 同口径：`head: true` 只回 `Content-Range` 头、不回行，
 * 一个月的登录事件再多也只传一个数字。但「最后一次时刻」必须单独取一行，
 * 所以这里发两条并行请求（count + limit 1 倒序），而不是拉全量再取首条。
 *
 * 【为什么失败时抛错而不是像 fetchPeerLoginStats 那样静默返回 null】
 * 那个函数是聊天页的**附属信息**（拿不到就不渲染那一行，页面照常可用）；
 * 这里是用户主动敲命令要的结果，静默吞掉会让结果区显示「上线 0 次」——
 * 把「查询失败」伪装成「真的没上线」，是更严重的误导。抛错由调用方如实展示。
 *
 * ⚠️ 能力边界：selfhost 后端 login_events / 定位历史 / profiles 位置列
 *    仅本人与会话对方可读（2.1.0 隐私收口）；查陌生账号会得到 0/空，
 *    check 对会话对方照常可用。
 */
export async function countPeerLoginsBetween(
  peerId: string,
  startIso: string,
  endIso: string,
): Promise<PeerLoginRangeStats> {
  const base = () =>
    supabase
      .from('login_events')
      .select('logged_at', { count: 'exact', head: true })
      .eq('user_id', peerId)
      .gte('logged_at', startIso)
      .lte('logged_at', endIso);

  const [countRes, lastRes] = await Promise.all([
    base(),
    supabase
      .from('login_events')
      .select('logged_at')
      .eq('user_id', peerId)
      .gte('logged_at', startIso)
      .lte('logged_at', endIso)
      .order('logged_at', { ascending: false })
      .limit(1),
  ]);
  if (countRes.error) throw new Error(`统计上线次数失败: ${countRes.error.message}`);
  if (lastRes.error) throw new Error(`查询最近上线时刻失败: ${lastRes.error.message}`);
  const count = countRes.count ?? 0;
  const lastLoggedAt = lastRes.data && lastRes.data.length > 0 ? (lastRes.data[0].logged_at as string) : null;
  logDbg(`[profiles] 📊 上线统计 ${startIso} ~ ${endIso}: ${count} 次，最近 ${lastLoggedAt ?? '无'}`);
  return { count, lastLoggedAt };
}

/**
 * 批量版登录统计（会话列表用）：一次查回多个对方的登录事件，前端按 user_id 分组计数。
 * 与 fetchPeerLoginStats 同口径（fromAt < logged_at <= toAt），但只发一条 SQL——
 * 列表页若逐行调单查会打 N 次请求，这里用 in + 单次拉取替代。
 * ⚠️ 批量路径不填 recentLoggedAt：列表页的「已在线」判定走 profiles 三时间列
 * （isPeerOnline），不需要额外查询；单查路径才补这一列。
 * 返回 Map：无事件的 peer 不在 Map 里（页面按 count>0 渲染，缺失即不占行）。
 */
export async function fetchPeerLoginStatsBatch(
  peerIds: string[],
  win: LoginWindow,
): Promise<Map<string, PeerLoginStats>> {
  const result = new Map<string, PeerLoginStats>();
  const uniq = Array.from(new Set(peerIds.filter(Boolean)));
  if (uniq.length === 0) return result;
  try {
    const query = supabase
      .from('login_events')
      .select('user_id,logged_at')
      .in('user_id', uniq);
    if (win.fromAt) query.gt('logged_at', win.fromAt);
    if (win.toAt) query.lte('logged_at', win.toAt);
    const { data, error } = await query.order('logged_at', { ascending: false });
    if (error) {
      logWarn('[profiles] 批量查询登录统计失败(不影响使用):', error.message);
      return result;
    }
    for (const row of data ?? []) {
      const uid = row.user_id as string;
      const existing = result.get(uid);
      if (existing) {
        // 已倒序，首条即最新；后续同主只需累加次数并追加时刻
        existing.count += 1;
        existing.loggedAts.push(row.logged_at as string);
      } else {
        result.set(uid, {
          count: 1,
          lastLoggedAt: row.logged_at as string,
          loggedAts: [row.logged_at as string],
          recentLoggedAt: null,
        });
      }
    }
  } catch (err) {
    logWarn('[profiles] 批量查询登录统计异常(不影响使用):', err);
  }
  return result;
}
