#!/usr/bin/env node
/**
 * 数据迁移：Meoo / Supabase（Postgres）→ Cloudflare D1（SQLite）。
 *
 * 输入二选一：
 *   A. JSON 导出文件（推荐，可离线核对）：
 *        node deploy/migrate-to-d1.mjs --print-export-sql > /tmp/export.sql
 *        psql "$SOURCE_DATABASE_URL" -At -f /tmp/export.sql > /tmp/dump.json
 *        node deploy/migrate-to-d1.mjs --input /tmp/dump.json --out /tmp/import.sql
 *      （连接串只经环境变量传给 psql，不要写进文件/命令历史明文以外的任何地方；
 *        dump.json 含口令哈希，按密钥文件对待，迁移后删除。）
 *   B. 直连源库（连接串只读环境变量 SOURCE_DATABASE_URL 或
 *      SUPABASE_DATABASE_URL，绝不接受命令行参数，避免进 shell 历史/ps）：
 *        SOURCE_DATABASE_URL=... node deploy/migrate-to-d1.mjs --from-pg --out /tmp/import.sql
 *      pg 驱动复用 backend/node_modules 里的 pg，不新增依赖。
 *
 * 导入目标三选一（默认只生成 SQL 不执行）：
 *   --out <file>                 生成 D1 可执行 SQL 文件（人工核对后再导入）
 *   --apply-d1 [--db <name>]     生成后经 wrangler d1 execute --remote 导入并计数校验
 *                                （默认库名 detect-network-db；wrangler 优先用
 *                                 deploy/cloudflare/node_modules/.bin/wrangler）
 *   --apply-local <file.db>      导入本地 SQLite 文件（node:sqlite）并计数校验，
 *                                供本地样本实测；文件不存在则先按 schema.d1.sql 建表
 *
 * 迁移语义：
 *   - 覆盖 schema.d1.sql 全部 9 张业务表；4 张 auth 安全表
 *     （auth_rate_limits / auth_token_versions / revoked_tokens /
 *     email_change_codes）不迁移，新库从空开始（旧 token 本就失效）。
 *   - ID 原样保留；幂等策略为 INSERT ... ON CONFLICT(id) DO UPDATE，
 *     重跑同一份 dump 只更新不重复。刻意不用 INSERT OR REPLACE：
 *     REPLACE 会先删行，FK 级联可能误删子表。username/email 等其它
 *     UNIQUE 冲突不吞错、直接失败，须人工核对（多半是脏数据）。
 *   - profiles.password_hash 来源：源库 auth.users.encrypted_password
 *     （GoTrue bcrypt 哈希），按 id 合并进 profiles；profiles 已有
 *     password_hash（scrypt）时不覆盖。auth.users 有而 profiles 无的
 *     账号会补建 profile 行（username 取 raw_user_meta_data.username，
 *     缺失则仅 email），避免老账号迁完登不进去。
 *   - media_url / avatar_url 域名重写（默认开，--no-rewrite-media 关）：
 *     旧 Supabase 公开/签名 URL …/storage/v1/object/(public|sign)/chat-media/<path>
 *     → <base>/api/storage/public/chat-media/<path>（base 默认
 *     https://api.maolizheng.asia，--rewrite-media-base 可改；签名 query 丢弃）。
 *     已是 /api/storage/public/chat-media/ 形态的只换 host 到 base。
 *     其它 URL 原样保留并计数提示。
 *   - 孤儿行（引用不存在的 profile/conversation/message）跳过并计数，
 *     不让一行脏数据打死整批导入；messages.reply_to_id 指向缺失/后到
 *     行时置 NULL 并计数。
 *   - 类型转换：boolean→0/1，timestamptz→ISO-8601 Z，date 原样，
 *     对象/数组→JSON 文本；未知列丢弃并计数。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

/** 业务表 → 列（与 backend/src/db/schema.d1.sql 一致，顺序即导入顺序） */
export const TABLES = {
  profiles: [
    'id', 'username', 'email', 'avatar_url', 'nickname', 'openid', 'unionid',
    'hide_presence', 'created_at', 'last_active_at', 'last_lat', 'last_lng',
    'last_location_at', 'last_login_at', 'last_logout_at', 'last_seen_boundary_at',
    'presence_at', 'presence_state', 'recovery_sent_at', 'recovery_token_hash',
    'password_hash',
  ],
  conversations: ['id', 'user1_id', 'user2_id', 'last_message', 'last_message_at', 'created_at'],
  messages: [
    'id', 'conversation_id', 'sender_id', 'content', 'content_type', 'media_url',
    'reply_to_id', 'reply_to_content', 'delivered_at', 'read_at', 'revoked_at', 'created_at',
  ],
  conversation_deletes: ['id', 'user_id', 'conversation_id', 'created_at'],
  message_deletes: ['id', 'user_id', 'message_id', 'created_at'],
  message_visibility: ['id', 'user_id', 'message_id', 'created_at'],
  login_events: ['id', 'user_id', 'logged_at'],
  user_location_history: ['id', 'user_id', 'lat', 'lng', 'name', 'address', 'recorded_at'],
  user_we_run_steps: ['id', 'user_id', 'day', 'steps', 'created_at', 'updated_at'],
};
const TABLE_ORDER = Object.keys(TABLES);

const EXPORT_SQL = `-- 在源 Postgres（Meoo/Supabase）执行，输出单行 JSON：
--   psql "$SOURCE_DATABASE_URL" -At -f export.sql > dump.json
SELECT json_build_object(
  'profiles',            (SELECT COALESCE(json_agg(p), '[]'::json) FROM public.profiles p),
  'conversations',       (SELECT COALESCE(json_agg(c), '[]'::json) FROM public.conversations c),
  'messages',            (SELECT COALESCE(json_agg(m ORDER BY m.created_at), '[]'::json) FROM public.messages m),
  'conversation_deletes',(SELECT COALESCE(json_agg(x), '[]'::json) FROM public.conversation_deletes x),
  'message_deletes',     (SELECT COALESCE(json_agg(x), '[]'::json) FROM public.message_deletes x),
  'message_visibility',  (SELECT COALESCE(json_agg(x), '[]'::json) FROM public.message_visibility x),
  'login_events',        (SELECT COALESCE(json_agg(x), '[]'::json) FROM public.login_events x),
  'user_location_history',(SELECT COALESCE(json_agg(x), '[]'::json) FROM public.user_location_history x),
  'user_we_run_steps',   (SELECT COALESCE(json_agg(x), '[]'::json) FROM public.user_we_run_steps x),
  -- 口令哈希只存在于 auth.users.encrypted_password（GoTrue bcrypt）；
  -- 只导出迁移必需字段，不导出 auth.users 其它敏感列。
  'auth_users', (SELECT COALESCE(json_agg(json_build_object(
      'id', u.id, 'email', u.email,
      'encrypted_password', u.encrypted_password,
      'username', u.raw_user_meta_data ->> 'username',
      'created_at', u.created_at)), '[]'::json) FROM auth.users u)
);`;

function parseArgs(argv) {
  const args = { rewriteMedia: true, rewriteBase: 'https://api.maolizheng.asia', db: 'detect-network-db' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} 缺少值`);
      i += 1;
      return argv[i];
    };
    if (a === '--input') args.input = next();
    else if (a === '--from-pg') args.fromPg = true;
    else if (a === '--out') args.out = next();
    else if (a === '--apply-d1') args.applyD1 = true;
    else if (a === '--apply-local') args.applyLocal = next();
    else if (a === '--db') args.db = next();
    else if (a === '--no-rewrite-media') args.rewriteMedia = false;
    else if (a === '--rewrite-media-base') args.rewriteBase = next().replace(/\/+$/, '');
    else if (a === '--print-export-sql') args.printExportSql = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`未知参数 ${a}（--help 看用法）`);
  }
  return args;
}

const HELP = `用法：
  node deploy/migrate-to-d1.mjs --print-export-sql
  node deploy/migrate-to-d1.mjs --input dump.json --out import.sql
  SOURCE_DATABASE_URL=... node deploy/migrate-to-d1.mjs --from-pg --out import.sql
  node deploy/migrate-to-d1.mjs --input dump.json --apply-d1 [--db detect-network-db]
  node deploy/migrate-to-d1.mjs --input dump.json --apply-local /tmp/test.db
选项：--no-rewrite-media / --rewrite-media-base <https://...>`;

async function loadFromPg() {
  const url = process.env.SOURCE_DATABASE_URL || process.env.SUPABASE_DATABASE_URL;
  if (!url) {
    throw new Error('缺少环境变量 SOURCE_DATABASE_URL（或 SUPABASE_DATABASE_URL）；连接串只走 env，不接受命令行参数');
  }
  // pg 复用 backend 的依赖，避免在 deploy/ 再装一份
  const requireFromBackend = createRequire(join(ROOT, 'backend', 'package.json'));
  let pg;
  try {
    pg = requireFromBackend('pg');
  } catch {
    throw new Error('找不到 pg 驱动：先在 backend/ 执行 pnpm install');
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const data = {};
    for (const table of TABLE_ORDER) {
      const order = table === 'messages' ? ' ORDER BY created_at' : '';
      const { rows } = await client.query(`SELECT * FROM public.${table}${order}`);
      data[table] = rows;
    }
    const { rows: authUsers } = await client.query(
      `SELECT id, email, encrypted_password,
              raw_user_meta_data ->> 'username' AS username, created_at
         FROM auth.users`,
    );
    data.auth_users = authUsers;
    return data;
  } finally {
    await client.end().catch(() => {});
  }
}

function normalizeInput(raw) {
  const data = raw?.tables && typeof raw.tables === 'object' ? raw.tables : raw;
  if (!data || typeof data !== 'object') throw new Error('输入不是 JSON 对象');
  const out = {};
  for (const table of TABLE_ORDER) {
    const rows = data[table] ?? [];
    if (!Array.isArray(rows)) throw new Error(`输入字段 ${table} 不是数组`);
    out[table] = rows;
  }
  out.auth_users = Array.isArray(data.auth_users) ? data.auth_users : [];
  return out;
}

/** auth.users.encrypted_password → profiles.password_hash；补建缺失 profile */
function mergeAuthUsers(data, stats) {
  const byId = new Map(data.profiles.map((p) => [String(p.id), p]));
  for (const u of data.auth_users) {
    if (!u?.id) continue;
    const existing = byId.get(String(u.id));
    if (existing) {
      if (!existing.password_hash && u.encrypted_password) {
        existing.password_hash = u.encrypted_password;
        stats.passwordHashMerged += 1;
      }
      if (!existing.email && u.email) existing.email = u.email;
      if (!existing.username && u.username) existing.username = u.username;
    } else if (u.email || u.username) {
      const profile = {
        id: u.id,
        username: u.username ?? null,
        email: u.email ?? null,
        password_hash: u.encrypted_password ?? null,
        created_at: u.created_at ?? new Date().toISOString(),
      };
      data.profiles.push(profile);
      byId.set(String(u.id), profile);
      stats.profilesSynthesized += 1;
    } else {
      stats.authUsersSkipped += 1;
    }
  }
}

const LEGACY_MEDIA_RE =
  /\/storage\/v1\/object\/(?:public|sign)\/chat-media\/(.+?)(?:\?[^#]*)?(?:#.*)?$/;
const SELFHOST_MEDIA_RE = /\/api\/storage\/public\/chat-media\/(.+?)(?:\?[^#]*)?(?:#.*)?$/;

export function rewriteMediaUrl(url, base) {
  if (typeof url !== 'string' || !url) return { url, rewritten: false };
  const m = url.match(LEGACY_MEDIA_RE) || url.match(SELFHOST_MEDIA_RE);
  if (!m) return { url, rewritten: false };
  return { url: `${base}/api/storage/public/chat-media/${m[1]}`, rewritten: true };
}

/** NOT NULL 列的兜底默认值：显式写 NULL 会覆盖 DDL DEFAULT，必须在生成 SQL 前补齐
 *  （典型场景：auth.users 补建的 profile 没有 hide_presence / created_at）。 */
const COLUMN_DEFAULTS = {
  hide_presence: 0,
  content_type: 'text',
  steps: 0,
};
const NOT_NULL_TIME_COLUMNS = new Set([
  'created_at', 'logged_at', 'recorded_at', 'updated_at',
]);

function toSqlValue(v, col) {
  if ((v === null || v === undefined) && col) {
    if (col in COLUMN_DEFAULTS) v = COLUMN_DEFAULTS[col];
    else if (NOT_NULL_TIME_COLUMNS.has(col)) v = new Date().toISOString();
  }
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return 'NULL';
    return String(v);
  }
  if (typeof v === 'bigint') return v.toString();
  let s;
  if (v instanceof Date) s = v.toISOString();
  else if (typeof v === 'object') s = JSON.stringify(v);
  else s = String(v);
  // timestamptz 导出形态 "2026-12-13 01:02:03.123+00" / 带偏移 ISO → 统一 Z，
  // 保证 D1 内 TEXT 时间可直接字符串排序（与 schema.d1.sql 约定一致）
  const ts = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}(?::?\d{2})?)?$/);
  if (ts) {
    // PG 偏移形态 +00 / +0000 不是合法 JS Date 输入，补冒号再解析
    let offset = ts[3] ?? 'Z';
    const om = offset.match(/^([+-]\d{2})(\d{2})?$/);
    if (om) offset = `${om[1]}:${om[2] ?? '00'}`;
    const d = new Date(`${ts[1]}T${ts[2]}${offset}`);
    if (!Number.isNaN(d.getTime())) s = d.toISOString();
  }
  return `'${s.replace(/'/g, "''")}'`;
}

/** 孤儿过滤 + reply_to 修正；返回每表可导入行 */
function filterOrphans(data, stats) {
  const profileIds = new Set(data.profiles.map((r) => String(r.id)));
  const convIds = new Set();
  data.conversations = data.conversations.filter((r) => {
    const ok = profileIds.has(String(r.user1_id)) && profileIds.has(String(r.user2_id));
    if (ok) convIds.add(String(r.id));
    else stats.orphansSkipped.conversations += 1;
    return ok;
  });
  const messageIds = new Set();
  // messages 按 created_at 升序处理，reply_to 只保留已出现的目标
  const sorted = [...data.messages].sort((a, b) =>
    String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')),
  );
  data.messages = sorted.filter((r) => {
    const ok = convIds.has(String(r.conversation_id)) && profileIds.has(String(r.sender_id));
    if (!ok) {
      stats.orphansSkipped.messages += 1;
      return false;
    }
    if (r.reply_to_id && !messageIds.has(String(r.reply_to_id))) {
      r.reply_to_id = null;
      stats.replyToNulled += 1;
    }
    messageIds.add(String(r.id));
    return true;
  });
  const pair = (table, refs) => {
    data[table] = data[table].filter((r) => {
      const ok = refs.every(([col, set]) => set.has(String(r[col])));
      if (!ok) stats.orphansSkipped[table] += 1;
      return ok;
    });
  };
  pair('conversation_deletes', [['user_id', profileIds], ['conversation_id', convIds]]);
  pair('message_deletes', [['user_id', profileIds], ['message_id', messageIds]]);
  pair('message_visibility', [['user_id', profileIds], ['message_id', messageIds]]);
  pair('login_events', [['user_id', profileIds]]);
  pair('user_location_history', [['user_id', profileIds]]);
  pair('user_we_run_steps', [['user_id', profileIds]]);
}

export function buildImport(data, { rewriteMedia = true, rewriteBase = 'https://api.maolizheng.asia' } = {}) {
  const stats = {
    source: {},
    imported: {},
    orphansSkipped: Object.fromEntries(TABLE_ORDER.map((t) => [t, 0])),
    unknownColumnsDropped: 0,
    passwordHashMerged: 0,
    profilesSynthesized: 0,
    authUsersSkipped: 0,
    replyToNulled: 0,
    mediaUrlsRewritten: 0,
    mediaUrlsKept: 0,
  };
  for (const t of TABLE_ORDER) stats.source[t] = data[t].length;
  stats.source.auth_users = data.auth_users.length;

  mergeAuthUsers(data, stats);
  filterOrphans(data, stats);

  const lines = [
    '-- migrate-to-d1 生成：INSERT ... ON CONFLICT(id) DO UPDATE（幂等，可重跑）',
    `-- 生成时刻 ${new Date().toISOString()}；含口令哈希，按密钥文件对待，导入后删除`,
  ];
  for (const table of TABLE_ORDER) {
    const cols = TABLES[table];
    const rows = data[table];
    stats.imported[table] = rows.length;
    if (!rows.length) continue;
    const updateCols = cols.filter((c) => c !== 'id');
    const suffix = ` ON CONFLICT(id) DO UPDATE SET ${updateCols
      .map((c) => `${c} = excluded.${c}`)
      .join(', ')};`;
    // 分批多行 INSERT，单语句行数封顶，避免 D1 单语句体积上限
    const BATCH = 50;
    for (let i = 0; i < rows.length; i += BATCH) {
      const chunk = rows.slice(i, i + BATCH);
      const values = chunk.map((row) => {
        for (const key of Object.keys(row)) {
          if (!cols.includes(key)) stats.unknownColumnsDropped += 1;
        }
        const cells = cols.map((col) => {
          let v = row[col];
          if (rewriteMedia && (col === 'media_url' || col === 'avatar_url') && v) {
            const r = rewriteMediaUrl(v, rewriteBase);
            if (r.rewritten) stats.mediaUrlsRewritten += 1;
            else stats.mediaUrlsKept += 1;
            v = r.url;
          }
          return toSqlValue(v, col);
        });
        return `(${cells.join(', ')})`;
      });
      lines.push(
        `INSERT INTO ${table} (${cols.join(', ')}) VALUES\n${values.join(',\n')}${suffix}`,
      );
    }
  }
  return { sql: `${lines.join('\n')}\n`, stats };
}

function printStats(stats) {
  console.error('[migrate] 计数（源 → 导入 / 孤儿跳过）：');
  for (const t of TABLE_ORDER) {
    console.error(
      `  ${t.padEnd(24)} ${stats.source[t]} → ${stats.imported[t]} / ${stats.orphansSkipped[t]}`,
    );
  }
  console.error(
    `[migrate] auth_users ${stats.source.auth_users}：password_hash 合并 ${stats.passwordHashMerged}，` +
      `补建 profile ${stats.profilesSynthesized}，跳过 ${stats.authUsersSkipped}`,
  );
  console.error(
    `[migrate] media URL 重写 ${stats.mediaUrlsRewritten}，原样保留 ${stats.mediaUrlsKept}；` +
      `reply_to 置空 ${stats.replyToNulled}；未知列丢弃 ${stats.unknownColumnsDropped}`,
  );
}

async function applyLocal(dbPath, sql, stats) {
  const { DatabaseSync } = await import('node:sqlite');
  const fresh = !existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    if (fresh) {
      const schema = readFileSync(join(ROOT, 'backend', 'src', 'db', 'schema.d1.sql'), 'utf8');
      db.exec(schema);
      console.error(`[migrate] 本地库不存在，已按 schema.d1.sql 建表：${dbPath}`);
    }
    db.exec(sql);
    let ok = true;
    for (const t of TABLE_ORDER) {
      const { n } = db.prepare(`SELECT count(*) AS n FROM ${t}`).get();
      const match = Number(n) >= stats.imported[t];
      if (!match) ok = false;
      console.error(`[verify] ${t}: 库内 ${n}，本次导入 ${stats.imported[t]} ${match ? '✓' : '✗'}`);
    }
    if (!ok) throw new Error('本地导入计数校验失败');
  } finally {
    db.close();
  }
}

function wranglerBin() {
  const local = join(HERE, 'cloudflare', 'node_modules', '.bin', 'wrangler');
  return existsSync(local) ? local : 'wrangler';
}

function applyD1(dbName, sql, stats) {
  const tmp = join(HERE, '.migrate-import.tmp.sql');
  writeFileSync(tmp, sql, { mode: 0o600 });
  try {
    const bin = wranglerBin();
    console.error(`[migrate] wrangler d1 execute ${dbName} --remote --file <生成SQL>`);
    const r = spawnSync(bin, ['d1', 'execute', dbName, '--remote', '--file', tmp], {
      stdio: 'inherit',
      cwd: join(HERE, 'cloudflare'),
    });
    if (r.status !== 0) throw new Error(`wrangler 导入失败（exit ${r.status}）`);
    // 计数校验：一条 UNION ALL 查询回全部业务表行数
    const countSql = TABLE_ORDER.map(
      (t) => `SELECT '${t}' AS t, count(*) AS n FROM ${t}`,
    ).join(' UNION ALL ');
    const q = spawnSync(
      bin,
      ['d1', 'execute', dbName, '--remote', '--json', '--command', countSql],
      { encoding: 'utf8', cwd: join(HERE, 'cloudflare') },
    );
    if (q.status !== 0) throw new Error(`wrangler 计数校验失败：${(q.stderr || '').slice(0, 300)}`);
    const parsed = JSON.parse(q.stdout);
    const rows = parsed?.[0]?.results ?? parsed?.results ?? [];
    let ok = true;
    for (const t of TABLE_ORDER) {
      const n = Number(rows.find((r2) => r2.t === t)?.n ?? NaN);
      const match = n >= stats.imported[t];
      if (!match) ok = false;
      console.error(`[verify] ${t}: D1 内 ${n}，本次导入 ${stats.imported[t]} ${match ? '✓' : '✗'}`);
    }
    if (!ok) throw new Error('D1 计数校验失败：库内行数少于本次导入，勿切换前端');
  } finally {
    try {
      spawnSync('rm', ['-f', tmp]);
    } catch { /* 临时文件含哈希，删不掉也要在报告里明说 */ console.error(`[migrate] ⚠ 临时 SQL 未删除：${tmp}，请手动删除`); }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (args.printExportSql) {
    console.log(EXPORT_SQL);
    return;
  }
  if (!args.input && !args.fromPg) throw new Error(`缺少输入：--input 或 --from-pg\n${HELP}`);
  if (args.input && args.fromPg) throw new Error('--input 与 --from-pg 只能选一');

  const raw = args.fromPg
    ? await loadFromPg()
    : JSON.parse(readFileSync(resolve(args.input), 'utf8'));
  const data = normalizeInput(raw);
  const { sql, stats } = buildImport(data, {
    rewriteMedia: args.rewriteMedia,
    rewriteBase: args.rewriteBase,
  });
  printStats(stats);

  if (args.out) {
    writeFileSync(resolve(args.out), sql, { mode: 0o600 });
    console.error(`[migrate] SQL 已写 ${args.out}（权限 600，含口令哈希，导入后删除）`);
  }
  if (args.applyLocal) await applyLocal(resolve(args.applyLocal), sql, stats);
  if (args.applyD1) applyD1(args.db, sql, stats);
  if (!args.out && !args.applyLocal && !args.applyD1) {
    process.stdout.write(sql);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error(`[migrate] 失败：${e?.message || String(e)}`);
    process.exit(1);
  });
}
