import { Pool, Client } from 'pg';
import { env } from '../env.js';

/**
 * Workers 运行时注入的两种数据库通道（deploy/cloudflare/src/worker.ts 注入）：
 *   - __DETECT_D1__       D1 绑定（Workers Free 主路径，SQLite，无需外部数据库）
 *   - __DETECT_DB_URL__   Hyperdrive 连接串（旧路径，仍保留兼容）
 * Node / VPS / 本地路径没有注入：走 pg.Pool（PGlite 或真 Postgres）。
 */

interface D1Statement {
  bind(...params: unknown[]): D1Statement;
  // D1 .all() 实际返回 { results, success, meta }；兼容旧 { rows } 形状。
  all(): Promise<{ results?: unknown[]; rows?: unknown[]; success: boolean; meta: { changes: number } }>;
  run(): Promise<{ success: boolean; meta: { changes: number; last_row_id: number } }>;
}
interface D1Database {
  prepare(sql: string): D1Statement;
  batch(statements: { sql: string; params: unknown[] }[]): Promise<unknown[]>;
}

const workerD1 = (globalThis as Record<string, unknown>).__DETECT_D1__ as
  | D1Database
  | undefined;
const workerConnectionString = (globalThis as Record<string, unknown>).__DETECT_DB_URL__ as
  | string
  | undefined;

/**
 * PG 通道方言翻译：全代码库统一用 SQLite 风格 SQL（`?` 占位符 + strftime 时间），
 * 发出前翻译成 Postgres 方言：
 *   1. `?` → `$N`（按出现顺序；SQL 字符串内不得出现字面 `?`，已全库排查）
 *   2. strftime('%Y-%m-%dT%H:%M:%SZ','now') → to_char(now() AT TIME ZONE 'UTC',
 *      'YYYY-MM-DD"T"HH24:MI:SS"Z"')，输出格式逐字节一致，字符串排序/比较语义不变
 */
function translateForPg(text: string): string {
  let n = 0;
  return text
    .replace(/strftime\('%Y-%m-%dT%H:%M:%fZ','now'\)/g,
      "to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS\".\"MS\"Z\"')")
    .replace(/\?/g, () => `$${++n}`);
}

/** D1 通道：SQLite 无 ILIKE 关键字（其 LIKE 对 ASCII 默认不区分大小写），翻译回 LIKE。 */
function toSqlite(text: string): string {
  return text.replace(/\bILIKE\b/g, 'LIKE');
}

export const pool = workerConnectionString
  ? (undefined as unknown as Pool)
  : new Pool({
      connectionString: env.DATABASE_URL,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });

if (pool) {
  pool.on('error', (err) => {
    console.error('[db] 空闲连接异常：', err.message);
  });
}

async function d1Query<T = any>(
  text: string,
  params: any[] = [],
): Promise<{ rows: T[]; rowCount: number | null }> {
  // D1 .all() 返回 { results, success, meta }（不是 pg 的 { rows }），统一归一化。
  const out = await workerD1!.prepare(toSqlite(text)).bind(...params).all() as Record<string, unknown>;
  const list = (out.results ?? out.rows ?? []) as T[];
  return { rows: list, rowCount: list.length };
}

class D1TxClient {
  private stmts: { sql: string; params: unknown[] }[] = [];

  constructor(private readonly d1: D1Database) {}

  async query<T = any>(text: string, params: any[] = []): Promise<{ rows: T[]; rowCount: number | null }> {
    // 先立即执行以返回真实行集（事务内读取场景），语句同时留痕供批量提交
    const out = await this.d1.prepare(toSqlite(text)).bind(...params).all() as Record<string, unknown>;
    const list = (out.results ?? out.rows ?? []) as T[];
    this.stmts.push({ sql: text, params });
    return { rows: list, rowCount: list.length };
  }

  async flush(): Promise<void> {
    if (!this.stmts.length) return;
    await this.d1.batch(this.stmts);
    this.stmts = [];
  }
}

async function d1Transaction<T>(
  fn: (client: D1TxClient) => Promise<T>,
): Promise<T> {
  const tx = new D1TxClient(workerD1!);
  try {
    const result = await fn(tx);
    await tx.flush();
    return result;
  } catch (e) {
    // D1 batch 无法回滚已立即执行的语句；单语句语句组原子性由 batch 提供。
    // 当前 src 内无 withTransaction 调用方，风险面收敛；新增调用方需自行保证幂等。
    console.error('[db] D1 事务失败（已执行语句不回滚）：', e instanceof Error ? e.message : String(e));
    throw e;
  }
}

export async function query<T = any>(
  text: string,
  params: any[] = [],
): Promise<{ rows: T[]; rowCount: number | null }> {
  const start = Date.now();
  try {
    if (workerD1) return await d1Query<T>(text, params);
    if (workerConnectionString) {
      const client = new Client({ connectionString: workerConnectionString });
      await client.connect();
      try {
        const res = await client.query(translateForPg(text), params);
        return { rows: res.rows as T[], rowCount: res.rowCount };
      } finally {
        await client.end();
      }
    }
    const res = await pool.query(translateForPg(text), params);
    return { rows: res.rows, rowCount: res.rowCount };
  } finally {
    if (Date.now() - start > 200) {
      console.warn(`[db] 慢查询 ${Date.now() - start}ms:`, text.slice(0, 120));
    }
  }
}

export async function withTransaction<T>(
  fn: (client: import('pg').PoolClient | D1TxClient) => Promise<T>,
): Promise<T> {
  if (workerD1) return d1Transaction(fn);
  if (workerConnectionString) {
    const client = new Client({ connectionString: workerConnectionString });
    await client.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client as unknown as import('pg').PoolClient);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      await client.end();
    }
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
