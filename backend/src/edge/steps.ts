/**
 * 微信运动步数对比（原 functions/net-diagnose/shared/we-run-steps.ts 迁入）。
 *
 * wx.getWeRunData() 回包是加密数据，解密所需 session_key 只能服务端用
 * jscode2session 换取，绝不下发前端。流程：
 * 1. 前端 wx.login() 拿 code、getWeRunData() 拿 encryptedData/iv 一并 POST
 * 2. code → jscode2session 换 openid + session_key
 * 3. AES-256-CBC 解密（WebCrypto，见 decryptWeRunData 的填充处理）→ stepInfoList
 * 4. upsert 进 user_we_run_steps（表已备，ON CONFLICT (user_id, day)）
 * 5. 顺带查回会话对方近 N 天步数（conversations 校验参与者，防越权窥探）
 *
 * 身份闸门（比原 Edge 版更严）：selfhost 有自有 JWT，steps-sync/query 都要求
 * Bearer 身份，body.user_id 若带必须与 JWT uid 一致；openid 已绑其他账号时
 * 拒绝（409），未绑则补绑到当前 JWT 账号（密码注册老账号首次同步打通身份）。
 * 限流由路由层走 DB 版。
 */
import { query } from '../db/pool.js';
import { fetchWithTimeout, type FetchImpl } from './ssrf.js';

export interface StepsDeps {
  wxAppId?: string;
  wxAppSecret?: string;
  fetchImpl?: FetchImpl;
}

export interface StepsResult {
  status: number;
  body: Record<string, unknown>;
}

interface WeRunStepItem {
  step?: number;
  timestamp?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** PKCS#7 去填充：微信加密数据按 32 字节块对齐，填充长度 1~32 */
export function stripPkcs7(buf: Uint8Array): Uint8Array {
  if (buf.length === 0) return buf;
  const pad = buf[buf.length - 1];
  if (pad <= 0 || pad > 32 || pad > buf.length) return buf;
  for (let i = buf.length - pad; i < buf.length; i++) {
    if (buf[i] !== pad) return buf;
  }
  return buf.slice(0, buf.length - pad);
}

/**
 * 解密微信运动数据（AES-256-CBC，key=session_key，iv 前端回传）。
 *
 * ⚠️ 不能直接 subtle.decrypt 后再 stripPkcs7：WebCrypto 的 AES-CBC 解密会先按
 * PKCS#7（16 字节块）自动去填充，而微信填充块是 32 字节——pad 在 17~32 时
 * 多数实现直接抛错，pad ≤16 时又会把微信填充提前剥掉一截、再手动剥一次就
 * 误伤明文尾部。原 Edge 版正是这个写法（靠 Deno 实现宽容才没爆）。
 * 这里用「追加构造块」绕开自动去填充：用同一 key 以 iv=末块加密一个
 * 16×0x10 的合法填充块拼到密文尾，subtle.decrypt 只剥掉这个构造块，
 * 原始明文（含微信 32 字节填充）完整保留，再手动 stripPkcs7。
 */
export async function decryptWeRunData(
  encryptedB64: string,
  sessionKeyB64: string,
  ivB64: string,
): Promise<{ stepInfoList?: WeRunStepItem[] }> {
  const keyData = b64ToBytes(sessionKeyB64);
  const ivData = b64ToBytes(ivB64);
  const cipherData = b64ToBytes(encryptedB64);
  if (keyData.length !== 32) throw new Error('session_key 长度异常');
  if (ivData.length !== 16) throw new Error('iv 长度异常');
  if (cipherData.length === 0 || cipherData.length % 16 !== 0) {
    throw new Error('encryptedData 长度异常');
  }

  const copyToArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
    const ab = new ArrayBuffer(bytes.length);
    new Uint8Array(ab).set(bytes);
    return ab;
  };

  const key = await crypto.subtle.importKey(
    'raw', copyToArrayBuffer(keyData), 'AES-CBC', false, ['encrypt', 'decrypt'],
  );
  // 构造尾块：E_K(0x10×16 XOR C_last)，使自动去填充恰好剥掉这一块
  const lastBlock = cipherData.slice(cipherData.length - 16);
  const padBlockPlain = new Uint8Array(16).fill(16);
  const crafted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-CBC', iv: copyToArrayBuffer(lastBlock) },
      key,
      copyToArrayBuffer(padBlockPlain),
    ),
  );
  // encrypt 会再追加一个自动填充块，只取第一块作为构造尾块
  const extended = new Uint8Array(cipherData.length + 16);
  extended.set(cipherData, 0);
  extended.set(crafted.subarray(0, 16), cipherData.length);

  const plain = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: copyToArrayBuffer(ivData) },
    key,
    copyToArrayBuffer(extended),
  );
  const trimmed = stripPkcs7(new Uint8Array(plain));
  return JSON.parse(new TextDecoder().decode(trimmed)) as { stepInfoList?: WeRunStepItem[] };
}

/** 秒/毫秒自适应：真机回包出现过秒级 timestamp，直接当毫秒会归到 1970 年 */
export function toEpochMs(ts: number): number {
  return ts < 1e11 ? ts * 1000 : ts;
}

/** 东八区「日」键（YYYY-MM-DD）：按 UTC 切日会把 0~8 点数据算到前一天 */
export function toDayKey(ms: number): string {
  const d = new Date(ms);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(d);
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    if (map.year && map.month && map.day) return `${map.year}-${map.month}-${map.day}`;
  } catch {
    /* 运行时不支持该 timeZone 时回落本地时区 */
  }
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 从 stepInfoList 提取今日步数与近 days 天序列。回包按时间升序切片，
 * 同一天最后一条才是当日累计值——直接 sum 会重复叠加好几倍。
 */
export function extractSteps(
  list: WeRunStepItem[],
  days: number,
): { today: number; series: Array<{ day: string; steps: number }> } {
  const byDay = new Map<string, number>();
  let maxTs = 0;
  for (const item of list) {
    const raw = Number(item?.timestamp ?? 0);
    const step = Number(item?.step ?? 0);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const ts = toEpochMs(raw);
    byDay.set(toDayKey(ts), step);
    if (maxTs <= ts) maxTs = ts;
  }
  const sorted = Array.from(byDay.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .slice(-Math.max(1, days))
    .map(([day, steps]) => ({ day, steps }));
  const todayKey = maxTs > 0 ? toDayKey(maxTs) : toDayKey(Date.now());
  const today = byDay.get(todayKey) ?? sorted[sorted.length - 1]?.steps ?? 0;
  return { today, series: sorted };
}

// ─── DB 读写 ─────────────────────────────────────────────────────────────────

async function hasConversationBetween(me: string, peer: string): Promise<boolean> {
  const { rows } = await query(
    `SELECT id FROM conversations
     WHERE (user1_id = ? AND user2_id = ?) OR (user1_id = ? AND user2_id = ?)
     LIMIT 1`,
    [me, peer, peer, me],
  );
  return rows.length > 0;
}

async function readStepsRows(
  userIds: string[],
  sinceDay: string,
): Promise<Array<{ user_id: string; day: string; steps: number }>> {
  if (userIds.length === 0) return [];
  const placeholders = userIds.map(() => '?').join(', ');
  // CAST(day AS TEXT)：PG 的 date 列经 pg 驱动会变成 Date 对象，统一成 YYYY-MM-DD 字符串
  const { rows } = await query<{ user_id: string; day: string; steps: number }>(
    `SELECT user_id, CAST(day AS TEXT) AS day, steps FROM user_we_run_steps
     WHERE user_id IN (${placeholders}) AND day >= ?
     ORDER BY day ASC`,
    [...userIds, sinceDay],
  );
  return rows.map((r) => ({
    user_id: String(r.user_id),
    day: String(r.day).slice(0, 10),
    steps: Number(r.steps),
  }));
}

/** 对方全历史最近同步日：区分「从未同步」与「近期没同步」，空串=从未落库 */
async function readLatestDay(userId: string): Promise<string> {
  if (!userId) return '';
  const { rows } = await query<{ day: string }>(
    'SELECT CAST(day AS TEXT) AS day FROM user_we_run_steps WHERE user_id = ? ORDER BY day DESC LIMIT 1',
    [userId],
  );
  return rows[0]?.day ? String(rows[0].day).slice(0, 10) : '';
}

async function peerSteps(
  me: string,
  peerId: string,
  days: number,
): Promise<{ peer: Array<{ day: string; steps: number }>; peerAllowed: boolean; peerLastDay: string }> {
  if (!peerId || peerId === me) return { peer: [], peerAllowed: false, peerLastDay: '' };
  if (!(await hasConversationBetween(me, peerId))) {
    console.warn('[we-run-steps] 无双人会话，拒绝返回对方步数');
    return { peer: [], peerAllowed: false, peerLastDay: '' };
  }
  const sinceDay = toDayKey(Date.now() - (days - 1) * DAY_MS);
  const rows = await readStepsRows([peerId], sinceDay);
  return {
    peer: rows.map((r) => ({ day: r.day, steps: r.steps })),
    peerAllowed: true,
    peerLastDay: await readLatestDay(peerId),
  };
}

function clampDays(raw: unknown): number {
  return Math.min(Math.max(Number(raw) || 7, 1), 30);
}

// ─── 入口（uid 为路由层 JWT 校验后的身份）────────────────────────────────────

export async function handleStepsQuery(
  body: Record<string, unknown>,
  uid: string,
): Promise<StepsResult> {
  const claimed = typeof body.user_id === 'string' ? body.user_id : '';
  if (claimed && claimed !== uid) {
    return { status: 401, body: { error: '未登录或身份不匹配' } };
  }
  const peerId = typeof body.peer_id === 'string' ? body.peer_id : '';
  const days = clampDays(body.days);
  const sinceDay = toDayKey(Date.now() - (days - 1) * DAY_MS);
  const rows = await readStepsRows([uid], sinceDay);
  const mine = rows.map((r) => ({ day: r.day, steps: r.steps }));
  const todayKey = toDayKey(Date.now());
  const today = mine.find((r) => r.day === todayKey)?.steps ?? 0;
  const peer = await peerSteps(uid, peerId, days);
  return {
    status: 200,
    body: { ok: true, today, mine, ...peer },
  };
}

export async function handleStepsSync(
  body: Record<string, unknown>,
  uid: string,
  deps: StepsDeps = {},
): Promise<StepsResult> {
  const code = typeof body.code === 'string' ? body.code : '';
  const encryptedData = typeof body.encryptedData === 'string' ? body.encryptedData : '';
  const iv = typeof body.iv === 'string' ? body.iv : '';
  const peerId = typeof body.peer_id === 'string' ? body.peer_id : '';
  const claimed = typeof body.user_id === 'string' ? body.user_id : '';
  const days = clampDays(body.days);

  if (claimed && claimed !== uid) {
    return { status: 401, body: { error: '未登录或身份不匹配，无法绑定微信步数' } };
  }
  if (!code || !encryptedData || !iv) {
    return { status: 400, body: { error: '参数不完整：需要 code / encryptedData / iv' } };
  }
  const appid = (deps.wxAppId ?? '').trim();
  const secret = (deps.wxAppSecret ?? '').trim();
  if (!appid || !secret) {
    return {
      status: 503,
      body: {
        code: 'WX_CONFIG_MISSING',
        error: '微信步数尚未配置：请在后端配置 WX_APP_ID 和 WX_APP_SECRET',
      },
    };
  }
  const fetchImpl = deps.fetchImpl ?? fetch;

  // code → openid + session_key（每次现换，缓存旧 key 必然解密失败）
  const wxUrl =
    'https://api.weixin.qq.com/sns/jscode2session' +
    `?appid=${encodeURIComponent(appid)}` +
    `&secret=${encodeURIComponent(secret)}` +
    `&js_code=${encodeURIComponent(code)}` +
    '&grant_type=authorization_code';
  let wx: { openid?: string; session_key?: string; unionid?: string; errcode?: number; errmsg?: string };
  try {
    const res = await fetchWithTimeout(fetchImpl, wxUrl, {}, 8000);
    wx = (await res.json()) as typeof wx;
  } catch {
    return { status: 502, body: { error: '微信服务请求失败，请稍后重试' } };
  }
  if (wx.errcode || !wx.openid || !wx.session_key) {
    return {
      status: 400,
      body: {
        error: `换取 session_key 失败: ${wx.errmsg || '微信未返回 openid/session_key'}${wx.errcode ? `(${wx.errcode})` : ''}`,
      },
    };
  }

  let decrypted: { stepInfoList?: WeRunStepItem[] };
  try {
    decrypted = await decryptWeRunData(encryptedData, wx.session_key, iv);
  } catch (e) {
    console.warn('[we-run-steps] 解密失败:', e instanceof Error ? e.message : String(e));
    return { status: 400, body: { error: '微信运动数据解密失败，请重新进入小程序后再试' } };
  }
  const list = Array.isArray(decrypted.stepInfoList) ? decrypted.stepInfoList : [];
  if (list.length === 0) {
    return { status: 422, body: { error: '微信未返回步数明细，可能是尚未授权或未产生过运动数据' } };
  }
  const { today, series } = extractSteps(list, days);

  // 身份绑定：openid 已绑其他账号 → 拒绝；未绑 → 补绑到当前 JWT 账号
  const { rows: bound } = await query<{ id: string }>(
    'SELECT id FROM profiles WHERE openid = ? LIMIT 1',
    [wx.openid],
  );
  if (bound[0] && String(bound[0].id) !== uid) {
    return { status: 409, body: { error: '该微信已绑定其他账号，无法同步步数' } };
  }
  if (!bound[0]) {
    await query(
      "UPDATE profiles SET openid = ? WHERE id = ? AND (openid IS NULL OR openid = '')",
      [wx.openid, uid],
    );
    if (wx.unionid) {
      await query(
        "UPDATE profiles SET unionid = ? WHERE id = ? AND (unionid IS NULL OR unionid = '')",
        [wx.unionid, uid],
      ).catch(() => {});
    }
  }

  for (const s of series) {
    await query(
      `INSERT INTO user_we_run_steps (user_id, day, steps, updated_at)
       VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       ON CONFLICT (user_id, day) DO UPDATE SET
         steps = excluded.steps, updated_at = excluded.updated_at`,
      [uid, s.day, s.steps],
    );
  }

  const peer = await peerSteps(uid, peerId, days).catch((e) => {
    console.warn('[we-run-steps] 查对方步数失败:', e instanceof Error ? e.message : String(e));
    return { peer: [], peerAllowed: false, peerLastDay: '' };
  });
  console.info(`[we-run-steps] sync uid=${uid.slice(0, 8)} today=${today} days=${series.length}`);
  return {
    status: 200,
    body: { ok: true, today, mine: series, ...peer },
  };
}
