/**
 * 初始化「检测网络」数据库 schema（幂等，双通道）：
 *
 * D1 通道（Workers Free 主路径，wrangler.workers.jsonc 含 d1_databases）：
 *   node scripts/bootstrap-db.mjs            # 自动识别 D1 配置
 *   → wrangler d1 execute detect-network-db --remote --file schema.d1.sql
 *   → sqlite_master 核对 10 张业务表
 *
 * Postgres 通道（VPS / 容器 / 本地 PGlite）：
 *   DATABASE_URL='postgres://…' node scripts/bootstrap-db.mjs
 *   → 直接执行 backend/src/db/schema.sql，pg_tables 核对
 *
 * 不灌数据、不回显连接串。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const BACKEND = join(ROOT, '..', '..', 'backend');
const WRANGLER_CFG = join(ROOT, 'wrangler.workers.jsonc');
const SCHEMA_PG = join(BACKEND, 'src', 'db', 'schema.sql');
const SCHEMA_D1 = join(BACKEND, 'src', 'db', 'schema.d1.sql');

// 与 schema 的实际 10 张业务表保持一致（auth 安全表不在此核对清单内）。
const TABLES = [
  'profiles', 'conversations', 'messages', 'user_we_run_steps',
  'conversation_deletes', 'conversation_prefs', 'message_deletes', 'message_visibility',
  'login_events', 'user_location_history',
];

const args = process.argv.slice(2);
const explicitFile = (() => {
  const i = args.indexOf('--env-file');
  return i >= 0 && args[i + 1] ? args[i + 1] : '';
})();

function keyFromFile(p, key) {
  if (!existsSync(p)) return '';
  for (const raw of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith(`${key}=`)) continue;
    let v = line.slice(key.length + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    return v;
  }
  return '';
}

/** wrangler.workers.jsonc 是否配置了 D1 绑定（去注释后解析） */
function d1Configured() {
  if (!existsSync(WRANGLER_CFG)) return false;
  // 注意：不能用 /\/\/.*$/gm 无差别剥离——会把 "https://…" 里的 // 当注释吃掉。
  // 只剥离行首/空白之后的 //（URL 中 // 前是冒号，不受影响）。
  const raw = readFileSync(WRANGLER_CFG, 'utf8')
    .replace(/(^|\s)\/\/.*$/gm, '$1')
    .replace(/,\s*}/g, '}');
  try {
    const cfg = JSON.parse(raw);
    return Array.isArray(cfg.d1_databases) && cfg.d1_databases.length > 0;
  } catch {
    return false;
  }
}

function runWrangler(args) {
  const wranglerJs = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const r = spawnSync(process.execPath, [wranglerJs, ...args], {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
  });
  return r.status === 0;
}

async function bootstrapD1() {
  const dbName = 'detect-network-db';
  if (!existsSync(SCHEMA_D1)) {
    console.error(`[db] 找不到 D1 schema：${SCHEMA_D1}`);
    process.exit(1);
  }
  console.log(`[db] D1 通道：wrangler d1 execute ${dbName} --remote`);
  if (!runWrangler(['d1', 'execute', dbName, '--remote', '--file', SCHEMA_D1])) {
    console.error('[db] D1 schema 执行失败');
    process.exit(1);
  }
  console.log('[db] schema.d1.sql 执行完成（全部 CREATE IF NOT EXISTS，可重复运行）');

  // sqlite_master 核对业务表
  const wranglerJs = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const r = spawnSync(process.execPath, [wranglerJs, 'd1', 'execute', dbName, '--remote', '--command',
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'"
  ], { cwd: ROOT, encoding: 'utf8', env: process.env });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const present = new Set(
    [...out.matchAll(/"((?:profiles|conversations|messages|user_we_run_steps|conversation_deletes|conversation_prefs|message_deletes|message_visibility|login_events|user_location_history))"/g)].map((m) => m[1]),
  );
  const missing = TABLES.filter((t) => !present.has(t));
  console.log(`[db] 业务表命中 ${TABLES.length - missing.length}/${TABLES.length}`);
  if (missing.length || r.status !== 0) {
    console.error(`[db] 缺失或查询失败：${missing.join(', ') || '(wrangler 输出见上)'}`);
    process.exit(1);
  }
  console.log('[db] ✅ D1 结构就绪');
}

async function bootstrapPg() {
  const require = createRequire(join(BACKEND, 'package.json'));
  const pg = require('pg');
  const url = process.env.DATABASE_URL?.trim()
    || (() => {
      for (const p of [explicitFile, join(ROOT, '.dev.vars'), join(ROOT, '..', '.env')].filter(Boolean)) {
        const v = keyFromFile(p, 'DATABASE_URL');
        if (v) {
          console.log(`[db] 连接串来源：${p}`);
          return v;
        }
      }
      return '';
    })();
  if (!url) {
    console.error('[db] 缺少 DATABASE_URL（环境变量或 .dev.vars）');
    process.exit(1);
  }
  if (!existsSync(SCHEMA_PG)) {
    console.error(`[db] 找不到 schema：${SCHEMA_PG}`);
    process.exit(1);
  }
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  try {
    await client.connect();
    console.log(`[db] 已连接 ${new URL(url).host}`);
    const sql = readFileSync(SCHEMA_PG, 'utf8');
    await client.query(sql);
    console.log('[db] schema.sql 执行完成（全部 CREATE IF NOT EXISTS，可重复运行）');

    const { rows } = await client.query(
      `select tablename from pg_tables where schemaname = current_schema()`,
    );
    const present = new Set(rows.map((r) => r.tablename));
    const missing = TABLES.filter((t) => !present.has(t));
    console.log(`[db] 当前 schema 共 ${rows.length} 张表；业务表命中 ${TABLES.length - missing.length}/${TABLES.length}`);
    if (missing.length) {
      console.error(`[db] 缺失：${missing.join(', ')}`);
      process.exit(1);
    }
    console.log('[db] ✅ 结构就绪');
  } catch (e) {
    console.error('[db] 失败：', e?.message || String(e));
    process.exit(1);
  } finally {
    await client.end().catch(() => {});
  }
}

if (d1Configured()) {
  await bootstrapD1();
} else {
  await bootstrapPg();
}
