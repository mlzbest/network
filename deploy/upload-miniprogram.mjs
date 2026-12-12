/**
 * 小程序上传（miniprogram-ci）
 *
 * 前置（一次性）：
 *   1. mp.weixin.qq.com → 开发管理 → 开发设置 → 小程序代码上传 → 生成密钥
 *      → 下载私钥文件（形如 private.<appid>.key）
 *   2. 把私钥放到 deploy/keys/ 下（已 gitignore）
 *   3. cd network && npm i miniprogram-ci --no-save
 *
 * 用法：
 *   node deploy/upload-miniprogram.mjs --key deploy/keys/private.xxx.key --desc "D1 后端上线"
 *   node deploy/upload-miniprogram.mjs --key deploy/keys/private.xxx.key --desc "..." --version 1.0.1
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const APPID = 'wx3b3d0c415b56997b';
const DIST = join(ROOT, 'dist');

const args = process.argv.slice(2);
const get = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};

const keyPath = get('key', '');
const version = get('version', '1.0.0');
const desc = get('desc', `CI 上传 ${new Date().toISOString().slice(0, 10)}`);

if (!keyPath || !existsSync(keyPath)) {
  console.error(`[upload] 缺少私钥：--key <私钥文件路径>`);
  console.error('        私钥获取：mp.weixin.qq.com → 开发管理 → 开发设置 → 小程序代码上传 → 生成密钥');
  process.exit(2);
}
if (!existsSync(DIST)) {
  console.error(`[upload] ${DIST} 不存在；先执行 pnpm build:weapp`);
  process.exit(2);
}

const ci = join(ROOT, 'node_modules', 'miniprogram-ci');
if (!existsSync(ci)) {
  console.error('[upload] 未安装 miniprogram-ci：npm i miniprogram-ci --no-save');
  process.exit(2);
}

const script = `
const ci = require(${JSON.stringify(ci)});
const project = new ci.Project({
  appid: ${JSON.stringify(APPID)},
  type: 'miniProgram',
  projectPath: ${JSON.stringify(DIST)},
  privateKeyPath: ${JSON.stringify(keyPath)},
  ignores: ['node_modules/**/*'],
});
ci.upload({
  project,
  version: ${JSON.stringify(version)},
  desc: ${JSON.stringify(desc)},
  onProgressUpdate: console.log,
}).then(r => { console.log('[upload] ✅ 上传成功', JSON.stringify(r)); process.exit(0); })
  .catch(e => { console.error('[upload] 失败：', e.message); process.exit(1); });
`;

const r = spawnSync(process.execPath, ['-e', script], { stdio: 'inherit' });
process.exit(r.status ?? 1);
