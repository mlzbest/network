/**
 * reverse-geocode — 承载层：逆地理编码（高德 Web API 代理）（TCB Node.js 版）
 *
 * 替代旧 `functions/net-diagnose/shared/reverse-geocode.ts`（挂在 net-diagnose 下的
 * 逆地理通道，action='geocode-reverse'）。承载层拆成独立函数。
 *
 * 【为什么必须走服务端代理，不能前端直连】
 * 高德 Web 服务 Key 一旦写进小程序包，任何人反编译都能拿到并盗刷配额。
 * 因此 Key 只存在云函数 Secret 里（AMAP_WEB_KEY），前端只把坐标发过来。
 *
 * 环境变量（必需）：
 *   - AMAP_WEB_KEY：未配置时返回 { error: '未配置地图服务密钥（AMAP_WEB_KEY）' }，
 *     前端据此降级为「只显示坐标」，而不是让用户看到「解析失败」却不知要配什么。
 *
 * ⚠️ 坐标系：高德 Web 服务只接受 **GCJ-02（火星坐标）**。微信 `getLocation` 默认
 *    返回的正是 GCJ-02（`type: 'gcj02'`），因此**不做任何坐标转换**。
 *    若将来改成 `type: 'wgs84'` 取点，必须先转 GCJ-02，否则地名会整体偏移几百米。
 *
 * TCB 入口：mainHandler(event, context)
 * 请求（event 或 event.body）：{ lat: number, lng: number }
 * 响应：{ ok: true, name: string, address: string } | { error: string }
 */

import dns from 'node:dns/promises';

type Json = Record<string, unknown>;

/** 高德 Web 服务逆地理回包（只声明用到的字段） */
interface AmapRegeoResponse {
  /** '1' 表示成功，'0' 表示失败 */
  status?: string;
  /** 失败时的错误说明 */
  info?: string;
  /** 失败时的错误码（10001=Key 无效，10003=日配额超限，10009=Key 与平台不匹配…） */
  infocode?: string;
  regeocode?: {
    /** 结构化地址，如「北京市朝阳区望京街道望京SOHO」 */
    formatted_address?: string;
    addressComponent?: {
      province?: string;
      city?: string | string[];
      district?: string;
      township?: string;
      street?: string;
      streetNumber?: { street?: string; number?: string };
      building?: { name?: string };
      neighborhood?: { name?: string };
    };
    /** 附近的 POI 列表，第一个通常是最贴近的地点名 */
    pois?: Array<{ name?: string; address?: string; distance?: string }>;
  };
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

const AMAP_REVERSE_URL = 'https://restapi.amap.com/v3/geocode/regeo';
const REQUEST_TIMEOUT_MS = 6000;

/** 高德在「直辖市」场景下 city 会返回空数组，统一压成字符串 */
function asText(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (Array.isArray(v)) return v.length > 0 ? String(v[0] ?? '').trim() : '';
  return '';
}

/**
 * 把高德回包压成「地点名 + 地址」两个字段。
 *
 * 【为什么地点名优先取 POI 而不是 addressComponent】
 * 用户看轨迹时想知道的是「这是哪栋楼 / 哪个商场」，而不是「北京市朝阳区」。
 * POI 的 name 正是这个粒度（如「望京SOHO」）；没有 POI 时才退回楼栋/小区名，
 * 再退回街道，最后退回「市 + 区」。
 *
 * ⚠️ 四级兜底必须都写：郊区、高速、海上等位置高德经常不返回 pois，
 *    只取 pois[0] 会让这些点显示成空字符串，看起来像「解析失败」。
 */
function pickNameAndAddress(r: AmapRegeoResponse['regeocode']): { name: string; address: string } {
  const address = String(r?.formatted_address ?? '').trim();
  const comp = r?.addressComponent;
  const poiName = String(r?.pois?.[0]?.name ?? '').trim();
  const building = String(comp?.building?.name ?? '').trim();
  const neighborhood = String(comp?.neighborhood?.name ?? '').trim();
  const street = String(comp?.streetNumber?.street ?? comp?.street ?? '').trim();
  const streetNo = String(comp?.streetNumber?.number ?? '').trim();
  const district = String(comp?.district ?? '').trim();
  const city = asText(comp?.city);

  let name = poiName;
  if (!name) name = building;
  if (!name) name = neighborhood;
  if (!name && street) name = `${street}${streetNo}`;
  if (!name && district) name = `${city}${district}`;
  if (!name) name = address;

  return { name, address: address || name };
}

/** 统一形状：承载层函数返回对象（TCB 事件函数直接 return JSON） */
export type ReverseGeoResult =
  | { ok: true; name: string; address: string }
  | { ok: false; error: string; status?: number };

/**
 * TCB 云函数入口。event 兼容三种形态：
 *  - TCB 事件函数：event 直接是 { lat, lng }
 *  - 网关 HTTP 触发：event.body 是 JSON 字符串
 *  - 网关 HTTP 触发（已解析）：event.body 是对象
 */
export const mainHandler = async (
  event: Record<string, unknown>,
  context?: unknown,
): Promise<ReverseGeoResult> => {
  const functionName = 'reverse-geocode';
  const requestId = crypto.randomUUID().slice(0, 8);
  const startTime = Date.now();

  const rawBody = event?.body ?? event;
  const body = (typeof rawBody === 'string'
    ? JSON.parse(rawBody)
    : rawBody) as { lat?: unknown; lng?: unknown };

  // Number(null)===0 会把缺失坐标误判为 (0,0)，须先排除 null/空串/缺失
  const lat = body?.lat === null || body?.lat === undefined || body?.lat === '' ? NaN : Number(body.lat);
  const lng = body?.lng === null || body?.lng === undefined || body?.lng === '' ? NaN : Number(body.lng);

  // 坐标合法性必须严格校验：非法坐标发给高德会消耗一次配额并返回错误，
  // 而这类错误对排查毫无价值（前端 bug 应该在前端暴露）。
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { ok: false, error: '缺少有效的 lat / lng 参数', status: 400 };
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { ok: false, error: '坐标超出合法范围', status: 400 };
  }

  // 限流（进程内）：逆地理消耗高德配额，按 IP 限频；TCB 未必带 IP，取不到时共享桶放宽。
  // 批量回填是串行逐个调用，60/分钟足够单用户；不要求登录（定位附属信息）。
  const headers = (event?.headers ?? {}) as Record<string, unknown>;
  let clientIp = 'unknown';
  for (const [k, v] of Object.entries(headers)) {
    const hk = k.toLowerCase();
    if ((hk === 'x-forwarded-for' || hk === 'x-real-ip') && typeof v === 'string' && v.trim()) {
      clientIp = v.split(',')[0].trim();
      break;
    }
  }
  void context;
  if (!allowRate(`geocode:ip:${clientIp}`, clientIp === 'unknown' ? 600 : 60)) {
    return { ok: false, error: '地图服务请求过于频繁，请稍后再试', status: 429 };
  }
  // 上游是固定高德域名、无用户 URL；仍做解析后私网校验，防 DNS 污染/rebinding 把 Key 带去内网
  if (await resolvesToBlocked(new URL(AMAP_REVERSE_URL).hostname)) {
    console.error(`[${functionName}] ${requestId} upstream resolves to blocked host`);
    return { ok: false, error: '地图服务配置异常', status: 502 };
  }

  const key = process.env.AMAP_WEB_KEY;
  if (!key) {
    // 501 语义：这是「能力未配置」，不是「服务出错」。
    // 前端据此把文案写成「未配置地图服务」，而不是「解析失败请重试」。
    console.warn(`[${functionName}] ${requestId} 未配置 AMAP_WEB_KEY，跳过解析`);
    return { ok: false, error: '未配置地图服务密钥（AMAP_WEB_KEY）', status: 501 };
  }

  // ⚠️ 高德要求 location 参数顺序是「经度,纬度」（lng,lat），与腾讯地图相反。
  //    写反了不会报错，只会返回一个完全不相干的地名——极难从结果上发现。
  const url =
    `${AMAP_REVERSE_URL}?location=${lng},${lat}&key=${key}` +
    '&extensions=all&radius=200&batch=false';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let payload: AmapRegeoResponse;
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      console.warn(`[${functionName}] ${requestId} 上游 HTTP ${res.status}`);
      return { ok: false, error: `地图服务返回 HTTP ${res.status}`, status: 502 };
    }
    payload = (await res.json()) as AmapRegeoResponse;
  } catch (err) {
    // 与 Edge 版一致：上游异常回结构化 502，不把异常抛给网关变成无文案 500
    console.error(`[${functionName}] ${requestId} upstream failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, error: '地图服务暂时不可用，请稍后重试', status: 502 };
  } finally {
    clearTimeout(timer);
  }

  // 高德用 status='1' 表示成功（注意是字符串），其余为业务错误
  if (String(payload.status) !== '1') {
    const msg = String(payload.info ?? '未知错误');
    const code = String(payload.infocode ?? '');
    console.warn(`[${functionName}] ${requestId} 上游业务错误 infocode=${code} info=${msg}`);
    return { ok: false, error: `地图服务错误: ${msg}(${code})`, status: 502 };
  }

  const { name, address } = pickNameAndAddress(payload.regeocode);
  if (!name) {
    // 坐标合法但高德查不到任何地名（如海上、境外未覆盖区域）。
    // 这不是错误，返回空串让前端退回显示坐标。
    console.info(`[${functionName}] ${requestId} 无地名结果 (${lat}, ${lng})`);
    return { ok: true, name: '', address: '' };
  }

  console.info(
    `[${functionName}] success ${requestId} (${lat}, ${lng}) → ${name} durationMs=${Date.now() - startTime}`,
  );
  return { ok: true, name, address };
};

export const main = mainHandler;
export default mainHandler;
