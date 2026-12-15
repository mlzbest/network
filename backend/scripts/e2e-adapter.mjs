/**
 * 前端适配层端到端验证：把真实的 src/supabase/selfhost-client.ts 打包后在 Node 里跑，
 * 对着真实启动的自建后端执行一遍聊天主链路。
 *
 *   node scripts/e2e-adapter.mjs
 *
 * 前置：dev-db 已启动、后端已在 4000 端口运行。
 * 目的：验证「适配器的响应解包 / .select() 语义 / single() / storage」这些
 *      只有前端侧才会暴露的问题（后端 smoke 测不到）。
 */
import * as esbuild from 'esbuild';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(HERE, '..', '.tmp');
const OUT_FILE = join(OUT_DIR, 'selfhost-client.mjs');

mkdirSync(OUT_DIR, { recursive: true });

await esbuild.build({
  entryPoints: [resolve(HERE, '../../src/supabase/selfhost-client.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile: OUT_FILE,
  alias: {
    '@tarojs/taro': resolve(HERE, '_taro-stub.mjs'),
  },
  // 适配器里读 import.meta.env.VITE_SELFHOST_API_BASE；置空即回落到默认 http://localhost:4000
  define: { 'import.meta.env': '{}' },
  logLevel: 'silent',
});

const { selfhostClient } = await import(pathToFileURL(OUT_FILE).href);

const BASE = process.env.SMOKE_BASE || 'http://localhost:4000';
const RUN = Date.now().toString(36).slice(-6);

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
function section(t) {
  console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 40 - t.length))}`);
}

const sb = selfhostClient;

// ── 注册（走适配器 signUp）────────────────────────────────────────────────
section('适配器 auth.signUp');
const username = `adapter_${RUN}`;
{
  const { data, error } = await sb.auth.signUp({
    email: `${username}@meoo.local`,
    password: 'pass1234',
    options: { data: { username } },
  });
  check('signUp → 返回 user + session（已解包）', !!data?.session?.access_token && data.user?.username === username, {
    data,
    error,
  });
}

// ── 登录 ───────────────────────────────────────────────────────────────────
section('适配器 auth.signInWithPassword');
{
  const { data, error } = await sb.auth.signInWithPassword({
    email: username,
    password: 'pass1234',
  });
  check('用用户名登录 → session 就绪', !!data?.session?.access_token, { data, error });
}
{
  const { data, error } = await sb.auth.getSession();
  check('getSession → 读到本地会话', !!data?.session?.access_token, { data, error });
}
const myId = (await sb.auth.getUser()).data?.user?.id;
check('getUser → 返回本人 id', !!myId, { myId });

// ── 注册第二个用户（直连 HTTP，避免适配器单例覆盖本地 token）──────────────
section('准备对端用户');
let peerId = null;
let peerToken = null;
{
  const peerName = `peer_${RUN}`;
  const res = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: peerName, password: 'pass1234' }),
  });
  const json = await res.json();
  peerId = json?.data?.user?.id;
  peerToken = json?.data?.session?.access_token;
  check('对端用户创建成功', !!peerId && !!peerToken, json);
}

// ── 查询：select + eq + single ─────────────────────────────────────────────
section('适配器 .from().select()');
{
  const { data, error } = await sb
    .from('profiles')
    .select('id,username,nickname')
    .eq('id', peerId)
    .single();
  check('select 链式查询 → data 直接是行对象（不是 {data,error}）', data && !Array.isArray(data) && data.id === peerId, {
    data,
    error,
  });
  check('查询结果不含 password_hash', data && !('password_hash' in data), data);
}
{
  const { data, error } = await sb.from('profiles').select('id').limit(2);
  check('无 single 的 select → data 是数组', Array.isArray(data), { data, error });
}

// ── 插入：insert + select + single（创建会话的真实用法）────────────────────
section('适配器 .insert().select().single()');
let convId = null;
{
  const { data, error } = await sb
    .from('conversations')
    .insert({ user1_id: myId, user2_id: peerId })
    .select('*')
    .single();
  convId = data?.id ?? null;
  check('建会话 → 返回单条会话对象', !!convId && data.user1_id === myId, { data, error });
}
{
  const { data, error } = await sb
    .from('messages')
    .insert({ conversation_id: convId, content: `adapter-hi-${RUN}` })
    .select('*')
    .single();
  check('发消息 → 返回单条消息对象且 sender 为本人', !!data?.id && data.sender_id === myId, { data, error });
}

// ── 更新 ───────────────────────────────────────────────────────────────────
section('适配器 .update().select().single()');
{
  const { data, error } = await sb
    .from('messages')
    .update({ read_at: new Date().toISOString() })
    .eq('sender_id', myId)
    .select('id,read_at')
    .limit(1);
  check('update 链 → 返回数组（未加 single）', Array.isArray(data), { data, error });
}

// ── RPC ────────────────────────────────────────────────────────────────────
section('适配器 .rpc()');
{
  const { data, error } = await sb.rpc('get_conversation_summaries', {});
  const row = (data ?? []).find((x) => x.conversation_id === convId);
  check('get_conversation_summaries → 命中新会话', !!row, { data, error });
}

// ── storage ────────────────────────────────────────────────────────────────
section('适配器 storage');
{
  const content = `adapter-file-${RUN}`;
  const { data, error } = await sb.storage
    .from('avatars')
    .upload(`e2e/${RUN}.txt`, new TextEncoder().encode(content).buffer, {
      contentType: 'text/plain',
    });
  check('upload → 返回 path 与 publicUrl', !!data?.path && !!data?.publicUrl, { data, error });

  if (data?.publicUrl) {
    const full = /^https?:\/\//i.test(data.publicUrl) ? data.publicUrl : `${BASE}${data.publicUrl}`;
    const res = await fetch(full);
    const text = await res.text();
    check('upload 后回读内容一致', res.status === 200 && text === content, { status: res.status, text });

    // 删除须用服务端返回的真实 path（含 uid 归属前缀）
    const rm = await sb.storage.from('avatars').remove([data.path]);
    check('remove → 真实转发后端删除接口', !rm.error && rm.data?.removed === 1, {
      data: rm.data, error: rm.error,
    });
    const after = await fetch(full);
    check('remove 后公开读返回 404', after.status === 404, { status: after.status });
  }
}
{
  const { data } = sb.storage.from('avatars').getPublicUrl('e2e/x.txt');
  check('getPublicUrl → 拼出可访问路径', typeof data?.publicUrl === 'string' && data.publicUrl.includes('/api/storage/public/'), data);
}

// ── 2.1.0 适配层语义：count/head、not、数组 insert、23505、channel.send、getSession 缓存 ──
section('适配器 count/head + not + 数组 insert + 23505');
{
  const head = await sb.from('messages').select('id', { count: 'exact', head: true }).eq('conversation_id', convId);
  check('select count exact head → data=null、count>=1',
    head.data === null && typeof head.count === 'number' && head.count >= 1 && !head.error, head);
  const notRevoked = await sb.from('messages').select('id,revoked_at').eq('conversation_id', convId).not('revoked_at', 'is', null);
  check('.not(revoked_at,is,null) → 无错误且只回已撤回',
    !notRevoked.error && (notRevoked.data ?? []).every((m) => m.revoked_at), notRevoked);
  const msgs = await sb.from('messages').select('id').eq('conversation_id', convId).limit(2);
  const ids = (msgs.data ?? []).map((m) => m.id);
  const arr = await sb.from('message_deletes').insert(ids.map((id) => ({ message_id: id, user_id: myId }))).select('id');
  check('数组 insert message_deletes → 多行返回',
    !arr.error && (arr.data ?? []).length === ids.length && ids.length > 0, arr);
  await sb.from('message_deletes').delete().in('message_id', ids);
  if (ids[0]) {
    await sb.from('message_visibility').insert({ message_id: ids[0], user_id: myId });
    const dup = await sb.from('message_visibility').insert({ message_id: ids[0], user_id: myId });
    check('重复隐藏 → error.code=23505 透传到适配层', dup.error?.code === '23505', dup);
    await sb.from('message_visibility').delete().eq('message_id', ids[0]);
  }
  const sendRes = await sb.channel('typing-test').send({ type: 'broadcast', event: 'typing', payload: {} });
  check('channel.send() 空实现 → ok 不抛错', sendRes === 'ok', sendRes);
  const s1 = await sb.auth.getSession();
  const s2 = await sb.auth.getSession();
  check('getSession 30s 缓存 → 两次同一 session token',
    !!s1.data?.session?.access_token && s1.data.session.access_token === s2.data?.session?.access_token,
    { a: !!s1.data?.session, b: !!s2.data?.session });
}

// ── 2.1.0 位置隐私 + 导出/注销（HTTP 直测后端新接口）──────────────────────
section('位置隐私 + 导出/注销');
{
  // peer 写位置；本人（会话对方）可读，陌生人读不到
  await fetch(`${BASE}/api/db`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${peerToken}` },
    body: JSON.stringify({
      op: 'update', table: 'profiles',
      values: { last_lat: 31.2304, last_lng: 121.4737, presence_state: 'online' },
      filters: [{ t: 'eq', c: 'id', v: peerId }],
    }),
  });
  const asPeer = await sb.from('profiles').select('id,last_lat,presence_state').eq('id', peerId).single();
  check('会话对方读 peer 位置 → 可见', asPeer.data?.last_lat === 31.2304, asPeer);
  const strangerName = `stranger_${RUN}`;
  const stranger = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: strangerName, password: 'pass1234' }),
  }).then((r) => r.json());
  const strangerView = await fetch(`${BASE}/api/db`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stranger?.data?.session?.access_token}` },
    body: JSON.stringify({
      op: 'select', table: 'profiles', columns: 'id,username,last_lat,presence_state', single: true,
      filters: [{ t: 'eq', c: 'id', v: peerId }],
    }),
  }).then((r) => r.json());
  check('陌生人读 peer 位置 → 列被剥离',
    strangerView?.data?.id === peerId && !('last_lat' in (strangerView?.data ?? {})), strangerView);

  // 导出 + 注销：用陌生人账号自注销验证全链路
  const st = stranger?.data?.session?.access_token;
  const exp = await fetch(`${BASE}/api/auth/export`, { headers: { Authorization: `Bearer ${st}` } }).then((r) => r.json());
  check('导出 → 本人资料齐全', exp?.data?.profile?.username === strangerName, exp?.data?.profile);
  const del = await fetch(`${BASE}/api/auth/delete-account`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${st}` },
    body: JSON.stringify({ password: 'pass1234', confirm: 'DELETE_ACCOUNT' }),
  }).then((r) => r.json());
  check('注销 → deleted', del?.data?.deleted === true, del);
  const relogin = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: strangerName, password: 'pass1234' }),
  });
  check('注销后无法登录 → 401', relogin.status === 401, relogin.status);
}

// ── 会话偏好 + 消息搜索（HTTP 直测专用端点，与前端 api 同路径）──────────────
section('会话置顶/免打扰 + 消息搜索');
{
  const myToken = (await sb.auth.getSession()).data?.session?.access_token;
  const call = (method, path, token, body) => fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

  const setPin = await call('POST', '/api/conversation-prefs', myToken,
    { conversation_id: convId, pinned: true });
  check('置顶 → pinned=true', setPin.json?.data?.pinned === true, setPin);
  const setMute = await call('POST', '/api/conversation-prefs', myToken,
    { conversation_id: convId, muted: true });
  check('免打扰 → muted=true 且 pinned 保留',
    setMute.json?.data?.muted === true && setMute.json?.data?.pinned === true, setMute);
  const mine = await call('GET', '/api/conversation-prefs', myToken);
  check('本人偏好列表命中', (mine.json?.data ?? []).some(
    (x) => x.conversation_id === convId && x.pinned && x.muted), mine);
  const peerPrefs = await call('GET', '/api/conversation-prefs', peerToken);
  check('对方偏好隔离', !(peerPrefs.json?.data ?? []).some(
    (x) => x.conversation_id === convId), peerPrefs);

  const kw = `adapter-search-${RUN}`;
  await sb.from('messages').insert({ conversation_id: convId, content: `prefix ${kw} 50%_off` });
  const hit = await call('POST', '/api/messages/search', myToken, { keyword: kw });
  check('搜索命中（会话/片段正确）', (hit.json?.data?.items ?? []).length === 1
    && hit.json.data.items[0].conversation_id === convId
    && hit.json.data.items[0].snippet.includes(kw), hit);
  const pct = await call('POST', '/api/messages/search', myToken, { keyword: '50%_off' });
  check('搜索 %/_ 字面匹配', (pct.json?.data?.items ?? []).length === 1, pct);
  const peerHit = await call('POST', '/api/messages/search', peerToken, { keyword: kw });
  check('会话对方同样可搜到', (peerHit.json?.data?.items ?? []).length === 1, peerHit);
}

// ── 删除整个会话（deleteConversation 真实链路：upsert 标记 + purge RPC）──────
// ⚠️ 回归：适配层曾缺 .upsert()，selfhost 下删会话直接 TypeError；
//    smoke 直测 RPC 绕过了前端链路没测出来，此处必须走适配器全链路。
section('适配器 删除整个会话（upsert + purge）');
{
  const mark = () =>
    sb
      .from('conversation_deletes')
      .upsert({ conversation_id: convId, user_id: myId }, { onConflict: 'conversation_id,user_id' })
      .select('id');
  const first = await mark();
  check('upsert 删除标记 → 返回行', !first.error && first.data?.length === 1, first);
  const again = await mark();
  check('重复 upsert 幂等 → 仍返回行（不误判 RLS 拦截）', !again.error && again.data?.length === 1, again);

  const purge1 = await sb.rpc('purge_conversation_if_both_deleted', { _conversation_id: convId });
  check('单方删除 purge → false（保留给对方）', purge1.data === false && !purge1.error, purge1);

  const mine = await sb.rpc('get_conversation_summaries', {});
  check(
    '删后本人列表隐藏该会话',
    !(mine.data ?? []).some((x) => x.conversation_id === convId),
    mine.data,
  );
  const peerSummaries = await fetch(`${BASE}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${peerToken}` },
    body: JSON.stringify({ name: 'get_conversation_summaries', params: {} }),
  }).then((r) => r.json());
  check(
    '对方列表不受影响',
    (peerSummaries?.data ?? []).some((x) => x.conversation_id === convId),
    peerSummaries,
  );

  // 对方也删 → purge 彻底清理
  const peerMark = await fetch(`${BASE}/api/db`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${peerToken}` },
    body: JSON.stringify({
      op: 'upsert',
      table: 'conversation_deletes',
      columns: 'id',
      values: { conversation_id: convId, user_id: peerId },
      onConflict: 'conversation_id,user_id',
    }),
  }).then((r) => r.json());
  check('对方 upsert 删除标记 → 返回行', !peerMark.error && peerMark.data?.length === 1, peerMark);
  const purge2 = await fetch(`${BASE}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${peerToken}` },
    body: JSON.stringify({
      name: 'purge_conversation_if_both_deleted',
      params: { _conversation_id: convId },
    }),
  }).then((r) => r.json());
  check('双方删除 purge → true（彻底清理）', purge2?.data === true, purge2);
  const gone = await sb.from('conversations').select('id').eq('id', convId);
  check('purge 后会话行已消失', !gone.error && (gone.data ?? []).length === 0, gone);
}

// ── 登出 ───────────────────────────────────────────────────────────────────
section('适配器 signOut');
{
  await sb.auth.signOut();
  const { data } = await sb.auth.getSession();
  check('signOut 后本地会话清空', data?.session === null, data);
}

console.log(`\n${'═'.repeat(50)}`);
console.log(`通过 ${passed} 项，失败 ${failures.length} 项`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('适配层与后端契约一致 ✅');
process.exit(0);
