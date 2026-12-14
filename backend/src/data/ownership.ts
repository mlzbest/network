import { query } from '../db/pool.js';
import { isKnownColumn } from '../db/schema-map.js';

export type Op = 'select' | 'insert' | 'upsert' | 'update' | 'delete';

/**
 * 会话参与者判定（/api/poll 与 purge RPC 共用同一口径）：
 * 非参与者一律拒绝，防按 conversation_id 窃听他人会话（IDOR）。
 */
export function isConversationParticipant(
  conv: { user1_id?: unknown; user2_id?: unknown } | null | undefined,
  uid: string,
): boolean {
  if (!conv || !uid) return false;
  return conv.user1_id === uid || conv.user2_id === uid;
}

/**
 * 自研后端对 RLS 的等价替代：返回必须注入到 WHERE 的所有权谓词。
 * 返回 null 表示「无限制（允许读取全部）」。
 *
 * 规则依据原 Supabase RLS 策略语义反推：
 *  - profiles：SELECT 对所有登录用户可见（联系人/对端资料），但位置/在线
 *    私有列由 query-engine 按「本人 + 会话对方」剥离；写操作限定 id = uid
 *  - conversations / messages：仅参与者可访问
 *  - login_events / user_location_history：SELECT 本人 + 会话对方
 *    （check stats / 对方上线统计 / 轨迹的既有功能），写仅本人；
 *    陌生登录用户读不到（2.1.0 隐私收口，此前 legacy RLS 全员可读、
 *    selfhost 又只许本人导致对端统计恒空，两边一起收口到会话关系）
 *  - *_deletes / *_visibility / steps：仅本人行
 */
export function ownershipWhere(
  table: string,
  op: Op,
  uid: string,
): { sql: string; params: unknown[] } | null {
  switch (table) {
    case 'profiles':
      if (op === 'select') return null; // 可读全部
      return { sql: 'id = ?', params: [uid] };
    case 'conversations':
      if (op === 'insert' || op === 'upsert') return null; // 由 enforceInsertOwner 单独校验参与者
      return { sql: '(user1_id = ? OR user2_id = ?)', params: [uid, uid] };
    case 'messages': {
      if (op === 'insert' || op === 'upsert') return null; // 由 enforceInsertOwner 校验会话归属 + 发送者
      const sql =
        'conversation_id IN (SELECT id FROM conversations WHERE user1_id = ? OR user2_id = ?)';
      return { sql, params: [uid, uid] };
    }
    case 'login_events':
    case 'user_location_history':
      if (op === 'select') {
        return {
          sql: `(user_id = ? OR user_id IN (
            SELECT CASE WHEN user1_id = ? THEN user2_id ELSE user1_id END
            FROM conversations WHERE user1_id = ? OR user2_id = ?
          ))`,
          params: [uid, uid, uid, uid],
        };
      }
      return { sql: 'user_id = ?', params: [uid] };
    case 'conversation_deletes':
    case 'message_deletes':
    case 'message_visibility':
    case 'user_we_run_steps':
      return { sql: 'user_id = ?', params: [uid] };
    default:
      return null;
  }
}

/** 撤回窗口（与前端 REVOKE_WINDOW_MS 一致，服务端同样强制，防绕过前端时限） */
export const REVOKE_WINDOW_MS = 2 * 60 * 1000;

/**
 * messages UPDATE 的角色语义分类：
 *  - revoke：仅 revoked_at 单列、非空时间——只有发送者能撤回自己的消息
 *  - receipt：read_at / delivered_at——只有接收者能标已读/送达
 * 混合写（撤回+已读同批）、置空（取消撤回/取消已读）、非法时间一律拒绝。
 * 具体行级谓词（sender_id =/<> uid、未读、窗口内）由 query-engine 注入。
 */
export type MessageUpdateKind = 'revoke' | 'receipt';

export function classifyMessageUpdate(
  values: Record<string, unknown>,
): { kind: MessageUpdateKind } | { error: string } {
  const cols = Object.keys(values);
  const isTime = (v: unknown) =>
    typeof v === 'string' && v.length > 0 && !Number.isNaN(Date.parse(v));
  if (cols.includes('revoked_at')) {
    if (cols.length !== 1) return { error: '撤回只能单独更新 revoked_at' };
    if (!isTime(values.revoked_at)) return { error: 'revoked_at 必须是非空时间（不可取消撤回）' };
    return { kind: 'revoke' };
  }
  for (const c of cols) {
    if (c !== 'read_at' && c !== 'delivered_at') return { error: `不允许更新的列: messages.${c}` };
    if (!isTime(values[c])) return { error: `${c} 必须是非空时间（不可取消已读/送达）` };
  }
  return { kind: 'receipt' };
}

/**
 * 客户端经 /api/db 允许硬删的表：只有「本人标记」类表。
 * messages / conversations / profiles 禁止客户端硬删——删消息走
 * message_deletes 软删、删会话走 conversation_deletes + purge RPC 双删清理，
 * 参与者不能单方抹掉对方也看得到的历史。
 */
export const DELETE_ALLOWED_TABLES = new Set([
  'conversation_deletes',
  'message_deletes',
  'message_visibility',
  'login_events',
  'user_location_history',
  'user_we_run_steps',
]);

/**
 * 写入（insert）前强制把「所有者列」绑定到当前用户，防止越权冒充。
 * 返回可能被修正后的 values，若非法则抛出。
 */
export async function enforceInsertOwner(
  table: string,
  values: Record<string, unknown>,
  uid: string,
): Promise<Record<string, unknown>> {
  const v = { ...values };
  switch (table) {
    case 'profiles':
      v.id = uid; // 自建后 profile.id 即账号主键
      break;
    case 'conversations': {
      const a = v.user1_id;
      const b = v.user2_id;
      if (a !== uid && b !== uid) {
        // 若客户端只填了对方，则把当前用户补为 user1_id
        if (a == null || b == null) {
          v.user1_id = uid;
          if (v.user2_id == null) v.user2_id = a ?? b;
        } else {
          throw new Error('FORBIDDEN: 你不能创建不属于自己的会话');
        }
      }
      if (!v.user1_id || !v.user2_id || v.user1_id === v.user2_id) {
        throw new Error('FORBIDDEN: 会话成员不合法');
      }
      break;
    }
    case 'messages': {
      v.sender_id = uid; // 发送者必须是本人
      // 回执/撤回状态不许 insert 时伪造：已读/撤回强制为空，
      // 送达时间由服务端落库时刻生成（不信客户端时钟）。
      v.read_at = null;
      v.revoked_at = null;
      v.delivered_at = new Date().toISOString();
      // 校验会话确实属于本人
      const { rows } = await query<{ id: string }>(
        'SELECT id FROM conversations WHERE id = ? AND (user1_id = ? OR user2_id = ?) LIMIT 1',
        [v.conversation_id, uid, uid],
      );
      if (!rows[0]) throw new Error('FORBIDDEN: 会话不存在或不属于你');
      // 引用目标必须同会话，防跨会话引用探测/伪造引用内容归属
      if (v.reply_to_id != null) {
        const { rows: ref } = await query<{ id: string }>(
          'SELECT id FROM messages WHERE id = ? AND conversation_id = ? LIMIT 1',
          [v.reply_to_id, v.conversation_id],
        );
        if (!ref[0]) throw new Error('FORBIDDEN: 引用消息不在本会话');
      }
      break;
    }
    case 'conversation_deletes': {
      v.user_id = uid;
      // 只能标记自己参与的会话（防替他人会话写删除标记污染 purge 计数）
      const { rows } = await query<{ id: string }>(
        'SELECT id FROM conversations WHERE id = ? AND (user1_id = ? OR user2_id = ?) LIMIT 1',
        [v.conversation_id, uid, uid],
      );
      if (!rows[0]) throw new Error('FORBIDDEN: 会话不存在或不属于你');
      break;
    }
    case 'message_deletes':
    case 'message_visibility': {
      v.user_id = uid;
      // 软删/隐藏标记只能针对自己参与会话里的消息（与 legacy RLS 同口径）
      const { rows } = await query<{ id: string }>(
        `SELECT m.id FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.id = ? AND (c.user1_id = ? OR c.user2_id = ?) LIMIT 1`,
        [v.message_id, uid, uid],
      );
      if (!rows[0]) throw new Error('FORBIDDEN: 消息不存在或不属于你');
      break;
    }
    case 'login_events':
    case 'user_location_history':
    case 'user_we_run_steps':
      v.user_id = uid;
      break;
    default:
      break;
  }
  // 列名校验
  for (const key of Object.keys(v)) {
    if (!isKnownColumn(table, key)) throw new Error(`UNKNOWN_COLUMN: ${table}.${key}`);
  }
  return v;
}
