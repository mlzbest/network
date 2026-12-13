#!/usr/bin/env node
/**
 * 媒体迁移：Supabase Storage chat-media bucket → Cloudflare R2。
 *
 * 密钥只走环境变量（脚本只列名、永不打印值）：
 *   SUPABASE_URL                源站根，如 https://<project>.supabase.co
 *                               或 Meoo 网关根（其下须有 /storage/v1）
 *   SUPABASE_SERVICE_ROLE_KEY   源站 service_role key（列举+下载私有对象）
 *   R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
 *   R2_BUCKET                   默认 detect-network-prod
 *   R2_ENDPOINT                 可选，覆盖默认 https://<account>.r2.cloudflarestorage.com
 *                               （本地 mock 测试用）
 *
 * 用法：
 *   node deploy/migrate-media-to-r2.mjs --dry-run     # 只列举计数，不下载不上传
 *   node deploy/migrate-media-to-r2.mjs               # 增量迁移（幂等）
 *   node deploy/migrate-media-to-r2.mjs --force       # 已存在也重传
 *   node deploy/migrate-media-to-r2.mjs --prefix <uid>/ --concurrency 4
 *
 * 落点对齐现有后端：R2 key = chat-media/<uid>/<file>（与
 * backend/src/storage/index.ts 的 `${bucket}/${path}` 一致），
 * 迁完后 /api/storage/public/chat-media/<uid>/<file> 直接可读，
 * 与 migrate-to-d1.mjs 的 media_url 重写目标一致。
 *
 * 幂等：上传前 HEAD 目标对象，存在且大小一致则跳过；大小不一致重传。
 * 失败清单：逐个打印并汇总，--failures-out <file> 另存 JSON；有失败退出码 1，
 * 重跑即只补失败项（已成功的会被 HEAD 跳过）。
 * 上传走 S3 SigV4（与 backend/src/storage/r2.ts 同思路的最小实现），
 * 不依赖 wrangler / aws cli。
 */
import { createHash, createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BUCKET = 'chat-media';

function parseArgs(argv) {
  const args = { dryRun: false, force: false, prefix: '', concurrency: 4 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} 缺少值`);
      i += 1;
      return argv[i];
    };
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--force') args.force = true;
    else if (a === '--prefix') args.prefix = next();
    else if (a === '--concurrency') args.concurrency = Math.max(1, Number(next()) || 4);
    else if (a === '--failures-out') args.failuresOut = next();
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`未知参数 ${a}（--help 看用法）`);
  }
  return args;
}

function requireEnv(names) {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) {
    throw new Error(`缺少环境变量：${missing.join(', ')}（只列名，值请在 shell 里注入）`);
  }
}

/** 递归列举 bucket：Supabase list API 中 id 为 null 的条目是文件夹 */
export async function listAllObjects({ supabaseUrl, serviceKey, prefix = '', fetchImpl = fetch }) {
  const base = supabaseUrl.replace(/\/+$/, '');
  const objects = [];
  const queue = [prefix.replace(/^\/+/, '')];
  while (queue.length) {
    const dir = queue.shift();
    let offset = 0;
    const limit = 1000;
    for (;;) {
      const res = await fetchImpl(`${base}/storage/v1/object/list/${BUCKET}`, {
        method: 'POST',
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          prefix: dir,
          limit,
          offset,
          sortBy: { column: 'name', order: 'asc' },
        }),
      });
      if (!res.ok) {
        throw new Error(`列举 ${BUCKET}/${dir} 失败 HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
      const entries = await res.json();
      if (!Array.isArray(entries)) throw new Error('列举返回不是数组');
      for (const e of entries) {
        const path = dir ? `${dir.replace(/\/$/, '')}/${e.name}` : e.name;
        if (e.id == null) queue.push(path); // 文件夹
        else objects.push({ path, size: e.metadata?.size ?? null, mimetype: e.metadata?.mimetype ?? null });
      }
      if (entries.length < limit) break;
      offset += limit;
    }
  }
  return objects;
}

export async function downloadObject({ supabaseUrl, serviceKey, path, fetchImpl = fetch }) {
  const base = supabaseUrl.replace(/\/+$/, '');
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  const res = await fetchImpl(`${base}/storage/v1/object/${BUCKET}/${encoded}`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
  });
  if (!res.ok) throw new Error(`下载 ${path} 失败 HTTP ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  return { buffer, contentType: res.headers.get('content-type') || guessContentType(path) };
}

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav',
  amr: 'audio/amr', mp4: 'video/mp4', mov: 'video/quicktime', pdf: 'application/pdf',
};
export function guessContentType(path) {
  const ext = path.split('.').pop()?.toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

// ── R2 S3 SigV4（与 backend/src/storage/r2.ts 同口径的最小实现）────────────
const sha256hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data, 'utf8').digest();
const awsEncode = (s) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function signR2Request(cfg, method, key, body = Buffer.alloc(0), contentType, now = new Date()) {
  const region = cfg.region || 'auto';
  const endpoint = (cfg.endpoint || `https://${cfg.accountId}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
  const base = new URL(endpoint);
  const objectPath = `/${awsEncode(cfg.bucket)}/${key.split('/').map(awsEncode).join('/')}`;
  const canonicalUri = `${base.pathname.replace(/\/+$/, '')}${objectPath}`;
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256hex(body);
  const headers = { host: base.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  if (method === 'PUT') headers['content-type'] = contentType || 'application/octet-stream';
  const names = Object.keys(headers).sort();
  const canonicalRequest = [
    method,
    canonicalUri,
    '',
    names.map((n) => `${n}:${headers[n].trim()}\n`).join(''),
    names.join(';'),
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, dateStamp), region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');
  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, ` +
    `SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return { url: `${base.origin}${canonicalUri}`, headers };
}

async function r2Head(cfg, key, fetchImpl) {
  const { url, headers } = signR2Request(cfg, 'HEAD', key);
  const res = await fetchImpl(url, { method: 'HEAD', headers });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`R2 HEAD ${key} 失败 HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length'));
  return { size: Number.isFinite(len) ? len : null };
}

async function r2Put(cfg, key, buffer, contentType, fetchImpl) {
  const { url, headers } = signR2Request(cfg, 'PUT', key, buffer, contentType);
  const res = await fetchImpl(url, { method: 'PUT', headers, body: new Uint8Array(buffer) });
  if (!res.ok) {
    throw new Error(`R2 PUT ${key} 失败 HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  }
}

/** 迁移一批对象；返回 {uploaded, skipped, failures:[{path,error}]} */
export async function migrateObjects(objects, { supabase, r2, force = false, concurrency = 4, fetchImpl = fetch, log = console.error }) {
  const stats = { uploaded: 0, skipped: 0, failures: [] };
  let cursor = 0;
  async function worker() {
    while (cursor < objects.length) {
      const obj = objects[cursor];
      cursor += 1;
      const key = `${BUCKET}/${obj.path}`;
      try {
        if (!force) {
          const existing = await r2Head(r2, key, fetchImpl);
          if (existing && (obj.size == null || existing.size === obj.size)) {
            stats.skipped += 1;
            continue;
          }
        }
        const { buffer, contentType } = await downloadObject({ ...supabase, path: obj.path, fetchImpl });
        await r2Put(r2, key, buffer, obj.mimetype || contentType, fetchImpl);
        stats.uploaded += 1;
        log(`[media] ↑ ${key} (${buffer.length} B)`);
      } catch (e) {
        const error = e?.message || String(e);
        stats.failures.push({ path: obj.path, error });
        log(`[media] ✗ ${obj.path}: ${error}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, objects.length || 1) }, worker));
  return stats;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法：node deploy/migrate-media-to-r2.mjs [--dry-run] [--force] [--prefix <uid>/] [--concurrency 4] [--failures-out failures.json]');
    console.log('env：SUPABASE_URL SUPABASE_SERVICE_ROLE_KEY R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY [R2_BUCKET=detect-network-prod] [R2_ENDPOINT]');
    return;
  }
  requireEnv(['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']);
  if (!args.dryRun) requireEnv(['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']);

  const supabase = {
    supabaseUrl: process.env.SUPABASE_URL,
    serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
  };
  const objects = await listAllObjects({ ...supabase, prefix: args.prefix });
  const totalBytes = objects.reduce((sum, o) => sum + (o.size ?? 0), 0);
  console.error(`[media] 源 bucket ${BUCKET}：${objects.length} 个对象，共 ${(totalBytes / 1024 / 1024).toFixed(2)} MiB`);
  if (args.dryRun) {
    for (const o of objects.slice(0, 20)) console.error(`  ${o.path} (${o.size ?? '?'} B)`);
    if (objects.length > 20) console.error(`  …其余 ${objects.length - 20} 个省略`);
    console.error('[media] --dry-run：未下载、未上传');
    return;
  }

  const r2 = {
    accountId: process.env.R2_ACCOUNT_ID,
    bucket: process.env.R2_BUCKET || 'detect-network-prod',
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    endpoint: process.env.R2_ENDPOINT || undefined,
  };
  const stats = await migrateObjects(objects, { supabase, r2, force: args.force, concurrency: args.concurrency });
  console.error(
    `[media] 完成：上传 ${stats.uploaded}，跳过（已存在）${stats.skipped}，失败 ${stats.failures.length}`,
  );
  if (stats.failures.length) {
    if (args.failuresOut) {
      writeFileSync(resolve(args.failuresOut), `${JSON.stringify(stats.failures, null, 2)}\n`);
      console.error(`[media] 失败清单已写 ${args.failuresOut}；修复后重跑本脚本只补失败项`);
    }
    process.exit(1);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error(`[media] 失败：${e?.message || String(e)}`);
    process.exit(1);
  });
}
