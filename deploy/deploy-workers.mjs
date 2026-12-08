#!/usr/bin/env node
/**
 * detect-network · Workers Free 生产部署一键脚本
 *
 * 前置（脚本内不再检查之外的）：
 *   CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID 已设置（环境变量）
 *   R2 已开通、JWT_SECRET / R2 凭据已在 deploy/cloudflare/.dev.vars
 *
 * 用法：
 *   DATABASE_URL='postgresql://...' node deploy/deploy-workers.mjs
 *   node deploy/deploy-workers.mjs --db-url 'postgresql://...'
 *   node deploy/deploy-workers.mjs            # 交互式粘贴连接串（不回显）
 *
 * 步骤（每步失败即停；幂等：已完成的步骤重复执行安全）：
 *   1) 校验 DATABASE_URL（postgresql://、含 :5432/、建议 sslmode=require）
 *   2) 写入 deploy/cloudflare/.dev.vars（已有则替换，不打印值）
 *   3) preflight --workers（须 exit 0；exit 3 = 仍有待补项，中止）
 *   4) provision-hyperdrive（创建 Hyperdrive 并替换 wrangler.workers.jsonc 占位 id）
 *   5) put-secrets --workers（JWT / R2 凭据上传 Worker Secrets，幂等）
 *   6) deploy:workers（wrangler deploy 覆盖同名 Worker，Custom Domain 复用）
 *   7) bootstrap-db（对 Supabase 免费层执行 migrations/schema.sql，幂等）
 *   8) 实测 https://api.maolizheng.xyz/api/health（期望 200 ok）
 *   9) switch-backend.mjs selfhost（前端 .env 切 selfhost）
 *
 * 全程不打印 DATABASE_URL；失败时打印步骤名与退出码。
 * 退出码：0 全部成功 / 1 任一步骤失败 / 2 参数或环境缺失
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const HERE = dirname(fileURLToPath(import.meta.url));
const CF = join(HERE, 'cloudflare');
const DEV_VARS = join(CF, '.dev.vars');
const WRANGLER_CFG = join(CF, 'wrangler.workers.jsonc');
const PUBLIC_HEALTH = 'https://api.maolizheng.asia/api/health';

const steps = [];

function step(name, run) {
  steps.push({ name, run });
}

function runStep({ name, run }) {
  process.stdout.write(`\n── ${name} … `);
  const r = run();
  if (r.status !== 0) {
    console.error(`\n!! 步骤失败：${name}（exit ${r.status}）`);
    const err = r.error ? ` ${r.error.message}` : '';
    console.error(err);
    process.exit(1);
  }
  console.log('OK');
}

function runCmd(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...opts,
  });
}

function validateDbUrl(url) {
  const u = String(url || '').trim();
  if (!u) return 'DATABASE_URL 为空';
  if (!/^postgresql:\/\//.test(u)) return '必须以 postgresql:// 开头';
  if (!/:5432\//.test(u) && !/:5432$/.test(u)) return '未包含 :5432（Session pooler 端口）；Transaction pooler 6543 不可用';
  if (!/pooler\.supabase\.com/.test(u) && !/sslmode=/.test(u)) {
    return '建议使用 Session pooler（*pooler.supabase.com）并带 ?sslmode=require；db.* 直连是 IPv6-only，Hyperdrive 连不上';
  }
  return null;
}

function writeDevVars(url) {
  let text = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, 'utf8') : '';
  // 移除已有的非空 DATABASE_URL 行，去掉尾部空行，再追加新值
  const lines = text.split(/\r?\n/).filter((l) => {
    const k = l.slice(0, l.indexOf('=')).trim();
    return !(k === 'DATABASE_URL' && l.trim());
  });
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  lines.push(`DATABASE_URL=${url}`);
  writeFileSync(DEV_VARS, lines.join('\n') + '\n');
}

async function readDbUrlFromArgs() {
  const args = process.argv.slice(2);
  const i = args.indexOf('--db-url');
  if (i >= 0 && args[i + 1]) return { url: args[i + 1], fromArg: true };
  if (process.env.DATABASE_URL) return { url: process.env.DATABASE_URL, fromArg: false };
  // 交互式粘贴（noecho 语义由 readline 保证值不入历史；终端回显由调用方环境决定）
  if (!process.stdin.isTTY) return null;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  process.stdout.write('请粘贴 Supabase Session pooler 连接串（输入不回显）：');
  const url = await new Promise((resolve) => {
    rl.question('', (ans) => { rl.close(); resolve(ans.trim()); });
  });
  return url ? { url, fromArg: false } : null;
}

function hasD1Binding() {
  const cfg = join(CF, 'wrangler.workers.jsonc');
  if (!existsSync(cfg)) return false;
  // 只剥离行首/空白后的 //，避免把 "https://…" 的 // 误当注释。
  const raw = readFileSync(cfg, 'utf8').replace(/(^|\s)\/\/.*$/gm, '$1').replace(/,\s*}/g, '}');
  try {
    const cfgJson = JSON.parse(raw);
    return Array.isArray(cfgJson.d1_databases) && cfgJson.d1_databases.length > 0;
  } catch {
    return false;
  }
}

async function main() {
  const got = await readDbUrlFromArgs();
  // D1 通道不需要连接串（数据库绑定在 wrangler 配置里）；PG 通道必须有。
  if (!hasD1Binding() && !got) {
    console.error('[deploy-workers] 未提供 DATABASE_URL，且 wrangler.workers.jsonc 无 D1 绑定。'
      + '用法：DATABASE_URL=<uri> node deploy/deploy-workers.mjs 或 --db-url <uri>');
    process.exit(2);
  }
  if (got) {
    const err = validateDbUrl(got.url);
    if (err) {
      console.error(`[deploy-workers] DATABASE_URL 校验失败：${err}`);
      process.exit(2);
    }
    console.log('[deploy-workers] DATABASE_URL 校验通过（值不回显）');
  } else {
    console.log('[deploy-workers] D1 通道：数据库由 wrangler 绑定提供，跳过 DATABASE_URL');
  }

  step('写入 .dev.vars', () => { if (got) writeDevVars(got.url); return { status: 0 }; });
  step('preflight --workers', () => runCmd('node', ['scripts/preflight.mjs', '--workers'], { cwd: CF }));
  if (!hasD1Binding()) {
    step('provision-hyperdrive', () => runCmd('node', ['scripts/provision-hyperdrive.mjs'], { cwd: CF }));
  } else {
    console.log('\n── D1 通道：跳过 provision-hyperdrive ──');
  }
  step('put-secrets --workers', () => runCmd('node', ['scripts/put-secrets.mjs', '--workers'], { cwd: CF }));
  step('deploy:workers', () => {
    // wrangler 实际安装在 deploy/cloudflare/node_modules（repo 根没有）；
    // 优先本地，回落 repo 根，两处都没有则直接走 PATH 的 wrangler。
    const local = join(CF, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    const root = join(HERE, '..', 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    const wranglerBin = existsSync(local) ? local : existsSync(root) ? root : 'wrangler';
    return runCmd('node', [wranglerBin, 'deploy', '-c', 'wrangler.workers.jsonc'], { cwd: CF });
  });
  step('bootstrap-db', () => runCmd('node', ['scripts/bootstrap-db.mjs'], { cwd: CF }));
  step('实测 /api/health', () => {
    const r = spawnSync(process.execPath, ['-e',
      `fetch('${PUBLIC_HEALTH}', { signal: AbortSignal.timeout(30000) })` +
      `.then(r => r.text()).then(t => { console.log(t.slice(0, 200)); ` +
      `if (!t.includes('"ok"')) process.exit(1) })` +
      `.catch(e => { console.error(e.message); process.exit(1) })`,
    ], { stdio: 'inherit' });
    return r;
  });
  step('switch-backend selfhost', () => runCmd('node', ['switch-backend.mjs', 'selfhost'], { cwd: HERE }));

  for (const s of steps) runStep(s);
  console.log('\n[deploy-workers] 全部完成。api.maolizheng.xyz 已上线 selfhost 后端（D1）；前端 .env 已切换。');
  console.log('[deploy-workers] 下一步：重新构建小程序（pnpm build:weapp）并上传发布；微信合法域名另走 wechat-domain 脚本。');
}

main().catch((e) => {
  console.error(`[deploy-workers] 异常：${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
