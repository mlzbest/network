/**
 * 后端关键路径纯逻辑单元测试（无数据库 / 无 PGlite / 无网络）。
 *
 * 覆盖：query-engine 列名白名单与敏感列预言机、poll 参与者归属判定、
 * 认证限流、找回码 pepper 兼容（v2 + 旧无盐哈希）、签名 URL 校验。
 * 与 smoke.mjs（需起服务 + PGlite 的端到端覆盖）互补，本脚本进 CI。
 *
 * 运行：pnpm exec tsx scripts/unit-tests.mts（或 pnpm test:unit）
 * 退出码非 0 = 有失败。
 */
// env 必须在 import 后端模块前就绪（env.ts 导入即校验）。
// 以下均为测试专用假值，不是任何真实密钥；DATABASE_URL 只为通过校验，
// 本脚本所有用例都在触达数据库之前被校验层拒绝或为纯函数，不会真连库。
process.env.DATABASE_URL ??= 'postgres://unit-test:unit-test@127.0.0.1:1/unit-test';
process.env.JWT_SECRET ??= 'unit-test-only-secret-0123456789';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const { runQuery, parseOr } = await import('../src/data/query-engine.js');
const { ownershipWhere, isConversationParticipant, classifyMessageUpdate, DELETE_ALLOWED_TABLES } =
  await import('../src/data/ownership.js');
const { isRateLimited, recordAttempt, clearAttempts } = await import('../src/auth/rate-limit.js');
const { recoveryCodeHash, recoveryCodeMatches } = await import('../src/edge/recovery-code.js');
const { signMedia, verifyMediaSignature, isKnownMediaBucket } = await import('../src/storage/signing.js');
const { signToken, verifyToken } = await import('../src/auth/jwt.js');
const { buildMailContent } = await import('../src/edge/mail-content.js');
const { parseRangeHeader, resolveRange } = await import('../src/storage/range.js');

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed += 1;
    console.error(`  ✗ ${name}: ${(e as Error).message}`);
  }
}

console.log('query-engine 列名白名单 / 敏感列预言机');
await check('未知表被拒', async () => {
  const r = await runQuery({ op: 'select', table: 'no_such_table' }, 'u1');
  assert.ok(r.error);
});
await check('select 未知列被拒', async () => {
  const r = await runQuery({ op: 'select', table: 'profiles', columns: 'id,bogus_col' }, 'u1');
  assert.ok(r.error);
});
await check('敏感列当过滤列被拒（预言机）', async () => {
  for (const col of ['recovery_token_hash', 'email', 'openid', 'unionid', 'recovery_sent_at']) {
    const r = await runQuery(
      { op: 'select', table: 'profiles', filters: [{ t: 'eq', c: col, v: 'x' }] },
      'u1',
    );
    assert.ok(r.error, `${col} 应被拒`);
  }
});
await check('or 子条件里的敏感列被拒', async () => {
  const r = await runQuery(
    { op: 'select', table: 'profiles', filters: [{ t: 'or', raw: 'nickname.eq.a,email.eq.b' } as never] },
    'u1',
  );
  assert.ok(r.error);
});
await check('过滤列注入表达式被拒', async () => {
  const r = await runQuery(
    { op: 'select', table: 'messages', filters: [{ t: 'eq', c: 'id OR 1=1', v: 'x' }] },
    'u1',
  );
  assert.ok(r.error);
});
await check('敏感列排序被拒', async () => {
  const r = await runQuery(
    { op: 'select', table: 'profiles', order: [{ c: 'email', asc: true }] },
    'u1',
  );
  assert.ok(r.error);
});
await check('update 非白名单列被拒（改发送者/绑 openid）', async () => {
  const r1 = await runQuery(
    { op: 'update', table: 'messages', values: { sender_id: 'u2' }, filters: [{ t: 'eq', c: 'id', v: 'm1' }] },
    'u1',
  );
  assert.ok(r1.error);
  const r2 = await runQuery(
    { op: 'update', table: 'profiles', values: { openid: 'evil' }, filters: [{ t: 'eq', c: 'id', v: 'u1' }] },
    'u1',
  );
  assert.ok(r2.error);
});
await check('insert 敏感列被拒', async () => {
  const r = await runQuery(
    { op: 'insert', table: 'profiles', values: { nickname: 'a', openid: 'evil' } },
    'u1',
  );
  assert.ok(r.error);
});
await check('parseOr 正常解析 + not.is', () => {
  const f = parseOr('user1_id.eq.a,user2_id.eq.b');
  assert.equal(f.parts?.length, 2);
  const g = parseOr('read_at.not.is.null');
  assert.equal(g.parts?.[0].op, 'not.is');
});
await check('parseOr 无法解析的段抛错（不静默放宽）', () => {
  assert.throws(() => parseOr('garbage'));
});

console.log('poll 参与者归属');
await check('参与者判定：双方 true、第三方/空 false', () => {
  const conv = { user1_id: 'a', user2_id: 'b' };
  assert.equal(isConversationParticipant(conv, 'a'), true);
  assert.equal(isConversationParticipant(conv, 'b'), true);
  assert.equal(isConversationParticipant(conv, 'c'), false);
  assert.equal(isConversationParticipant(null, 'a'), false);
  assert.equal(isConversationParticipant(conv, ''), false);
});
await check('ownershipWhere：messages/conversations 限参与者，profiles select 开放', () => {
  assert.ok(ownershipWhere('messages', 'select', 'u1')?.sql.includes('user1_id'));
  assert.ok(ownershipWhere('conversations', 'select', 'u1')?.sql.includes('user2_id'));
  assert.equal(ownershipWhere('profiles', 'select', 'u1'), null);
  assert.equal(ownershipWhere('profiles', 'update', 'u1')?.sql, 'id = ?');
});

console.log('messages 角色写语义 / 硬删白名单');
await check('classifyMessageUpdate：撤回/回执分类与非法组合', () => {
  const now = new Date().toISOString();
  assert.deepEqual(classifyMessageUpdate({ revoked_at: now }), { kind: 'revoke' });
  assert.deepEqual(classifyMessageUpdate({ read_at: now, delivered_at: now }), { kind: 'receipt' });
  assert.ok('error' in classifyMessageUpdate({ revoked_at: now, read_at: now }));
  assert.ok('error' in classifyMessageUpdate({ revoked_at: null }));
  assert.ok('error' in classifyMessageUpdate({ read_at: null }));
  assert.ok('error' in classifyMessageUpdate({ read_at: 'not-a-time' }));
  assert.ok('error' in classifyMessageUpdate({ content: 'x' }));
});
await check('硬删白名单：标记表可删，messages/conversations/profiles 不可', async () => {
  assert.equal(DELETE_ALLOWED_TABLES.has('message_deletes'), true);
  assert.equal(DELETE_ALLOWED_TABLES.has('messages'), false);
  assert.equal(DELETE_ALLOWED_TABLES.has('conversations'), false);
  const r = await runQuery(
    { op: 'delete', table: 'messages', filters: [{ t: 'eq', c: 'id', v: 'm1' }] },
    'u1',
  );
  assert.ok(r.error);
  const r2 = await runQuery(
    { op: 'update', table: 'messages', values: { revoked_at: null }, filters: [{ t: 'eq', c: 'id', v: 'm1' }] },
    'u1',
  );
  assert.ok(r2.error);
});

console.log('认证限流');
await check('达到上限后限流，clearAttempts 清零', () => {
  const key = `unit-${Date.now()}`;
  assert.equal(isRateLimited(key, 3), false);
  recordAttempt(key, 60_000);
  recordAttempt(key, 60_000);
  assert.equal(isRateLimited(key, 3), false);
  recordAttempt(key, 60_000);
  assert.equal(isRateLimited(key, 3), true);
  clearAttempts(key);
  assert.equal(isRateLimited(key, 3), false);
});
await check('窗口过期后不再限流', async () => {
  const key = `unit-exp-${Date.now()}`;
  recordAttempt(key, 1);
  assert.equal(isRateLimited(key, 1), true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(isRateLimited(key, 1), false);
});

console.log('找回码 pepper 兼容');
await check('v2 哈希格式与校验', () => {
  const h = recoveryCodeHash('123456');
  assert.ok(h.startsWith('v2:'));
  assert.equal(recoveryCodeMatches(h, '123456'), true);
  assert.equal(recoveryCodeMatches(h, '654321'), false);
});
await check('旧无盐哈希仍可校验（过渡兼容）', () => {
  const legacy = createHash('sha256').update('123456', 'utf8').digest('hex');
  assert.equal(recoveryCodeMatches(legacy, '123456'), true);
  assert.equal(recoveryCodeMatches(legacy, '000000'), false);
});
await check('v2 与旧哈希不同值（pepper 生效）', () => {
  const legacy = createHash('sha256').update('123456', 'utf8').digest('hex');
  assert.notEqual(recoveryCodeHash('123456'), legacy);
  assert.notEqual(recoveryCodeHash('123456'), `v2:${legacy}`);
});

console.log('签名 URL 校验');
await check('签发后校验 ok', () => {
  const s = signMedia('chat-media', 'a/b.jpg', 1_700_000_000);
  assert.equal(verifyMediaSignature('chat-media', 'a/b.jpg', String(s.exp), s.sig, 1_700_000_100), 'ok');
});
await check('篡改 path/bucket/sig → invalid', () => {
  const s = signMedia('chat-media', 'a/b.jpg', 1_700_000_000);
  assert.equal(verifyMediaSignature('chat-media', 'a/c.jpg', String(s.exp), s.sig, 1_700_000_100), 'invalid');
  assert.equal(verifyMediaSignature('other', 'a/b.jpg', String(s.exp), s.sig, 1_700_000_100), 'invalid');
  assert.equal(verifyMediaSignature('chat-media', 'a/b.jpg', String(s.exp), `${s.sig}x`, 1_700_000_100), 'invalid');
});
await check('过期 → expired；畸形 exp/sig → invalid', () => {
  const s = signMedia('chat-media', 'a/b.jpg', 1_700_000_000);
  assert.equal(verifyMediaSignature('chat-media', 'a/b.jpg', String(s.exp), s.sig, s.exp + 1), 'expired');
  assert.equal(verifyMediaSignature('chat-media', 'a/b.jpg', 'not-a-number', s.sig), 'invalid');
  assert.equal(verifyMediaSignature('chat-media', 'a/b.jpg', String(s.exp), ''), 'invalid');
});
await check('已知桶白名单', () => {
  assert.equal(isKnownMediaBucket('chat-media'), true);
  assert.equal(isKnownMediaBucket('no-such-bucket'), false);
});

console.log('JWT token 版本 / jti（吊销基础）');
await check('新 token 带 tv 与唯一 jti', () => {
  const a = verifyToken(signToken('u1', 'alice', undefined, 3));
  const b = verifyToken(signToken('u1', 'alice', undefined, 3));
  assert.equal(a?.tv, 3);
  assert.ok(a?.jti && b?.jti && a.jti !== b.jti);
});
await check('篡改 token 校验失败', () => {
  const t = signToken('u1', 'alice');
  assert.equal(verifyToken(`${t}x`), null);
});

console.log('验证码邮件内容（找回 / 改邮箱）');
await check('改邮箱邮件主题与正文区分用途', () => {
  const c = buildMailContent({ to: 'a@b.com', from: 'x@y.com', code: '123456', ttlMinutes: 10, purpose: 'email-change' });
  assert.ok(c.subject.includes('邮箱'));
  assert.ok(c.text.includes('123456'));
  const r = buildMailContent({ to: 'a@b.com', from: 'x@y.com', code: '123456', ttlMinutes: 10 });
  assert.ok(r.subject.includes('密码'));
});

console.log('storage Range 解析');
await check('闭区间/开区间/后缀区间', () => {
  assert.deepEqual(resolveRange(parseRangeHeader('bytes=0-99')!, 1000), { start: 0, end: 99 });
  assert.deepEqual(resolveRange(parseRangeHeader('bytes=900-')!, 1000), { start: 900, end: 999 });
  assert.deepEqual(resolveRange(parseRangeHeader('bytes=-100')!, 1000), { start: 900, end: 999 });
  assert.deepEqual(resolveRange(parseRangeHeader('bytes=0-99999')!, 1000), { start: 0, end: 999 });
});
await check('不可满足/非法/多区间忽略', () => {
  assert.equal(resolveRange(parseRangeHeader('bytes=1000-')!, 1000), null);
  assert.equal(resolveRange(parseRangeHeader('bytes=50-40')!, 1000), null);
  assert.equal(parseRangeHeader('bytes=0-1,5-6'), null);
  assert.equal(parseRangeHeader(undefined), null);
});

console.log(`\nunit-tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
