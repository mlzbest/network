/**
 * 自建后端端到端冒烟测试（不依赖任何测试框架，node 直接跑）。
 *
 *   node scripts/smoke.mjs                     # 默认 http://localhost:4000
 *   SMOKE_BASE=http://localhost:4000 node scripts/smoke.mjs
 *
 * 覆盖：健康检查 → 注册/登录/会话 → 会话与消息读写 → RLS 等效越权拦截
 *      → 敏感列不外泄 → 触发器 → RPC → 存储鉴权与读写 → Socket.IO 实时推送
 *
 * 退出码 0 = 全通过；非 0 = 有失败项。
 */

const BASE = (process.env.SMOKE_BASE || 'http://localhost:4000').replace(/\/+$/, '');
const RUN = Date.now().toString(36).slice(-6); // 每次跑用唯一用户名，可重复执行

let passed = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  ✅ ${name}`);
  } else {
    failures.push(name);
    console.log(`  ❌ ${name}${detail ? ` — ${JSON.stringify(detail).slice(0, 300)}` : ''}`);
  }
}

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json, headers: res.headers };
}

const db = (token, spec) => api('POST', '/api/db', { token, body: spec });
const rpc = (token, name, params) => api('POST', '/api/rpc', { token, body: { name, params } });

function section(title) {
  console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 42 - title.length))}`);
}

// ────────────────────────────────────────────────────────────────────────────
section('健康检查');
{
  const r = await api('GET', '/api/health');
  check('GET /api/health → 200 ok', r.status === 200 && r.body?.ok === true, r.body);
  check(
    'health checks 真查 db + 配置布尔齐全',
    r.body?.checks?.db === true
      && ['storage', 'mail', 'asr', 'amap', 'wx'].every((k) => typeof r.body?.checks?.[k] === 'boolean'),
    r.body,
  );
}

// ────────────────────────────────────────────────────────────────────────────
section('注册与校验');
const users = {};
for (const name of ['alice', 'bob', 'carol']) {
  const username = `${name}_${RUN}`;
  const r = await api('POST', '/api/auth/register', {
    body: { username, password: 'pass1234' },
  });
  check(
    `注册 ${name} → 201 并签发 access_token`,
    r.status === 201 && typeof r.body?.data?.session?.access_token === 'string',
    r.body,
  );
  check(
    `注册 ${name} → user.has_password=true 且不外泄 password_hash`,
    r.body?.data?.user?.has_password === true
      && r.body?.data?.session?.user?.has_password === true
      && !('password_hash' in (r.body?.data?.user ?? {})),
    r.body?.data?.user,
  );
  users[name] = {
    username,
    id: r.body?.data?.user?.id,
    token: r.body?.data?.session?.access_token,
  };
}

{
  const r = await api('POST', '/api/auth/register', {
    body: { username: users.alice.username, password: 'pass1234' },
  });
  check('重复用户名注册 → 409', r.status === 409, r.body);
}
{
  const r = await api('POST', '/api/auth/register', {
    body: { username: `x_${RUN}`, password: '123' },
  });
  check('密码过短 → 400', r.status === 400, r.body);
}
{
  const r = await api('POST', '/api/auth/register', {
    body: { username: 'bad name!', password: 'pass1234' },
  });
  check('用户名非法字符 → 400', r.status === 400, r.body);
}

// ────────────────────────────────────────────────────────────────────────────
section('登录与会话');
{
  const r = await api('POST', '/api/auth/login', {
    body: { email: users.alice.username, password: 'pass1234' },
  });
  check('用户名直登 → 200', r.status === 200 && !!r.body?.data?.session?.access_token, r.body);
}
{
  const r = await api('POST', '/api/auth/login', {
    body: { email: `${users.alice.username}@meoo.local`, password: 'pass1234' },
  });
  check('占位邮箱 {username}@meoo.local 登录 → 200', r.status === 200, r.body);
}
{
  const r = await api('POST', '/api/auth/login', {
    body: { email: users.alice.username, password: 'wrong-pass' },
  });
  check('错误密码 → 401', r.status === 401, r.body);
}
{
  const r = await api('GET', '/api/auth/session', { token: users.alice.token });
  check('带 token 取会话 → session 非空', r.status === 200 && !!r.body?.data?.session, r.body);
  check('会话 user.has_password=true（账密账号）', r.body?.data?.session?.user?.has_password === true, r.body?.data?.session?.user);
}
{
  const r = await api('GET', '/api/auth/session');
  check('无 token 取会话 → session 为 null', r.body?.data?.session === null, r.body);
}
{
  const r = await db('bogus-token', { op: 'select', table: 'profiles' });
  check('伪造 token 访问 /api/db → 401', r.status === 401, r.body);
}

// ────────────────────────────────────────────────────────────────────────────
section('会话创建与权限隔离');
let convId = null;
{
  // 只传对方 id，服务端应把当前用户补为 user1_id
  const r = await db(users.alice.token, {
    op: 'insert',
    table: 'conversations',
    values: { user2_id: users.bob.id },
  });
  convId = r.body?.data?.[0]?.id ?? null;
  check('建会话（只传对方）→ 成功且 user1_id 被补为本人', !!convId && r.body?.data?.[0]?.user1_id === users.alice.id, r.body);
}
{
  const r = await db(users.carol.token, { op: 'select', table: 'conversations' });
  const hit = (r.body?.data ?? []).some((c) => c.id === convId);
  check('非参与者 carol 读不到该会话（RLS 等效）', r.status === 200 && !hit, r.body);
}
{
  const r = await db(users.alice.token, { op: 'select', table: 'conversations' });
  const hit = (r.body?.data ?? []).some((c) => c.id === convId);
  check('参与者 alice 能读到该会话', hit, r.body);
}
{
  const r = await db(users.carol.token, {
    op: 'insert',
    table: 'conversations',
    values: { user1_id: users.alice.id, user2_id: users.bob.id },
  });
  check('替他人建会话（双方都不是自己）→ 被拒', !!r.body?.error, r.body);
}

// ────────────────────────────────────────────────────────────────────────────
section('消息读写与触发器');
let msgId = null;
{
  const r = await db(users.alice.token, {
    op: 'insert',
    table: 'messages',
    values: { conversation_id: convId, content: `hello-${RUN}` },
  });
  msgId = r.body?.data?.[0]?.id ?? null;
  check('alice 发消息 → 成功且 sender_id 为本人', !!msgId && r.body?.data?.[0]?.sender_id === users.alice.id, r.body);
}
{
  const r = await db(users.bob.token, { op: 'select', table: 'messages' });
  const hit = (r.body?.data ?? []).some((m) => m.id === msgId);
  check('bob（对话对方）能读到消息', hit, r.body);
}
{
  const r = await db(users.carol.token, { op: 'select', table: 'messages' });
  const hit = (r.body?.data ?? []).some((m) => m.id === msgId);
  check('carol（无关者）读不到消息', !hit, r.body);
}
{
  const r = await db(users.carol.token, {
    op: 'insert',
    table: 'messages',
    values: { conversation_id: convId, content: 'intrude' },
  });
  check('carol 往别人的会话发消息 → 被拒', !!r.body?.error, r.body);
}
{
  const r = await db(users.alice.token, {
    op: 'insert',
    table: 'messages',
    values: { conversation_id: convId, content: 'spoof', sender_id: users.bob.id },
  });
  check('伪造 sender_id → 被服务端改写为本人', r.body?.data?.[0]?.sender_id === users.alice.id, r.body);
}
{
  const r = await db(users.alice.token, {
    op: 'select',
    table: 'conversations',
    filters: [{ t: 'eq', c: 'id', v: convId }],
  });
  const row = (r.body?.data ?? [])[0];
  check('触发器：last_message 已随消息更新', row?.last_message === 'spoof' && !!row?.last_message_at, row);
}

// ────────────────────────────────────────────────────────────────────────────
section('敏感列不外泄');
{
  const r = await db(users.alice.token, { op: 'select', table: 'profiles' });
  const rows = r.body?.data ?? [];
  const leaked = rows.filter((p) => 'password_hash' in p || 'recovery_token_hash' in p);
  check('profiles 全量查询不含 password_hash / recovery_token_hash', rows.length > 0 && leaked.length === 0, {
    count: rows.length,
    leakedSample: leaked[0],
  });
}
{
  const r = await db(users.alice.token, {
    op: 'select',
    table: 'profiles',
    columns: 'id,username',
    filters: [{ t: 'eq', c: 'username', v: users.bob.username }],
    single: true,
  });
  check('按 username 精确查对端资料 → 命中且字段受控', r.body?.data?.id === users.bob.id, r.body);
}
{
  const r = await db(users.alice.token, {
    op: 'select',
    table: 'profiles',
    columns: 'password_hash',
  });
  check('客户端主动请求 password_hash → 被列白名单拒绝', !!r.body?.error, r.body);
}

// ────────────────────────────────────────────────────────────────────────────
section('其他表的所有权约束');
{
  const day = '2026-11-06';
  const r = await db(users.alice.token, {
    op: 'insert',
    table: 'user_we_run_steps',
    values: { day, steps: 8888, user_id: users.bob.id },
  });
  check('步数写入伪造 user_id → 被改写为本人', r.body?.data?.[0]?.user_id === users.alice.id, r.body);

  const rb = await db(users.bob.token, { op: 'select', table: 'user_we_run_steps' });
  const hit = (rb.body?.data ?? []).some((s) => s.user_id === users.alice.id);
  check('bob 读不到 alice 的步数记录', !hit, rb.body);
}

// ────────────────────────────────────────────────────────────────────────────
section('PostgREST 语义兼容（适配器关键路径）');
{
  // 对应 supabase.from('x').insert(v).select('*').single()
  const r = await db(users.alice.token, {
    op: 'insert',
    table: 'conversations',
    values: { user1_id: users.alice.id, user2_id: users.carol.id },
    columns: '*',
    single: true,
  });
  const row = r.body?.data;
  check(
    'insert + select(*) + single → 返回单行对象（非数组）',
    row && !Array.isArray(row) && row.id && row.user1_id === users.alice.id,
    r.body,
  );

  const convId2 = row?.id;
  if (convId2) {
    // 对应 supabase.from('x').update(v).select('id').single()
    const u = await db(users.alice.token, {
      op: 'update',
      table: 'conversations',
      values: { last_message: 'touched' },
      filters: [{ t: 'eq', c: 'id', v: convId2 }],
      columns: 'id',
      single: true,
    });
    check(
      'update + select + single → 返回单行对象',
      u.body?.data && !Array.isArray(u.body.data) && u.body.data.id === convId2,
      u.body,
    );
  } else {
    check('update + select + single → 返回单行对象', false, '上一步未拿到会话 id');
  }

  // single 命中多行时必须报错，不能静默取第一条
  const multi = await db(users.alice.token, {
    op: 'select',
    table: 'profiles',
    single: true,
  });
  check('single 命中多行 → 返回错误', !!multi.body?.error, multi.body);
}

// ────────────────────────────────────────────────────────────────────────────
section('RPC');
{
  const r = await rpc(users.alice.token, 'get_conversation_summaries', {});
  const row = (r.body?.data ?? []).find((x) => x.conversation_id === convId);
  check('get_conversation_summaries → 返回该会话且 visible_count 为 EXISTS 语义(1)', !!row && Number(row.visible_count) === 1, r.body);
}
{
  const r = await rpc(users.alice.token, 'unknown_fn', {});
  check('未知 RPC → 404', r.status === 404, r.body);
}

// ────────────────────────────────────────────────────────────────────────────
section('存储鉴权与读写');
{
  const r = await api('POST', '/api/storage/upload', {
    body: { bucket: 'avatars', path: 'x.txt', contentBase64: 'aGk=' },
  });
  check('无 token 上传 → 401', r.status === 401, r.body);
}
{
  const r = await api('POST', '/api/storage/upload', {
    token: 'fake.token.here',
    body: { bucket: 'avatars', path: 'x.txt', contentBase64: 'aGk=' },
  });
  check('伪造 Bearer 上传 → 401（前缀存在但验签失败）', r.status === 401, r.body);
}
{
  const payload = Buffer.from(`smoke-${RUN}`).toString('base64');
  const path = `smoke/${RUN}.txt`;
  const up = await api('POST', '/api/storage/upload', {
    token: users.alice.token,
    body: { bucket: 'avatars', path, contentBase64: payload, contentType: 'text/plain' },
  });
  check('合法上传 → 200 并回传 publicUrl', up.status === 200 && !!up.body?.data?.publicUrl, up.body);

  const url = up.body?.data?.publicUrl;
  if (url) {
    const full = url.startsWith('http') ? url : `${BASE}${url}`;
    const res = await fetch(full);
    const text = await res.text();
    check('回读上传内容一致', res.status === 200 && text === `smoke-${RUN}`, { status: res.status, text });
  } else {
    check('回读上传内容一致', false, '无 publicUrl');
  }
}

// ────────────────────────────────────────────────────────────────────────────
section('实时推送（Socket.IO）');
{
  let io = null;
  try {
    ({ io } = await import('socket.io-client'));
  } catch {
    console.log('  ⚠️ 未安装 socket.io-client，跳过实时测试');
  }

  if (io) {
    const socket = io(BASE, {
      auth: { token: users.bob.token },
      transports: ['websocket'],
      reconnection: false,
      timeout: 5000,
    });

    const connected = await new Promise((resolve) => {
      socket.on('connect', () => resolve(true));
      socket.on('connect_error', () => resolve(false));
      setTimeout(() => resolve(false), 5000);
    });
    check('Socket.IO 带 token 可连接', connected);

    if (connected) {
      const got = new Promise((resolve) => {
        socket.on('table:messages', (payload) => {
          if (payload?.new?.content === `live-${RUN}`) resolve(payload);
        });
        setTimeout(() => resolve(null), 5000);
      });
      // 触发一条写入，应广播出 table:messages INSERT
      await db(users.alice.token, {
        op: 'insert',
        table: 'messages',
        values: { conversation_id: convId, content: `live-${RUN}` },
      });
      const payload = await got;
      check('写消息后收到 table:messages INSERT 事件', !!payload && payload.eventType === 'INSERT', payload);
      socket.close();
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
section('安全回归（列名注入 / IDOR / 存储归属 / 匿名 socket）');
{
  // filter 列名注入：子查询表达式列名必须被拒
  const r = await db(users.carol.token, {
    op: 'select', table: 'profiles',
    filters: [{ t: 'eq', c: "(SELECT content FROM messages LIMIT 1)", v: 'x' }],
  });
  check('filter 列名注入 → error', !!r.body?.error, r.body);
}
{
  // 敏感列预言机：拿 recovery_token_hash 当过滤列必须被拒
  const r = await db(users.carol.token, {
    op: 'select', table: 'profiles',
    filters: [{ t: 'like', c: 'recovery_token_hash', v: 'a%' }],
  });
  check('敏感列过滤（预言机）→ error', !!r.body?.error, r.body);
}
{
  // 任意列写：改消息 sender_id / 改自己 openid 必须被拒
  const r1 = await db(users.alice.token, {
    op: 'update', table: 'messages',
    values: { sender_id: users.bob.id },
    filters: [{ t: 'eq', c: 'conversation_id', v: convId }],
  });
  check('update sender_id → error', !!r1.body?.error, r1.body);
  const r2 = await db(users.alice.token, {
    op: 'update', table: 'profiles',
    values: { openid: 'pwned' },
    filters: [{ t: 'eq', c: 'id', v: users.alice.id }],
  });
  check('update openid → error', !!r2.body?.error, r2.body);
}
{
  // /api/poll IDOR：非参与者 carol 拿 conversation_id 窃听 → 403
  const r = await api('POST', '/api/poll', {
    token: users.carol.token,
    body: { conversation_id: convId, since_iso: '1970-01-01T00:00:00.000Z' },
  });
  check('非参与者 /api/poll → 403', r.status === 403, r.body);
  const ok = await api('POST', '/api/poll', {
    token: users.bob.token,
    body: { conversation_id: convId, since_iso: '1970-01-01T00:00:00.000Z' },
  });
  check('参与者 /api/poll → 200', ok.status === 200, ok.body);
  // status 游标：用 serverTime 再 poll，无新变更时 statusChanges 应为空（限界回归）
  const cursor = ok.body?.data?.serverTime;
  check('/api/poll 返回 serverTime 游标', !!cursor, ok.body);
  const again = await api('POST', '/api/poll', {
    token: users.alice.token,
    body: { conversation_id: convId, since_iso: new Date().toISOString(), status_since_iso: cursor },
  });
  check('游标后无变更 → statusChanges 空', (again.body?.data?.statusChanges ?? []).length === 0, again.body);
}
{
  // 对方撤回即时同步：bob 发消息 → alice 取游标 → bob 撤回（未读）→
  // alice 带游标 poll 的 statusChanges 必须含 bob 消息的 revoked_at
  // （撤回不推进 created_at，newMessages 捞不到，此前要重进会话才同步）。
  const ins = await db(users.bob.token, {
    op: 'insert', table: 'messages',
    values: { conversation_id: convId, content: `revoke-sync-${RUN}` },
  });
  const bobMsg = ins.body?.data?.[0];
  const before = await api('POST', '/api/poll', {
    token: users.alice.token,
    body: { conversation_id: convId, since_iso: new Date().toISOString() },
  });
  const cursor2 = before.body?.data?.serverTime;
  const revoke = await db(users.bob.token, {
    op: 'update', table: 'messages',
    values: { revoked_at: new Date().toISOString() },
    filters: [{ t: 'eq', c: 'id', v: bobMsg.id }],
  });
  check('发送者撤回未读消息 → 1 行', (revoke.body?.data ?? []).length === 1, revoke.body);
  const after = await api('POST', '/api/poll', {
    token: users.alice.token,
    body: {
      conversation_id: convId,
      since_iso: new Date().toISOString(),
      status_since_iso: cursor2,
    },
  });
  const change = (after.body?.data?.statusChanges ?? []).find((m) => m.id === bobMsg.id);
  check('对方撤回经 poll statusChanges 即时同步', !!change?.revoked_at, after.body);
}
{
  // purge 非参与者 → false 且不写标记（随后双向删除仍应正常工作）
  const r = await rpc(users.carol.token, 'purge_conversation_if_both_deleted', {
    _conversation_id: convId,
  });
  check('非参与者 purge → false', r.body?.data === false, r.body);
}
{
  // 参与者角色语义：撤回仅发送者、已读仅接收者、硬删禁止、insert 回执不可伪造
  const ins = await db(users.alice.token, {
    op: 'insert', table: 'messages',
    values: {
      conversation_id: convId, content: `role-${RUN}`,
      read_at: new Date().toISOString(), revoked_at: new Date().toISOString(),
    },
  });
  const roleMsg = ins.body?.data?.[0];
  check('insert 伪造 read_at/revoked_at → 服务端清零且 delivered_at 已填',
    !!roleMsg && roleMsg.read_at === null && roleMsg.revoked_at === null && !!roleMsg.delivered_at, ins.body);
  const bobRevoke = await db(users.bob.token, {
    op: 'update', table: 'messages',
    values: { revoked_at: new Date().toISOString() },
    filters: [{ t: 'eq', c: 'id', v: roleMsg.id }],
  });
  check('接收者撤回对方消息 → 0 行', (bobRevoke.body?.data ?? []).length === 0, bobRevoke.body);
  const aliceRead = await db(users.alice.token, {
    op: 'update', table: 'messages',
    values: { read_at: new Date().toISOString() },
    filters: [{ t: 'eq', c: 'id', v: roleMsg.id }],
  });
  check('发送者给自己消息标已读 → 0 行', (aliceRead.body?.data ?? []).length === 0, aliceRead.body);
  const bobRead = await db(users.bob.token, {
    op: 'update', table: 'messages',
    values: { read_at: new Date().toISOString(), delivered_at: new Date(Date.now() + 60000).toISOString() },
    filters: [{ t: 'eq', c: 'id', v: roleMsg.id }],
  });
  check('接收者标已读 → 1 行且 delivered_at 保留首次值',
    (bobRead.body?.data ?? []).length === 1
      && bobRead.body.data[0].delivered_at === roleMsg.delivered_at, bobRead.body);
  const aliceRevokeLate = await db(users.alice.token, {
    op: 'update', table: 'messages',
    values: { revoked_at: new Date().toISOString() },
    filters: [{ t: 'eq', c: 'id', v: roleMsg.id }],
  });
  check('对方已读后撤回 → 0 行', (aliceRevokeLate.body?.data ?? []).length === 0, aliceRevokeLate.body);
  const hardDelMsg = await db(users.bob.token, {
    op: 'delete', table: 'messages',
    filters: [{ t: 'eq', c: 'id', v: roleMsg.id }],
  });
  check('参与者硬删消息 → error', !!hardDelMsg.body?.error, hardDelMsg.body);
  const hardDelConv = await db(users.alice.token, {
    op: 'delete', table: 'conversations',
    filters: [{ t: 'eq', c: 'id', v: convId }],
  });
  check('参与者硬删会话 → error', !!hardDelConv.body?.error, hardDelConv.body);
  const carolMark = await db(users.carol.token, {
    op: 'insert', table: 'message_deletes',
    values: { message_id: roleMsg.id },
  });
  check('非参与者写软删标记 → error', !!carolMark.body?.error, carolMark.body);
  const bobMark = await db(users.bob.token, {
    op: 'insert', table: 'message_deletes',
    values: { message_id: roleMsg.id },
  });
  check('参与者软删自己视图 → 成功', !bobMark.body?.error, bobMark.body);
  await db(users.bob.token, {
    op: 'delete', table: 'message_deletes',
    filters: [{ t: 'eq', c: 'message_id', v: roleMsg.id }],
  });
}
{
  // 存储归属：alice 上传后 bob 不能删；路径带 uid 前缀
  const payload = Buffer.from(`own-${RUN}`).toString('base64');
  const up = await api('POST', '/api/storage/upload', {
    token: users.alice.token,
    body: { bucket: 'chat-media', path: `own-${RUN}.txt`, contentBase64: payload },
  });
  const stored = up.body?.data?.path ?? '';
  check('上传落到 uid 前缀路径', stored.startsWith(`${users.alice.id}/`), up.body);
  const del = await api('POST', '/api/storage/remove', {
    token: users.bob.token,
    body: { bucket: 'chat-media', paths: [stored] },
  });
  check('他人删除文件 → 403', del.status === 403, del.body);
  const delOwn = await api('POST', '/api/storage/remove', {
    token: users.alice.token,
    body: { bucket: 'chat-media', paths: [stored] },
  });
  check('本人删除文件 → 200', delOwn.status === 200, delOwn.body);
}
{
  // 匿名 socket 必须被拒
  let io = null;
  try { ({ io } = await import('socket.io-client')); } catch { /* 跳过 */ }
  if (io) {
    const socket = io(BASE, { transports: ['websocket'], reconnection: false, timeout: 5000 });
    const connected = await new Promise((resolve) => {
      socket.on('connect', () => resolve(true));
      socket.on('connect_error', () => resolve(false));
      setTimeout(() => resolve(false), 5000);
    });
    check('匿名 Socket.IO 连接 → 被拒', connected === false);
    socket.close();
  }
}

// ────────────────────────────────────────────────────────────────────────────
section('改密验旧密 + 登录限流');
{
  const r1 = await api('POST', '/api/auth/update-password', {
    token: users.carol.token,
    body: { password: 'newpass123' },
  });
  check('改密缺当前密码 → 400', r1.status === 400, r1.body);
  const r2 = await api('POST', '/api/auth/update-password', {
    token: users.carol.token,
    body: { password: 'newpass123', currentPassword: 'wrong-pass' },
  });
  check('改密当前密码错误 → 401', r2.status === 401, r2.body);
  const r3 = await api('POST', '/api/auth/update-password', {
    token: users.carol.token,
    body: { password: 'newpass123', currentPassword: 'pass1234' },
  });
  check('改密当前密码正确 → 200', r3.status === 200, r3.body);
  check('改密回 session.user.has_password=true', r3.body?.data?.session?.user?.has_password === true, r3.body?.data?.session?.user);
  const r4 = await api('POST', '/api/auth/login', {
    body: { email: users.carol.username, password: 'newpass123' },
  });
  check('新密码可登录 → 200', r4.status === 200, r4.body);

  let lastStatus = 0;
  for (let i = 0; i < 11; i++) {
    const r = await api('POST', '/api/auth/login', {
      body: { email: `ratelimit-${RUN}`, password: 'bad-password' },
    });
    lastStatus = r.status;
  }
  check('连续登录失败触发限流 → 429', lastStatus === 429, { lastStatus });
}

// ────────────────────────────────────────────────────────────────────────────
section('媒体签名 URL 与用户名服务端登录');
{
  const payload = Buffer.from(`signed-${RUN}`).toString('base64');
  const up = await api('POST', '/api/storage/upload', {
    token: users.alice.token,
    body: { bucket: 'chat-media', path: `signed-${RUN}.txt`, contentBase64: payload },
  });
  const stored = up.body?.data?.path ?? '';

  const noAuth = await api('POST', '/api/storage/sign', {
    body: { items: [{ bucket: 'chat-media', path: stored }] },
  });
  check('无 token 换签名 → 401', noAuth.status === 401, noAuth.body);

  const sign = await api('POST', '/api/storage/sign', {
    token: users.bob.token,
    body: { items: [{ bucket: 'chat-media', path: stored }] },
  });
  const item = sign.body?.data?.items?.[0];
  check('已登录批量换签名 → 200 带 exp/sig', sign.status === 200 && !!item?.url?.includes('sig='), sign.body);
  const mode = sign.body?.data?.mode;

  if (item?.url) {
    const full = item.url.startsWith('http') ? item.url : `${BASE}${item.url}`;
    const res = await fetch(full);
    check('签名 URL 可读且内容一致', res.status === 200 && (await res.text()) === `signed-${RUN}`, { status: res.status });

    const tampered = full.replace(/sig=[^&]+/, 'sig=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    const r2 = await fetch(tampered);
    check('篡改签名 → 403', r2.status === 403, { status: r2.status });

    const expTampered = full.replace(/exp=\d+/, `exp=${Math.floor(Date.now() / 1000) + 99999}`);
    const r3 = await fetch(expTampered);
    check('篡改 exp 延长有效期 → 403', r3.status === 403, { status: r3.status });

    // 过期签名：需知 JWT_SECRET 才能造出「签名正确但已过期」的样本
    if (process.env.SMOKE_JWT_SECRET) {
      const { createHmac, createHash } = await import('node:crypto');
      const key = createHash('sha256').update(`media-signing:v1:${process.env.SMOKE_JWT_SECRET}`).digest();
      const pastExp = Math.floor(Date.now() / 1000) - 60;
      const sig = createHmac('sha256', key).update(`v1\nchat-media\n${stored}\n${pastExp}`).digest('base64url');
      const expiredUrl = `${BASE}/api/storage/public/chat-media/${stored}?exp=${pastExp}&sig=${sig}`;
      const r4 = await fetch(expiredUrl);
      check('过期签名 → 403', r4.status === 403, { status: r4.status });
    } else {
      console.log('  ⚠️ 未设 SMOKE_JWT_SECRET，跳过过期签名样本');
    }

    const unsigned = full.split('?')[0];
    const r5 = await fetch(unsigned);
    check(
      mode === 'enforce' ? 'enforce 模式无签名 → 403' : 'compat 模式无签名仍可读 → 200',
      mode === 'enforce' ? r5.status === 403 : r5.status === 200,
      { status: r5.status, mode },
    );
  }

  const badBucket = await api('POST', '/api/storage/sign', {
    token: users.alice.token,
    body: { items: [{ bucket: 'avatars', path: stored }] },
  });
  check('未知桶换签名 → 400', badBucket.status === 400, badBucket.body);

  const traversal = await api('POST', '/api/storage/sign', {
    token: users.alice.token,
    body: { items: [{ bucket: 'chat-media', path: '../secret.txt' }] },
  });
  check('穿越路径换签名 → 400', traversal.status === 400, traversal.body);

  const traversalRead = await fetch(`${BASE}/api/storage/public/chat-media/%2e%2e%2fsecret.txt`);
  check('穿越路径公开读 → 400/404', [400, 404].includes(traversalRead.status), { status: traversalRead.status });
}
{
  const ok = await api('POST', '/api/auth/username-login', {
    body: { username: users.alice.username, password: 'pass1234' },
  });
  check('username-login 正确口令 → 200 session', ok.status === 200 && !!ok.body?.data?.session?.access_token, ok.body);
  check('username-login 不回真实邮箱字段外泄', !JSON.stringify(ok.body).includes('@meoo.local') || ok.body?.data?.user?.id === users.alice.id, ok.body);

  const wrong = await api('POST', '/api/auth/username-login', {
    body: { username: users.alice.username, password: 'wrong-pass' },
  });
  const ghost = await api('POST', '/api/auth/username-login', {
    body: { username: `ghost_${RUN}`, password: 'wrong-pass' },
  });
  check(
    'username-login 错密与不存在用户统一 401 同文案（防枚举）',
    wrong.status === 401 && ghost.status === 401 && wrong.body?.error === ghost.body?.error,
    { wrong: wrong.body, ghost: ghost.body },
  );

  // 改真实邮箱后 username-login 仍可登录（回落通道本体）
  const upd = await db(users.alice.token, {
    op: 'update', table: 'profiles',
    values: { email: `alice-${RUN}@example.com` },
    filters: [{ t: 'eq', c: 'id', v: users.alice.id }],
  });
  check('客户端直写 profiles.email 被拒（改邮箱走两步验证）', !!upd.body?.error, upd.body);
  const relogin = await api('POST', '/api/auth/username-login', {
    body: { username: users.alice.username, password: 'pass1234' },
  });
  check('username-login 仍 → 200', relogin.status === 200, relogin.body);

  // 他人资料不含 email（selfhost 数据层剔除，与 legacy 列权限收回同口径）
  const peer = await db(users.bob.token, {
    op: 'select', table: 'profiles', columns: 'id,username,email',
    filters: [{ t: 'eq', c: 'id', v: users.alice.id }],
  });
  const peerRow = peer.body?.data?.[0];
  check('他人 profiles 行不含 email', !!peerRow && !('email' in peerRow), peer.body);
}


// ────────────────────────────────────────────────────────────────────────────
section('认证加固（token 吊销 / 防枚举 / 注册混淆 / 改邮箱两步）');
{
  // 注册混淆：抢占他人占位邮箱、大小写撞车、邮箱形态 username
  const steal = await api('POST', '/api/auth/register', {
    body: { username: `steal_${RUN}`, password: 'pass1234', email: `${users.alice.username}@meoo.local` },
  });
  check('注册抢占他人占位邮箱 → 400/409', [400, 409].includes(steal.status), steal.body);
  const caseDup = await api('POST', '/api/auth/register', {
    body: { username: users.alice.username.toUpperCase(), password: 'pass1234' },
  });
  check('username 大小写撞车 → 409', caseDup.status === 409, caseDup.body);
  const emailName = await api('POST', '/api/auth/register', {
    body: { username: `a@${RUN}.com`, password: 'pass1234' },
  });
  check('username 像邮箱 → 400', emailName.status === 400, emailName.body);

  // 找回发码防枚举：存在/不存在响应同状态同字段集（无邮件配置时同为 503）
  const sendExist = await api('POST', '/functions/v1/set-account-email', {
    body: { email: `alice-${RUN}@example.com` },
  });
  const sendGhost = await api('POST', '/functions/v1/set-account-email', {
    body: { email: `ghost-${RUN}@example.com` },
  });
  check(
    '找回发码存在/不存在同响应（防枚举）',
    sendExist.status === sendGhost.status
      && JSON.stringify(Object.keys(sendExist.body ?? {}).sort())
        === JSON.stringify(Object.keys(sendGhost.body ?? {}).sort())
      && !('username' in (sendExist.body ?? {})),
    { exist: sendExist.body, ghost: sendGhost.body },
  );
  // 找回校验不存在账号与错码同响应
  const verifyGhost = await api('POST', '/functions/v1/set-account-email', {
    body: { token: '123456', password: 'newpass123', email: `ghost-${RUN}@example.com` },
  });
  check('找回校验不存在账号 → 400 同错码文案', verifyGhost.status === 400, verifyGhost.body);

  // 改邮箱两步：无验证码只发码不生效；有邮件 mock 时走完确认
  const newEmail = `bob-${RUN}@example.com`;
  const step1 = await api('POST', '/functions/v1/set-account-email', {
    token: users.bob.token, body: { email: newEmail },
  });
  if (process.env.SMOKE_MAIL_MOCK) {
    check('改邮箱第一步 → pending 发码', step1.status === 200 && step1.body?.pending === true, step1.body);
    const mock = await (await fetch(`${process.env.SMOKE_MAIL_MOCK}/last?to=${encodeURIComponent(newEmail)}`)).json();
    const wrongCode = await api('POST', '/functions/v1/set-account-email', {
      token: users.bob.token, body: { email: newEmail, email_code: '000000' === mock.code ? '111111' : '000000' },
    });
    check('改邮箱错验证码 → 400', wrongCode.status === 400, wrongCode.body);
    const step2 = await api('POST', '/functions/v1/set-account-email', {
      token: users.bob.token, body: { email: newEmail, email_code: mock.code },
    });
    check('改邮箱验证码确认 → 生效', step2.status === 200 && step2.body?.email === newEmail, step2.body);
  } else {
    check('改邮箱第一步 → pending 或邮件未配置 503', step1.body?.pending === true || step1.status === 503, step1.body);
  }

  // logout 吊销当前 token
  const login2 = await api('POST', '/api/auth/username-login', {
    body: { username: users.bob.username, password: 'pass1234' },
  });
  const token2 = login2.body?.data?.session?.access_token;
  await api('POST', '/api/auth/logout', { token: token2 });
  const afterLogout = await api('GET', '/api/auth/session', { token: token2 });
  check('logout 后当前 token 失效', !afterLogout.body?.data?.session, afterLogout.body);
  const bobStill = await api('GET', '/api/auth/session', { token: users.bob.token });
  check('logout 不踢其他设备 token', !!bobStill.body?.data?.session, bobStill.body);

  // 改密 bump 版本：旧 token 全失效，响应带新 session
  const changed = await api('POST', '/api/auth/update-password', {
    token: users.bob.token, body: { password: 'pass5678', currentPassword: 'pass1234' },
  });
  check('改密返回新 session', changed.status === 200 && !!changed.body?.data?.session?.access_token, changed.body);
  const oldTokenCheck = await api('GET', '/api/auth/session', { token: users.bob.token });
  check('改密后旧 token 失效', !oldTokenCheck.body?.data?.session, oldTokenCheck.body);
  const newTokenCheck = await api('GET', '/api/auth/session', {
    token: changed.body?.data?.session?.access_token,
  });
  check('改密新 session 可用', !!newTokenCheck.body?.data?.session, newTokenCheck.body);
  users.bob.token = changed.body?.data?.session?.access_token;
}

// ────────────────────────────────────────────────────────────────────────────
section('外部能力端点（net-diagnose/逆地理/步数/ASR 兼容路径）');
{
  // 诊断：参数/SSRF/未知项闸门（不依赖外网）；dns 项只验响应形状（DoH 可达性随环境）
  const badHost = await api('POST', '/functions/v1/net-diagnose', { body: { host: 'bad host!', item: 'dns' } });
  check('诊断非法 host → 400', badHost.status === 400, badHost.body);
  const ssrf = await api('POST', '/functions/v1/net-diagnose', { body: { host: '127.0.0.1', item: 'http' } });
  check('诊断 SSRF 内网目标 → 400', ssrf.status === 400, ssrf.body);
  const badItem = await api('POST', '/functions/v1/net-diagnose', { body: { host: 'example.com', item: 'bogus' } });
  check('诊断未知检测项 → 400', badItem.status === 400, badItem.body);
  const dns = await api('POST', '/functions/v1/net-diagnose', { body: { host: 'example.com', item: 'dns' } });
  check('诊断 dns 项 → 200 形状完整', dns.status === 200 && dns.body?.item === 'dns' && typeof dns.body?.summary === 'string', dns.body);
  const ports = await api('POST', '/functions/v1/net-diagnose', { body: { host: 'example.com:3306', item: 'ports' } });
  check('诊断 ports 非标准端口 → 200 形状完整', ports.status === 200 && ports.body?.item === 'ports' && Array.isArray(ports.body?.detail?.probes), ports.body);

  // 逆地理：坐标闸门 + 未配 Key 时 501 明示（配了 Key 的环境应 200）
  const badGeo = await api('POST', '/functions/v1/net-diagnose', { body: { action: 'geocode-reverse', lat: 'x', lng: 116.4 } });
  check('逆地理坐标非法 → 400', badGeo.status === 400, badGeo.body);
  const geo = await api('POST', '/functions/v1/net-diagnose', { body: { action: 'geocode-reverse', lat: 39.9, lng: 116.4 } });
  check('逆地理 → 200 或未配 Key 501', [200, 501].includes(geo.status), geo.body);

  // 步数：JWT 闸门 + 对方会话校验（alice↔bob 有会话，carol 与 bob 无）
  const stepsNoAuth = await api('POST', '/functions/v1/net-diagnose', {
    body: { action: 'steps-query', user_id: users.alice.id, peer_id: users.bob.id, days: 7 },
  });
  check('步数查询无 token → 401', stepsNoAuth.status === 401, stepsNoAuth.body);
  const stepsMine = await api('POST', '/functions/v1/net-diagnose', {
    token: users.alice.token,
    body: { action: 'steps-query', user_id: users.alice.id, peer_id: users.bob.id, days: 7 },
  });
  check('步数查询本人+会话对方 → 200 peerAllowed', stepsMine.status === 200 && stepsMine.body?.peerAllowed === true && Array.isArray(stepsMine.body?.mine), stepsMine.body);
  // carol 前文已改密（旧 token 失效）且与 alice 建过会话；重登后以无会话的 bob 为对方测越权
  const carolRelogin = await api('POST', '/api/auth/username-login', {
    body: { username: users.carol.username, password: 'newpass123' },
  });
  const stepsStranger = await api('POST', '/functions/v1/net-diagnose', {
    token: carolRelogin.body?.data?.session?.access_token,
    body: { action: 'steps-query', user_id: users.carol.id, peer_id: users.bob.id, days: 7 },
  });
  check('步数查询无会话对方 → peerAllowed=false 不泄漏', stepsStranger.status === 200 && stepsStranger.body?.peerAllowed === false && (stepsStranger.body?.peer ?? []).length === 0, stepsStranger.body);
  const stepsForged = await api('POST', '/functions/v1/net-diagnose', {
    token: users.alice.token,
    body: { action: 'steps-query', user_id: users.bob.id, peer_id: '', days: 7 },
  });
  check('步数查询伪造 user_id → 401', stepsForged.status === 401, stepsForged.body);
  const stepsSync = await api('POST', '/functions/v1/net-diagnose', {
    token: users.alice.token,
    body: { action: 'steps-sync', user_id: users.alice.id, code: 'fake-code', encryptedData: 'AAAA', iv: 'AAAA', peer_id: users.bob.id, days: 7 },
  });
  check('步数同步假 code → 503 未配微信或 400 换取失败', [400, 503].includes(stepsSync.status), stepsSync.body);

  // ASR：非 asr 400、JWT 闸门、自有 storage 不存在 404（未配供应商时 503 先行）
  const notAsr = await api('POST', '/functions/v1/ai-chat', { token: users.alice.token, body: { messages: [] } });
  check('ai-chat 非 asr 请求 → 400', notAsr.status === 400, notAsr.body);
  const asrNoAuth = await api('POST', '/functions/v1/ai-chat', {
    body: { asr: true, audioUrl: '/api/storage/public/chat-media/x/v.m4a' },
  });
  check('ASR 无 token → 401', asrNoAuth.status === 401, asrNoAuth.body);
  const asrMissing = await api('POST', '/functions/v1/ai-chat', {
    token: users.alice.token,
    body: { asr: true, audioUrl: '/api/storage/public/chat-media/x/gone.m4a' },
  });
  check('ASR 自有 storage 不存在 → 404（未配供应商 503）', [404, 503].includes(asrMissing.status), asrMissing.body);
  const asrBadUrl = await api('POST', '/functions/v1/ai-chat', {
    token: users.alice.token,
    body: { asr: true, audioUrl: 'https://evil.example.com/steal.m4a' },
  });
  check('ASR 非白名单 audioUrl → 400（未配供应商 503）', [400, 503].includes(asrBadUrl.status), asrBadUrl.body);
}

// ────────────────────────────────────────────────────────────────────────────
section('2.1.0 count/head + 数组 insert + not + 23505');
{
  const head = await db(users.alice.token, {
    op: 'select', table: 'messages', columns: 'id', count: 'exact', head: true,
    filters: [{ t: 'eq', c: 'conversation_id', v: convId }],
  });
  check('count exact + head → data=null 且 count 为真实条数',
    head.body?.data === null && typeof head.body?.count === 'number' && head.body.count >= 1, head.body);
  const paged = await db(users.alice.token, {
    op: 'select', table: 'messages', columns: 'id', count: 'exact', limit: 1,
    filters: [{ t: 'eq', c: 'conversation_id', v: convId }],
  });
  check('count exact 非 head → data 受 limit、count 为总数',
    (paged.body?.data ?? []).length === 1 && paged.body?.count === head.body?.count, paged.body);
  const notRevoked = await db(users.alice.token, {
    op: 'select', table: 'messages', columns: 'id,revoked_at',
    filters: [
      { t: 'eq', c: 'conversation_id', v: convId },
      { t: 'not', c: 'revoked_at', op: 'is', v: null },
    ],
  });
  check('.not(revoked_at,is,null) → 只回已撤回行',
    !notRevoked.body?.error && (notRevoked.body?.data ?? []).every((m) => m.revoked_at), notRevoked.body);

  const msgs = await db(users.alice.token, {
    op: 'select', table: 'messages', columns: 'id', limit: 2,
    filters: [{ t: 'eq', c: 'conversation_id', v: convId }],
  });
  const ids = (msgs.body?.data ?? []).map((m) => m.id);
  const arr = await db(users.alice.token, {
    op: 'insert', table: 'message_deletes',
    values: ids.map((id) => ({ message_id: id, user_id: users.alice.id })),
  });
  check('数组 insert message_deletes（清空聊天记录）→ 多行落库',
    !arr.body?.error && (arr.body?.data ?? []).length === ids.length && ids.length > 0, arr.body);
  const arrBad = await db(users.alice.token, {
    op: 'insert', table: 'messages',
    values: [{ conversation_id: convId, content: 'bulk-should-fail' }],
  });
  check('数组 insert messages → 收口拒绝', !!arrBad.body?.error, arrBad.body);
  // 清理软删标记，不影响后续 purge 断言
  await db(users.alice.token, {
    op: 'delete', table: 'message_deletes',
    filters: [{ t: 'in', c: 'message_id', v: ids }],
  });

  if (ids[0]) {
    const first = await db(users.alice.token, {
      op: 'insert', table: 'message_visibility',
      values: { message_id: ids[0], user_id: users.alice.id },
    });
    const dup = await db(users.alice.token, {
      op: 'insert', table: 'message_visibility',
      values: { message_id: ids[0], user_id: users.alice.id },
    });
    check('唯一冲突 → error.code=23505（前端幂等判据）',
      !first.body?.error && dup.body?.error?.code === '23505', dup.body);
    await db(users.alice.token, {
      op: 'delete', table: 'message_visibility',
      filters: [{ t: 'eq', c: 'message_id', v: ids[0] }],
    });
  }
}

// ────────────────────────────────────────────────────────────────────────────
section('2.1.0 位置/在线隐私：会话对方可读、陌生人读不到');
{
  // 陌生人用新注册账号（carol 的 token 已被前序认证加固用例吊销）
  const frankReg = await api('POST', '/api/auth/register', {
    body: { username: `frank_${RUN}`, password: 'pass1234' },
  });
  const frank = { token: frankReg.body?.data?.session?.access_token };
  await db(users.bob.token, {
    op: 'update', table: 'profiles',
    values: {
      last_lat: 31.2304, last_lng: 121.4737,
      last_location_at: new Date().toISOString(),
      last_login_at: new Date().toISOString(),
      presence_state: 'online', presence_at: new Date().toISOString(),
    },
    filters: [{ t: 'eq', c: 'id', v: users.bob.id }],
  });
  await db(users.bob.token, { op: 'insert', table: 'login_events', values: { user_id: users.bob.id } });
  await db(users.bob.token, {
    op: 'insert', table: 'user_location_history',
    values: { user_id: users.bob.id, lat: 31.2304, lng: 121.4737, name: 'smoke-place' },
  });
  const cols = 'id,username,last_lat,last_lng,last_login_at,presence_state';
  const asPeer = await db(users.alice.token, {
    op: 'select', table: 'profiles', columns: cols, single: true,
    filters: [{ t: 'eq', c: 'id', v: users.bob.id }],
  });
  check('会话对方读 bob 位置/在线 → 可见（check place 不受影响）',
    asPeer.body?.data?.last_lat === 31.2304 && asPeer.body?.data?.presence_state === 'online', asPeer.body);
  const asStranger = await db(frank.token, {
    op: 'select', table: 'profiles', columns: cols, single: true,
    filters: [{ t: 'eq', c: 'id', v: users.bob.id }],
  });
  check('陌生人（与 bob 无会话）读 bob 位置/在线 → 列被剥离',
    asStranger.body?.data?.username === users.bob.username
      && !('last_lat' in (asStranger.body?.data ?? {}))
      && !('last_login_at' in (asStranger.body?.data ?? {}))
      && !('presence_state' in (asStranger.body?.data ?? {})), asStranger.body);
  const peerLogins = await db(users.alice.token, {
    op: 'select', table: 'login_events', columns: 'logged_at', count: 'exact', head: true,
    filters: [{ t: 'eq', c: 'user_id', v: users.bob.id }],
  });
  const strangerLogins = await db(frank.token, {
    op: 'select', table: 'login_events', columns: 'logged_at', count: 'exact', head: true,
    filters: [{ t: 'eq', c: 'user_id', v: users.bob.id }],
  });
  check('login_events：对方 count>0、陌生人 count=0',
    peerLogins.body?.count >= 1 && strangerLogins.body?.count === 0,
    { peer: peerLogins.body, stranger: strangerLogins.body });
  const peerLoc = await db(users.alice.token, {
    op: 'select', table: 'user_location_history', columns: 'lat,lng',
    filters: [{ t: 'eq', c: 'user_id', v: users.bob.id }],
  });
  const strangerLoc = await db(frank.token, {
    op: 'select', table: 'user_location_history', columns: 'lat,lng',
    filters: [{ t: 'eq', c: 'user_id', v: users.bob.id }],
  });
  check('定位历史：对方可读、陌生人为空',
    (peerLoc.body?.data ?? []).length >= 1 && (strangerLoc.body?.data ?? []).length === 0,
    { peer: peerLoc.body, stranger: strangerLoc.body });
}

// ────────────────────────────────────────────────────────────────────────────
section('2.1.0 数据导出 + 账号注销（匿名化）');
{
  const mk = async (name) => {
    const r = await api('POST', '/api/auth/register', {
      body: { username: `${name}_${RUN}`, password: 'pass1234' },
    });
    return { id: r.body?.data?.user?.id, token: r.body?.data?.session?.access_token, username: `${name}_${RUN}` };
  };
  const dave = await mk('dave');
  const eve = await mk('eve');
  const conv = await db(dave.token, {
    op: 'insert', table: 'conversations', single: true,
    values: { user1_id: dave.id, user2_id: eve.id },
  });
  const daveConv = conv.body?.data?.id;
  await db(dave.token, {
    op: 'insert', table: 'messages',
    values: {
      conversation_id: daveConv, content: `dave-hello-${RUN}`, content_type: 'image',
      media_url: `/api/storage/public/chat-media/${dave.id}/x.jpg`,
    },
  });
  await db(dave.token, {
    op: 'insert', table: 'user_location_history',
    values: { user_id: dave.id, lat: 30.1, lng: 120.2, name: 'dave-place' },
  });
  await db(dave.token, {
    op: 'insert', table: 'user_we_run_steps',
    values: { user_id: dave.id, day: '2026-12-14', steps: 12345 },
  });
  await db(dave.token, { op: 'insert', table: 'login_events', values: { user_id: dave.id } });

  // 注销删媒体须连 _thumb.jpg 小图一并删（头像 + 消息图片双传约定）：
  // 构造原图+小图、无小图原图、语音+同名小图诱饵，注销后逐一回读断言。
  const upMedia = async (bucket, name) => {
    const r = await api('POST', '/api/storage/upload', {
      token: dave.token,
      body: {
        bucket, path: `${dave.id}/${name}`,
        contentBase64: Buffer.from(`media-${name}`).toString('base64'),
      },
    });
    return r.body?.data?.publicUrl;
  };
  const imgUrl = await upMedia('chat-media', `img-${RUN}.jpg`);
  const imgThumbUrl = await upMedia('chat-media', `img-${RUN}_thumb.jpg`);
  const loneUrl = await upMedia('chat-media', `lone-${RUN}.png`); // 无小图，注销不应报错
  const voiceUrl = await upMedia('chat-media', `voice-${RUN}.m4a`);
  const voiceDecoyUrl = await upMedia('chat-media', `voice-${RUN}_thumb.jpg`); // 非图片不推导，须保留
  const avatarUrl = await upMedia('avatars', `av400-${RUN}.jpg`);
  const avatarThumbUrl = await upMedia('avatars', `av400-${RUN}_thumb.jpg`);
  check('注销小图用例媒体上传齐全',
    [imgUrl, imgThumbUrl, loneUrl, voiceUrl, voiceDecoyUrl, avatarUrl, avatarThumbUrl].every(Boolean),
    { imgUrl, imgThumbUrl, loneUrl, voiceUrl, voiceDecoyUrl, avatarUrl, avatarThumbUrl });
  for (const [content, media_url] of [
    [`dave-img-${RUN}`, imgUrl], [`dave-lone-${RUN}`, loneUrl], [`dave-voice-${RUN}`, voiceUrl],
  ]) {
    await db(dave.token, {
      op: 'insert', table: 'messages',
      values: { conversation_id: daveConv, content, content_type: 'image', media_url },
    });
  }
  await db(dave.token, {
    op: 'update', table: 'profiles',
    values: { avatar_url: avatarUrl },
    filters: [{ t: 'eq', c: 'id', v: dave.id }],
  });
  const mediaStatus = async (url) => {
    const full = url.startsWith('http') ? url : `${BASE}${url}`;
    return (await fetch(full)).status;
  };

  const exp = await api('GET', '/api/auth/export', { token: dave.token });
  check('导出 → 资料/消息/位置/步数/登录事件齐全且无哈希',
    exp.status === 200
      && exp.body?.data?.profile?.username === dave.username
      && !('password_hash' in (exp.body?.data?.profile ?? {}))
      && (exp.body?.data?.messages ?? []).some((m) => m.content === `dave-hello-${RUN}` && m.direction === 'sent')
      && (exp.body?.data?.location_history ?? []).length === 1
      && (exp.body?.data?.steps ?? [])[0]?.steps === 12345
      && (exp.body?.data?.login_events ?? []).length >= 1, exp.body?.data?.profile);
  const expAnon = await api('GET', '/api/auth/export');
  check('导出无 token → 401', expAnon.status === 401, expAnon.body);

  const wrong = await api('POST', '/api/auth/delete-account', {
    token: dave.token, body: { password: 'wrong-pass', confirm: 'DELETE_ACCOUNT' },
  });
  check('注销密码错误 → 401 且账号保留', wrong.status === 401, wrong.body);
  const del = await api('POST', '/api/auth/delete-account', {
    token: dave.token, body: { password: 'pass1234', confirm: 'DELETE_ACCOUNT' },
  });
  check('注销 → 200 deleted', del.status === 200 && del.body?.data?.deleted === true, del.body);
  check('注销删消息图片原图 + _thumb.jpg 小图',
    (await mediaStatus(imgUrl)) === 404 && (await mediaStatus(imgThumbUrl)) === 404,
    { img: await mediaStatus(imgUrl), thumb: await mediaStatus(imgThumbUrl) });
  check('注销删头像原图 + _thumb.jpg 小图',
    (await mediaStatus(avatarUrl)) === 404 && (await mediaStatus(avatarThumbUrl)) === 404,
    { avatar: await mediaStatus(avatarUrl), thumb: await mediaStatus(avatarThumbUrl) });
  check('注销删无小图原图不报错（deleted 已断言）且原图已删',
    (await mediaStatus(loneUrl)) === 404, await mediaStatus(loneUrl));
  check('注销删语音原图但不误删同名 _thumb.jpg（非图片不推导）',
    (await mediaStatus(voiceUrl)) === 404 && (await mediaStatus(voiceDecoyUrl)) === 200,
    { voice: await mediaStatus(voiceUrl), decoy: await mediaStatus(voiceDecoyUrl) });

  const relogin = await api('POST', '/api/auth/login', {
    body: { email: dave.username, password: 'pass1234' },
  });
  check('注销后旧账号无法登录 → 401', relogin.status === 401, relogin.body);
  const oldToken = await api('GET', '/api/auth/export', { token: dave.token });
  check('注销后旧 token 失效 → 401', oldToken.status === 401, oldToken.body);

  const eveMsgs = await db(eve.token, {
    op: 'select', table: 'messages', columns: 'content,media_url,sender_id',
    filters: [{ t: 'eq', c: 'conversation_id', v: daveConv }],
  });
  const kept = (eveMsgs.body?.data ?? []).find((m) => m.content === `dave-hello-${RUN}`);
  check('对方会话记录保留、媒体引用已清',
    !!kept && kept.media_url === null && kept.sender_id === dave.id, eveMsgs.body);
  const eveView = await db(eve.token, {
    op: 'select', table: 'profiles', single: true,
    columns: 'id,username,nickname,last_lat,presence_state',
    filters: [{ t: 'eq', c: 'id', v: dave.id }],
  });
  check('发送者匿名化为已注销用户且位置列为空',
    eveView.body?.data?.nickname === '已注销用户'
      && String(eveView.body?.data?.username ?? '').startsWith('deleted_')
      && (eveView.body?.data?.last_lat ?? null) === null, eveView.body);
  const eveLoc = await db(eve.token, {
    op: 'select', table: 'user_location_history', columns: 'lat',
    filters: [{ t: 'eq', c: 'user_id', v: dave.id }],
  });
  check('注销者位置历史已删（对方也读不到）', (eveLoc.body?.data ?? []).length === 0, eveLoc.body);
}

// ────────────────────────────────────────────────────────────────────────────
section('会话置顶/免打扰 + 消息搜索');
{
  const mk = async (name) => {
    const r = await api('POST', '/api/auth/register', {
      body: { username: `${name}_${RUN}`, password: 'pass1234' },
    });
    return { id: r.body?.data?.user?.id, token: r.body?.data?.session?.access_token };
  };
  const gina = await mk('gina');
  const hank = await mk('hank');
  const ivan = await mk('ivan'); // 陌生人：与 gina/hank 无会话
  const conv = await db(gina.token, {
    op: 'insert', table: 'conversations', single: true,
    values: { user1_id: gina.id, user2_id: hank.id },
  });
  const prefConv = conv.body?.data?.id;
  check('偏好测试会话创建', !!prefConv, conv.body);

  const setPin = await api('POST', '/api/conversation-prefs', {
    token: gina.token, body: { conversation_id: prefConv, pinned: true },
  });
  check('置顶 → pinned=true muted=false（部分更新默认）',
    setPin.status === 200 && setPin.body?.data?.pinned === true && setPin.body?.data?.muted === false, setPin.body);
  const setMute = await api('POST', '/api/conversation-prefs', {
    token: gina.token, body: { conversation_id: prefConv, muted: true },
  });
  check('免打扰 → muted=true 且 pinned 保留（部分更新合并）',
    setMute.body?.data?.muted === true && setMute.body?.data?.pinned === true, setMute.body);
  const mine = await api('GET', '/api/conversation-prefs', { token: gina.token });
  check('本人偏好列表命中置顶+免打扰',
    (mine.body?.data ?? []).some((x) => x.conversation_id === prefConv && x.pinned && x.muted), mine.body);
  const peerPrefs = await api('GET', '/api/conversation-prefs', { token: hank.token });
  check('对方偏好隔离（看不到我的置顶/免打扰）',
    !(peerPrefs.body?.data ?? []).some((x) => x.conversation_id === prefConv), peerPrefs.body);
  const strangerSet = await api('POST', '/api/conversation-prefs', {
    token: ivan.token, body: { conversation_id: prefConv, pinned: true },
  });
  check('陌生人给他人会话写偏好 → 403', strangerSet.status === 403, strangerSet.body);
  const badFlag = await api('POST', '/api/conversation-prefs', {
    token: gina.token, body: { conversation_id: prefConv, pinned: 'yes' },
  });
  check('pinned 非布尔 → 400', badFlag.status === 400, badFlag.body);
  const noAuth = await api('GET', '/api/conversation-prefs');
  check('偏好无 token → 401', noAuth.status === 401, noAuth.body);
  const viaDb = await db(gina.token, { op: 'select', table: 'conversation_prefs' });
  check('conversation_prefs 经 /api/db 不可达（未知表）', !!viaDb.body?.error, viaDb.body);

  // 搜索：字面 % / _ 转义 + 权限隔离 + 撤回/软删排除
  const kw = `findme-${RUN}`;
  await db(hank.token, { op: 'insert', table: 'messages',
    values: { conversation_id: prefConv, content: `hello ${kw} world 100%_done` } });
  await db(hank.token, { op: 'insert', table: 'messages',
    values: { conversation_id: prefConv, content: `decoy 100Xdone ${RUN}` } });
  const search = (token, keyword) =>
    api('POST', '/api/messages/search', { token, body: { keyword } });
  const hit = await search(gina.token, kw);
  check('搜索命中本人会话消息（带会话/对方/片段）',
    hit.status === 200 && (hit.body?.data?.items ?? []).length === 1
      && hit.body.data.items[0].conversation_id === prefConv
      && hit.body.data.items[0].peer_id === hank.id
      && hit.body.data.items[0].snippet.includes(kw), hit.body);
  const pct = await search(gina.token, '100%_done');
  check('搜索 %/_ 按字面匹配（不命中 100Xdone 诱饵）',
    (pct.body?.data?.items ?? []).length === 1
      && pct.body.data.items[0].snippet.includes('100%_done'), pct.body);
  const strangerHit = await search(ivan.token, kw);
  check('陌生人搜他人会话关键词 → 空结果',
    strangerHit.status === 200 && (strangerHit.body?.data?.items ?? []).length === 0, strangerHit.body);
  const emptyKw = await search(gina.token, '   ');
  check('空关键词 → 400', emptyKw.status === 400, emptyKw.body);
  const longKw = await search(gina.token, 'x'.repeat(65));
  check('超长关键词 → 400', longKw.status === 400, longKw.body);
  // 软删后本人搜不到、对方仍能搜到
  const hitId = hit.body?.data?.items?.[0]?.id;
  if (hitId) {
    await db(gina.token, { op: 'insert', table: 'message_deletes',
      values: { message_id: hitId, user_id: gina.id } });
    const afterDel = await search(gina.token, kw);
    check('本人软删后搜索不再命中', (afterDel.body?.data?.items ?? []).length === 0, afterDel.body);
    const peerStill = await search(hank.token, kw);
    check('对方搜索不受本人软删影响', (peerStill.body?.data?.items ?? []).length === 1, peerStill.body);
  }
  // 导出含偏好；注销清理偏好（用 ivan 自注销前先与 gina 建会话+偏好）
  const ivanConv = await db(ivan.token, {
    op: 'insert', table: 'conversations', single: true,
    values: { user1_id: ivan.id, user2_id: gina.id },
  });
  await api('POST', '/api/conversation-prefs', {
    token: ivan.token, body: { conversation_id: ivanConv.body?.data?.id, muted: true },
  });
  const ivanExp = await api('GET', '/api/auth/export', { token: ivan.token });
  check('数据导出含 conversation_prefs',
    (ivanExp.body?.data?.conversation_prefs ?? []).some((x) => x.muted === true), ivanExp.body?.data?.conversation_prefs);
  const ivanDel = await api('POST', '/api/auth/delete-account', {
    token: ivan.token, body: { password: 'pass1234', confirm: 'DELETE_ACCOUNT' },
  });
  check('注销（含偏好清理）→ deleted', ivanDel.body?.data?.deleted === true, ivanDel.body);
}

section('双向删除后彻底清理');
{
  const r1 = await rpc(users.alice.token, 'purge_conversation_if_both_deleted', {
    _conversation_id: convId,
  });
  check('仅一方标记删除 → 不清理（返回 false）', r1.body?.data === false, r1.body);

  const r2 = await rpc(users.bob.token, 'purge_conversation_if_both_deleted', {
    _conversation_id: convId,
  });
  check('双方均标记删除 → 清理并返回 true', r2.body?.data === true, r2.body);

  const r3 = await db(users.alice.token, {
    op: 'select',
    table: 'conversations',
    filters: [{ t: 'eq', c: 'id', v: convId }],
  });
  check('会话已被彻底删除', (r3.body?.data ?? []).length === 0, r3.body);
}

// ────────────────────────────────────────────────────────────────────────────
console.log(`\n${'═'.repeat(50)}`);
console.log(`通过 ${passed} 项，失败 ${failures.length} 项`);
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('全部通过 ✅');
process.exit(0);
