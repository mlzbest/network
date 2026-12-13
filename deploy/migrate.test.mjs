/**
 * deploy/migrate-to-d1.mjs + deploy/migrate-media-to-r2.mjs 本地实测。
 * 零真实凭证、零外网：样本 JSON dump 导入本地 SQLite（node:sqlite），
 * Supabase Storage 与 R2 均用本地 HTTP mock。
 *
 *   node deploy/migrate.test.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'migrate-test-'));
let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}
function run(cmd, args, env = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, encoding: 'utf8' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

// ── 样本 dump：覆盖 9 张业务表 + auth_users 合并/补建/孤儿/URL 重写 ──────────
const U1 = '11111111-1111-1111-1111-111111111111';
const U2 = '22222222-2222-2222-2222-222222222222';
const U3 = '33333333-3333-3333-3333-333333333333'; // 只有 auth.users、没有 profile
const CONV = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const M1 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const M2 = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const BCRYPT = '$2a$10$N9qo8uLOickgx2ZMRZoMyeQPNgeC8hfLRH3jkGqW4lSm6zFshqkyC';
const dump = {
  profiles: [
    {
      id: U1, username: 'alice', email: 'alice@meoo.local', nickname: "Al'ice",
      avatar_url: 'https://mp-api.meoo.host/mp-api/app1/storage/v1/object/public/chat-media/11111111/avatar.jpg',
      hide_presence: true, created_at: '2026-01-01 08:00:00+00', bogus_column: 'drop-me',
    },
    { id: U2, username: 'bob', email: 'bob@example.com', hide_presence: false, created_at: '2026-01-02T08:00:00.000Z' },
  ],
  conversations: [
    { id: CONV, user1_id: U1, user2_id: U2, last_message: 'hi', last_message_at: '2026-01-03T00:00:00Z', created_at: '2026-01-03T00:00:00Z' },
    // 孤儿会话：user 不存在 → 跳过
    { id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', user1_id: U1, user2_id: '99999999-9999-9999-9999-999999999999', created_at: '2026-01-03T00:00:00Z' },
  ],
  messages: [
    { id: M1, conversation_id: CONV, sender_id: U1, content: "it's a photo", content_type: 'image', media_url: 'https://xyz.supabase.co/storage/v1/object/public/chat-media/11111111/pic 1.jpg', created_at: '2026-01-03T00:01:00Z' },
    { id: M2, conversation_id: CONV, sender_id: U2, content: 'reply', content_type: 'text', reply_to_id: M1, created_at: '2026-01-03T00:02:00Z' },
    // 孤儿消息：会话不存在 → 跳过
    { id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', conversation_id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', sender_id: U1, content: 'orphan', content_type: 'text', created_at: '2026-01-03T00:03:00Z' },
    // reply_to 指向不存在 → 置空保留
    { id: 'ffffffff-ffff-ffff-ffff-ffffffffffff', conversation_id: CONV, sender_id: U1, content: 'dangling reply', content_type: 'text', reply_to_id: '99999999-9999-9999-9999-999999999999', created_at: '2026-01-03T00:04:00Z' },
  ],
  conversation_deletes: [{ id: 'a0000000-0000-0000-0000-000000000001', user_id: U2, conversation_id: CONV, created_at: '2026-01-04T00:00:00Z' }],
  message_deletes: [{ id: 'a0000000-0000-0000-0000-000000000002', user_id: U2, message_id: M1, created_at: '2026-01-04T00:00:00Z' }],
  message_visibility: [{ id: 'a0000000-0000-0000-0000-000000000003', user_id: U1, message_id: M2, created_at: '2026-01-04T00:00:00Z' }],
  login_events: [{ id: 'a0000000-0000-0000-0000-000000000004', user_id: U1, logged_at: '2026-01-04T01:00:00+00' }],
  user_location_history: [{ id: 'a0000000-0000-0000-0000-000000000005', user_id: U1, lat: 31.23, lng: 121.47, name: '上海', recorded_at: '2026-01-04T02:00:00Z' }],
  user_we_run_steps: [{ id: 'a0000000-0000-0000-0000-000000000006', user_id: U1, day: '2026-01-04', steps: 8000, created_at: '2026-01-04T03:00:00Z', updated_at: '2026-01-04T03:00:00Z' }],
  auth_users: [
    { id: U1, email: 'alice@meoo.local', encrypted_password: BCRYPT, username: 'alice' },
    { id: U3, email: 'carol@example.com', encrypted_password: BCRYPT, username: 'carol', created_at: '2026-01-05T00:00:00Z' },
  ],
};
const dumpPath = join(tmp, 'dump.json');
const dbPath = join(tmp, 'local.db');
writeFileSync(dumpPath, JSON.stringify(dump));

console.log('migrate-to-d1：样本导入本地 SQLite');
await check('--apply-local 导入成功且计数校验通过', async () => {
  const r = await run('node', [join(HERE, 'migrate-to-d1.mjs'), '--input', dumpPath, '--apply-local', dbPath]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /profiles\s+2 → 3/);
  assert.match(r.stderr, /messages\s+4 → 3 \/ 1/);
  assert.match(r.stderr, /password_hash 合并 1，补建 profile 1/);
  assert.match(r.stderr, /media URL 重写 2/);
});
await check('库内数据：ID 不变、bcrypt 合并、URL 重写、类型转换、孤儿跳过', () => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const alice = db.prepare('SELECT * FROM profiles WHERE id = ?').get(U1);
  assert.equal(alice.password_hash, BCRYPT);
  assert.equal(alice.nickname, "Al'ice");
  assert.equal(alice.hide_presence, 1);
  assert.equal(alice.created_at, '2026-01-01T08:00:00.000Z');
  assert.equal(
    alice.avatar_url,
    'https://api.maolizheng.asia/api/storage/public/chat-media/11111111/avatar.jpg',
  );
  const carol = db.prepare('SELECT * FROM profiles WHERE id = ?').get(U3);
  assert.equal(carol.username, 'carol');
  assert.equal(carol.password_hash, BCRYPT);
  const m1 = db.prepare('SELECT * FROM messages WHERE id = ?').get(M1);
  assert.equal(m1.media_url, 'https://api.maolizheng.asia/api/storage/public/chat-media/11111111/pic 1.jpg');
  const dangling = db.prepare("SELECT reply_to_id FROM messages WHERE content = 'dangling reply'").get();
  assert.equal(dangling.reply_to_id, null);
  for (const [table, n] of [
    ['profiles', 3], ['conversations', 1], ['messages', 3], ['conversation_deletes', 1],
    ['message_deletes', 1], ['message_visibility', 1], ['login_events', 1],
    ['user_location_history', 1], ['user_we_run_steps', 1],
  ]) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, n, table);
  }
  db.close();
});
await check('幂等：同一 dump 重跑不重复、不报错、计数不变', async () => {
  const r = await run('node', [join(HERE, 'migrate-to-d1.mjs'), '--input', dumpPath, '--apply-local', dbPath]);
  assert.equal(r.status, 0, r.stderr);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(db.prepare('SELECT count(*) AS n FROM profiles').get().n, 3);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 3);
  db.close();
});
await check('--out 生成 SQL 含 ON CONFLICT 幂等策略；--no-rewrite-media 保留旧 URL', async () => {
  const outPath = join(tmp, 'import.sql');
  const r = await run('node', [join(HERE, 'migrate-to-d1.mjs'), '--input', dumpPath, '--out', outPath, '--no-rewrite-media']);
  assert.equal(r.status, 0, r.stderr);
  const sql = readFileSync(outPath, 'utf8');
  assert.match(sql, /ON CONFLICT\(id\) DO UPDATE/);
  assert.match(sql, /storage\/v1\/object\/public\/chat-media/);
  assert.doesNotMatch(sql, /bogus_column|drop-me/);
});
await check('--print-export-sql 含 auth.users.encrypted_password 来源', async () => {
  const r = await run('node', [join(HERE, 'migrate-to-d1.mjs'), '--print-export-sql']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /auth\.users/);
  assert.match(r.stdout, /encrypted_password/);
});
await check('缺输入 / 未知参数 → 非零退出', async () => {
  assert.notEqual((await run('node', [join(HERE, 'migrate-to-d1.mjs')])).status, 0);
  assert.notEqual((await run('node', [join(HERE, 'migrate-to-d1.mjs'), '--bogus'])).status, 0);
});

// ── 媒体迁移 mock：Supabase Storage + R2(S3) ─────────────────────────────────
console.log('migrate-media-to-r2：本地 mock');
const FILES = new Map([
  ['11111111/pic1.jpg', Buffer.from('jpeg-bytes-1')],
  ['11111111/voice.m4a', Buffer.from('audio-bytes')],
  ['22222222/pic2.png', Buffer.from('png-bytes-22')],
]);
const r2Store = new Map();
const seenAuth = [];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const body = await new Promise((resolvePromise) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
  });
  // Supabase list
  if (req.method === 'POST' && url.pathname === '/storage/v1/object/list/chat-media') {
    seenAuth.push(req.headers.authorization);
    const { prefix } = JSON.parse(body.toString());
    const entries = [];
    const folders = new Set();
    for (const [path, buf] of FILES) {
      if (prefix && !path.startsWith(`${prefix}/`)) continue;
      const rest = prefix ? path.slice(prefix.length + 1) : path;
      const seg = rest.split('/');
      if (seg.length > 1) folders.add(seg[0]);
      else entries.push({ name: seg[0], id: `id-${path}`, metadata: { size: buf.length, mimetype: 'application/octet-stream' } });
    }
    for (const f of folders) entries.push({ name: f, id: null, metadata: null });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(entries));
    return;
  }
  // Supabase download
  if (req.method === 'GET' && url.pathname.startsWith('/storage/v1/object/chat-media/')) {
    const path = decodeURIComponent(url.pathname.slice('/storage/v1/object/chat-media/'.length));
    const buf = FILES.get(path);
    if (!buf) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    res.end(buf);
    return;
  }
  // R2 S3 path-style：/<bucket>/<key>
  const m = url.pathname.match(/^\/detect-network-prod\/(.+)$/);
  if (m) {
    const key = decodeURIComponent(m[1]);
    assert.match(req.headers.authorization || '', /^AWS4-HMAC-SHA256 Credential=/);
    if (req.method === 'HEAD') {
      const buf = r2Store.get(key);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-length': buf.length });
      res.end();
      return;
    }
    if (req.method === 'PUT') {
      r2Store.set(key, body);
      res.writeHead(200, { etag: '"mock"' });
      res.end();
      return;
    }
  }
  res.writeHead(404);
  res.end('unmocked');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${server.address().port}`;
const mediaEnv = {
  SUPABASE_URL: mockBase,
  SUPABASE_SERVICE_ROLE_KEY: 'mock-service-key',
  R2_ACCOUNT_ID: 'mock-account',
  R2_ACCESS_KEY_ID: 'mock-ak',
  R2_SECRET_ACCESS_KEY: 'mock-sk',
  R2_BUCKET: 'detect-network-prod',
  R2_ENDPOINT: mockBase,
};
try {
  await check('--dry-run 只列举不上传', async () => {
    const r = await run('node', [join(HERE, 'migrate-media-to-r2.mjs'), '--dry-run'], mediaEnv);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /3 个对象/);
    assert.equal(r2Store.size, 0);
  });
  await check('正式迁移：key 对齐 chat-media/<uid>/<file>，内容一致', async () => {
    const r = await run('node', [join(HERE, 'migrate-media-to-r2.mjs')], mediaEnv);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /上传 3，跳过（已存在）0，失败 0/);
    assert.deepEqual([...r2Store.keys()].sort(), [
      'chat-media/11111111/pic1.jpg',
      'chat-media/11111111/voice.m4a',
      'chat-media/22222222/pic2.png',
    ]);
    assert.equal(r2Store.get('chat-media/11111111/pic1.jpg').toString(), 'jpeg-bytes-1');
    assert.ok(seenAuth.every((a) => a === 'Bearer mock-service-key'));
  });
  await check('幂等重跑：全部 HEAD 跳过；大小不一致自动重传', async () => {
    const r = await run('node', [join(HERE, 'migrate-media-to-r2.mjs')], mediaEnv);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /上传 0，跳过（已存在）3，失败 0/);
    r2Store.set('chat-media/11111111/pic1.jpg', Buffer.from('corrupt'));
    const r2 = await run('node', [join(HERE, 'migrate-media-to-r2.mjs')], mediaEnv);
    assert.equal(r2.status, 0, r2.stderr);
    assert.match(r2.stderr, /上传 1，跳过（已存在）2，失败 0/);
    assert.equal(r2Store.get('chat-media/11111111/pic1.jpg').toString(), 'jpeg-bytes-1');
  });
  await check('缺 env → 非零退出且只列名不打印值', async () => {
    const r = await run('node', [join(HERE, 'migrate-media-to-r2.mjs')], {
      SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /SUPABASE_URL/);
    assert.doesNotMatch(r.stderr, /mock-service-key/);
  });
} finally {
  server.close();
}

console.log(`\nmigrate.test: ${passed} passed`);
assert.ok(existsSync(dbPath));
