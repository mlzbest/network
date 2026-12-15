import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { query } from '../db/pool.js';
import { requireAuth } from './guard.js';
import { verifyPassword } from './password.js';
import { bumpTokenVersion, revokeToken } from './token-version.js';
import { isRateLimitedDb, recordAttemptDb, clearAttemptsDb } from './rate-limit-db.js';
import { removeObject } from '../storage/index.js';
import { withThumbCompanions } from '../storage/thumb-path.js';

/**
 * 账号注销 + 数据导出（2.1.0 产品级合规）。
 *
 * 注销语义 = 匿名化保留行，而不是删 profiles 行：
 *  - conversations/messages 的 FK 都指向 profiles(id) 且 ON DELETE CASCADE，
 *    直接删行会连带删掉对方的全部会话历史——对方有权保留自己的记录，
 *    所以 profiles 行保留、身份字段全部抹除，发送者对对方呈现为
 *    「已注销用户」。
 *  - 清除：username/email（换成不可登录的随机占位）、nickname、avatar、
 *    openid/unionid、password_hash、找回哈希、全部位置/在线列；
 *    login_events / user_location_history / user_we_run_steps / conversation_prefs 本人行全删；
 *    本人软删/隐藏标记全删；改邮箱验证码删除。
 *  - 本人发出消息的 media_url 清空并尽力删除对应存储对象（引用先收集、
 *    对象删除失败只记日志，引用照清——残留对象无引用不可达，待存储侧
 *    按 uid 前缀批量清理）；图片原图按 `_thumb.jpg` 约定一并删双传
 *    小图（头像与消息图片同口径，见 storage/thumb-path.ts），小图
 *    不存在/删除失败同样不阻塞注销；消息文本保留在对方会话记录里
 *    （匿名化发送者）。
 *  - 全部 token 失效：bump token 版本 + 吊销当前 jti；密码/openid 已清，
 *    旧账号无法再登录，用户名/邮箱释放可重新注册（新 id，与旧历史无关）。
 *  - 顺序：先删附属数据、最后匿名化 profiles——中途失败时账号仍可登录
 *    重试注销；匿名化完成后即使 token 吊销失败，账号也已不可登录。
 *    D1 无跨语句事务，整流程按幂等设计（重复执行结果一致）。
 *
 * 导出：本人资料（不含任何哈希）+ 本人参与会话的消息（含收/发方向）+
 * 位置历史 + 步数 + 登录事件，JSON 一次返回，各段封顶并标 truncated。
 */

const EXPORT_CAPS = { messages: 10_000, location: 5_000, steps: 2_000, loginEvents: 5_000 };

async function capped<T>(sql: string, params: unknown[], cap: number) {
  const { rows } = await query<T>(`${sql} LIMIT ${cap + 1}`, params);
  return { rows: rows.slice(0, cap), truncated: rows.length > cap };
}

/** 从 media_url 反解 bucket/path（selfhost 公开读形态），解不出返回 null。 */
function parseStorageRef(url: string | null | undefined): { bucket: string; path: string } | null {
  if (!url) return null;
  const m = String(url).match(/\/api\/storage\/public\/([^/]+)\/(.+?)(?:\?.*)?$/);
  if (!m) return null;
  try {
    return { bucket: decodeURIComponent(m[1]), path: decodeURIComponent(m[2]) };
  } catch {
    return null;
  }
}

export async function registerAccountRoutes(app: FastifyInstance): Promise<void> {
  // 数据导出（Bearer 鉴权，只导出本人数据）
  app.get('/api/auth/export', async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const uid = user.uid;
    const profile = await query(
      `SELECT id, username, email, nickname, avatar_url, hide_presence, created_at,
              last_lat, last_lng, last_location_at, last_login_at, last_logout_at,
              last_active_at, presence_state, presence_at
       FROM profiles WHERE id = ?`,
      [uid],
    );
    if (!profile.rows[0]) return reply.code(404).send({ error: '用户不存在' });
    const conversations = await query(
      `SELECT id, user1_id, user2_id, last_message_at, created_at
       FROM conversations WHERE user1_id = ? OR user2_id = ?
       ORDER BY created_at ASC`,
      [uid, uid],
    );
    const messages = await capped(
      `SELECT m.id, m.conversation_id, m.sender_id, m.content, m.content_type,
              m.media_url, m.reply_to_id, m.created_at, m.delivered_at, m.read_at, m.revoked_at
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE c.user1_id = ? OR c.user2_id = ?
       ORDER BY m.created_at ASC`,
      [uid, uid],
      EXPORT_CAPS.messages,
    );
    const location = await capped(
      'SELECT lat, lng, name, address, recorded_at FROM user_location_history WHERE user_id = ? ORDER BY recorded_at ASC',
      [uid],
      EXPORT_CAPS.location,
    );
    const steps = await capped(
      'SELECT day, steps, created_at, updated_at FROM user_we_run_steps WHERE user_id = ? ORDER BY day ASC',
      [uid],
      EXPORT_CAPS.steps,
    );
    const conversationPrefs = await query(
      `SELECT conversation_id, pinned, muted, updated_at
       FROM conversation_prefs WHERE user_id = ? ORDER BY updated_at ASC`,
      [uid],
    );
    const loginEvents = await capped(
      'SELECT logged_at FROM login_events WHERE user_id = ? ORDER BY logged_at ASC',
      [uid],
      EXPORT_CAPS.loginEvents,
    );
    return reply.send({
      data: {
        exported_at: new Date().toISOString(),
        profile: profile.rows[0],
        conversations: conversations.rows.map((c: any) => ({
          id: c.id,
          peer_id: c.user1_id === uid ? c.user2_id : c.user1_id,
          created_at: c.created_at,
          last_message_at: c.last_message_at,
        })),
        messages: messages.rows.map((m: any) => ({
          ...m,
          direction: m.sender_id === uid ? 'sent' : 'received',
        })),
        conversation_prefs: conversationPrefs.rows.map((r: any) => ({
          conversation_id: r.conversation_id,
          pinned: Number(r.pinned) === 1,
          muted: Number(r.muted) === 1,
          updated_at: r.updated_at,
        })),
        location_history: location.rows,
        steps: steps.rows,
        login_events: loginEvents.rows,
        truncated: {
          messages: messages.truncated,
          location_history: location.truncated,
          steps: steps.truncated,
          login_events: loginEvents.truncated,
        },
      },
      error: null,
    });
  });

  // 账号注销（匿名化，见文件头设计）。需输密码二次确认；
  // 微信建号无密码账号需传 confirm='DELETE_ACCOUNT'（前端二次确认后带上）。
  app.post('/api/auth/delete-account', async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { password, confirm } = (req.body ?? {}) as { password?: string; confirm?: string };
    const { rows } = await query<{ password_hash: string | null; avatar_url: string | null }>(
      'SELECT password_hash, avatar_url FROM profiles WHERE id = ?',
      [user.uid],
    );
    if (!rows[0]) return reply.code(404).send({ error: '用户不存在' });

    const limitKey = `delete-account:${user.uid}`;
    if (await isRateLimitedDb(limitKey, 10)) {
      return reply.code(429).send({ error: '尝试次数过多，请 15 分钟后再试' });
    }
    if (rows[0].password_hash) {
      if (!password || !(await verifyPassword(password, rows[0].password_hash))) {
        await recordAttemptDb(limitKey, 15 * 60 * 1000);
        return reply.code(401).send({ error: '密码不正确' });
      }
    } else if (confirm !== 'DELETE_ACCOUNT') {
      return reply.code(400).send({ error: '请确认注销' });
    }
    await clearAttemptsDb(limitKey);
    const uid = user.uid;

    // 1) 收集本人媒体引用（头像 + 本人发出消息），尽力删存储对象。
    //    图片原图展开约定小图（_thumb.jpg）一并删，防小图成孤儿；
    //    小图同桶同目录，uid 前缀过滤对展开结果同样成立；去重后逐个
    //    删，任一失败只记日志不阻塞（与原图容错口径一致）。
    const media = await query<{ media_url: string | null }>(
      'SELECT media_url FROM messages WHERE sender_id = ? AND media_url IS NOT NULL LIMIT 500',
      [uid],
    );
    const refs = withThumbCompanions(
      [rows[0].avatar_url, ...media.rows.map((r) => r.media_url)]
        .map(parseStorageRef)
        .filter((r): r is { bucket: string; path: string } => !!r && r.path.startsWith(`${uid}/`)),
    );
    for (const ref of refs) {
      const { error } = await removeObject(ref.bucket, ref.path).catch((e: any) => ({ error: e }));
      if (error) console.warn('[account] 注销删媒体对象失败（引用仍会清）:', ref.bucket, error?.message ?? String(error));
    }

    // 2) 本人附属数据全删（位置/步数/登录事件/软删隐藏标记/改邮箱验证码）
    for (const sql of [
      'DELETE FROM login_events WHERE user_id = ?',
      'DELETE FROM user_location_history WHERE user_id = ?',
      'DELETE FROM user_we_run_steps WHERE user_id = ?',
      'DELETE FROM conversation_deletes WHERE user_id = ?',
      'DELETE FROM conversation_prefs WHERE user_id = ?',
      'DELETE FROM message_deletes WHERE user_id = ?',
      'DELETE FROM message_visibility WHERE user_id = ?',
      'DELETE FROM email_change_codes WHERE user_id = ?',
    ]) {
      await query(sql, [uid]);
    }
    // 本人发出消息的媒体引用清空（文本保留在对方会话记录，发送者匿名化）
    await query('UPDATE messages SET media_url = NULL WHERE sender_id = ?', [uid]);

    // 3) profiles 匿名化：随机占位满足 username/email 唯一与 CHECK 约束，
    //    且不可登录（密码/openid 已清、占位邮箱非真实域）。
    const suffix = randomBytes(6).toString('hex');
    await query(
      `UPDATE profiles SET
         username = ?, email = ?, nickname = '已注销用户', avatar_url = NULL,
         openid = NULL, unionid = NULL, password_hash = NULL,
         recovery_token_hash = NULL, recovery_sent_at = NULL,
         hide_presence = TRUE,
         last_lat = NULL, last_lng = NULL, last_location_at = NULL,
         last_login_at = NULL, last_logout_at = NULL,
         last_seen_boundary_at = NULL, last_active_at = NULL,
         presence_state = NULL, presence_at = NULL
       WHERE id = ?`,
      [`deleted_${suffix}`, `deleted_${suffix}@deleted.local`, uid],
    );

    // 4) 全部 token 失效
    await bumpTokenVersion(uid).catch((e: any) =>
      console.warn('[account] 注销 bump token 版本失败:', e?.message ?? String(e)));
    if (user.jti) {
      await revokeToken(user.jti, uid, user.exp).catch(() => {});
    }
    return reply.send({ data: { ok: true, deleted: true }, error: null });
  });
}
