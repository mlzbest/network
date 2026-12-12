/**
 * 承载层 · ASR 语音识别函数（TCB Node.js）
 *
 * 替代原 functions/ai-chat 的 `asr:true` 分支。
 * 输入：{ audioUrl: string }（本应用 chat-media 桶的公开直链）
 * 输出：{ text: string }（识别结果；空串表示没听清）
 *
 * 双供应商路由：
 *   - BAIDU_API_KEY + BAIDU_SECRET_KEY 配置 → 百度短语音识别
 *   - ASR_BASE_URL + ASR_API_KEY + ASR_MODEL 配置 → OpenAI 兼容 /audio/transcriptions
 *
 * 安全约束：
 *   - audioUrl 必须命中「WorkBuddy Cloud 存储域名 + public/chat-media 路径」白名单
 *   - 第三方密钥（百度 / OpenAI 兼容）全部从服务端环境变量读取，前端零接触
 *   - 8MB 上限；百度格式白名单 pcm/wav/amr/m4a（不支持 mp3）
 *
 * 部署：腾讯云 TCB 云函数（Node.js 18+，纯 fetch + 标准库，无第三方 npm 依赖）
 */

// 本函数自包含：不依赖 WorkBuddy Cloud SDK，只做「下载公网音频 → 转发外部 ASR」。
// 第三方密钥（百度 / OpenAI 兼容）全在 TCB 环境变量，函数零外部 npm 依赖，部署包更轻。

import dns from 'node:dns/promises';

// 百度 OAuth 令牌缓存（30 天有效期，提前 1h 视为过期）
let baiduTokenCache: { token: string; expireAtMs: number } | null = null;

const BAIDU_TOKEN_URL = 'https://aip.baidubce.com/oauth/2.0/token';
const BAIDU_ASR_URL = 'https://vop.baidu.com/server_api';

// 存储白名单：WorkBuddy Cloud 存储域名后缀 + 本应用桶
// 双份同步：承载层存储（WorkBuddy）与 legacy 存储（meoo/supabase）后缀并集，
// 仍要求命中 chat-media 桶 public 路径，不构成开放代理。
const OWNED_STORAGE_SUFFIXES = [
  '.cloud.workbuddy.link',
  '.workbuddy.cn',
  '.database.meoo.xyz',
  '.supabase.co',
  '.supabase.in',
  '.meoo.host',
];
const ALLOWED_BUCKETS = ['chat-media'];
const BUCKET_MARKERS = ['/storage/object/public/', '/storage/v1/object/public/'];

// ASR 基址白名单（与 Edge 版 ai-chat 同步）：通用模型服务商 ∪ ASR 专属厂商
const ALLOWED_HOST_SUFFIXES = [
  'deepseek.com', 'moonshot.cn', 'moonshotai.com', 'moonshot.ai', 'bigmodel.cn',
  'dashscope.aliyuncs.com', 'aliyuncs.com', 'openai.com', 'chatgpt.com', 'volces.com',
  'siliconflow.cn', 'minimaxi.com', 'minimax.io', 'xaminim.com', 'apiyi.com',
  'together.ai', 'fireworks.ai', 'groq.com', 'mistral.ai', 'openrouter.ai',
  'zenmux.ai', 'aicoder.com.cn', 'agnes-ai.com', 'agnes.ai', 'agnesai.com',
  'agnes-ai.cn', 'www.agnes-ai.cn',
  'xf-yun.com', 'azure-api.net', 'alibabacloud.com', 'dashscope.cn',
  'baidubce.com', 'baidu.com',
];

function validateAsrBaseUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (isBlockedHostname(host)) return null;
  const allowed = ALLOWED_HOST_SUFFIXES.some((x) => host === x || host.endsWith(`.${x}`));
  if (!allowed) return null;
  return u.origin + u.pathname.replace(/\/+$/, '');
}

interface AsrRequest {
  audioUrl?: unknown;
}

interface AsrResponse {
  text?: string;
  error?: string;
  code?: string;
  status?: number;
}

// ---------- SSRF 拦截 + 进程内限流（与双份实现同步，改一处须改另一处）----------
// 拦截层级：① 主机名/字面量（URL 归一化可识别十进制/十六进制/八进制 IP 写法）
// ② DNS 解析后 A/AAAA 任一落私网/保留段即拒（防 rebinding；解析失败/无记录时
//    放行给 runner 如实报失败——fetch 二次解析的 TOCTOU 残余风险靠重定向逐跳
//    复检 + 解析缓存缩短窗口，无法在 fetch API 层彻底消除，如实标注）
// ③ 重定向逐跳复检（guardedFetch），防公网地址 302 跳内网。
// 限流为进程内滑动窗口：多实例/冷启动即清零，只是防滥用闸门，不是风控方案；
// ping 页未登录入口保留可用，只按 IP 限频、不要求登录。

function isPrivateOrReservedIp(ip: string): boolean {
  const host = ip.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b, c] = [Number(v4[1]), Number(v4[2]), Number(v4[3])];
    if ([a, b, c, Number(v4[4])].some((n) => n > 255)) return true;
    return a === 0 || a === 10 || a === 127
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 169 && b === 254)
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 192 && b === 0 && c === 0)
      || (a === 192 && b === 0 && c === 2)
      || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113)
      || a >= 224;
  }
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true;
    const mapped = host.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return isPrivateOrReservedIp(mapped[1]);
    // URL 归一化会把 ::ffff:127.0.0.1 写成 ::ffff:7f00:1，须按十六进制段解码再判
    const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateOrReservedIp(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    const first = parseInt(host.split(':')[0] || '0', 16);
    if (Number.isNaN(first)) return true;
    // fe80::/10 链路本地、fc00::/7 唯一本地、ff00::/8 组播、2001:db8::/32 文档段
    return (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00
      || (first & 0xff00) === 0xff00 || host.startsWith('2001:db8:') || host === '2001:db8::';
  }
  return false;
}

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

/** 把任意输入（URL / host:port / [v6]:port / 裸 v6 / 异形 IP）归一化为 hostname */
function normalizeHostname(raw: string): string {
  const v = raw.trim().toLowerCase();
  try {
    const u = new URL(v.includes('://') ? v : `http://${v}`);
    return u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  } catch {
    return v.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  }
}

function isBlockedHostname(raw: string): boolean {
  const host = normalizeHostname(raw);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  if (isIpLiteral(host)) return isPrivateOrReservedIp(host);
  // 无点单标签名只可能是内网主机名（如 metadata、router），公网诊断用不到
  if (!host.includes('.')) return true;
  return false;
}

async function resolveHostIps(host: string): Promise<string[]> {
  const [a, aaaa] = await Promise.all([
    dns.resolve4(host).catch(() => [] as string[]),
    dns.resolve6(host).catch(() => [] as string[]),
  ]);
  return [...a, ...aaaa];
}

const resolvedCheckCache = new Map<string, { at: number; blocked: boolean }>();

/** DNS rebinding 防护：解析后任一 A/AAAA 落私网/保留段即拦截（结果缓存 60s） */
async function resolvesToBlocked(hostname: string): Promise<boolean> {
  const host = normalizeHostname(hostname);
  if (isBlockedHostname(host)) return true;
  if (isIpLiteral(host)) return false;
  const hit = resolvedCheckCache.get(host);
  if (hit && Date.now() - hit.at < 60_000) return hit.blocked;
  let blocked = false;
  try {
    // 解析本身设 3s 上限，避免 DNS 挂死拖垮整个请求（超时按未解析处理）
    const ips = await Promise.race([
      resolveHostIps(host),
      new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 3000)),
    ]);
    blocked = ips.some((ip) => isPrivateOrReservedIp(ip));
  } catch {
    blocked = false; // 解析不可用时只做字面量+主机名拦截（见上方局限标注）
  }
  if (resolvedCheckCache.size > 1000) resolvedCheckCache.clear();
  resolvedCheckCache.set(host, { at: Date.now(), blocked });
  return blocked;
}

/** 带重定向逐跳复检的 fetch（仅供用户指定目标的探测使用） */
async function guardedFetch(
  url: string,
  init: RequestInit = {},
): Promise<{ response: Response; finalUrl: string }> {
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new Error('不允许的协议');
    }
    if (await resolvesToBlocked(u.hostname)) {
      throw new Error('不允许探测内网/保留地址');
    }
    const res = await fetch(current, { ...init, redirect: 'manual' });
    const location = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) {
      return { response: res, finalUrl: current };
    }
    try { await res.body?.cancel(); } catch { /* 忽略 */ }
    current = new URL(location, current).toString();
  }
  throw new Error('重定向次数过多');
}

const rateHits = new Map<string, number[]>();

/** 进程内滑动窗口限流：命中记录并返回 true（多实例不共享，见上方标注） */
function allowRate(key: string, max: number, windowMs = 60_000): boolean {
  const now = Date.now();
  if (rateHits.size > 10_000) rateHits.clear();
  const list = (rateHits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (list.length >= max) {
    rateHits.set(key, list);
    return false;
  }
  list.push(now);
  rateHits.set(key, list);
  return true;
}

/** 流式读取并封顶字节数，防目标返回超大响应打爆函数内存 */
async function readCapped(res: Response, maxBytes: number): Promise<ArrayBuffer> {
  if (!res.body) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total <= maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  try { await reader.cancel(); } catch { /* 忽略 */ }
  const out = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const c of chunks) {
    if (offset >= out.byteLength) break;
    out.set(c.subarray(0, out.byteLength - offset), offset);
    offset += c.byteLength;
  }
  return out.buffer;
}

/** 校验待识别音频地址：必须是「WorkBuddy 存储域名 + 本应用桶 + public 路径」。 */
function validateAudioUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase();
  if (isBlockedHostname(host)) return null;
  if (!OWNED_STORAGE_SUFFIXES.some((x) => host.endsWith(x))) return null;
  const marker = BUCKET_MARKERS.find((m) => u.pathname.includes(m));
  if (!marker) return null;
  const bucket = u.pathname.slice(u.pathname.indexOf(marker) + marker.length).split('/')[0];
  if (!bucket || !ALLOWED_BUCKETS.includes(bucket)) return null;
  return u.toString();
}

/** ArrayBuffer → base64（分块避免 String.fromCharCode 对大数组爆栈） */
function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(
      null,
      Array.from(bytes.subarray(i, i + CHUNK)) as unknown as number[],
    );
  }
  return Buffer.from(binary, 'binary').toString('base64');
}

function baiduAudioFormat(container: string): string | null {
  const c = (container || '').toLowerCase().replace(/^\./, '');
  return ['pcm', 'wav', 'amr', 'm4a'].includes(c) ? c : null;
}

/** 嗅探音频真实格式（按字节内容判定，不信任扩展名） */
function sniffAudioFormat(buf: ArrayBuffer, fileName: string): { fmt: string; by: string } {
  const b = new Uint8Array(buf.byteLength >= 12 ? buf.slice(0, 12) : buf);
  const ascii = (from: number, len: number) =>
    Array.from(b.subarray(from, from + len))
      .map((x) => String.fromCharCode(x))
      .join('');
  if (b.length >= 12 && ascii(4, 4) === 'ftyp') return { fmt: 'm4a', by: 'sniff' };
  if (b.length >= 4 && ascii(0, 4) === 'RIFF') return { fmt: 'wav', by: 'sniff' };
  if (b.length >= 6 && ascii(0, 6) === '#!AMR\n') return { fmt: 'amr', by: 'sniff' };
  if (b.length >= 3 && ascii(0, 3) === 'ID3') return { fmt: 'mp3', by: 'sniff' };
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return { fmt: 'mp3', by: 'sniff' };
  const ext = fileName.toLowerCase().match(/\.(pcm|wav|amr|m4a|mp3)$/)?.[1];
  return { fmt: ext ?? '', by: 'extension' };
}

function storageFileName(audioUrl: string): string {
  try {
    const p = new URL(audioUrl).pathname;
    const base = decodeURIComponent(p.slice(p.lastIndexOf('/') + 1)) || 'voice.m4a';
    return /\.[a-z0-9]{2,5}$/i.test(base) ? base : `${base}.m4a`;
  } catch {
    return 'voice.m4a';
  }
}

async function getBaiduAccessToken(apiKey: string, secretKey: string, requestId: string): Promise<string | null> {
  const now = Date.now();
  if (baiduTokenCache && baiduTokenCache.expireAtMs > now) return baiduTokenCache.token;
  const url = `${BAIDU_TOKEN_URL}?grant_type=client_credentials&client_id=${encodeURIComponent(apiKey)}&client_secret=${encodeURIComponent(secretKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(url, { method: 'POST', signal: controller.signal });
    const data = (await resp.json()) as { access_token?: string; expires_in?: number; error?: string };
    if (!resp.ok || !data.access_token) {
      console.error(`[asr-provider] baidu token failed ${requestId} status=${resp.status} error=${String(data.error ?? '')}`);
      return null;
    }
    const ttlSec = typeof data.expires_in === 'number' ? data.expires_in : 2592000;
    baiduTokenCache = { token: data.access_token, expireAtMs: now + Math.max(60, ttlSec - 3600) * 1000 };
    console.info(`[asr-provider] baidu token ok ${requestId} ttlSec=${ttlSec}`);
    return baiduTokenCache.token;
  } catch {
    console.error(`[asr-provider] baidu token request error ${requestId}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function handleAsr(body: AsrRequest, requestId: string, startTime: number): Promise<AsrResponse> {
  const audioUrl = validateAudioUrl(body?.audioUrl);
  if (!audioUrl) {
    let echo = 'unparsable';
    try {
      const u = new URL(String(body?.audioUrl ?? ''));
      echo = `${u.hostname}${u.pathname.slice(-48)}`;
    } catch {
      /* ignore */
    }
    console.warn(`[asr-provider] rejected audioUrl ${requestId} target=${echo}`);
    return { error: '音频地址不合法：仅支持识别本应用聊天中已发送的语音', code: 'BAD_AUDIO_URL', status: 400 };
  }

  const baiduAk = (process.env.BAIDU_API_KEY || '').trim();
  const baiduSk = (process.env.BAIDU_SECRET_KEY || '').trim();
  const useBaidu = Boolean(baiduAk && baiduSk);
  const openaiKey = (process.env.ASR_API_KEY || '').trim();
  const model = (process.env.ASR_MODEL || '').trim();
  const asrBaseUrl = validateAsrBaseUrl(process.env.ASR_BASE_URL) || '';
  if (!useBaidu && (!asrBaseUrl || !openaiKey || !model)) {
    console.warn(`[asr-provider] not configured ${requestId} hasBaidu=${useBaidu} hasOpenai=${Boolean(asrBaseUrl && openaiKey && model)}`);
    return {
      error: '语音识别服务尚未配置，暂时无法转文字',
      code: 'ASR_NOT_CONFIGURED',
      status: 503,
    };
  }

  // DNS rebinding 防护：音频域名与上游域名解析到私网即拒（与 Edge 版一致）
  if (await resolvesToBlocked(new URL(audioUrl).hostname)) {
    return { error: '音频地址不合法：仅支持识别本应用聊天中已发送的语音', code: 'BAD_AUDIO_URL', status: 400 };
  }
  const upstreamHost = useBaidu ? new URL(BAIDU_ASR_URL).hostname : new URL(asrBaseUrl).hostname;
  if (await resolvesToBlocked(upstreamHost)) {
    console.error(`[asr-provider] upstream resolves to blocked host ${requestId}`);
    return { error: '语音识别服务配置异常，暂时无法转文字', code: 'ASR_NOT_CONFIGURED', status: 503 };
  }

  // 下载音频（公网直链；重定向逐跳复检，防 302 跳内网）
  const MAX_BYTES = 8 * 1024 * 1024;
  const dlController = new AbortController();
  const dlTimer = setTimeout(() => dlController.abort(), 20000);
  let audioBuf: ArrayBuffer | null = null;
  try {
    const { response: dl } = await guardedFetch(audioUrl, { signal: dlController.signal });
    if (!dl.ok) {
      if (dl.status === 404 || dl.status === 403 || dl.status === 400) {
        return { error: '这条语音的文件已经不在了，无法识别', code: 'AUDIO_NOT_FOUND', status: 404 };
      }
      return { error: '语音文件读取失败，请稍后重试', code: 'DOWNLOAD_FAILED', status: 502 };
    }
    const ctype = dl.headers.get('content-type') || '';
    if (/text\/html|application\/json|text\/plain/i.test(ctype)) {
      return { error: '语音文件读取失败，请稍后重试', code: 'DOWNLOAD_FAILED', status: 502 };
    }
    audioBuf = await readCapped(dl, MAX_BYTES + 1);
  } catch {
    return { error: '语音文件读取失败，请稍后重试', code: 'DOWNLOAD_FAILED', status: 502 };
  } finally {
    clearTimeout(dlTimer);
  }

  if (!audioBuf || audioBuf.byteLength === 0) {
    return { error: '语音内容为空', code: 'EMPTY_AUDIO', status: 400 };
  }
  if (audioBuf.byteLength > MAX_BYTES) {
    return { error: '这段语音太长了，暂时识别不了', code: 'AUDIO_TOO_LONG', status: 413 };
  }

  const fileName = storageFileName(audioUrl);
  const sniffed = sniffAudioFormat(audioBuf, fileName);
  console.info(
    `[asr-provider] audio resolved ${requestId} name=${fileName} realFmt=${sniffed.fmt || 'unknown'} by=${sniffed.by}`,
  );

  let text = '';

  if (useBaidu) {
    const fmt = baiduAudioFormat(sniffed.fmt);
    if (!fmt) {
      return {
        error: '这条语音是旧格式录的，暂时识别不了；新发送的语音支持转文字',
        code: 'UNSUPPORTED_FORMAT',
        status: 415,
      };
    }
    const token = await getBaiduAccessToken(baiduAk, baiduSk, requestId);
    if (!token) {
      return { error: '识别服务鉴权失败，请检查语音识别密钥配置', code: 'AUTH_FAILED', status: 502 };
    }

    const payload = JSON.stringify({
      format: fmt,
      rate: 16000,
      channel: 1,
      cuid: 'network-chat-app',
      token,
      dev_pid: 1537,
      len: audioBuf.byteLength,
      speech: arrayBufferToBase64(audioBuf),
    });

    const upstream = await fetch(BAIDU_ASR_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    const upstreamText = await upstream.text();
    let parsed: { err_no?: number; err_msg?: string; result?: unknown };
    try {
      parsed = JSON.parse(upstreamText);
    } catch {
      return { error: '识别结果格式异常，请稍后重试', code: 'BAD_UPSTREAM', status: 502 };
    }
    if (parsed.err_no !== 0) {
      if (parsed.err_no === 4 || parsed.err_no === 110 || parsed.err_no === 111) baiduTokenCache = null;
      if (parsed.err_no === 4) {
        return { error: '识别额度用完了，请联系开发者充值后重试', code: 'QUOTA_EXHAUSTED', status: 429 };
      }
      return { error: '语音识别失败，请稍后重试', code: 'UPSTREAM_FAILED', status: 502 };
    }
    const arr = Array.isArray(parsed.result) ? parsed.result : [];
    text = arr.filter((x) => typeof x === 'string').join('').trim();
  } else {
    // OpenAI 兼容 /audio/transcriptions
    const form = new FormData();
    form.append('file', new Blob([audioBuf]), fileName);
    form.append('model', model);

    const upstream = await fetch(`${asrBaseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${openaiKey}` },
      body: form,
    });
    if (!upstream.ok) {
      return {
        error: '语音识别失败，请稍后重试',
        code: upstream.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_FAILED',
        status: upstream.status === 429 ? 429 : 502,
      };
    }
    try {
      const parsed = (await upstream.json()) as { text?: unknown };
      text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
    } catch {
      return { error: '识别结果格式异常，请稍后重试', code: 'BAD_UPSTREAM', status: 502 };
    }
  }

  console.info(
    `[asr-provider] success ${requestId} via=${useBaidu ? 'baidu' : 'openai'} textLength=${text.length} durationMs=${Date.now() - startTime}`,
  );
  return { text };
}

/**
 * TCB 云函数入口。
 * TCB 的 HTTP 触发器会传 (event, context)，POST 体在 event.body（已解析）。
 */
export const mainHandler = async (
  event: Record<string, unknown>,
  context?: unknown,
): Promise<AsrResponse> => {
  const requestId = Math.random().toString(36).slice(2, 10);
  const startTime = Date.now();
  // 限流（进程内）：ASR 消耗第三方配额，按 IP 限频；TCB 未必带 IP，取不到时共享桶放宽
  const headers = (event?.headers ?? {}) as Record<string, unknown>;
  let clientIp = 'unknown';
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if ((key === 'x-forwarded-for' || key === 'x-real-ip') && typeof v === 'string' && v.trim()) {
      clientIp = v.split(',')[0].trim();
      break;
    }
  }
  void context;
  if (!allowRate(`asr:ip:${clientIp}`, clientIp === 'unknown' ? 600 : 60)) {
    return { error: '识别请求太频繁，稍等一会儿再试', code: 'RATE_LIMITED', status: 429 };
  }
  const rawBody = event?.body ?? event;
  const body = (typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody) as AsrRequest;
  return handleAsr(body, requestId, startTime);
};

// TCB Node.js 云函数的默认入口名是 index.main，与 mainHandler 指向同一实现。
export const main = mainHandler;

// 供 TCB 控制台部署：导出 mainHandler 作为 HTTP 触发器入口。
// TCB Node.js 运行时约定：导出 mainHandler 即可，无需额外 SDK 初始化。
export default mainHandler;
