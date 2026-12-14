/**
 * 前端纯逻辑单测（无网络/无 Taro 运行时）：check-command 解析核心用例
 * + chats/format 摘要格式化。用 esbuild 打包真实 TS 源码后断言。
 *
 * 运行：node scripts/frontend-unit.test.mjs
 */
import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'backend', '.tmp', 'frontend-unit.mjs');

await esbuild.build({
  stdin: {
    contents: `
      export * from ${JSON.stringify(resolve(HERE, '../src/lib/check-command.ts'))};
      export * from ${JSON.stringify(resolve(HERE, '../src/pages/chats/format.ts'))};
    `,
    resolveDir: HERE,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile: OUT,
  alias: { '@': resolve(HERE, '../src') },
  define: { APP_NODE_ENV: '"development"' },
  logLevel: 'silent',
});
const m = await import(pathToFileURL(OUT).href);

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}

console.log('check-command 解析');
check('check 三段式四子命令', () => {
  for (const sub of ['message', 'online', 'place', 'stats']) {
    assert.deepEqual(m.parseCheckCommand(`check hong ${sub}`), { username: 'hong', sub });
  }
});
check('check 大小写/空白归一', () => {
  assert.deepEqual(m.parseCheckCommand('  CHECK  hong   Online '), { username: 'hong', sub: 'online' });
});
check('check message 条数与上限', () => {
  assert.deepEqual(m.parseCheckCommand('check hong message 10'), { username: 'hong', sub: 'message', limit: 10 });
  assert.equal(m.parseCheckCommand('check hong message 51'), null);
  assert.equal(m.parseCheckCommand('check hong message 0'), null);
  assert.equal(m.parseCheckCommand('check hong message 10条'), null);
});
check('check stats 周期', () => {
  assert.deepEqual(m.parseCheckCommand('check hong stats week'), { username: 'hong', sub: 'stats', period: 'week' });
  assert.equal(m.parseCheckCommand('check hong stats 7d'), null);
  assert.equal(m.parseCheckCommand('check hong online 10'), null, 'online 不接受第四段');
});
check('check 非命令不误判（域名/段数/非法用户名）', () => {
  assert.equal(m.parseCheckCommand('check.com'), null);
  assert.equal(m.parseCheckCommand('check hong'), null);
  assert.equal(m.parseCheckCommand('check hong online extra more'), null);
  assert.equal(m.parseCheckCommand('check a online'), null, '用户名至少 2 位');
  assert.equal(m.parseCheckCommand('check hong bogus'), null);
});
check('parseCheckArgs 两段式', () => {
  assert.deepEqual(m.parseCheckArgs('hong stats last7'), { username: 'hong', sub: 'stats', period: 'last7' });
  assert.equal(m.parseCheckArgs('taobao.com'), null);
});
check('parseCheckUsername 单段+下拉子命令', () => {
  assert.deepEqual(m.parseCheckUsername('hong', 'online'), { username: 'hong', sub: 'online' });
  assert.deepEqual(m.parseCheckUsername('hong 5', 'message'), { username: 'hong', sub: 'message', limit: 5 });
  assert.equal(m.parseCheckUsername('hong 5', 'online'), null);
});
check('send 文字/媒体标记/含空格正文', () => {
  assert.deepEqual(m.parseSendCommand('send hong 你好 世界'), { username: 'hong', message: '你好 世界', mediaKind: 'text' });
  assert.deepEqual(m.parseSendCommand('send hong [图片]'), { username: 'hong', message: '', mediaKind: 'image' });
  assert.equal(m.parseSendCommand('send hong 我发你一张[图片]看看').mediaKind, 'text');
  assert.equal(m.parseSendCommand('sendmail.com hi there'), null);
  assert.deepEqual(m.parseSendArgs('hong [位置]'), { username: 'hong', message: '', mediaKind: 'location' });
});
check('parseStatsPeriod / parseCheckLimit 边界', () => {
  assert.equal(m.parseStatsPeriod('DAY'), 'day');
  assert.equal(m.parseStatsPeriod('today'), null);
  assert.equal(m.parseCheckLimit('50'), 50);
  assert.equal(m.parseCheckLimit(''), null);
});

console.log('chats/format 摘要');
check('summarizeLastMessage 类型占位', () => {
  assert.equal(m.summarizeLastMessage({ last_message: '[image]', last_message_type: 'image' }), '[图片]');
  assert.equal(m.summarizeLastMessage({ last_message: '{"lat":1}', last_message_type: 'location' }), '[位置]');
  assert.equal(m.summarizeLastMessage({ last_message: 'where_ack:abc', last_message_type: 'text' }), '暂无消息');
  assert.equal(m.summarizeLastMessage({ last_message: '[voice]', last_message_type: 'voice', last_message_content: '[12s]' }), '[语音] 0:12');
  assert.equal(m.summarizeLastMessage({ last_message: '[file]', last_message_type: 'file', last_message_content: 'a.pdf' }), '[文件] a.pdf');
  assert.equal(m.summarizeLastMessage({ last_message: '你好', last_message_type: 'text' }), '你好');
  assert.equal(m.summarizeLastMessage({ last_message: '' }), '暂无消息');
});
check('formatVoiceDuration / getDisplayName', () => {
  assert.equal(m.formatVoiceDuration('[65s]'), '1:05');
  assert.equal(m.formatVoiceDuration(''), '');
  assert.equal(m.getDisplayName(null, 'hong'), 'hong');
  assert.equal(m.getDisplayName(null, null), '微信用户');
});
check('formatTime 今天/昨天', () => {
  const now = new Date();
  const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  assert.equal(m.formatTime(now.toISOString()), hm);
  const y = new Date(now.getTime() - 86400000);
  assert.ok(m.formatTime(y.toISOString()).startsWith('昨天 '));
  assert.equal(m.formatTime(null), '');
});

console.log(`\nfrontend-unit: ${passed} passed${process.exitCode ? ', FAILURES above' : ''}`);
