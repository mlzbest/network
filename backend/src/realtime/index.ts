import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { parseAuth } from '../auth/guard.js';
import { query } from '../db/pool.js';

let io: Server | null = null;

// 会话参与者缓存：批量写（markAsRead 一次更新 N 行）此前逐行查 conversations，
// N 行 = N 次查库。参与者极少变化，60s TTL 缓存把批次内查询降为 1 次。
const participantsCache = new Map<string, { ids: string[]; at: number }>();

export function initRealtime(server: HttpServer) {
  io = new Server(server, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
  });

  io.use(async (socket, next) => {
    // 握手强制验 JWT：未登录连接一律拒绝，不再放行匿名连接。
    // 前端 selfhost 适配器当前以轮询兜底、不建 socket 连接，
    // 因此收紧握手不会影响现有小程序；将来接入 socket 时须带 token。
    const token =
      (socket.handshake.auth as any)?.token ||
      (socket.handshake.query as any)?.token;
    if (!token || typeof token !== 'string') {
      return next(new Error('unauthorized'));
    }
    const user = await parseAuth({ headers: { authorization: `Bearer ${token}` } } as any);
    if (!user) return next(new Error('unauthorized'));
    socket.data.uid = user.uid;
    next();
  });

  io.on('connection', (socket) => {
    const uid: string = socket.data.uid;
    socket.join(`user:${uid}`);
    broadcastPresence(uid, 'online');
    socket.on('disconnect', () => {
      broadcastPresence(uid, 'offline');
    });
  });

  return io;
}

/** 向某用户的所有连接推送 */
export function pushToUser(uid: string, event: string, payload: unknown) {
  io?.to(`user:${uid}`).emit(event, payload);
}

/** profiles 行下发前剔除敏感列（与 query-engine 的口径一致） */
function sanitizeRow(table: string, row: unknown): unknown {
  if (table !== 'profiles' || !row || typeof row !== 'object') return row;
  const copy = { ...(row as Record<string, unknown>) };
  for (const c of ['password_hash', 'recovery_token_hash', 'recovery_sent_at', 'email', 'openid', 'unionid']) {
    delete copy[c];
  }
  return copy;
}

/**
 * 计算一条变更应投递给哪些用户。拿不到归属时返回空集（宁可不推，
 * 前端有轮询兜底），绝不全广播消息行。
 */
async function recipientsFor(
  table: string,
  newRow: unknown,
  oldRow?: unknown,
): Promise<string[] | 'all-authed'> {
  const row = (newRow ?? oldRow) as Record<string, unknown> | null;
  if (!row || typeof row !== 'object') return [];
  switch (table) {
    case 'messages': {
      const convId = row.conversation_id as string | undefined;
      if (!convId) return [];
      const hit = participantsCache.get(convId);
      if (hit && Date.now() - hit.at < 60_000) return hit.ids;
      const { rows } = await query<{ user1_id: string; user2_id: string }>(
        'SELECT user1_id, user2_id FROM conversations WHERE id = ? LIMIT 1',
        [convId],
      );
      const conv = rows[0];
      if (!conv) return [];
      const ids = [conv.user1_id, conv.user2_id].filter(Boolean);
      participantsCache.set(convId, { ids, at: Date.now() });
      return ids;
    }
    case 'conversations': {
      const ids = [row.user1_id, row.user2_id].filter(
        (x): x is string => typeof x === 'string' && !!x,
      );
      if (ids.length) return ids;
      // purge 路径只带 { id }：会话行已删，无法反查参与者，放弃推送（轮询兜底）
      return [];
    }
    case 'profiles':
      // 资料/在线状态对全体登录用户可见（与 /api/db 的 profiles SELECT 口径一致），
      // 但只投递给已验签连接，且行已剔除敏感列。
      return 'all-authed';
    default: {
      // conversation_deletes / message_deletes / message_visibility /
      // login_events / user_location_history / user_we_run_steps 等本人行
      const uid = row.user_id;
      return typeof uid === 'string' && uid ? [uid] : [];
    }
  }
}

/** 广播数据变更（替代 postgres_changes）：按归属定向投递，禁止全广播 */
export function broadcastChange(
  table: string,
  eventType: 'INSERT' | 'UPDATE' | 'DELETE',
  newRow: unknown,
  oldRow?: unknown,
) {
  if (!io) return;
  const payload = {
    eventType,
    new: sanitizeRow(table, newRow),
    old: sanitizeRow(table, oldRow),
  };
  void (async () => {
    try {
      const recipients = await recipientsFor(table, newRow, oldRow);
      if (recipients === 'all-authed') {
        // 握手已强制验签，io.emit 的受众即全体登录用户
        io?.emit(`table:${table}`, payload);
        io?.emit('any', { table, ...payload });
        return;
      }
      for (const uid of new Set(recipients)) {
        io?.to(`user:${uid}`).emit(`table:${table}`, payload);
        io?.to(`user:${uid}`).emit('any', { table, ...payload });
      }
    } catch (e) {
      console.error('[realtime] broadcastChange failed:', e);
    }
  })();
}

/** 在线状态广播（presence）：仅已验签连接可达 */
export function broadcastPresence(uid: string, state: 'online' | 'offline') {
  io?.emit('presence', { uid, state });
}

export function getIO(): Server | null {
  return io;
}
