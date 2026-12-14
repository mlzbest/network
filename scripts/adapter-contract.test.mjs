/**
 * selfhost 适配层契约清单测试（表驱动，无网络/无数据库）。
 *
 * 背景：适配层曾漏 upsert 导致删会话在 selfhost 下 TypeError（2.0.2 修复）。
 * 本测试把业务用到的 builder 方法面钉死：每个方法必须存在、链式返回 builder、
 * 且 execute 发出的 /api/db spec 关键字段正确。新增业务用法先在这里加一行。
 *
 * 运行：node scripts/adapter-contract.test.mjs（需根目录依赖已装，esbuild 来自传递依赖）
 */
import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'backend', '.tmp', 'adapter-contract-client.mjs');

await esbuild.build({
  entryPoints: [resolve(HERE, '../src/supabase/selfhost-client.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile: OUT,
  alias: { '@tarojs/taro': resolve(HERE, '_taro-capture-stub.mjs') },
  define: { 'import.meta.env': '{}' },
  logLevel: 'silent',
});
const { selfhostClient: sb } = await import(pathToFileURL(OUT).href);
const calls = globalThis.__taroCalls;

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}

/** 跑一条 builder 链，返回捕获到的 spec 与 await 结果 */
async function run(build) {
  calls.length = 0;
  const q = build(sb.from('messages'));
  assert.equal(typeof q.then, 'function', 'builder 必须 thenable');
  const res = await q;
  assert.equal(calls.length, 1, '应恰好发出一次请求');
  assert.ok(calls[0].url.endsWith('/api/db'), calls[0].url);
  return { spec: calls[0].data, res };
}

// 方法存在性清单（与任务契约一致，漏一个即红）
const METHODS = [
  'select', 'insert', 'upsert', 'update', 'delete',
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is', 'in', 'or', 'not',
  'order', 'limit', 'range', 'single', 'maybeSingle',
];
await check('builder 方法面齐全', () => {
  const q = sb.from('messages');
  for (const m of METHODS) assert.equal(typeof q[m], 'function', `缺方法 ${m}`);
});

// 表驱动语义用例：[名称, 构造链, spec 断言]
const CASES = [
  ['select 列清单', (q) => q.select('id,content'), (s) => {
    assert.equal(s.op, 'select'); assert.equal(s.columns, 'id,content');
  }],
  ['insert 单行 + select 回读不改 op', (q) => q.insert({ content: 'hi' }).select('id'), (s) => {
    assert.equal(s.op, 'insert'); assert.deepEqual(s.values, { content: 'hi' }); assert.equal(s.columns, 'id');
  }],
  ['insert 数组多行', (q) => q.insert([{ content: 'a' }, { content: 'b' }]), (s) => {
    assert.equal(s.op, 'insert'); assert.equal(s.values.length, 2);
  }],
  ['upsert + onConflict', (q) => q.upsert({ id: 'x' }, { onConflict: 'id' }).select('id'), (s) => {
    assert.equal(s.op, 'upsert'); assert.equal(s.onConflict, 'id');
  }],
  ['upsert 数组', (q) => q.upsert([{ id: 'a' }, { id: 'b' }], { onConflict: 'id' }), (s) => {
    assert.equal(s.op, 'upsert'); assert.equal(s.values.length, 2);
  }],
  ['update + eq', (q) => q.update({ read_at: 't' }).eq('id', 'm1').select('id'), (s) => {
    assert.equal(s.op, 'update'); assert.deepEqual(s.filters, [{ t: 'eq', c: 'id', v: 'm1' }]);
  }],
  ['delete + eq', (q) => q.delete().eq('id', 'm1'), (s) => {
    assert.equal(s.op, 'delete'); assert.equal(s.filters[0].t, 'eq');
  }],
  ['neq/gt/gte/lt/lte', (q) => q.select('*').neq('a', 1).gt('b', 2).gte('c', 3).lt('d', 4).lte('e', 5), (s) => {
    assert.deepEqual(s.filters.map((f) => f.t), ['neq', 'gt', 'gte', 'lt', 'lte']);
    assert.deepEqual(s.filters.map((f) => f.v), [1, 2, 3, 4, 5]);
  }],
  ['is null', (q) => q.select('*').is('revoked_at', null), (s) => {
    assert.deepEqual(s.filters, [{ t: 'is', c: 'revoked_at', v: null }]);
  }],
  ['in 数组', (q) => q.select('*').in('id', ['a', 'b']), (s) => {
    assert.deepEqual(s.filters, [{ t: 'in', c: 'id', v: ['a', 'b'] }]);
  }],
  ['or 原始表达式透传', (q) => q.select('*').or('user1_id.eq.u1,user2_id.eq.u1'), (s) => {
    assert.deepEqual(s.filters, [{ t: 'or', raw: 'user1_id.eq.u1,user2_id.eq.u1' }]);
  }],
  ['not is null', (q) => q.select('*').not('revoked_at', 'is', null), (s) => {
    assert.deepEqual(s.filters, [{ t: 'not', c: 'revoked_at', op: 'is', v: null }]);
  }],
  ['order asc/desc', (q) => q.select('*').order('created_at', { ascending: false }).order('id'), (s) => {
    assert.deepEqual(s.order, [{ c: 'created_at', asc: false, nullsFirst: undefined }, { c: 'id', asc: undefined, nullsFirst: undefined }]);
  }],
  ['limit', (q) => q.select('*').limit(20), (s) => assert.equal(s.limit, 20)],
  ['range → offset+limit', (q) => q.select('*').range(10, 19), (s) => {
    assert.equal(s.offset, 10); assert.equal(s.limit, 10);
  }],
  ['single', (q) => q.select('*').eq('id', 'm1').single(), (s) => assert.equal(s.single, true)],
  ['maybeSingle', (q) => q.select('*').eq('id', 'm1').maybeSingle(), (s) => assert.equal(s.maybeSingle, true)],
  ['count exact + head', (q) => q.select('*', { count: 'exact', head: true }), (s) => {
    assert.equal(s.count, 'exact'); assert.equal(s.head, true);
  }],
  ['count exact 无 head', (q) => q.select('id', { count: 'exact' }), (s) => {
    assert.equal(s.count, 'exact'); assert.equal(s.head, undefined);
  }],
];
for (const [name, build, assertSpec] of CASES) {
  await check(name, async () => {
    const { spec, res } = await run(build);
    assertSpec(spec);
    assert.equal(res.error, null);
    assert.equal(res.count, 7, 'count 应透传');
  });
}

console.log(`\nadapter-contract: ${passed} passed${process.exitCode ? ', FAILURES above' : ''}`);
