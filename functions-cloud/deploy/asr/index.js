var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// functions-cloud/providers/asr/index.ts
var asr_exports = {};
__export(asr_exports, {
  default: () => asr_default,
  main: () => main,
  mainHandler: () => mainHandler
});
module.exports = __toCommonJS(asr_exports);
var import_promises = __toESM(require("node:dns/promises"));
var baiduTokenCache = null;
var BAIDU_TOKEN_URL = "https://aip.baidubce.com/oauth/2.0/token";
var BAIDU_ASR_URL = "https://vop.baidu.com/server_api";
var OWNED_STORAGE_SUFFIXES = [
  ".cloud.workbuddy.link",
  ".workbuddy.cn",
  ".database.meoo.xyz",
  ".supabase.co",
  ".supabase.in",
  ".meoo.host"
];
var ALLOWED_BUCKETS = ["chat-media"];
var BUCKET_MARKERS = ["/storage/object/public/", "/storage/v1/object/public/"];
var ALLOWED_HOST_SUFFIXES = [
  "deepseek.com",
  "moonshot.cn",
  "moonshotai.com",
  "moonshot.ai",
  "bigmodel.cn",
  "dashscope.aliyuncs.com",
  "aliyuncs.com",
  "openai.com",
  "chatgpt.com",
  "volces.com",
  "siliconflow.cn",
  "minimaxi.com",
  "minimax.io",
  "xaminim.com",
  "apiyi.com",
  "together.ai",
  "fireworks.ai",
  "groq.com",
  "mistral.ai",
  "openrouter.ai",
  "zenmux.ai",
  "aicoder.com.cn",
  "agnes-ai.com",
  "agnes.ai",
  "agnesai.com",
  "agnes-ai.cn",
  "www.agnes-ai.cn",
  "xf-yun.com",
  "azure-api.net",
  "alibabacloud.com",
  "dashscope.cn",
  "baidubce.com",
  "baidu.com"
];
function validateAsrBaseUrl(raw) {
  if (typeof raw !== "string" || !raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (isBlockedHostname(host)) return null;
  const allowed = ALLOWED_HOST_SUFFIXES.some((x) => host === x || host.endsWith(`.${x}`));
  if (!allowed) return null;
  return u.origin + u.pathname.replace(/\/+$/, "");
}
function isPrivateOrReservedIp(ip) {
  const host = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b, c] = [Number(v4[1]), Number(v4[2]), Number(v4[3])];
    if ([a, b, c, Number(v4[4])].some((n) => n > 255)) return true;
    return a === 0 || a === 10 || a === 127 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 169 && b === 254 || a === 100 && b >= 64 && b <= 127 || a === 192 && b === 0 && c === 0 || a === 192 && b === 0 && c === 2 || a === 198 && b === 51 && c === 100 || a === 203 && b === 0 && c === 113 || a >= 224;
  }
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true;
    const mapped = host.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return isPrivateOrReservedIp(mapped[1]);
    const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateOrReservedIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    const first = parseInt(host.split(":")[0] || "0", 16);
    if (Number.isNaN(first)) return true;
    return (first & 65472) === 65152 || (first & 65024) === 64512 || (first & 65280) === 65280 || host.startsWith("2001:db8:") || host === "2001:db8::";
  }
  return false;
}
function isIpLiteral(host) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
}
function normalizeHostname(raw) {
  const v = raw.trim().toLowerCase();
  try {
    const u = new URL(v.includes("://") ? v : `http://${v}`);
    return u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  } catch {
    return v.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  }
}
function isBlockedHostname(raw) {
  const host = normalizeHostname(raw);
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) return true;
  if (isIpLiteral(host)) return isPrivateOrReservedIp(host);
  if (!host.includes(".")) return true;
  return false;
}
async function resolveHostIps(host) {
  const [a, aaaa] = await Promise.all([
    import_promises.default.resolve4(host).catch(() => []),
    import_promises.default.resolve6(host).catch(() => [])
  ]);
  return [...a, ...aaaa];
}
var resolvedCheckCache = /* @__PURE__ */ new Map();
async function resolvesToBlocked(hostname) {
  const host = normalizeHostname(hostname);
  if (isBlockedHostname(host)) return true;
  if (isIpLiteral(host)) return false;
  const hit = resolvedCheckCache.get(host);
  if (hit && Date.now() - hit.at < 6e4) return hit.blocked;
  let blocked = false;
  try {
    const ips = await Promise.race([
      resolveHostIps(host),
      new Promise((resolve) => setTimeout(() => resolve([]), 3e3))
    ]);
    blocked = ips.some((ip) => isPrivateOrReservedIp(ip));
  } catch {
    blocked = false;
  }
  if (resolvedCheckCache.size > 1e3) resolvedCheckCache.clear();
  resolvedCheckCache.set(host, { at: Date.now(), blocked });
  return blocked;
}
async function guardedFetch(url, init = {}) {
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    const u = new URL(current);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new Error("\u4E0D\u5141\u8BB8\u7684\u534F\u8BAE");
    }
    if (await resolvesToBlocked(u.hostname)) {
      throw new Error("\u4E0D\u5141\u8BB8\u63A2\u6D4B\u5185\u7F51/\u4FDD\u7559\u5730\u5740");
    }
    const res = await fetch(current, { ...init, redirect: "manual" });
    const location = res.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) {
      return { response: res, finalUrl: current };
    }
    try {
      await res.body?.cancel();
    } catch {
    }
    current = new URL(location, current).toString();
  }
  throw new Error("\u91CD\u5B9A\u5411\u6B21\u6570\u8FC7\u591A");
}
var rateHits = /* @__PURE__ */ new Map();
function allowRate(key, max, windowMs = 6e4) {
  const now = Date.now();
  if (rateHits.size > 1e4) rateHits.clear();
  const list = (rateHits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (list.length >= max) {
    rateHits.set(key, list);
    return false;
  }
  list.push(now);
  rateHits.set(key, list);
  return true;
}
async function readCapped(res, maxBytes) {
  if (!res.body) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (total <= maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  try {
    await reader.cancel();
  } catch {
  }
  const out = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const c of chunks) {
    if (offset >= out.byteLength) break;
    out.set(c.subarray(0, out.byteLength - offset), offset);
    offset += c.byteLength;
  }
  return out.buffer;
}
function validateAudioUrl(raw) {
  if (typeof raw !== "string" || !raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase();
  if (isBlockedHostname(host)) return null;
  if (!OWNED_STORAGE_SUFFIXES.some((x) => host.endsWith(x))) return null;
  const marker = BUCKET_MARKERS.find((m) => u.pathname.includes(m));
  if (!marker) return null;
  const bucket = u.pathname.slice(u.pathname.indexOf(marker) + marker.length).split("/")[0];
  if (!bucket || !ALLOWED_BUCKETS.includes(bucket)) return null;
  return u.toString();
}
function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(
      null,
      Array.from(bytes.subarray(i, i + CHUNK))
    );
  }
  return Buffer.from(binary, "binary").toString("base64");
}
function baiduAudioFormat(container) {
  const c = (container || "").toLowerCase().replace(/^\./, "");
  return ["pcm", "wav", "amr", "m4a"].includes(c) ? c : null;
}
function sniffAudioFormat(buf, fileName) {
  const b = new Uint8Array(buf.byteLength >= 12 ? buf.slice(0, 12) : buf);
  const ascii = (from, len) => Array.from(b.subarray(from, from + len)).map((x) => String.fromCharCode(x)).join("");
  if (b.length >= 12 && ascii(4, 4) === "ftyp") return { fmt: "m4a", by: "sniff" };
  if (b.length >= 4 && ascii(0, 4) === "RIFF") return { fmt: "wav", by: "sniff" };
  if (b.length >= 6 && ascii(0, 6) === "#!AMR\n") return { fmt: "amr", by: "sniff" };
  if (b.length >= 3 && ascii(0, 3) === "ID3") return { fmt: "mp3", by: "sniff" };
  if (b.length >= 2 && b[0] === 255 && (b[1] & 224) === 224) return { fmt: "mp3", by: "sniff" };
  const ext = fileName.toLowerCase().match(/\.(pcm|wav|amr|m4a|mp3)$/)?.[1];
  return { fmt: ext ?? "", by: "extension" };
}
function storageFileName(audioUrl) {
  try {
    const p = new URL(audioUrl).pathname;
    const base = decodeURIComponent(p.slice(p.lastIndexOf("/") + 1)) || "voice.m4a";
    return /\.[a-z0-9]{2,5}$/i.test(base) ? base : `${base}.m4a`;
  } catch {
    return "voice.m4a";
  }
}
async function getBaiduAccessToken(apiKey, secretKey, requestId) {
  const now = Date.now();
  if (baiduTokenCache && baiduTokenCache.expireAtMs > now) return baiduTokenCache.token;
  const url = `${BAIDU_TOKEN_URL}?grant_type=client_credentials&client_id=${encodeURIComponent(apiKey)}&client_secret=${encodeURIComponent(secretKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8e3);
  try {
    const resp = await fetch(url, { method: "POST", signal: controller.signal });
    const data = await resp.json();
    if (!resp.ok || !data.access_token) {
      console.error(`[asr-provider] baidu token failed ${requestId} status=${resp.status} error=${String(data.error ?? "")}`);
      return null;
    }
    const ttlSec = typeof data.expires_in === "number" ? data.expires_in : 2592e3;
    baiduTokenCache = { token: data.access_token, expireAtMs: now + Math.max(60, ttlSec - 3600) * 1e3 };
    console.info(`[asr-provider] baidu token ok ${requestId} ttlSec=${ttlSec}`);
    return baiduTokenCache.token;
  } catch {
    console.error(`[asr-provider] baidu token request error ${requestId}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
async function handleAsr(body, requestId, startTime) {
  const audioUrl = validateAudioUrl(body?.audioUrl);
  if (!audioUrl) {
    let echo = "unparsable";
    try {
      const u = new URL(String(body?.audioUrl ?? ""));
      echo = `${u.hostname}${u.pathname.slice(-48)}`;
    } catch {
    }
    console.warn(`[asr-provider] rejected audioUrl ${requestId} target=${echo}`);
    return { error: "\u97F3\u9891\u5730\u5740\u4E0D\u5408\u6CD5\uFF1A\u4EC5\u652F\u6301\u8BC6\u522B\u672C\u5E94\u7528\u804A\u5929\u4E2D\u5DF2\u53D1\u9001\u7684\u8BED\u97F3", code: "BAD_AUDIO_URL", status: 400 };
  }
  const baiduAk = (process.env.BAIDU_API_KEY || "").trim();
  const baiduSk = (process.env.BAIDU_SECRET_KEY || "").trim();
  const useBaidu = Boolean(baiduAk && baiduSk);
  const openaiKey = (process.env.ASR_API_KEY || "").trim();
  const model = (process.env.ASR_MODEL || "").trim();
  const asrBaseUrl = validateAsrBaseUrl(process.env.ASR_BASE_URL) || "";
  if (!useBaidu && (!asrBaseUrl || !openaiKey || !model)) {
    console.warn(`[asr-provider] not configured ${requestId} hasBaidu=${useBaidu} hasOpenai=${Boolean(asrBaseUrl && openaiKey && model)}`);
    return {
      error: "\u8BED\u97F3\u8BC6\u522B\u670D\u52A1\u5C1A\u672A\u914D\u7F6E\uFF0C\u6682\u65F6\u65E0\u6CD5\u8F6C\u6587\u5B57",
      code: "ASR_NOT_CONFIGURED",
      status: 503
    };
  }
  if (await resolvesToBlocked(new URL(audioUrl).hostname)) {
    return { error: "\u97F3\u9891\u5730\u5740\u4E0D\u5408\u6CD5\uFF1A\u4EC5\u652F\u6301\u8BC6\u522B\u672C\u5E94\u7528\u804A\u5929\u4E2D\u5DF2\u53D1\u9001\u7684\u8BED\u97F3", code: "BAD_AUDIO_URL", status: 400 };
  }
  const upstreamHost = useBaidu ? new URL(BAIDU_ASR_URL).hostname : new URL(asrBaseUrl).hostname;
  if (await resolvesToBlocked(upstreamHost)) {
    console.error(`[asr-provider] upstream resolves to blocked host ${requestId}`);
    return { error: "\u8BED\u97F3\u8BC6\u522B\u670D\u52A1\u914D\u7F6E\u5F02\u5E38\uFF0C\u6682\u65F6\u65E0\u6CD5\u8F6C\u6587\u5B57", code: "ASR_NOT_CONFIGURED", status: 503 };
  }
  const MAX_BYTES = 8 * 1024 * 1024;
  const dlController = new AbortController();
  const dlTimer = setTimeout(() => dlController.abort(), 2e4);
  let audioBuf = null;
  try {
    const { response: dl } = await guardedFetch(audioUrl, { signal: dlController.signal });
    if (!dl.ok) {
      if (dl.status === 404 || dl.status === 403 || dl.status === 400) {
        return { error: "\u8FD9\u6761\u8BED\u97F3\u7684\u6587\u4EF6\u5DF2\u7ECF\u4E0D\u5728\u4E86\uFF0C\u65E0\u6CD5\u8BC6\u522B", code: "AUDIO_NOT_FOUND", status: 404 };
      }
      return { error: "\u8BED\u97F3\u6587\u4EF6\u8BFB\u53D6\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5", code: "DOWNLOAD_FAILED", status: 502 };
    }
    const ctype = dl.headers.get("content-type") || "";
    if (/text\/html|application\/json|text\/plain/i.test(ctype)) {
      return { error: "\u8BED\u97F3\u6587\u4EF6\u8BFB\u53D6\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5", code: "DOWNLOAD_FAILED", status: 502 };
    }
    audioBuf = await readCapped(dl, MAX_BYTES + 1);
  } catch {
    return { error: "\u8BED\u97F3\u6587\u4EF6\u8BFB\u53D6\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5", code: "DOWNLOAD_FAILED", status: 502 };
  } finally {
    clearTimeout(dlTimer);
  }
  if (!audioBuf || audioBuf.byteLength === 0) {
    return { error: "\u8BED\u97F3\u5185\u5BB9\u4E3A\u7A7A", code: "EMPTY_AUDIO", status: 400 };
  }
  if (audioBuf.byteLength > MAX_BYTES) {
    return { error: "\u8FD9\u6BB5\u8BED\u97F3\u592A\u957F\u4E86\uFF0C\u6682\u65F6\u8BC6\u522B\u4E0D\u4E86", code: "AUDIO_TOO_LONG", status: 413 };
  }
  const fileName = storageFileName(audioUrl);
  const sniffed = sniffAudioFormat(audioBuf, fileName);
  console.info(
    `[asr-provider] audio resolved ${requestId} name=${fileName} realFmt=${sniffed.fmt || "unknown"} by=${sniffed.by}`
  );
  let text = "";
  if (useBaidu) {
    const fmt = baiduAudioFormat(sniffed.fmt);
    if (!fmt) {
      return {
        error: "\u8FD9\u6761\u8BED\u97F3\u662F\u65E7\u683C\u5F0F\u5F55\u7684\uFF0C\u6682\u65F6\u8BC6\u522B\u4E0D\u4E86\uFF1B\u65B0\u53D1\u9001\u7684\u8BED\u97F3\u652F\u6301\u8F6C\u6587\u5B57",
        code: "UNSUPPORTED_FORMAT",
        status: 415
      };
    }
    const token = await getBaiduAccessToken(baiduAk, baiduSk, requestId);
    if (!token) {
      return { error: "\u8BC6\u522B\u670D\u52A1\u9274\u6743\u5931\u8D25\uFF0C\u8BF7\u68C0\u67E5\u8BED\u97F3\u8BC6\u522B\u5BC6\u94A5\u914D\u7F6E", code: "AUTH_FAILED", status: 502 };
    }
    const payload = JSON.stringify({
      format: fmt,
      rate: 16e3,
      channel: 1,
      cuid: "network-chat-app",
      token,
      dev_pid: 1537,
      len: audioBuf.byteLength,
      speech: arrayBufferToBase64(audioBuf)
    });
    const upstream = await fetch(BAIDU_ASR_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload
    });
    const upstreamText = await upstream.text();
    let parsed;
    try {
      parsed = JSON.parse(upstreamText);
    } catch {
      return { error: "\u8BC6\u522B\u7ED3\u679C\u683C\u5F0F\u5F02\u5E38\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5", code: "BAD_UPSTREAM", status: 502 };
    }
    if (parsed.err_no !== 0) {
      if (parsed.err_no === 4 || parsed.err_no === 110 || parsed.err_no === 111) baiduTokenCache = null;
      if (parsed.err_no === 4) {
        return { error: "\u8BC6\u522B\u989D\u5EA6\u7528\u5B8C\u4E86\uFF0C\u8BF7\u8054\u7CFB\u5F00\u53D1\u8005\u5145\u503C\u540E\u91CD\u8BD5", code: "QUOTA_EXHAUSTED", status: 429 };
      }
      return { error: "\u8BED\u97F3\u8BC6\u522B\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5", code: "UPSTREAM_FAILED", status: 502 };
    }
    const arr = Array.isArray(parsed.result) ? parsed.result : [];
    text = arr.filter((x) => typeof x === "string").join("").trim();
  } else {
    const form = new FormData();
    form.append("file", new Blob([audioBuf]), fileName);
    form.append("model", model);
    const upstream = await fetch(`${asrBaseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${openaiKey}` },
      body: form
    });
    if (!upstream.ok) {
      return {
        error: "\u8BED\u97F3\u8BC6\u522B\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5",
        code: upstream.status === 429 ? "RATE_LIMITED" : "UPSTREAM_FAILED",
        status: upstream.status === 429 ? 429 : 502
      };
    }
    try {
      const parsed = await upstream.json();
      text = typeof parsed.text === "string" ? parsed.text.trim() : "";
    } catch {
      return { error: "\u8BC6\u522B\u7ED3\u679C\u683C\u5F0F\u5F02\u5E38\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5", code: "BAD_UPSTREAM", status: 502 };
    }
  }
  console.info(
    `[asr-provider] success ${requestId} via=${useBaidu ? "baidu" : "openai"} textLength=${text.length} durationMs=${Date.now() - startTime}`
  );
  return { text };
}
var mainHandler = async (event, context) => {
  const requestId = crypto.randomUUID().slice(0, 8);
  const startTime = Date.now();
  const headers = event?.headers ?? {};
  let clientIp = "unknown";
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if ((key === "x-forwarded-for" || key === "x-real-ip") && typeof v === "string" && v.trim()) {
      clientIp = v.split(",")[0].trim();
      break;
    }
  }
  if (!allowRate(`asr:ip:${clientIp}`, clientIp === "unknown" ? 600 : 60)) {
    return { error: "\u8BC6\u522B\u8BF7\u6C42\u592A\u9891\u7E41\uFF0C\u7A0D\u7B49\u4E00\u4F1A\u513F\u518D\u8BD5", code: "RATE_LIMITED", status: 429 };
  }
  const rawBody = event?.body ?? event;
  const body = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody;
  return handleAsr(body, requestId, startTime);
};
var main = mainHandler;
var asr_default = mainHandler;
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  main,
  mainHandler
});
