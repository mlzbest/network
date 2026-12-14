// 版本体系单元测试：node scripts/app-release.test.mjs
// 用 esbuild 把 src/lib/app-release.ts 打成 cjs 后断言排序/格式化/占位逻辑。
import { execFileSync } from 'node:child_process';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = '/tmp/app-release.test.cjs';
execFileSync(path.join(root, 'node_modules/.bin/esbuild'), [
  path.join(root, 'src/lib/app-release.ts'),
  '--bundle', '--platform=node', '--format=cjs', `--outfile=${out}`,
], { stdio: 'pipe' });
const m = createRequire(import.meta.url)(out);

assert.match(m.RELEASE_VERSION, /^\d+\.\d+\.\d+$/, '当前版本应为语义化版本');
assert.strictEqual(m.formatVersionLabel('2.0.1'), 'v2.0.1');
assert.strictEqual(m.formatVersionLabel('75'), 'V75');
assert.strictEqual(m.formatVersionLabel('v2.0.0'), 'v2.0.0');
assert.strictEqual(m.isLegacyVersion('75'), true);
assert.strictEqual(m.isLegacyVersion('2.0.1'), false);

const list = m.buildChangelogList();
assert.strictEqual(list[0].version, m.RELEASE_VERSION, '列表首条 = 当前版本');
const firstLegacy = list.findIndex((i) => m.isLegacyVersion(i.version));
assert.ok(firstLegacy > 0, '应有旧纪元归档段');
assert.ok(list.slice(firstLegacy).every((i) => m.isLegacyVersion(i.version)), '旧纪元恒排在语义化之后');
assert.strictEqual(list[firstLegacy].version, '75');
assert.strictEqual(list[list.length - 1].version, '60');

assert.strictEqual(m.withCurrentVersionPlaceholder(m.RELEASE_VERSION).length, list.length);
assert.strictEqual(m.withCurrentVersionPlaceholder('76').length, list.length, '旧纪元回包不塞占位');
const ph = m.withCurrentVersionPlaceholder('99.0.0', undefined, '2026-12-15');
assert.strictEqual(ph[0].version, '99.0.0');
assert.ok(m.compareVersionDesc('2.0.10', '2.0.9') < 0, 'semver 按数值比较');
assert.ok(m.compareVersionDesc('75', '2.0.0') > 0, '旧纪元排后');

console.log('app-release tests PASS:', list.map((i) => m.formatVersionLabel(i.version)).join(' -> '));
