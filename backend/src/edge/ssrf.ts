/**
 * 外部能力端点共用的 SSRF 防护 + DoH 解析（Workers / Node 双兼容）。
 *
 * 移植自 functions/ 与 functions-cloud/ 的双份实现，差异只有 DNS 解析层：
 * Deno.resolveDns / node:dns 在 Workers 都不可用（且任务约束禁止 node:dns），
 * 这里统一改走公共 DoH（application/dns-json）。拦截层级与原实现一致：
 *  ① 主机名/字面量（URL 归一化可识别十进制/十六进制/八进制 IP 写法）
 *  ② DNS 解析后 A/AAAA 任一落私网/保留段即拒（防 rebinding；解析失败/无记录时
 *     放行给调用方如实报失败——fetch 二次解析的 TOCTOU 残余风险靠重定向逐跳
 *     复检 + 解析缓存缩短窗口，无法在 fetch API 层彻底消除，如实标注）
 *  ③ 重定向逐跳复检（guardedFetch），防公网地址 302 跳内网。
 *
 * 限流不在本模块：统一走 auth/rate-limit-db 的 DB 版（跨 isolate 共享），
 * 不再用原函数的进程内 Map。
 */

export type FetchImpl = typeof fetch;

/** 是否运行在 Cloudflare Workers（注入 env 或运行时 UA 双判据） */
export function isWorkersRuntime(): boolean {
  if ((globalThis as Record<string, unknown>).__DETECT_ENV__) return true;
  const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent;
  return ua === 'Cloudflare-Workers';
}

export function isPrivateOrReservedIp(ip: string): boolean {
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

export function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

/** 把任意输入（URL / host:port / [v6]:port / 裸 v6 / 异形 IP）归一化为 hostname */
export function normalizeHostname(raw: string): string {
  const v = raw.trim().toLowerCase();
  try {
    const u = new URL(v.includes('://') ? v : `http://${v}`);
    return u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  } catch {
    return v.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  }
}

export function isBlockedHostname(raw: string): boolean {
  const host = normalizeHostname(raw);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  if (isIpLiteral(host)) return isPrivateOrReservedIp(host);
  // 无点单标签名只可能是内网主机名（如 metadata、router），公网诊断用不到
  if (!host.includes('.')) return true;
  return false;
}

// ─── DoH 解析 ────────────────────────────────────────────────────────────────

export const DNS_TYPE = { A: 1, CNAME: 5, MX: 15, TXT: 16, AAAA: 28 } as const;

interface DohSource {
  name: string;
  url: (name: string, type: string) => string;
}

/** 公共 DoH 源（顺序即优先级）：Cloudflare 全球任播、阿里、DNSPod。
 *  Google DoH 在境内不可达，故不纳入（与原 multiprobe 口径一致）。 */
export const DOH_SOURCES: DohSource[] = [
  {
    name: 'Cloudflare DoH',
    url: (name, type) =>
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`,
  },
  {
    name: '阿里 DoH',
    url: (name, type) =>
      `https://dns.alidns.com/resolve?name=${encodeURIComponent(name)}&type=${type}`,
  },
  {
    name: 'DNSPod DoH',
    url: (name, type) =>
      `https://doh.pub/dns-query?name=${encodeURIComponent(name)}&type=${type}`,
  },
];

export interface DohAnswer {
  /** DoH JSON Status：0=NOERROR，3=NXDOMAIN */
  status: number;
  /** 指定类型的 data 列表（CNAME/MX 已剥尾点） */
  records: string[];
  source: string;
}

/** 带超时的 fetch（AbortController 实现，mock fetch 忽略 signal 也不挂死调用方计时） */
export async function fetchWithTimeout(
  fetchImpl: FetchImpl,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 单源 DoH 查询。网络/HTTP/JSON 失败返回 null（与「查无记录」区分：
 * NXDOMAIN 是 status=3 的有效答案，不是失败）。
 */
export async function dohQuerySource(
  source: DohSource,
  name: string,
  type: keyof typeof DNS_TYPE,
  fetchImpl: FetchImpl = fetch,
  timeoutMs = 3000,
): Promise<DohAnswer | null> {
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      source.url(name, type),
      { headers: { accept: 'application/dns-json' } },
      timeoutMs,
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      Status?: number;
      Answer?: Array<{ type: number; data: string }>;
    };
    if (typeof json.Status !== 'number') return null;
    const want = DNS_TYPE[type];
    const records = (json.Answer ?? [])
      .filter((x) => x.type === want && typeof x.data === 'string')
      .map((x) => x.data.replace(/\.$/, ''));
    return { status: json.Status, records, source: source.name };
  } catch {
    return null;
  }
}

/** 多源 DoH 查询：依次尝试，首个有效答案（含 NXDOMAIN）即返回；全失败返回 null。 */
export async function dohQuery(
  name: string,
  type: keyof typeof DNS_TYPE,
  fetchImpl: FetchImpl = fetch,
  timeoutMs = 3000,
): Promise<DohAnswer | null> {
  for (const source of DOH_SOURCES) {
    const ans = await dohQuerySource(source, name, type, fetchImpl, timeoutMs);
    if (ans) return ans;
  }
  return null;
}

const resolvedCheckCache = new Map<string, { at: number; blocked: boolean }>();

/** DNS rebinding 防护：DoH 解析后任一 A/AAAA 落私网/保留段即拦截（结果缓存 60s） */
export async function resolvesToBlocked(
  hostname: string,
  fetchImpl: FetchImpl = fetch,
): Promise<boolean> {
  const host = normalizeHostname(hostname);
  if (isBlockedHostname(host)) return true;
  if (isIpLiteral(host)) return false;
  const hit = resolvedCheckCache.get(host);
  if (hit && Date.now() - hit.at < 60_000) return hit.blocked;
  let blocked = false;
  try {
    const [a, aaaa] = await Promise.all([
      dohQuery(host, 'A', fetchImpl),
      dohQuery(host, 'AAAA', fetchImpl),
    ]);
    const ips = [...(a?.records ?? []), ...(aaaa?.records ?? [])];
    blocked = ips.some((ip) => isPrivateOrReservedIp(ip));
  } catch {
    blocked = false; // 解析不可用时只做字面量+主机名拦截（见文件头局限标注）
  }
  if (resolvedCheckCache.size > 1000) resolvedCheckCache.clear();
  resolvedCheckCache.set(host, { at: Date.now(), blocked });
  return blocked;
}

/** 带重定向逐跳复检的 fetch（仅供用户指定目标的探测使用） */
export async function guardedFetch(
  url: string,
  init: RequestInit = {},
  fetchImpl: FetchImpl = fetch,
): Promise<{ response: Response; finalUrl: string }> {
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new Error('不允许的协议');
    }
    if (await resolvesToBlocked(u.hostname, fetchImpl)) {
      throw new Error('不允许探测内网/保留地址');
    }
    const res = await fetchImpl(current, { ...init, redirect: 'manual' });
    const location = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) {
      return { response: res, finalUrl: current };
    }
    try { await res.body?.cancel(); } catch { /* 忽略 */ }
    current = new URL(location, current).toString();
  }
  throw new Error('重定向次数过多');
}

/** 流式读取并封顶字节数，防目标返回超大响应打爆内存 */
export async function readCapped(res: Response, maxBytes: number): Promise<ArrayBuffer> {
  if (!res.body) {
    const buf = await res.arrayBuffer();
    return buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf;
  }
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
