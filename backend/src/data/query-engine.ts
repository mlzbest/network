import { query } from '../db/pool.js';
import { isKnownTable, isKnownColumn } from '../db/schema-map.js';
import {
  ownershipWhere,
  enforceInsertOwner,
  classifyMessageUpdate,
  DELETE_ALLOWED_TABLES,
  REVOKE_WINDOW_MS,
  type Op,
} from './ownership.js';

export interface Filter {
  t: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'is' | 'like' | 'ilike' | 'in' | 'or' | 'filter';
  c?: string;
  v?: unknown;
  /** or 专用：逗号分隔的 col.op.val 解析后的子条件 */
  parts?: Array<{ c: string; op: string; v: unknown }>;
  /** filter 通用操作符 */
  op?: string;
}

export interface OrderSpec {
  c: string;
  asc?: boolean;
  nullsFirst?: boolean;
}

export interface QuerySpec {
  op: Op;
  table: string;
  columns?: string;
  values?: Record<string, unknown>;
  /** upsert 冲突目标列（逗号分隔），对齐 supabase-js onConflict */
  onConflict?: string;
  filters?: Filter[];
  order?: OrderSpec[];
  limit?: number;
  offset?: number;
  single?: boolean;
  maybeSingle?: boolean;
}

const SIMPLE_OP: Record<string, string> = {
  eq: '=',
  neq: '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  like: 'LIKE',
  // 大小写语义在两侧方言不同，必须显式区分：
  //   PG：LIKE 区分大小写、ILIKE 不区分；SQLite：LIKE 对 ASCII 默认不区分。
  // builder 统一发 ILIKE（语义=不区分大小写），由 pool.ts 按通道翻译：
  //   D1 通道 ILIKE→LIKE（SQLite 无 ILIKE 关键字）；PG 通道 ILIKE 原样。
  ilike: 'ILIKE',
};

class Builder {
  private params: unknown[] = [];
  private idx = 0;

  next(value: unknown): string {
    this.idx += 1;
    this.params.push(value);
    // SQLite/D1 用 ? 占位符；参数顺序与 PG 路径一致（ownership 谓词先占用第 1 位）
    return '?';
  }

  get length() {
    return this.idx;
  }

  get values() {
    return this.params;
  }
}

/**
 * 过滤列校验：列名无法参数化，只能白名单。filter/or 的列名此前未校验，
 * 任意登录用户可把列名写成子查询表达式注入，或拿敏感列当过滤列逐字猜值
 * （敏感列预言机）。所有过滤列必须在表列白名单内且不在敏感列名单内。
 */
function assertFilterColumn(table: string, col: string): void {
  if (!isKnownColumn(table, col) || (SENSITIVE_COLUMNS[table] ?? []).includes(col)) {
    throw new Error(`未知或不允许过滤的列: ${table}.${col}`);
  }
}

function buildFilter(table: string, f: Filter, b: Builder): string {
  // .or('col.op.val,col2.op2.val') 原始字符串：客户端直接透传，这里解析
  if (f.t === 'or' && (f as any).raw && !f.parts) {
    f = parseOr((f as any).raw as string);
  }
  if (f.t === 'or') {
    const parts = (f.parts ?? []).map((p) => {
      assertFilterColumn(table, p.c);
      return `(${buildSimple(p.c, p.op, p.v, b)})`;
    });
    return parts.length ? parts.join(' OR ') : '1=0';
  }
  const col = f.c!;
  assertFilterColumn(table, col);
  if (f.t === 'in') {
    const arr = Array.isArray(f.v) ? (f.v as unknown[]) : [];
    if (arr.length === 0) return '1=0'; // 空集 → 不匹配任何行
    if (arr.length > 1000) throw new Error('in 过滤数组过长（上限 1000）');
    const placeholders = arr.map((x) => b.next(x));
    return `${col} IN (${placeholders.join(', ')})`;
  }
  if (f.t === 'is') {
    if (f.v === null || f.v === 'null') return `${col} IS NULL`;
    if (f.v === true || f.v === 'true') return `${col} IS TRUE`;
    if (f.v === false || f.v === 'false') return `${col} IS FALSE`;
    return `${col} IS NULL`;
  }
  if (f.t === 'filter') {
    return buildSimple(col, f.op ?? 'eq', f.v, b);
  }
  return buildSimple(col, f.t, f.v, b);
}

function buildSimple(col: string, op: string, value: unknown, b: Builder): string {
  // PostgREST 的 not.is.null / is.null（回执查询在用）
  if (op === 'not.is' && (value === null || value === 'null')) return `${col} IS NOT NULL`;
  if (op === 'is' && (value === null || value === 'null')) return `${col} IS NULL`;
  const sqlOp = SIMPLE_OP[op];
  if (!sqlOp) throw new Error(`不支持的过滤操作符: ${op}`);
  return `${col} ${sqlOp} ${b.next(value)}`;
}

/**
 * 解析 PostgREST 风格的 `.or('user1_id.eq.x,user2_id.eq.y')` 文本。
 * 支持 `col.op.val` 与 `col.not.is.null` 逗号分隔。
 * 解析失败的段直接抛错（此前静默跳过，会把条件悄悄放宽）。
 */
export function parseOr(raw: string): Filter {
  const parts: Array<{ c: string; op: string; v: unknown }> = [];
  for (const seg of raw.split(',')) {
    const m = seg.trim().match(/^(\w+)\.(not\.is|\w+)\.(.+)$/);
    if (!m) throw new Error(`无法解析 or 条件: ${seg.trim()}`);
    parts.push({ c: m[1], op: m[2], v: m[3] });
  }
  return { t: 'or', parts };
}

/**
 * 不允许经 /api/db 过滤/写入的敏感列（防预言机与任意列写）。
 * profiles 的 SELECT 对全体登录用户开放（联系人列表/对端资料需要），
 * 因此返回行也要剔除：口令/找回哈希对所有人（含本人）剔除；
 * email/openid/unionid/recovery_sent_at 仅本人行保留，他人行剔除。
 * 后端 auth/edge 层读这些列走 pool.query 直连，不经过本引擎，不受影响。
 */
const SENSITIVE_COLUMNS: Record<string, string[]> = {
  profiles: ['password_hash', 'recovery_token_hash', 'recovery_sent_at', 'email', 'openid', 'unionid'],
};

const ALWAYS_STRIP: Record<string, string[]> = {
  profiles: ['password_hash', 'recovery_token_hash'],
};

function stripSensitive(table: string, rows: any[], uid: string): any[] {
  const cols = SENSITIVE_COLUMNS[table];
  if (!cols || cols.length === 0) return rows;
  const always = ALWAYS_STRIP[table] ?? [];
  return rows.map((row) => {
    if (!row) return row;
    const copy = { ...row };
    for (const c of always) delete copy[c];
    if (copy.id !== uid) {
      for (const c of cols) delete copy[c];
    }
    return copy;
  });
}

/**
 * update 列级写白名单：只允许前端实际在用的列（已读/撤回/资料编辑/会话摘要等）。
 * 归属列（id/user_id/sender_id/conversation_id/user1_id/user2_id）与敏感列一律禁写，
 * 防止参与者改对方消息发送者、换会话成员、改绑 openid 等。
 * 未列出的表不允许经 /api/db update。
 */
const UPDATE_WRITABLE: Record<string, Set<string>> = {
  profiles: new Set([
    'nickname', 'avatar_url', 'hide_presence',
    'last_login_at', 'last_logout_at', 'last_seen_boundary_at', 'last_active_at',
    'presence_state', 'presence_at', 'last_lat', 'last_lng', 'last_location_at',
  ]),
  conversations: new Set(['last_message', 'last_message_at']),
  messages: new Set(['read_at', 'delivered_at', 'revoked_at']),
  user_location_history: new Set(['name', 'address']),
  user_we_run_steps: new Set(['steps', 'updated_at']),
};

/** 客户端 upsert 白名单：本人标记/本人数据表（删除标记走这里，见 deleteConversation） */
const UPSERT_ALLOWED_TABLES = new Set([
  'conversation_deletes',
  'message_deletes',
  'message_visibility',
  'user_we_run_steps',
]);

/**
 * 执行一次查询。返回 { data, error }，形状对齐 supabase-js。
 */
export async function runQuery(spec: QuerySpec, uid: string): Promise<{ data: any; error: any }> {
  const { op, table } = spec;
  if (!isKnownTable(table)) {
    return { data: null, error: { message: `未知表: ${table}` } };
  }

  // 列名校验（select 列、values 列）
  if (spec.columns && spec.columns.trim() !== '*') {
    for (const c of spec.columns.split(',')) {
      const col = c.trim();
      if (!isKnownColumn(table, col)) {
        return { data: null, error: { message: `未知列: ${table}.${col}` } };
      }
    }
  }

  const b = new Builder();
  const ownership = ownershipWhere(table, op, uid);

  try {
    if (op === 'select') {
      // ownershipWhere 返回的谓词固定以 ? 引用当前用户，因此必须在任何
      // 过滤参数之前占用 ?，否则 ? 会被第一个 filter 值抢占（越权）或空缺（报错）。
      if (ownership) for (const p of ownership.params) b.next(p);
      const cols = spec.columns && spec.columns.trim() !== '*' ? spec.columns : '*';
      let sql = `SELECT ${cols} FROM ${table}`;
      const where: string[] = [];
      if (ownership) where.push(ownership.sql);
      for (const f of spec.filters ?? []) {
        where.push(buildFilter(table, f, b));
      }
      if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
      for (const o of spec.order ?? []) {
        if (!isKnownColumn(table, o.c) || (SENSITIVE_COLUMNS[table] ?? []).includes(o.c)) {
          return { data: null, error: { message: `未知排序列: ${table}.${o.c}` } };
        }
      }
      if (spec.order?.length) {
        sql +=
          ' ORDER BY ' +
          spec.order
            .map((o) => {
              const dir = o.asc === false ? 'DESC' : 'ASC';
              const nulls = o.nullsFirst ? ' NULLS FIRST' : o.asc === false ? ' NULLS LAST' : '';
              return `${o.c} ${dir}${nulls}`;
            })
            .join(', ');
      }
      // 未传 limit 也封顶 1000：无界 select 随数据增长线性膨胀（与显式上限对齐）
      sql += ` LIMIT ${typeof spec.limit === 'number' ? Math.min(1000, Math.max(0, Math.floor(spec.limit))) : 1000}`;
      if (typeof spec.offset === 'number') sql += ` OFFSET ${Math.min(100000, Math.max(0, Math.floor(spec.offset)))}`;
      const res = await query(sql, b.values);
      return finalizeSelect(stripSensitive(table, res.rows, uid), spec);
    }

    if (op === 'insert' || op === 'upsert') {
      // upsert 只放行「本人标记/本人数据」类表：messages/conversations/profiles
      // 若放行，冲突更新可改写他人行（enforceInsertOwner 只绑新行所有者，
      // 挡不住 ON CONFLICT 命中既有行后的 UPDATE 部分）。
      if (op === 'upsert' && !UPSERT_ALLOWED_TABLES.has(table)) {
        return { data: null, error: { message: `不允许客户端 upsert: ${table}` } };
      }
      const values = await enforceInsertOwner(table, spec.values ?? {}, uid);
      for (const c of Object.keys(values)) {
        if ((SENSITIVE_COLUMNS[table] ?? []).includes(c)) {
          return { data: null, error: { message: `不允许写入敏感列: ${table}.${c}` } };
        }
      }
      const cols = Object.keys(values);
      if (cols.length === 0) {
        return { data: null, error: { message: 'insert 至少需要一个字段' } };
      }
      const placeholders = cols.map((c) => b.next((values as any)[c]));
      let sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`;
      if (op === 'upsert') {
        const conflictCols = (spec.onConflict ?? '')
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean);
        if (conflictCols.length === 0) {
          return { data: null, error: { message: 'upsert 必须指定 onConflict 列' } };
        }
        for (const c of conflictCols) {
          if (!isKnownColumn(table, c) || !cols.includes(c)) {
            return { data: null, error: { message: `upsert onConflict 列不合法: ${table}.${c}` } };
          }
        }
        // 冲突时更新非冲突列；无可更新列（如删除标记只有冲突列本身）时
        // 做一列自赋值空更新——DO NOTHING 在冲突时 RETURNING 零行，
        // 前端会误判「被 RLS 拦截」。PG/SQLite 均支持 EXCLUDED。
        const updateCols = cols.filter((c) => !conflictCols.includes(c) && c !== 'id');
        const sets = updateCols.length
          ? updateCols.map((c) => `${c} = EXCLUDED.${c}`)
          : [`${conflictCols[0]} = EXCLUDED.${conflictCols[0]}`];
        sql += ` ON CONFLICT (${conflictCols.join(', ')}) DO UPDATE SET ${sets.join(', ')}`;
      }
      sql += ' RETURNING *';
      const res = await query(sql, b.values);
      // insert/upsert 同样要支持 .select(...).single()：PostgREST 语义下返回写入行本身
      return finalizeSelect(stripSensitive(table, res.rows, uid), spec);
    }

    if (op === 'update') {
      const values = spec.values ?? {};
      const setCols = Object.keys(values);
      if (setCols.length === 0) {
        return { data: null, error: { message: 'update 至少需要一个字段' } };
      }
      const writable = UPDATE_WRITABLE[table];
      for (const c of setCols) {
        if (!writable || !writable.has(c)) {
          return { data: null, error: { message: `不允许更新的列: ${table}.${c}` } };
        }
      }
      // messages 角色语义：撤回仅发送者（未读+窗口内），已读/送达仅接收者。
      // 此前只验会话参与者，参与者可撤回对方消息、给自己消息标已读伪造回执。
      let messageKind: 'revoke' | 'receipt' | null = null;
      if (table === 'messages') {
        const cls = classifyMessageUpdate(values);
        if ('error' in cls) return { data: null, error: { message: cls.error } };
        messageKind = cls.kind;
      }
      // 会话摘要长度封顶，防参与者把 last_message 写成超大文本拖慢列表
      if (table === 'conversations' && typeof values.last_message === 'string'
        && values.last_message.length > 500) {
        values.last_message = values.last_message.slice(0, 500);
      }
      // 参数消费顺序必须与 SQL 文本顺序一致：SET 的 ? 在前，ownership/过滤在后。
      // delivered_at 用 COALESCE 保留首次送达时间（前端标已读时顺带传 delivered_at=now，
      // 直接覆盖会把送达时刻改成已读时刻）。
      const sets = setCols.map((c) =>
        table === 'messages' && c === 'delivered_at'
          ? `delivered_at = COALESCE(delivered_at, ${b.next((values as any)[c])})`
          : `${c} = ${b.next((values as any)[c])}`,
      );
      if (ownership) for (const p of ownership.params) b.next(p);
      let sql = `UPDATE ${table} SET ${sets.join(', ')}`;
      const where: string[] = [];
      if (ownership) where.push(ownership.sql);
      if (messageKind === 'revoke') {
        where.push(`sender_id = ${b.next(uid)}`);
        where.push('read_at IS NULL');
        where.push('revoked_at IS NULL');
        where.push(`created_at > ${b.next(new Date(Date.now() - REVOKE_WINDOW_MS).toISOString())}`);
      } else if (messageKind === 'receipt') {
        where.push(`sender_id <> ${b.next(uid)}`);
        if (setCols.includes('read_at')) where.push('read_at IS NULL');
        else where.push('delivered_at IS NULL');
      }
      for (const f of spec.filters ?? []) where.push(buildFilter(table, f, b));
      if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
      sql += ` RETURNING ${returningCols(spec)}`;
      const res = await query(sql, b.values);
      return finalizeSelect(stripSensitive(table, res.rows, uid), spec);
    }

    if (op === 'delete') {
      // 客户端硬删白名单：messages/conversations/profiles 不许硬删
      // （软删标记 + purge 双删清理才是既定语义，参与者不能单方抹历史）
      if (!DELETE_ALLOWED_TABLES.has(table)) {
        return { data: null, error: { message: `不允许客户端删除: ${table}（请走软删标记）` } };
      }
      // 同 select：先占用 ? 供 ownership 谓词使用
      if (ownership) for (const p of ownership.params) b.next(p);
      let sql = `DELETE FROM ${table}`;
      const where: string[] = [];
      if (ownership) where.push(ownership.sql);
      for (const f of spec.filters ?? []) where.push(buildFilter(table, f, b));
      if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
      sql += ` RETURNING ${returningCols(spec)}`;
      const res = await query(sql, b.values);
      return finalizeSelect(stripSensitive(table, res.rows, uid), spec);
    }

    return { data: null, error: { message: `不支持的操作: ${op}` } };
  } catch (e: any) {
    return { data: null, error: { message: e?.message ?? String(e) } };
  }
}

/** update/delete 按客户端 .select(cols) 瘦身 RETURNING；未指定保持 *（广播/旧调用兼容） */
function returningCols(spec: QuerySpec): string {
  return spec.columns && spec.columns.trim() !== '*' ? spec.columns : '*';
}

function finalizeSelect(
  rows: any[],
  spec: QuerySpec,
): { data: any; error: any } {
  if (spec.single || spec.maybeSingle) {
    if (rows.length > 1) {
      return { data: null, error: { message: '结果多于 1 行（single/maybeSingle 要求唯一）' } };
    }
    if (rows.length === 0) {
      if (spec.single) return { data: null, error: { message: '没有找到结果', code: 'PGRST116' } };
      return { data: null, error: null };
    }
    return { data: rows[0], error: null };
  }
  return { data: rows, error: null };
}
