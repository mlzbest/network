import type { FastifyInstance } from 'fastify';
import { query } from '../db/pool.js';
import { requireAuth } from '../auth/guard.js';
import { runQuery, type QuerySpec } from './query-engine.js';
import { isConversationParticipant } from './ownership.js';
import { hitRateLimit } from '../auth/rate-limit-db.js';
import {
  normalizePrefFlag,
  escapeLikePattern,
  buildSearchSnippet,
  normalizeSearchLimit,
} from './prefs-search.js';

/**
 * 写操作后的实时广播通过运行时注入，而不是静态 import realtime/index.ts：
 * 后者会引入 socket.io（长驻进程依赖），打不进 Cloudflare Workers bundle。
 * Node 入口 launch.ts 注入真实实现；Workers 未注入时自动降级为 no-op
 * （前端 .channel() 本就是轮询兜底，实时性不受影响）。
 */
type ChangeEmitter = (
  table: string,
  eventType: 'INSERT' | 'UPDATE' | 'DELETE',
  newRow: unknown,
  oldRow?: unknown,
) => void;

function broadcastChange(
  table: string,
  eventType: 'INSERT' | 'UPDATE' | 'DELETE',
  newRow: unknown,
  oldRow?: unknown,
): void {
  const emit = (globalThis as Record<string, unknown>).__DETECT_REALTIME_EMIT__ as
    | ChangeEmitter
    | undefined;
  emit?.(table, eventType, newRow, oldRow);
}

export async function dataRouter(app: FastifyInstance) {
  // 通用数据接口：替代 supabase.from().select/insert/upsert/update/delete
  app.post('/api/db', async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const spec = (req.body ?? {}) as QuerySpec;
    if (!spec.op || !spec.table) {
      return reply.code(400).send({ error: '缺少 op / table' });
    }
    const result = await runQuery(spec, user.uid);

    // 写操作后广播变更（替代 postgres_changes）
    if (spec.op !== 'select' && !result.error) {
      const rows = Array.isArray(result.data) ? result.data : result.data ? [result.data] : [];
      const eventType =
        spec.op === 'insert' || spec.op === 'upsert' ? 'INSERT' : spec.op === 'update' ? 'UPDATE' : 'DELETE';
      for (const row of rows) {
        broadcastChange(spec.table, eventType, spec.op === 'delete' ? null : row, spec.op === 'delete' ? row : undefined);
      }
    }

    return reply.send(result);
  });

  // RPC：替代 supabase.rpc()
  app.post('/api/rpc', async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { name, params } = (req.body ?? {}) as { name?: string; params?: Record<string, unknown> };

    if (name === 'get_conversation_summaries') {
      // Postgres 版用 LATERAL + 函数；D1（SQLite）无 plpgsql，改写为等价标量子查询
      const { rows } = await query(
        `SELECT
           c.id AS conversation_id,
           (SELECT CASE WHEN EXISTS(SELECT 1 FROM messages m
              WHERE m.conversation_id = c.id
                AND NOT EXISTS (SELECT 1 FROM message_deletes md
                  WHERE md.message_id = m.id AND md.user_id = ?)
                AND NOT EXISTS (SELECT 1 FROM message_visibility mv
                  WHERE mv.message_id = m.id AND mv.user_id = ?)
           ) THEN 1 ELSE 0 END) AS visible_count,
           (SELECT count(*) FROM messages m
              WHERE m.conversation_id = c.id AND m.sender_id <> ?
                AND m.read_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM message_deletes md
                  WHERE md.message_id = m.id AND md.user_id = ?)
                AND NOT EXISTS (SELECT 1 FROM message_visibility mv
                  WHERE mv.message_id = m.id AND mv.user_id = ?)
           ) AS unread_count,
           (SELECT m.revoked_at IS NOT NULL FROM messages m
              WHERE m.conversation_id = c.id
                AND NOT EXISTS (SELECT 1 FROM message_deletes md
                  WHERE md.message_id = m.id AND md.user_id = ?)
                AND NOT EXISTS (SELECT 1 FROM message_visibility mv
                  WHERE mv.message_id = m.id AND mv.user_id = ?)
              ORDER BY m.created_at DESC LIMIT 1
           ) AS last_visible_revoked,
           (SELECT substr(m.content, 1, 100) FROM messages m
              WHERE m.conversation_id = c.id
                AND NOT EXISTS (SELECT 1 FROM message_deletes md
                  WHERE md.message_id = m.id AND md.user_id = ?)
                AND NOT EXISTS (SELECT 1 FROM message_visibility mv
                  WHERE mv.message_id = m.id AND mv.user_id = ?)
              ORDER BY m.created_at DESC LIMIT 1
           ) AS last_visible_content,
           (SELECT m.content_type FROM messages m
              WHERE m.conversation_id = c.id
                AND NOT EXISTS (SELECT 1 FROM message_deletes md
                  WHERE md.message_id = m.id AND md.user_id = ?)
                AND NOT EXISTS (SELECT 1 FROM message_visibility mv
                  WHERE mv.message_id = m.id AND mv.user_id = ?)
              ORDER BY m.created_at DESC LIMIT 1
           ) AS last_visible_content_type,
           (SELECT m.media_url FROM messages m
              WHERE m.conversation_id = c.id
                AND NOT EXISTS (SELECT 1 FROM message_deletes md
                  WHERE md.message_id = m.id AND md.user_id = ?)
                AND NOT EXISTS (SELECT 1 FROM message_visibility mv
                  WHERE mv.message_id = m.id AND mv.user_id = ?)
              ORDER BY m.created_at DESC LIMIT 1
           ) AS last_visible_media_url
         FROM conversations c
         WHERE (c.user1_id = ? OR c.user2_id = ?)
           AND NOT EXISTS (SELECT 1 FROM conversation_deletes cd
              WHERE cd.conversation_id = c.id AND cd.user_id = ?)
         ORDER BY c.last_message_at DESC, c.created_at DESC`,
        // 每个 ? 按出现顺序消耗一个参数，全部是当前用户 uid；
        // 占位符共 16 个（visible/unread/last 各含 message_deletes+message_visibility 双排除 + sender/归属/会话删除）
        // visible_count 前端只判 ===0，用 EXISTS 省全历史计数；content 截断 100 字封顶摘要流量
        Array(16).fill(user.uid),
      );
      return reply.send({ data: rows, error: null });
    }

    if (name === 'purge_conversation_if_both_deleted') {
      const convId = (params as any)?._conversation_id as string | undefined;
      if (!convId) return reply.code(400).send({ error: '缺少 _conversation_id' });
      // 先校验参与者：非参与者不得对任意会话写删除标记（也避免存在性预言机）
      const conv = await query<{ user1_id: string; user2_id: string }>(
        'SELECT user1_id, user2_id FROM conversations WHERE id = ?',
        [convId],
      );
      const convRow = conv.rows[0];
      if (!isConversationParticipant(convRow, user.uid)) {
        return reply.send({ data: false, error: null });
      }
      // 写入当前用户的软删除标记（等价原 SECURITY DEFINER 前置步骤）
      await query(
        `INSERT INTO conversation_deletes (user_id, conversation_id)
         VALUES (?, ?)
         ON CONFLICT (user_id, conversation_id) DO NOTHING`,
        [user.uid, convId],
      );
      // SQLite 无 plpgsql：函数体改写为应用层判定 + 级联删除
      const d1 = await query(
        'SELECT EXISTS(SELECT 1 FROM conversation_deletes WHERE conversation_id = ? AND user_id = ?) AS d',
        [convId, convRow.user1_id],
      );
      const d2 = await query(
        'SELECT EXISTS(SELECT 1 FROM conversation_deletes WHERE conversation_id = ? AND user_id = ?) AS d',
        [convId, convRow.user2_id],
      );
      const purged = Boolean(d1.rows[0]?.d) && Boolean(d2.rows[0]?.d);
      if (purged) {
        // 偏好行随会话彻底清理（FK CASCADE 本可兜底，显式删防 FK 未开启的存量库残留）
        await query('DELETE FROM conversation_prefs WHERE conversation_id = ?', [convId]);
        await query('DELETE FROM messages WHERE conversation_id = ?', [convId]);
        await query('DELETE FROM conversation_deletes WHERE conversation_id = ?', [convId]);
        await query('DELETE FROM conversations WHERE id = ?', [convId]);
        broadcastChange('conversations', 'DELETE', null, { id: convId });
      }
      return reply.send({ data: purged, error: null });
    }

    return reply.code(404).send({ error: `未知 RPC: ${name}` });
  });

  // 会话偏好（置顶/免打扰，per-user，selfhost 新能力；legacy 冻结不做）。
  // 专用路由而非 /api/db 白名单：写入要参与者校验 + 部分更新合并，
  // 通用引擎的整行 upsert 表达不了（见 prefs-search.ts 文件头）。
  app.get('/api/conversation-prefs', async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { rows } = await query(
      `SELECT conversation_id, pinned, muted, updated_at
       FROM conversation_prefs WHERE user_id = ?`,
      [user.uid],
    );
    return reply.send({
      data: rows.map((r: any) => ({
        conversation_id: r.conversation_id,
        pinned: Number(r.pinned) === 1,
        muted: Number(r.muted) === 1,
        updated_at: r.updated_at,
      })),
      error: null,
    });
  });

  app.post('/api/conversation-prefs', async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const body = (req.body ?? {}) as {
      conversation_id?: unknown;
      pinned?: unknown;
      muted?: unknown;
    };
    const convId = typeof body.conversation_id === 'string' ? body.conversation_id : '';
    if (!convId) return reply.code(400).send({ error: '缺少 conversation_id' });
    const hasPinned = body.pinned !== undefined;
    const hasMuted = body.muted !== undefined;
    if (!hasPinned && !hasMuted) {
      return reply.code(400).send({ error: '至少传 pinned / muted 之一' });
    }
    const pinnedIn = hasPinned ? normalizePrefFlag(body.pinned) : null;
    const mutedIn = hasMuted ? normalizePrefFlag(body.muted) : null;
    if ((hasPinned && pinnedIn === null) || (hasMuted && mutedIn === null)) {
      return reply.code(400).send({ error: 'pinned / muted 必须是布尔值' });
    }
    // 参与者校验：不能给不属于自己的会话写偏好（也避免存在性预言机，统一 403 文案）
    const conv = await query(
      'SELECT id, user1_id, user2_id FROM conversations WHERE id = ? LIMIT 1',
      [convId],
    );
    if (!isConversationParticipant(conv.rows[0], user.uid)) {
      return reply.code(403).send({ error: '会话不存在或不属于你' });
    }
    // 部分更新合并：未传字段保留现值（无现行则 0），再整行 upsert。
    const cur = await query<{ pinned: number; muted: number }>(
      'SELECT pinned, muted FROM conversation_prefs WHERE user_id = ? AND conversation_id = ? LIMIT 1',
      [user.uid, convId],
    );
    const pinned = pinnedIn ?? Number(cur.rows[0]?.pinned ?? 0);
    const muted = mutedIn ?? Number(cur.rows[0]?.muted ?? 0);
    const nowIso = new Date().toISOString();
    await query(
      `INSERT INTO conversation_prefs (user_id, conversation_id, pinned, muted, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, conversation_id) DO UPDATE SET
         pinned = EXCLUDED.pinned, muted = EXCLUDED.muted, updated_at = EXCLUDED.updated_at`,
      [user.uid, convId, pinned, muted, nowIso],
    );
    return reply.send({
      data: { conversation_id: convId, pinned: pinned === 1, muted: muted === 1, updated_at: nowIso },
      error: null,
    });
  });

  // 消息搜索（服务端查询）：仅本人参与会话，排除已撤回 / 本人软删或隐藏 /
  // 本人已删会话 / 暗号回执信号；关键词 LIKE 转义按字面匹配，限流 + 结果封顶。
  // 选服务端而非本地：本地只有消息快照缓存（每会话上限 100 条）且多设备
  // 不一致，搜不全历史；服务端是唯一全量真源，且权限口径与列表 RPC 一致。
  app.post('/api/messages/search', async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const body = (req.body ?? {}) as { keyword?: unknown; limit?: unknown };
    const keyword = typeof body.keyword === 'string' ? body.keyword.trim() : '';
    if (!keyword) return reply.code(400).send({ error: '缺少 keyword' });
    if (keyword.length > 64) return reply.code(400).send({ error: '关键词过长（上限 64 字）' });
    // 限流：LIKE 全表扫描是放大器，每用户 30 次/分钟足够正常打字防抖搜索
    if (!(await hitRateLimit(`msg-search:${user.uid}`, 30, 60_000))) {
      return reply.code(429).send({ error: '搜索过于频繁，请稍后再试' });
    }
    const limit = normalizeSearchLimit(body.limit);
    const pattern = `%${escapeLikePattern(keyword)}%`;
    // ILIKE：PG 不区分大小写；D1 通道由 pool.ts 翻译为 LIKE（SQLite 对
    // ASCII 默认不区分大小写），两边语义一致。content 截 4000 字防超长
    // 消息把结果集撑爆，片段由 buildSearchSnippet 在应用层截取。
    const { rows } = await query(
      `SELECT m.id, m.conversation_id, m.sender_id, m.content_type, m.created_at,
              substr(m.content, 1, 4000) AS content,
              CASE WHEN c.user1_id = ? THEN c.user2_id ELSE c.user1_id END AS peer_id,
              p.nickname AS peer_nickname, p.username AS peer_username
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN profiles p
         ON p.id = CASE WHEN c.user1_id = ? THEN c.user2_id ELSE c.user1_id END
       WHERE (c.user1_id = ? OR c.user2_id = ?)
         AND m.revoked_at IS NULL
         AND m.content_type IN ('text', 'emoji', 'file')
         AND m.content NOT LIKE 'where_ack:%'
         AND NOT EXISTS (SELECT 1 FROM message_deletes md
           WHERE md.message_id = m.id AND md.user_id = ?)
         AND NOT EXISTS (SELECT 1 FROM message_visibility mv
           WHERE mv.message_id = m.id AND mv.user_id = ?)
         AND NOT EXISTS (SELECT 1 FROM conversation_deletes cd
           WHERE cd.conversation_id = c.id AND cd.user_id = ?)
         AND m.content ILIKE ? ESCAPE '\\'
       ORDER BY m.created_at DESC
       LIMIT ${limit + 1}`,
      [user.uid, user.uid, user.uid, user.uid, user.uid, user.uid, user.uid, pattern],
    );
    const truncated = rows.length > limit;
    const items = rows.slice(0, limit).map((r: any) => ({
      id: r.id,
      conversation_id: r.conversation_id,
      sender_id: r.sender_id,
      content_type: r.content_type,
      created_at: r.created_at,
      peer_id: r.peer_id,
      peer_nickname: r.peer_nickname ?? null,
      peer_username: r.peer_username ?? null,
      snippet: buildSearchSnippet(String(r.content ?? ''), keyword),
    }));
    return reply.send({ data: { items, truncated }, error: null });
  });

  // 合并轮询：一次请求同时返回「对方新消息」+「状态变更（自己回执 + 对方撤回）」
  // 替代前端两次独立 API 调用，省一半 HTTP 往返
  app.post('/api/poll', async (req, reply) => {
    const user = await requireAuth(req, reply);
    if (!user) return;
    const { conversation_id, since_iso, status_since_iso } = (req.body ?? {}) as {
      conversation_id?: string;
      since_iso?: string;
      status_since_iso?: string;
    };
    if (!conversation_id || !since_iso) {
      return reply.code(400).send({ error: '缺少 conversation_id / since_iso' });
    }

    // 参与者校验：非参与者不得按 conversation_id 窃听他人会话（IDOR）
    const conv = await query(
      'SELECT id, user1_id, user2_id FROM conversations WHERE id = ? LIMIT 1',
      [conversation_id],
    );
    if (!isConversationParticipant(conv.rows[0], user.uid)) {
      return reply.code(403).send({ error: '会话不存在或不属于你' });
    }

    // 服务端时刻作为下一轮 status 游标（客户端时钟不可信）
    const serverTime = new Date().toISOString();
    // 1+2 并行：对方新消息（限 500，久离线分批续拉）+ 自己消息状态变更。
    // status 必须限界：此前无 since 无 LIMIT，每轮回传全部历史回执
    // （5 千条 ≈ 700KB/轮 × 40 轮/分钟）。有游标按三变更时刻过滤；
    // 无游标（首轮/旧客户端）只回最近 200 条对齐可见窗口。
    // statusChanges 含两类：①自己消息的送达/已读/撤回回执；
    // ②对方消息的撤回（对方撤回的是旧消息，created_at 不推进，
    // newMessages 的 since 游标永远捞不到——此前 selfhost 无 Realtime
    // 时对方撤回要等重进会话才同步，现随 poll 即时下发）。
    const statusSql = status_since_iso
      ? `SELECT id, delivered_at, read_at, revoked_at
           FROM messages
           WHERE conversation_id = ?
             AND ((sender_id = ?
                    AND (delivered_at >= ? OR read_at >= ? OR revoked_at >= ?))
                  OR (sender_id <> ? AND revoked_at >= ?))
           ORDER BY created_at DESC LIMIT 500`
      : `SELECT id, delivered_at, read_at, revoked_at
           FROM messages
           WHERE conversation_id = ?
             AND ((sender_id = ?
                    AND (delivered_at IS NOT NULL OR read_at IS NOT NULL OR revoked_at IS NOT NULL))
                  OR (sender_id <> ? AND revoked_at IS NOT NULL))
           ORDER BY created_at DESC LIMIT 200`;
    const statusParams = status_since_iso
      ? [conversation_id, user.uid, status_since_iso, status_since_iso, status_since_iso, user.uid, status_since_iso]
      : [conversation_id, user.uid, user.uid];
    const [{ rows: newMsgs }, { rows: statusChanges }] = await Promise.all([
      query(
        `SELECT m.id, m.conversation_id, m.sender_id, m.content, m.content_type,
                m.media_url, m.reply_to_id, m.reply_to_content,
                m.created_at, m.delivered_at, m.read_at, m.revoked_at
         FROM messages m
         WHERE m.conversation_id = ?
           AND m.sender_id <> ?
           AND m.created_at > ?
           AND NOT EXISTS (SELECT 1 FROM message_deletes md WHERE md.message_id = m.id AND md.user_id = ?)
           AND NOT EXISTS (SELECT 1 FROM message_visibility mv WHERE mv.message_id = m.id AND mv.user_id = ?)
         ORDER BY m.created_at ASC LIMIT 500`,
        [conversation_id, user.uid, since_iso, user.uid, user.uid],
      ),
      query(statusSql, statusParams),
    ]);

    return reply.send({ data: { newMessages: newMsgs, statusChanges, serverTime }, error: null });
  });
}
