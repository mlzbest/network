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
import { readFileSync } from 'node:fs';

const { runQuery, parseOr } = await import('../src/data/query-engine.js');
const { ownershipWhere, isConversationParticipant, classifyMessageUpdate, DELETE_ALLOWED_TABLES } =
  await import('../src/data/ownership.js');
const { isRateLimited, recordAttempt, clearAttempts } = await import('../src/auth/rate-limit.js');
const { recoveryCodeHash, recoveryCodeMatches } = await import('../src/edge/recovery-code.js');
const { signMedia, verifyMediaSignature, isKnownMediaBucket } = await import('../src/storage/signing.js');
const { signToken, verifyToken } = await import('../src/auth/jwt.js');
const { buildMailContent } = await import('../src/edge/mail-content.js');
const { parseRangeHeader, resolveRange } = await import('../src/storage/range.js');
const { normalizePrefFlag, escapeLikePattern, buildSearchSnippet, normalizeSearchLimit } =
  await import('../src/data/prefs-search.js');
const { hashPassword, verifyPassword, verifyPasswordDetailed, isBcryptHash, isScryptHash } =
  await import('../src/auth/password.js');
const { thumbPathForStoragePath, withThumbCompanions } =
  await import('../src/storage/thumb-path.js');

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


console.log('2.1.0 count/数组/not/位置隐私（纯逻辑层）');
await check('ownershipWhere：login_events/定位历史 select 本人+会话对方，写仅本人', () => {
  const sel = ownershipWhere('login_events', 'select', 'u1');
  assert.ok(sel?.sql.includes('conversations'));
  assert.equal(sel?.params.length, 4);
  assert.equal(ownershipWhere('login_events', 'insert', 'u1')?.sql, 'user_id = ?');
  assert.ok(ownershipWhere('user_location_history', 'select', 'u1')?.sql.includes('conversations'));
  assert.equal(ownershipWhere('user_we_run_steps', 'select', 'u1')?.sql, 'user_id = ?');
});
await check('位置/在线私有列当过滤/排序列被拒（预言机）', async () => {
  for (const col of ['last_lat', 'last_lng', 'last_login_at', 'presence_state']) {
    const r = await runQuery(
      { op: 'select', table: 'profiles', filters: [{ t: 'gt', c: col, v: 0 }] },
      'u1',
    );
    assert.ok(r.error, `${col} 过滤应被拒`);
    const r2 = await runQuery(
      { op: 'select', table: 'profiles', order: [{ c: col, asc: true }] },
      'u1',
    );
    assert.ok(r2.error, `${col} 排序应被拒`);
  }
});
await check('数组 insert 收口：messages 拒绝、空数组为 no-op、超限拒绝', async () => {
  const bad = await runQuery(
    { op: 'insert', table: 'messages', values: [{ conversation_id: 'c1', content: 'x' }] },
    'u1',
  );
  assert.ok(bad.error);
  const empty = await runQuery(
    { op: 'insert', table: 'message_deletes', values: [], count: 'exact' },
    'u1',
  );
  assert.equal(empty.error, null);
  assert.equal(empty.count, 0);
  const over = await runQuery(
    {
      op: 'insert', table: 'message_deletes',
      values: Array.from({ length: 501 }, (_, i) => ({ message_id: `m${i}` })),
    },
    'u1',
  );
  assert.ok(over.error);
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


// ─── Cloudflare 迁移第一步：外部能力端点（mock 上游，无网络）──────────────────

const { getMailConfig } = await import('../src/edge/mail.js');
const ssrf = await import('../src/edge/ssrf.js');
const diag = await import('../src/edge/diagnose.js');
const geo = await import('../src/edge/geocode.js');
const stepsMod = await import('../src/edge/steps.js');
const asr = await import('../src/edge/asr.js');

/** mock fetch 路由器：按 URL 子串匹配，记录调用；未匹配返回 404 */
function mockFetch(routes: Array<[string, (url: string, init?: any) => Response | Promise<Response>]>) {
  const calls: string[] = [];
  const impl = (async (input: any, init?: any) => {
    const url = String(input);
    calls.push(url);
    for (const [needle, handler] of routes) {
      if (url.includes(needle)) return handler(url, init);
    }
    return new Response('not mocked', { status: 404 });
  }) as typeof fetch;
  return { impl, calls };
}
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/** DoH mock：A/AAAA 给公网 IP（SSRF 放行），其余空答案 */
const dohPublic: [string, (url: string) => Response] = [
  'dns-query',
  (url) => {
    const type = new URL(url).searchParams.get('type');
    if (type === 'A') return jsonRes({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] });
    if (type === 'AAAA') return jsonRes({ Status: 0, Answer: [{ type: 28, data: '2606:2800:220:1:248:1893:25c8:1946' }] });
    return jsonRes({ Status: 0, Answer: [] });
  },
];
const dohResolvePublic: [string, (url: string) => Response] = [
  'dns.alidns.com/resolve',
  dohPublic[1],
];

console.log('mail SMTP 静默失败陷阱（Workers 只配 SMTP）');
const smtpOnly = {
  MAIL_DRIVER: 'auto', RECOVERY_SMTP_HOST: 'smtp.example.com', RECOVERY_SMTP_PORT: 587,
  RECOVERY_SMTP_USER: 'u@example.com', RECOVERY_SMTP_PASS: 'x', RECOVERY_MAIL_FROM: '',
} as never;
await check('auto 只配 SMTP 且无注入 → null（发信前 503 明示，不静默假成功）', () => {
  assert.equal(getMailConfig(smtpOnly, { smtpAvailable: false }), null);
});
await check('auto 只配 SMTP 且已注入（Node）→ smtp', () => {
  assert.equal(getMailConfig(smtpOnly, { smtpAvailable: true })?.driver, 'smtp');
});
await check('MAIL_DRIVER=smtp 无注入 → null', () => {
  assert.equal(
    getMailConfig({ ...(smtpOnly as object), MAIL_DRIVER: 'smtp' } as never, { smtpAvailable: false }),
    null,
  );
});
await check('auto 有 Resend + SMTP 无注入 → 优先 Resend', () => {
  const cfg = getMailConfig(
    { ...(smtpOnly as object), RESEND_API_KEY: 'k', RECOVERY_MAIL_FROM: 'f@example.com' } as never,
    { smtpAvailable: false },
  );
  assert.equal(cfg?.driver, 'resend');
});
await check('auto 有 HTTP 网关 + SMTP 无注入 → http', () => {
  const cfg = getMailConfig(
    { ...(smtpOnly as object), RECOVERY_MAIL_API_URL: 'https://mail.example.com/send', RECOVERY_MAIL_FROM: 'f@example.com' } as never,
    { smtpAvailable: false },
  );
  assert.equal(cfg?.driver, 'http');
});

console.log('SSRF 主机名/字面量拦截');
await check('内网/保留/异形 IP 全拦，公网放行', () => {
  for (const h of [
    'localhost', 'a.localhost', 'x.internal', 'metadata', '127.0.0.1', '10.0.0.5',
    '192.168.1.1', '172.16.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '2130706433', '[::1]', '[::ffff:127.0.0.1]', '[fe80::1]', '[fd00::1]',
  ]) {
    assert.equal(ssrf.isBlockedHostname(h), true, `${h} 应被拦`);
  }
  for (const h of ['example.com', '8.8.8.8', 'sub.example.co.uk']) {
    assert.equal(ssrf.isBlockedHostname(h), false, `${h} 应放行`);
  }
});
await check('DoH 解析到私网 → resolvesToBlocked（rebinding）', async () => {
  const { impl } = mockFetch([[
    'dns-query',
    (url) => new URL(url).searchParams.get('type') === 'A'
      ? jsonRes({ Status: 0, Answer: [{ type: 1, data: '192.168.0.9' }] })
      : jsonRes({ Status: 0, Answer: [] }),
  ]]);
  assert.equal(await ssrf.resolvesToBlocked('rebind-test.example.com', impl), true);
});
await check('DoH 解析到公网 → 放行；guardedFetch 重定向跳内网被拦', async () => {
  const { impl } = mockFetch([
    dohPublic, dohResolvePublic,
    ['public.example.com/start', () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } })],
    ['public.example.com/ok', () => new Response('hi', { status: 200 })],
  ]);
  assert.equal(await ssrf.resolvesToBlocked('public.example.com', impl), false);
  await assert.rejects(() => ssrf.guardedFetch('https://public.example.com/start', {}, impl));
  const { response, finalUrl } = await ssrf.guardedFetch('https://public.example.com/ok', {}, impl);
  assert.equal(response.status, 200);
  assert.equal(finalUrl, 'https://public.example.com/ok');
});

console.log('net-diagnose 九项（mock 上游）');
await check('dns 项走 DoH 返回 A/AAAA/CNAME', async () => {
  const { impl } = mockFetch([[
    'dns-query',
    (url) => {
      const type = new URL(url).searchParams.get('type');
      if (type === 'A') return jsonRes({ Status: 0, Answer: [{ type: 1, data: '1.2.3.4' }, { type: 1, data: '1.2.3.5' }] });
      if (type === 'AAAA') return jsonRes({ Status: 0, Answer: [{ type: 28, data: '2606::1' }] });
      return jsonRes({ Status: 0, Answer: [{ type: 5, data: 'cdn.example.net.' }] });
    },
  ]]);
  const r = await diag.runDiagnoseItem('example.com', 'dns', { fetchImpl: impl });
  assert.equal(r.status, 'pass');
  assert.deepEqual(r.detail.a, ['1.2.3.4', '1.2.3.5']);
  assert.deepEqual(r.detail.cname, ['cdn.example.net']);
});
await check('dns NXDOMAIN → fail 明示', async () => {
  const { impl } = mockFetch([['dns-query', () => jsonRes({ Status: 3 })], ['dns.alidns.com', () => jsonRes({ Status: 3 })]]);
  const r = await diag.runDiagnoseItem('nope.example.com', 'dns', { fetchImpl: impl });
  assert.equal(r.status, 'fail');
  assert.ok(r.summary.includes('NXDOMAIN'));
});
await check('dnscompare 两源一致 pass / 不一致 warn', async () => {
  const same = mockFetch([
    ['cloudflare-dns.com', () => jsonRes({ Status: 0, Answer: [{ type: 1, data: '1.2.3.4' }] })],
    ['dns.alidns.com', () => jsonRes({ Status: 0, Answer: [{ type: 1, data: '1.2.3.4' }] })],
  ]);
  assert.equal((await diag.runDiagnoseItem('example.com', 'dnscompare', { fetchImpl: same.impl })).status, 'pass');
  const diff = mockFetch([
    ['cloudflare-dns.com', () => jsonRes({ Status: 0, Answer: [{ type: 1, data: '1.2.3.4' }] })],
    ['dns.alidns.com', () => jsonRes({ Status: 0, Answer: [{ type: 1, data: '5.6.7.8' }] })],
  ]);
  const r = await diag.runDiagnoseItem('example.com', 'dnscompare', { fetchImpl: diff.impl });
  assert.equal(r.status, 'warn');
  assert.equal(r.detail.systemDnsSource, 'Cloudflare DoH');
});
await check('ports 非标准端口 Workers 降级明示（warn+degraded，不判死）', async () => {
  const { impl } = mockFetch([]);
  const r = await diag.runDiagnoseItem('example.com:3306', 'ports', { fetchImpl: impl, workersRuntime: true });
  assert.equal(r.status, 'warn');
  assert.deepEqual(r.detail.degradedPorts, [3306]);
  assert.ok(String(r.detail.limitation).includes('Workers'));
});
await check('ports Node 下非标准端口照常探测', async () => {
  const { impl } = mockFetch([['example.com:3306', () => new Response('', { status: 200 })]]);
  const r = await diag.runDiagnoseItem('example.com:3306', 'ports', { fetchImpl: impl, workersRuntime: false });
  assert.equal(r.status, 'pass');
});
await check('ping/http/tls/throughput/route mock 全通', async () => {
  const { impl } = mockFetch([
    dohPublic, dohResolvePublic,
    ['example.com', (url) => url.includes('favicon')
      ? new Response(new Uint8Array(2048), { status: 200 })
      : new Response('ok', { status: 200, headers: { server: 'mock', 'strict-transport-security': 'max-age=1' } })],
  ]);
  for (const item of ['ping', 'http', 'tls', 'throughput']) {
    const r = await diag.runDiagnoseItem('example.com', item, { fetchImpl: impl });
    assert.equal(r.status, 'pass', `${item}: ${r.summary}`);
    assert.equal(r.item, item);
  }
  const route = await diag.runDiagnoseItem('example.com', 'route', { fetchImpl: impl });
  assert.equal(route.status, 'warn'); // 近似路径如实 warn
});
await check('multiprobe Globalping 失败 → DoH 兜底不伪造', async () => {
  const { impl } = mockFetch([
    ['api.globalping.io', () => jsonRes({ error: 'down' }, 500)],
    ['dns.alidns.com', () => jsonRes({ Status: 0, Answer: [{ type: 1, data: '1.2.3.4' }] })],
    ['doh.pub', () => jsonRes({ Status: 0, Answer: [{ type: 1, data: '1.2.3.4' }] })],
    ['cloudflare-dns.com', () => jsonRes({ Status: 0, Answer: [{ type: 1, data: '1.2.3.4' }] })],
    ['api.ip.sb', () => jsonRes({ country: 'CN', city: 'Hangzhou', isp: 'mock' })],
  ]);
  const r = await diag.runDiagnoseItem('example.com', 'multiprobe', { fetchImpl: impl });
  assert.equal(r.status, 'pass');
  assert.equal(r.detail.source, 'doh');
  assert.ok(String(r.detail.limitation).includes('第三方拨测'));
});
await check('未知诊断项抛错', async () => {
  await assert.rejects(() => diag.runDiagnoseItem('example.com', 'bogus', {}));
});

console.log('逆地理（mock 高德）');
await check('未配 AMAP_WEB_KEY → 501；坐标非法 → 400', async () => {
  assert.equal((await geo.reverseGeocode(39.9, 116.4, {})).status, 501);
  assert.equal((await geo.reverseGeocode('x', 116.4, { apiKey: 'k' })).status, 400);
  assert.equal((await geo.reverseGeocode(91, 116.4, { apiKey: 'k' })).status, 400);
});
await check('高德成功 → POI 名优先；业务错误 → 502', async () => {
  const okMock = mockFetch([
    dohPublic, dohResolvePublic,
    ['restapi.amap.com', (url) => {
      assert.ok(url.includes('location=116.4,39.9'), 'location 须 lng,lat 顺序');
      return jsonRes({
        status: '1',
        regeocode: {
          formatted_address: '北京市朝阳区望京街道望京SOHO',
          addressComponent: { city: [], district: '朝阳区' },
          pois: [{ name: '望京SOHO' }],
        },
      });
    }],
  ]);
  const r = await geo.reverseGeocode(39.9, 116.4, { apiKey: 'k', fetchImpl: okMock.impl });
  assert.equal(r.status, 200);
  assert.equal(r.body.name, '望京SOHO');
  const badMock = mockFetch([
    dohPublic, dohResolvePublic,
    ['restapi.amap.com', () => jsonRes({ status: '0', info: 'INVALID_USER_KEY', infocode: '10001' })],
  ]);
  assert.equal((await geo.reverseGeocode(39.9, 116.4, { apiKey: 'k', fetchImpl: badMock.impl })).status, 502);
});
await check('pickNameAndAddress 四级兜底', () => {
  assert.equal(geo.pickNameAndAddress({ formatted_address: 'A市B区C路1号', addressComponent: { city: 'A市', district: 'B区', streetNumber: { street: 'C路', number: '1号' } } }).name, 'C路1号');
  assert.equal(geo.pickNameAndAddress({ formatted_address: 'A市B区', addressComponent: { city: 'A市', district: 'B区' } }).name, 'A市B区');
  assert.equal(geo.pickNameAndAddress(undefined).name, '');
});

console.log('微信步数解密/提取');
/** 模拟微信加密：明文按 32 字节 PKCS#7 填充后 AES-256-CBC 加密 */
async function wechatEncrypt(plain: string, keyBytes: Uint8Array, ivBytes: Uint8Array): Promise<string> {
  const data = new TextEncoder().encode(plain);
  const pad = 32 - (data.length % 32);
  const padded = new Uint8Array(data.length + pad);
  padded.set(data);
  padded.fill(pad, data.length);
  const key = await crypto.subtle.importKey('raw', keyBytes as BufferSource, 'AES-CBC', false, ['encrypt']);
  const out = new Uint8Array(padded.length);
  let prev: Uint8Array = ivBytes;
  for (let off = 0; off < padded.length; off += 16) {
    const enc = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-CBC', iv: prev as BufferSource }, key, padded.subarray(off, off + 16) as BufferSource,
    ));
    out.set(enc.subarray(0, 16), off);
    prev = enc.subarray(0, 16);
  }
  let bin = '';
  for (const b of out) bin += String.fromCharCode(b);
  return btoa(bin);
}
const b64 = (bytes: Uint8Array) => {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
await check('decryptWeRunData 往返（pad 17~32 与 pad ≤16 两档）', async () => {
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const ivBytes = crypto.getRandomValues(new Uint8Array(16));
  for (const filler of ['', 'x'.repeat(20), 'y'.repeat(40)]) {
    const payload = JSON.stringify({
      stepInfoList: [{ step: 1234, timestamp: 1765584000000 }],
      filler,
    });
    const enc = await wechatEncrypt(payload, keyBytes, ivBytes);
    const dec = await stepsMod.decryptWeRunData(enc, b64(keyBytes), b64(ivBytes));
    assert.equal(dec.stepInfoList?.[0]?.step, 1234, `filler=${filler.length}`);
  }
});
await check('extractSteps：同日最后一条为累计、秒级时间戳自适应、东八区切日', () => {
  const day1 = Date.parse('2026-12-12T02:00:00Z'); // 上海 10:00
  const day1Later = Date.parse('2026-12-12T14:00:00Z'); // 上海 22:00
  const day2 = Date.parse('2026-12-12T16:30:00Z'); // 上海次日 00:30
  const { today, series } = stepsMod.extractSteps([
    { step: 100, timestamp: day1 },
    { step: 900, timestamp: Math.floor(day1Later / 1000) }, // 秒级
    { step: 50, timestamp: day2 },
  ], 7);
  assert.deepEqual(series, [
    { day: '2026-12-12', steps: 900 },
    { day: '2026-12-13', steps: 50 },
  ]);
  assert.equal(today, 50);
  assert.equal(stepsMod.toDayKey(day2), '2026-12-13');
});

console.log('ASR（mock 上游）');
const wavBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 1, 2, 3]);
const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0, 0, 0, 0, 0, 0, 0, 1, 2]);
await check('未配置供应商 → 503；非法 audioUrl → 400', async () => {
  const noCfg = await asr.handleAsr({ asr: true, audioUrl: 'https://x.example.com/a.m4a' }, { config: {} });
  assert.equal(noCfg.status, 503);
  const bad = await asr.handleAsr(
    { asr: true, audioUrl: 'https://evil.example.com/api/storage/public/other-bucket/a.m4a' },
    { config: { baiduApiKey: 'ak', baiduSecretKey: 'sk' }, readOwnObject: async () => ({ buffer: wavBytes, error: null }) },
  );
  assert.equal(bad.status, 400);
});
await check('parseOwnStorageRef：相对/历史域名+签名 query/R2 直链，穿越与异桶拒绝', () => {
  assert.equal(asr.parseOwnStorageRef('/api/storage/public/chat-media/u1/v.m4a')?.path, 'u1/v.m4a');
  assert.equal(
    asr.parseOwnStorageRef('https://old.example.com/api/storage/public/chat-media/u1/v.m4a?exp=1&sig=x')?.path,
    'u1/v.m4a',
  );
  assert.equal(
    asr.parseOwnStorageRef('https://pub-abc.r2.dev/chat-media/u1/v.m4a', 'https://pub-abc.r2.dev')?.bucket,
    'chat-media',
  );
  assert.equal(asr.parseOwnStorageRef('/api/storage/public/chat-media/../secret'), null);
  assert.equal(asr.parseOwnStorageRef('/api/storage/public/avatars/u1/a.png'), null);
  assert.equal(asr.parseOwnStorageRef('https://pub-abc.r2.dev/chat-media/u1/v.m4a'), null);
});
await check('validateLegacyAudioUrl：meoo/supabase 放行，仿冒域名拒绝', () => {
  assert.ok(asr.validateLegacyAudioUrl('https://mp-api.meoo.host/mp-api/app1/storage/v1/object/public/chat-media/v.m4a'));
  assert.ok(asr.validateLegacyAudioUrl('https://abc.supabase.co/storage/v1/object/public/chat-media/v.m4a'));
  assert.equal(asr.validateLegacyAudioUrl('https://abc.supabase.co.evil.com/storage/v1/object/public/chat-media/v.m4a'), null);
  assert.equal(asr.validateLegacyAudioUrl('https://abc.supabase.co/storage/v1/object/public/avatars/a.png'), null);
});
await check('validateAsrBaseUrl 白名单', () => {
  assert.equal(asr.validateAsrBaseUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1');
  assert.equal(asr.validateAsrBaseUrl('http://api.openai.com/v1'), null);
  assert.equal(asr.validateAsrBaseUrl('https://evil.example.com/v1'), null);
  assert.equal(asr.validateAsrBaseUrl('https://127.0.0.1/v1'), null);
});
await check('百度通道：自有 storage 直读 → token 缓存 → 文本；mp3 嗅探 415', async () => {
  asr._resetBaiduTokenCacheForTest();
  let tokenCalls = 0;
  const { impl } = mockFetch([
    dohPublic, dohResolvePublic,
    ['aip.baidubce.com', () => { tokenCalls += 1; return jsonRes({ access_token: 'tok', expires_in: 2592000 }); }],
    ['vop.baidu.com', (_url, init) => {
      const payload = JSON.parse(String(init.body));
      assert.equal(payload.format, 'wav');
      assert.equal(payload.len, wavBytes.byteLength);
      return jsonRes({ err_no: 0, result: ['你好', '世界'] });
    }],
  ]);
  const deps = {
    config: { baiduApiKey: 'ak', baiduSecretKey: 'sk' },
    fetchImpl: impl,
    readOwnObject: async () => ({ buffer: wavBytes, error: null }),
  };
  const r1 = await asr.handleAsr({ asr: true, audioUrl: 'https://api.example.com/api/storage/public/chat-media/u1/v.wav' }, deps);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.text, '你好世界');
  const r2 = await asr.handleAsr({ asr: true, audioUrl: '/api/storage/public/chat-media/u1/v.wav' }, deps);
  assert.equal(r2.status, 200);
  assert.equal(tokenCalls, 1, 'token 应走缓存');
  const r3 = await asr.handleAsr(
    { asr: true, audioUrl: '/api/storage/public/chat-media/u1/v.m4a' },
    { ...deps, readOwnObject: async () => ({ buffer: mp3Bytes, error: null }) },
  );
  assert.equal(r3.status, 415);
});
await check('百度 err_no=4 额度 → 429；自有文件不存在 → 404', async () => {
  asr._resetBaiduTokenCacheForTest();
  const { impl } = mockFetch([
    dohPublic, dohResolvePublic,
    ['aip.baidubce.com', () => jsonRes({ access_token: 'tok', expires_in: 2592000 })],
    ['vop.baidu.com', () => jsonRes({ err_no: 4, err_msg: 'quota' })],
  ]);
  const deps = {
    config: { baiduApiKey: 'ak', baiduSecretKey: 'sk' },
    fetchImpl: impl,
    readOwnObject: async () => ({ buffer: wavBytes, error: null }),
  };
  assert.equal((await asr.handleAsr({ asr: true, audioBase64: b64(wavBytes), fileName: 'v.wav' }, deps)).status, 429);
  const missing = await asr.handleAsr(
    { asr: true, audioUrl: '/api/storage/public/chat-media/u1/gone.wav' },
    { ...deps, readOwnObject: async () => ({ buffer: null, error: new Error('文件不存在') }) },
  );
  assert.equal(missing.status, 404);
});
await check('OpenAI 兼容通道：base64 原生路径 → 文本；上游 429 透传', async () => {
  const { impl, calls } = mockFetch([
    dohPublic, dohResolvePublic,
    ['api.openai.com/v1/audio/transcriptions', () => jsonRes({ text: ' hello ' })],
  ]);
  const r = await asr.handleAsr(
    { asr: true, audioBase64: b64(wavBytes), fileName: 'v.wav' },
    { config: { asrBaseUrl: 'https://api.openai.com/v1', asrApiKey: 'k', asrModel: 'whisper-1' }, fetchImpl: impl },
  );
  assert.equal(r.status, 200);
  assert.equal(r.body.text, 'hello');
  assert.ok(calls.some((c) => c.includes('/audio/transcriptions')));
  const limited = mockFetch([
    dohPublic, dohResolvePublic,
    ['api.openai.com', () => jsonRes({ error: 'rate' }, 429)],
  ]);
  const r2 = await asr.handleAsr(
    { asr: true, audioBase64: b64(wavBytes) },
    { config: { asrBaseUrl: 'https://api.openai.com/v1', asrApiKey: 'k', asrModel: 'm' }, fetchImpl: limited.impl },
  );
  assert.equal(r2.status, 429);
});
await check('历史 Supabase URL 下载识别（白名单+SSRF 路径）', async () => {
  asr._resetBaiduTokenCacheForTest();
  const { impl } = mockFetch([
    dohPublic, dohResolvePublic,
    ['mp-api.meoo.host', () => new Response(wavBytes as BodyInit, { status: 200, headers: { 'content-type': 'audio/wav' } })],
    ['aip.baidubce.com', () => jsonRes({ access_token: 'tok', expires_in: 2592000 })],
    ['vop.baidu.com', () => jsonRes({ err_no: 0, result: ['存量语音'] })],
  ]);
  const r = await asr.handleAsr(
    { asr: true, audioUrl: 'https://mp-api.meoo.host/mp-api/app1/storage/v1/object/public/chat-media/v.wav' },
    { config: { baiduApiKey: 'ak', baiduSecretKey: 'sk' }, fetchImpl: impl },
  );
  assert.equal(r.status, 200);
  assert.equal(r.body.text, '存量语音');
});

console.log('口令校验：scrypt 现行 + GoTrue bcrypt 迁移兼容');
// 公开测试向量（crypt_blowfish / jBCrypt 回归向量，非真实账号口令）
const BCRYPT_VECTORS: Array<[string, string]> = [
  ['U*U', '$2a$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW'],
  ['', '$2a$06$DCq7YPn5Rq63x1Lad4cll.TV4S6ytwfsfvkgY8jIucDrjc8deX1s.'],
  // GoTrue 默认 cost=10 形状（固定盐确定性向量，口令为测试专用假值）
  ['migrated-pass-123', '$2a$10$N9qo8uLOickgx2ZMRZoMyeQPNgeC8hfLRH3jkGqW4lSm6zFshqkyC'],
  ['migrated-pass-123', '$2b$10$N9qo8uLOickgx2ZMRZoMyeQPNgeC8hfLRH3jkGqW4lSm6zFshqkyC'],
];
await check('bcrypt 已知向量：正确口令通过且标记 needsUpgrade', async () => {
  for (const [pw, hash] of BCRYPT_VECTORS) {
    assert.equal(isBcryptHash(hash), true, hash);
    const r = await verifyPasswordDetailed(pw, hash);
    assert.deepEqual(r, { ok: true, needsUpgrade: true });
  }
});
await check('bcrypt 错误口令 → ok=false 且不升级', async () => {
  for (const [, hash] of BCRYPT_VECTORS) {
    const r = await verifyPasswordDetailed('definitely-wrong', hash);
    assert.deepEqual(r, { ok: false, needsUpgrade: false });
  }
});
await check('bcrypt 格式异常 / cost 过高 / 未知 scheme → 一律 false 不抛错', async () => {
  const bad = [
    '$2a$10$tooshort',
    '$2a$99$N9qo8uLOickgx2ZMRZoMyeQPNgeC8hfLRH3jkGqW4lSm6zFshqkyC',
    '$2a$31$N9qo8uLOickgx2ZMRZoMyeQPNgeC8hfLRH3jkGqW4lSm6zFshqkyC',
    '$2z$10$N9qo8uLOickgx2ZMRZoMyeQPNgeC8hfLRH3jkGqW4lSm6zFshqkyC',
    '$2a$10$N9qo8uLOickgx2ZMRZoMyeQPNgeC8hfLRH3jkGqW4lSm6zFshqk!',
    'plaintext-password',
    'md5$abcdef',
    '',
  ];
  for (const stored of bad) {
    assert.equal(isBcryptHash(stored), false, stored);
    assert.deepEqual(await verifyPasswordDetailed('whatever', stored), {
      ok: false,
      needsUpgrade: false,
    });
  }
  assert.equal(await verifyPassword('whatever', null), false);
  assert.equal(await verifyPassword('whatever', undefined), false);
});
await check('scrypt 原路径不回退：hash→verify 通过、错口令拒绝、无升级标记', async () => {
  const stored = await hashPassword('scrypt-pass-456');
  assert.equal(isScryptHash(stored), true);
  assert.equal(isBcryptHash(stored), false);
  assert.deepEqual(await verifyPasswordDetailed('scrypt-pass-456', stored), {
    ok: true,
    needsUpgrade: false,
  });
  assert.deepEqual(await verifyPasswordDetailed('wrong', stored), {
    ok: false,
    needsUpgrade: false,
  });
});
await check('升级路径：bcrypt 通过后重哈希为 scrypt 且新哈希可校验', async () => {
  const [pw, legacy] = BCRYPT_VECTORS[2];
  const first = await verifyPasswordDetailed(pw, legacy);
  assert.equal(first.needsUpgrade, true);
  // 模拟 router 的透明升级写回：新值必须是 scrypt 形状且同口令可登
  const upgraded = await hashPassword(pw);
  assert.ok(upgraded.startsWith('scrypt$'));
  assert.deepEqual(await verifyPasswordDetailed(pw, upgraded), {
    ok: true,
    needsUpgrade: false,
  });
});
await check('scrypt 截断/脏哈希 → false（不把短摘要当有效）', async () => {
  const stored = await hashPassword('scrypt-pass-456');
  const truncated = stored.slice(0, stored.length - 64);
  assert.equal(await verifyPassword('scrypt-pass-456', truncated), false);
  assert.equal(await verifyPassword('x', 'scrypt$zz$yy'), false);
});


console.log('edge 500 收口（源码守卫）');
await check('edge/routes.ts 所有 500 只回 internal_error+requestId，不回 error.message', () => {
  const src = readFileSync(new URL('../src/edge/routes.ts', import.meta.url), 'utf8');
  const lines500 = src.split('\n').filter((l) => l.includes('code(500)'));
  assert.ok(lines500.length >= 4, `应至少 4 处 500，实际 ${lines500.length}`);
  for (const l of lines500) {
    assert.ok(l.includes("error: 'internal_error'") && l.includes('requestId'), l);
    assert.ok(!l.includes('.message'), l);
  }
});
await check('publicUser 暴露 has_password 布尔且不外泄 password_hash', () => {
  const src = readFileSync(new URL('../src/auth/router.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('has_password: !!p.password_hash'));
  const m = /function publicUser[\s\S]*?\n}/.exec(src);
  assert.ok(m && !/password_hash:/.test(m[0].replace('has_password: !!p.password_hash', '')));
});

console.log('会话偏好 / 消息搜索纯逻辑');
await check('normalizePrefFlag 只收 boolean/0/1', () => {
  assert.equal(normalizePrefFlag(true), 1);
  assert.equal(normalizePrefFlag(1), 1);
  assert.equal(normalizePrefFlag(false), 0);
  assert.equal(normalizePrefFlag(0), 0);
  for (const v of ['true', 2, null, undefined, {}]) assert.equal(normalizePrefFlag(v), null);
});
await check('escapeLikePattern 转义 % _ \\ 按字面匹配', () => {
  assert.equal(escapeLikePattern('100%_x\\y'), '100\\%\\_x\\\\y');
  assert.equal(escapeLikePattern('普通关键词'), '普通关键词');
});
await check('buildSearchSnippet 以命中为中心截取、未命中取开头', () => {
  const long = 'a'.repeat(100) + 'needle' + 'b'.repeat(100);
  const snip = buildSearchSnippet(long, 'NEEDLE');
  assert.ok(snip.includes('needle') && snip.startsWith('…') && snip.endsWith('…'));
  assert.equal(buildSearchSnippet('短文本', '不存在'), '短文本');
});
await check('normalizeSearchLimit 默认 30 封顶 50', () => {
  assert.equal(normalizeSearchLimit(undefined), 30);
  assert.equal(normalizeSearchLimit(0), 30);
  assert.equal(normalizeSearchLimit(10), 10);
  assert.equal(normalizeSearchLimit(999), 50);
});
await check('conversation_prefs 不登记 schema-map（/api/db 不可达）', async () => {
  const r = await runQuery({ op: 'select', table: 'conversation_prefs' }, 'u1');
  assert.ok(r.error);
});

console.log('注销清理小图推导（_thumb.jpg 约定）');
await check('图片原图推导同目录小图（消息图/头像/png 原图恒 jpg 小图）', () => {
  assert.equal(
    thumbPathForStoragePath('u1/1730000000000-a1b2c3.jpg'),
    'u1/1730000000000-a1b2c3_thumb.jpg',
  );
  assert.equal(
    thumbPathForStoragePath('u1/av400-1730000000000-a1b2c3.jpg'),
    'u1/av400-1730000000000-a1b2c3_thumb.jpg',
  );
  assert.equal(thumbPathForStoragePath('u1/x.PNG'), 'u1/x_thumb.jpg');
  assert.equal(thumbPathForStoragePath('u1/x.webp'), 'u1/x_thumb.jpg');
});
await check('非图片/已是小图/无扩展名不推导（不误删语音文件旁的同名小图）', () => {
  for (const p of [
    'u1/voice.m4a', 'u1/doc.pdf', 'u1/clip.mp4', 'u1/x_thumb.jpg',
    'u1/X_THUMB.JPG', 'u1/noext', 'a.b/c', 'u1/name.', '', null, undefined,
  ]) {
    assert.equal(thumbPathForStoragePath(p as never), null, `${p} 不应推导`);
  }
});
await check('withThumbCompanions 展开原图+小图并去重（重复引用/小图已被引用）', () => {
  const refs = withThumbCompanions([
    { bucket: 'chat-media', path: 'u1/a.jpg' },
    { bucket: 'chat-media', path: 'u1/a.jpg' },
    { bucket: 'avatars', path: 'u1/av400-b.jpg' },
    { bucket: 'chat-media', path: 'u1/voice.m4a' },
    { bucket: 'chat-media', path: 'u1/c_thumb.jpg' },
  ]);
  assert.deepEqual(refs, [
    { bucket: 'chat-media', path: 'u1/a.jpg' },
    { bucket: 'chat-media', path: 'u1/a_thumb.jpg' },
    { bucket: 'avatars', path: 'u1/av400-b.jpg' },
    { bucket: 'avatars', path: 'u1/av400-b_thumb.jpg' },
    { bucket: 'chat-media', path: 'u1/voice.m4a' },
    { bucket: 'chat-media', path: 'u1/c_thumb.jpg' },
  ]);
});

console.log(`\nunit-tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
