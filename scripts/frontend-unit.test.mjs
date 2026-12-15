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
      export * from ${JSON.stringify(resolve(HERE, '../src/lib/thumb-path.ts'))};
      export * from ${JSON.stringify(resolve(HERE, '../src/pages/chat/layout.ts'))};
      export * from ${JSON.stringify(resolve(HERE, '../src/pages/chat/constants.ts'))};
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


console.log('thumb-path 缩略图双传约定');
check('thumbPathForStoragePath 推导（uid 前缀/头像/异扩展名）', () => {
  assert.equal(m.thumbPathForStoragePath('uid1/1730000000000-a1b2c3.jpg'), 'uid1/1730000000000-a1b2c3_thumb.jpg');
  assert.equal(m.thumbPathForStoragePath('uid1/av400-1730000000000-a1b2c3.jpg'), 'uid1/av400-1730000000000-a1b2c3_thumb.jpg');
  assert.equal(m.thumbPathForStoragePath('uid1/photo.PNG'), 'uid1/photo_thumb.jpg');
  assert.equal(m.thumbPathForStoragePath('1730000000000-a1b2c3.gif'), '1730000000000-a1b2c3_thumb.jpg');
  assert.equal(m.thumbPathForStoragePath('/uid1/a.b/c.webp'), 'uid1/a.b/c_thumb.jpg');
});
check('thumbPathForStoragePath 不推导（已是小图/无扩展名/空）', () => {
  assert.equal(m.thumbPathForStoragePath('uid1/x_thumb.jpg'), null);
  assert.equal(m.thumbPathForStoragePath('uid1/x_thumb.JPG'), null);
  assert.equal(m.thumbPathForStoragePath('uid1/noext'), null);
  assert.equal(m.thumbPathForStoragePath('a.b/noext'), null);
  assert.equal(m.thumbPathForStoragePath('uid1/name.'), null);
  assert.equal(m.thumbPathForStoragePath(''), null);
  assert.equal(m.thumbPathForStoragePath(null), null);
  assert.equal(m.isThumbPath('https://h/api/storage/public/chat-media/u/x_thumb.jpg?exp=1'), true);
  assert.equal(m.isThumbPath('u/x.jpg'), false);
});
check('parseSelfhostStorageUrl 只认 selfhost 直链', () => {
  assert.deepEqual(
    m.parseSelfhostStorageUrl('https://api.example/api/storage/public/chat-media/uid1/x.jpg'),
    { bucket: 'chat-media', path: 'uid1/x.jpg' },
  );
  assert.equal(m.parseSelfhostStorageUrl('https://h/storage/v1/object/public/chat-media/x.jpg'), null);
  assert.equal(m.parseSelfhostStorageUrl('https://cdn.example/x.jpg'), null);
  assert.equal(m.parseSelfhostStorageUrl(''), null);
});
check('thumbCandidates selfhost 小图优先、legacy/外链直通原图', () => {
  const build = (bucket, path) => `https://api.example/api/storage/public/${bucket}/${path}`;
  const orig = 'https://api.example/api/storage/public/chat-media/uid1/x.jpg';
  assert.deepEqual(m.thumbCandidates(orig, { selfhost: true, buildThumbUrl: build }),
    ['https://api.example/api/storage/public/chat-media/uid1/x_thumb.jpg', orig]);
  // legacy 模式不推导（不发注定 404 的请求）
  assert.deepEqual(m.thumbCandidates(orig, { selfhost: false, buildThumbUrl: build }), [orig]);
  const legacy = 'https://h/storage/v1/object/public/chat-media/x.jpg';
  assert.deepEqual(m.thumbCandidates(legacy, { selfhost: true, buildThumbUrl: build }), [legacy]);
  assert.deepEqual(m.thumbCandidates('https://cdn.example/x.jpg', { selfhost: true, buildThumbUrl: build }),
    ['https://cdn.example/x.jpg']);
  // 已是小图不再推导
  const thumb = 'https://api.example/api/storage/public/chat-media/uid1/x_thumb.jpg';
  assert.deepEqual(m.thumbCandidates(thumb, { selfhost: true, buildThumbUrl: build }), [thumb]);
  assert.deepEqual(m.thumbCandidates('', { selfhost: true, buildThumbUrl: build }), []);
  assert.deepEqual(m.thumbCandidates(null, { selfhost: true }), []);
});
check('thumbCandidates 显式 fallback（列表小图→原图）', () => {
  assert.deepEqual(m.thumbCandidates('thumb-url', { selfhost: true, fallbackUrl: 'orig-url' }),
    ['thumb-url', 'orig-url']);
  assert.deepEqual(m.thumbCandidates('same', { selfhost: true, fallbackUrl: 'same' }), ['same']);
});
check('小图失败负缓存决定起始阶段', () => {
  const cands = ['https://h/x_thumb.jpg', 'https://h/x.jpg'];
  assert.equal(m.initialThumbStage(cands), 0);
  m.markThumbFailed(cands[0]);
  assert.equal(m.isThumbFailed(cands[0]), true);
  assert.equal(m.initialThumbStage(cands), 1, '已知 404 的小图重挂载直接原图');
  assert.equal(m.initialThumbStage(['https://h/only.jpg']), 0);
});

console.log('chat/layout 键盘预算四态');
check('无键盘单行：总扣减 228 与修正前一致', () => {
  const l = m.computeChatLayout({ keyboardOffset: 0, showEmojiPanel: false, composerTextH: 24, windowHeight: 800 });
  assert.deepEqual(l, {
    effectiveKeyboardOffset: 0, composerRowH: 60, emojiPanelH: 0,
    bottomStackH: 60, reserveBase: 168, messageAreaH: 572, viewportH: 572,
  });
});
check('键盘 300 单行：键盘只扣一次', () => {
  const l = m.computeChatLayout({ keyboardOffset: 300, showEmojiPanel: false, composerTextH: 24, windowHeight: 800 });
  assert.equal(l.effectiveKeyboardOffset, 300);
  assert.equal(l.bottomStackH, 360);
  assert.equal(l.reserveBase, 168);
  assert.equal(l.messageAreaH, 272);
  assert.equal(l.viewportH, 272);
});
check('表情面板：残留键盘高清零，总扣减 442 与修正前一致', () => {
  const l = m.computeChatLayout({ keyboardOffset: 300, showEmojiPanel: true, composerTextH: 24, windowHeight: 800 });
  assert.equal(l.effectiveKeyboardOffset, 0);
  assert.equal(l.emojiPanelH, 288);
  assert.equal(l.bottomStackH, 348);
  assert.equal(l.reserveBase, 94);
  assert.equal(l.messageAreaH, 358);
});
check('5 行 + 键盘：composerRowH=154 实际构成，viewport 保底 200', () => {
  const l = m.computeChatLayout({ keyboardOffset: 300, showEmojiPanel: false, composerTextH: 120, windowHeight: 800 });
  assert.equal(l.composerRowH, 154);
  assert.equal(l.bottomStackH, 454);
  assert.equal(l.messageAreaH, 178);
  assert.equal(l.viewportH, 200);
});
check('2 行增量与 windowHeight 兜底', () => {
  const l = m.computeChatLayout({ keyboardOffset: 0, showEmojiPanel: false, composerTextH: 48, windowHeight: 0 });
  assert.equal(l.composerRowH, 82);
  assert.equal(l.messageAreaH, 667 - 168 - 82);
  assert.equal(m.INPUT_ROW_HEIGHT, 60);
});

console.log(`\nfrontend-unit: ${passed} passed${process.exitCode ? ', FAILURES above' : ''}`);
