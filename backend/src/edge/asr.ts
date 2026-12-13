/**
 * 语音转文字 ASR（原 functions/ai-chat 的 asr 分支 + 承载层 asr 迁入 backend）。
 *
 * POST /functions/v1/ai-chat { asr: true, audioUrl } 或 { asr: true, audioBase64, fileName? }
 * → { text }。双供应商：配了 BAIDU_API_KEY+BAIDU_SECRET_KEY 优先百度短语音识别
 * （server_api，JSON+base64，仅 pcm/wav/amr/m4a）；否则 OpenAI 兼容
 * /audio/transcriptions（ASR_BASE_URL/ASR_API_KEY/ASR_MODEL，基址 https 白名单）。
 *
 * 音频来源三路（按序判定）：
 *  1. audioBase64 原生路径：前端直传字节，不经存储下载（仍限 8MB、须登录）。
 *  2. 自有 storage media_url：selfhost 的 /api/storage/public/chat-media/... 路径
 *     （含历史域名/签名 query，域名迁移后旧 URL 也能反解）→ storage 直读
 *     （local/R2），不绕公网下载；R2_PUBLIC_URL 直链同理。
 *  3. 历史 Supabase/Meoo 公开 URL：平台存储域名后缀 + public/chat-media 路径
 *     白名单 + SSRF 防护下载（与原实现同口径，防把本端点当任意 URL 识别代理）。
 * 其余地址一律 400。鉴权与限流由路由层做（JWT + DB 限流）。
 */
import {
  fetchWithTimeout,
  guardedFetch,
  isBlockedHostname,
  readCapped,
  resolvesToBlocked,
  type FetchImpl,
} from './ssrf.js';

export interface AsrConfig {
  baiduApiKey?: string;
  baiduSecretKey?: string;
  asrBaseUrl?: string;
  asrApiKey?: string;
  asrModel?: string;
  /** R2 公开域（直链 media_url 反解用），如 https://pub-xxx.r2.dev */
  r2PublicUrl?: string;
}

export interface AsrDeps {
  config: AsrConfig;
  fetchImpl?: FetchImpl;
  /** 自有 storage 直读（路由层注入 storage.readObject，单测可假造） */
  readOwnObject?: (
    bucket: string,
    path: string,
  ) => Promise<{ buffer: Uint8Array | null; error: Error | null }>;
}

export interface AsrResult {
  status: number;
  body: Record<string, unknown>;
}

const BAIDU_TOKEN_URL = 'https://aip.baidubce.com/oauth/2.0/token';
const BAIDU_ASR_URL = 'https://vop.baidu.com/server_api';
const MAX_BYTES = 8 * 1024 * 1024;
const ALLOWED_BUCKETS = ['chat-media'];

// 通用模型服务商 + ASR 专属厂商域名后缀（ASR_BASE_URL 白名单，与原实现一致）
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

/** 历史平台存储域名后缀（legacy Supabase/Meoo/WorkBuddy 公开 URL 白名单） */
const LEGACY_STORAGE_SUFFIXES = [
  '.database.meoo.xyz', '.supabase.co', '.supabase.in', '.meoo.host',
  '.cloud.workbuddy.link', '.workbuddy.cn',
];
const LEGACY_BUCKET_MARKERS = ['/storage/v1/object/public/', '/storage/object/public/'];

function err(status: number, message: string): AsrResult {
  return { status, body: { error: message } };
}

/** ASR 基址校验：https + 拒裸 IP/内网 + 服务商后缀白名单 */
export function validateAsrBaseUrl(raw: unknown): string | null {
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
  const allowed = ALLOWED_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
  if (!allowed) return null;
  return u.origin + u.pathname.replace(/\/+$/, '');
}

export interface OwnStorageRef {
  bucket: string;
  path: string;
  fileName: string;
}

function cleanObjectPath(rawPath: string): string | null {
  let decoded: string;
  try {
    decoded = rawPath.split('/').map((seg) => decodeURIComponent(seg)).join('/');
  } catch {
    return null;
  }
  const clean = decoded.replace(/^\/+/, '');
  if (!clean || clean.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  return clean;
}

function fileNameOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1) || 'voice.m4a';
  return /\.[a-z0-9]{2,5}$/i.test(base) ? base : `${base}.m4a`;
}

/**
 * 把 selfhost media_url 反解为自有 storage 引用：
 *  - 相对/绝对 URL 的 pathname 命中 /api/storage/public/{bucket}/{path}
 *    （域名不校验：迁移换域后历史 URL 仍可反解；桶白名单 + 登录闸门兜底，
 *     且该路径本就是公开读路径，直读不放大权限）
 *  - R2_PUBLIC_URL 直链：origin 命中且 pathname 为 /{bucket}/{path}
 * 签名 query（exp/sig）直接忽略——直读走 storage 层，不经签名校验；
 * 调用方已过 JWT 闸门，与 compat 公开读的权限面一致（enforce 后如需收紧，
 * 应在此校验签名或消息归属，见部署文档降级说明）。
 */
export function parseOwnStorageRef(raw: unknown, r2PublicUrl?: string): OwnStorageRef | null {
  if (typeof raw !== 'string' || !raw) return null;
  let pathname: string;
  let origin = '';
  try {
    const u = new URL(raw, 'http://placeholder.invalid');
    pathname = u.pathname;
    origin = u.origin;
    // 相对路径时 origin 是占位符，不参与 R2 直链判定
    if (!/^https?:\/\//i.test(raw)) origin = '';
  } catch {
    return null;
  }
  const m = pathname.match(/(?:^|\/)api\/storage\/public\/([^/]+)\/(.+)$/);
  if (m) {
    const bucket = decodeURIComponent(m[1]);
    if (!ALLOWED_BUCKETS.includes(bucket)) return null;
    const path = cleanObjectPath(m[2]);
    if (!path) return null;
    return { bucket, path, fileName: fileNameOf(path) };
  }
  if (r2PublicUrl && origin) {
    try {
      const pub = new URL(r2PublicUrl);
      if (pub.origin === origin) {
        const mm = pathname.match(/^\/([^/]+)\/(.+)$/);
        if (mm && ALLOWED_BUCKETS.includes(decodeURIComponent(mm[1]))) {
          const path = cleanObjectPath(mm[2]);
          if (path) return { bucket: decodeURIComponent(mm[1]), path, fileName: fileNameOf(path) };
        }
      }
    } catch {
      /* R2_PUBLIC_URL 配置非法时忽略直链判定 */
    }
  }
  return null;
}

/**
 * 历史 Supabase 公开 URL 校验：平台存储域名后缀 + public 路径 + chat-media 桶。
 * 两种真实形态都放行：{实例}.database.meoo.xyz 与 mp-api.meoo.host/mp-api/{appId}/...
 * （小程序端落库的 media_url 是后者，只列前者会让存量语音全 400）。
 */
export function validateLegacyAudioUrl(raw: unknown): string | null {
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
  if (!LEGACY_STORAGE_SUFFIXES.some((s) => host.endsWith(s))) return null;
  const marker = LEGACY_BUCKET_MARKERS.find((mk) => u.pathname.includes(mk));
  if (!marker) return null;
  const bucket = u.pathname.slice(u.pathname.indexOf(marker) + marker.length).split('/')[0];
  if (!bucket || !ALLOWED_BUCKETS.includes(bucket)) return null;
  return u.toString();
}

function storageFileName(audioUrl: string): string {
  try {
    const p = new URL(audioUrl).pathname;
    return fileNameOf(decodeURIComponent(p.slice(p.lastIndexOf('/') + 1)));
  } catch {
    return 'voice.m4a';
  }
}

/** 百度 format 仅 pcm/wav/amr/m4a（mp3 会报 err_no=3312） */
export function baiduAudioFormat(container: string): string | null {
  const c = (container || '').toLowerCase().replace(/^\./, '');
  return ['pcm', 'wav', 'amr', 'm4a'].includes(c) ? c : null;
}

/**
 * 用字节内容判定真实格式，不信任扩展名：微信部分安卓机型忽略 format:'m4a'
 * 实际回包 mp3，只按扩展名会把 mp3 假装 m4a 送百度撞无意义错误码。
 */
export function sniffAudioFormat(buf: Uint8Array, fileName: string): { fmt: string; by: string } {
  const b = buf.subarray(0, 12);
  const ascii = (from: number, len: number) =>
    Array.from(b.subarray(from, from + len)).map((x) => String.fromCharCode(x)).join('');
  if (b.length >= 12 && ascii(4, 4) === 'ftyp') return { fmt: 'm4a', by: 'sniff' };
  if (b.length >= 4 && ascii(0, 4) === 'RIFF') return { fmt: 'wav', by: 'sniff' };
  if (b.length >= 6 && ascii(0, 6) === '#!AMR\n') return { fmt: 'amr', by: 'sniff' };
  if (b.length >= 3 && ascii(0, 3) === 'ID3') return { fmt: 'mp3', by: 'sniff' };
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return { fmt: 'mp3', by: 'sniff' };
  const ext = fileName.toLowerCase().match(/\.(pcm|wav|amr|m4a|mp3)$/)?.[1];
  return { fmt: ext ?? '', by: 'extension' };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array | null {
  const clean = b64.replace(/^data:[^;,]*;base64,/, '').replace(/\s/g, '');
  if (!clean || clean.length % 4 === 1 || !/^[A-Za-z0-9+/=_-]+$/.test(clean)) return null;
  try {
    const bin = atob(clean.replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

// 百度 access_token 进程内缓存（有效期 30 天，提前 1 小时视为过期；
// isolate 冷启动丢缓存就重取一次，成本可忽略）
let baiduTokenCache: { token: string; expireAtMs: number } | null = null;

async function getBaiduAccessToken(
  fetchImpl: FetchImpl,
  apiKey: string,
  secretKey: string,
): Promise<string | null> {
  const now = Date.now();
  if (baiduTokenCache && baiduTokenCache.expireAtMs > now) return baiduTokenCache.token;
  const url = `${BAIDU_TOKEN_URL}?grant_type=client_credentials&client_id=${encodeURIComponent(apiKey)}&client_secret=${encodeURIComponent(secretKey)}`;
  try {
    const resp = await fetchWithTimeout(fetchImpl, url, { method: 'POST' }, 8000);
    const data = (await resp.json()) as { access_token?: string; expires_in?: number; error?: string };
    if (!resp.ok || !data.access_token) {
      console.error(`[asr] baidu token failed status=${resp.status} error=${String(data.error ?? '')}`);
      return null;
    }
    const ttlSec = typeof data.expires_in === 'number' ? data.expires_in : 2592000;
    baiduTokenCache = { token: data.access_token, expireAtMs: now + Math.max(60, ttlSec - 3600) * 1000 };
    return baiduTokenCache.token;
  } catch {
    console.error('[asr] baidu token request error');
    return null;
  }
}

/** 单测重置百度 token 缓存（生产不调用） */
export function _resetBaiduTokenCacheForTest(): void {
  baiduTokenCache = null;
}

export async function handleAsr(
  body: Record<string, unknown>,
  deps: AsrDeps,
): Promise<AsrResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const cfg = deps.config;
  const baiduAk = (cfg.baiduApiKey ?? '').trim();
  const baiduSk = (cfg.baiduSecretKey ?? '').trim();
  const useBaidu = Boolean(baiduAk && baiduSk);
  const baseUrl = validateAsrBaseUrl(cfg.asrBaseUrl);
  const openaiKey = (cfg.asrApiKey ?? '').trim();
  const model = (cfg.asrModel ?? '').trim();
  if (!useBaidu && (!baseUrl || !openaiKey || !model)) {
    console.warn(
      `[asr] not configured hasBaidu=${useBaidu} hasBaseUrl=${Boolean(baseUrl)} hasKey=${Boolean(openaiKey)} hasModel=${Boolean(model)}`,
    );
    return err(503, '语音识别服务尚未配置，暂时无法转文字');
  }

  // ── 取音频字节：base64 原生 → 自有 storage 直读 → 历史公开 URL 下载 ──
  let audio: Uint8Array | null = null;
  let fileName = 'voice.m4a';
  const audioBase64 = typeof body.audioBase64 === 'string'
    ? body.audioBase64
    : typeof body.audio_base64 === 'string' ? body.audio_base64 : '';
  const audioUrlRaw = body.audioUrl ?? body.media_url ?? body.mediaUrl;

  if (audioBase64) {
    // base64 膨胀 4/3，先按字符串长度粗拦，避免解码超大载荷
    if (audioBase64.length > Math.ceil((MAX_BYTES + 1) * 4 / 3) + 1024) {
      return err(413, '这段语音太长了，暂时识别不了');
    }
    audio = base64ToBytes(audioBase64);
    if (!audio) return err(400, '音频数据格式不正确');
    const named = typeof body.fileName === 'string' ? body.fileName : '';
    const fmtHint = typeof body.format === 'string' ? body.format.replace(/^\./, '') : '';
    fileName = named ? fileNameOf(named) : fmtHint ? `voice.${fmtHint}` : 'voice.m4a';
  } else {
    const own = parseOwnStorageRef(audioUrlRaw, cfg.r2PublicUrl);
    if (own) {
      fileName = own.fileName;
      if (!deps.readOwnObject) {
        console.error('[asr] own storage reader not injected');
        return err(502, '语音文件读取失败，请稍后重试');
      }
      const { buffer, error } = await deps.readOwnObject(own.bucket, own.path);
      if (error || !buffer) {
        console.warn(`[asr] own storage read failed bucket=${own.bucket} pathTail=${own.path.slice(-48)}`);
        return err(404, '这条语音的文件已经不在了，无法识别');
      }
      audio = buffer;
    } else {
      const legacyUrl = validateLegacyAudioUrl(audioUrlRaw);
      if (!legacyUrl) {
        let echo = 'unparsable';
        try {
          const u = new URL(String(audioUrlRaw ?? ''));
          echo = `${u.hostname}${u.pathname.slice(-48)}`;
        } catch { /* 忽略 */ }
        console.warn(`[asr] rejected audioUrl target=${echo}`);
        return err(400, '音频地址不合法：仅支持识别本应用聊天中已发送的语音');
      }
      fileName = storageFileName(legacyUrl);
      if (await resolvesToBlocked(new URL(legacyUrl).hostname, fetchImpl)) {
        return err(400, '音频地址不合法：仅支持识别本应用聊天中已发送的语音');
      }
      try {
        const { response: dl } = await guardedFetch(
          legacyUrl,
          { signal: AbortSignal.timeout(20_000) },
          fetchImpl,
        );
        if (!dl.ok) {
          if (dl.status === 404 || dl.status === 403 || dl.status === 400) {
            return err(404, '这条语音的文件已经不在了，无法识别');
          }
          console.warn(`[asr] legacy audio download failed status=${dl.status}`);
          return err(502, '语音文件读取失败，请稍后重试');
        }
        const ctype = dl.headers.get('content-type') || '';
        // 网关拿不到对象时可能回 200 + HTML/JSON 错误页，当音频送识别只会得到无意义失败
        if (/text\/html|application\/json|text\/plain/i.test(ctype)) {
          console.warn(`[asr] legacy audio download non-audio ctype=${ctype}`);
          return err(502, '语音文件读取失败，请稍后重试');
        }
        audio = new Uint8Array(await readCapped(dl, MAX_BYTES + 1));
      } catch (e) {
        console.warn('[asr] legacy audio download threw:', e instanceof Error ? e.name : String(e));
        return err(502, '语音文件读取失败，请稍后重试');
      }
    }
  }

  if (!audio || audio.byteLength === 0) return err(400, '语音内容为空');
  if (audio.byteLength > MAX_BYTES) return err(413, '这段语音太长了，暂时识别不了');

  const sniffed = sniffAudioFormat(audio, fileName);
  let text = '';

  if (useBaidu) {
    const fmt = baiduAudioFormat(sniffed.fmt);
    if (!fmt) {
      console.warn(`[asr] baidu unsupported format file=${fileName} realFmt=${sniffed.fmt || 'unknown'} by=${sniffed.by}`);
      return err(415, '这条语音是旧格式录的，暂时识别不了；新发送的语音支持转文字');
    }
    if (await resolvesToBlocked(new URL(BAIDU_ASR_URL).hostname, fetchImpl)) {
      console.error('[asr] baidu upstream resolves to blocked host');
      return err(503, '语音识别服务配置异常，暂时无法转文字');
    }
    const token = await getBaiduAccessToken(fetchImpl, baiduAk, baiduSk);
    if (!token) return err(502, '识别服务鉴权失败，请检查语音识别密钥配置');

    const payload = JSON.stringify({
      format: fmt,
      rate: 16000,
      channel: 1,
      cuid: 'meoo-chat-app',
      token,
      dev_pid: 1537, // 普通话输入法模型（支持标点）
      len: audio.byteLength, // 原始字节数，不是 base64 后长度
      speech: bytesToBase64(audio),
    });
    let upstreamText: string;
    try {
      const upstream = await fetchWithTimeout(fetchImpl, BAIDU_ASR_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      }, 30_000);
      upstreamText = await upstream.text();
    } catch {
      return err(502, '语音识别失败，请稍后重试');
    }
    let parsed: { err_no?: number; err_msg?: string; result?: unknown };
    try {
      parsed = JSON.parse(upstreamText);
    } catch {
      console.error('[asr] baidu bad payload');
      return err(502, '识别结果格式异常，请稍后重试');
    }
    if (parsed.err_no !== 0) {
      console.error(`[asr] baidu err err_no=${parsed.err_no} err_msg=${String(parsed.err_msg ?? '').slice(0, 120)}`);
      if (parsed.err_no === 4 || parsed.err_no === 110 || parsed.err_no === 111) baiduTokenCache = null;
      if (parsed.err_no === 4) return err(429, '识别额度用完了，请联系开发者充值后重试');
      return err(502, '语音识别失败，请稍后重试');
    }
    const arr = Array.isArray(parsed.result) ? parsed.result : [];
    text = arr.filter((x) => typeof x === 'string').join('').trim();
  } else {
    if (await resolvesToBlocked(new URL(baseUrl as string).hostname, fetchImpl)) {
      console.error('[asr] openai upstream resolves to blocked host');
      return err(503, '语音识别服务配置异常，暂时无法转文字');
    }
    const form = new FormData();
    const audioBuf = audio.buffer.slice(
      audio.byteOffset, audio.byteOffset + audio.byteLength,
    ) as ArrayBuffer;
    form.append('file', new Blob([audioBuf]), fileName);
    form.append('model', model);
    let upstream: Response;
    let upstreamText: string;
    try {
      upstream = await fetchWithTimeout(fetchImpl, `${baseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${openaiKey}` },
        body: form,
      }, 30_000);
      upstreamText = await upstream.text();
    } catch {
      return err(502, '语音识别失败，请稍后重试');
    }
    if (!upstream.ok) {
      console.error(`[asr] upstream failed status=${upstream.status}: ${upstreamText.slice(0, 200)}`);
      return err(upstream.status === 429 ? 429 : 502, '语音识别失败，请稍后重试');
    }
    try {
      const parsed = JSON.parse(upstreamText) as { text?: unknown };
      text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
    } catch {
      console.error('[asr] bad upstream payload');
      return err(502, '识别结果格式异常，请稍后重试');
    }
  }

  console.info(`[asr] success via=${useBaidu ? 'baidu' : 'openai'} textLength=${text.length}`);
  return { status: 200, body: { text } };
}
