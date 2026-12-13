/**
 * 逆地理编码（坐标 → 地名/地址），原 net-diagnose 的 geocode-reverse 通道迁入。
 *
 * 高德 Web 服务 Key 只存在服务端 env（AMAP_WEB_KEY），前端只发坐标——
 * Key 打进小程序包会被反编译盗刷配额。未配置返回 501，前端据此降级显示坐标。
 *
 * 请求：POST { action: 'geocode-reverse', lat, lng }（挂 /functions/v1/net-diagnose）
 * 响应：{ ok: true, name, address } | { ok: false, error }
 *
 * ⚠️ 坐标系：高德只接受 GCJ-02，微信 getLocation 默认正是 GCJ-02，不做转换。
 * 限流由路由层走 DB 版（消耗高德配额，按 IP 限频，不要求登录，与原实现一致）。
 */
import { fetchWithTimeout, resolvesToBlocked, type FetchImpl } from './ssrf.js';

export interface GeocodeDeps {
  apiKey?: string;
  fetchImpl?: FetchImpl;
}

export interface GeocodeResult {
  status: number;
  body: Record<string, unknown>;
}

const AMAP_REVERSE_URL = 'https://restapi.amap.com/v3/geocode/regeo';
const REQUEST_TIMEOUT_MS = 6000;

interface AmapRegeoResponse {
  status?: string;
  info?: string;
  infocode?: string;
  regeocode?: {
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
    pois?: Array<{ name?: string; address?: string; distance?: string }>;
  };
}

/** 高德在「直辖市」场景下 city 会返回空数组，统一压成字符串 */
function asText(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (Array.isArray(v)) return v.length > 0 ? String(v[0] ?? '').trim() : '';
  return '';
}

/**
 * 把高德回包压成「地点名 + 地址」：POI 名优先（用户想知道是哪栋楼/商场），
 * 四级兜底 楼栋/小区 → 街道 → 市+区 → 结构化地址，郊区/海上无 POI 时不返回空。
 */
export function pickNameAndAddress(
  r: AmapRegeoResponse['regeocode'],
): { name: string; address: string } {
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

export async function reverseGeocode(
  latRaw: unknown,
  lngRaw: unknown,
  deps: GeocodeDeps = {},
): Promise<GeocodeResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const lat = latRaw === null || latRaw === undefined || latRaw === '' ? NaN : Number(latRaw);
  const lng = lngRaw === null || lngRaw === undefined || lngRaw === '' ? NaN : Number(lngRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { status: 400, body: { ok: false, error: '缺少有效的 lat / lng 参数' } };
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { status: 400, body: { ok: false, error: '坐标超出合法范围' } };
  }

  const key = (deps.apiKey ?? '').trim();
  if (!key) {
    // 501 而不是 500：这是「能力未配置」，前端据此提示配 Key 而非「解析失败重试」
    return { status: 501, body: { ok: false, error: '未配置地图服务密钥（AMAP_WEB_KEY）' } };
  }

  // 上游固定高德域名；解析后私网校验防 DNS 污染/rebinding（与原实现一致）
  if (await resolvesToBlocked(new URL(AMAP_REVERSE_URL).hostname, fetchImpl)) {
    console.error('[reverse-geocode] upstream resolves to blocked host');
    return { status: 502, body: { ok: false, error: '地图服务配置异常' } };
  }

  // ⚠️ 高德 location 顺序是「经度,纬度」（lng,lat），写反不报错只回错地名
  const url =
    `${AMAP_REVERSE_URL}?location=${lng},${lat}&key=${encodeURIComponent(key)}` +
    '&extensions=all&radius=200&batch=false';
  let payload: AmapRegeoResponse;
  try {
    const res = await fetchWithTimeout(fetchImpl, url, {}, REQUEST_TIMEOUT_MS);
    if (!res.ok) {
      console.warn(`[reverse-geocode] upstream HTTP ${res.status}`);
      return { status: 502, body: { ok: false, error: `地图服务返回 HTTP ${res.status}` } };
    }
    payload = (await res.json()) as AmapRegeoResponse;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[reverse-geocode] failed: ${message}`);
    return { status: 502, body: { ok: false, error: '地图服务请求失败，请稍后重试' } };
  }

  if (String(payload.status) !== '1') {
    const msg = String(payload.info ?? '未知错误');
    const code = String(payload.infocode ?? '');
    console.warn(`[reverse-geocode] upstream business error infocode=${code} info=${msg}`);
    return { status: 502, body: { ok: false, error: `地图服务错误: ${msg}(${code})` } };
  }

  const { name, address } = pickNameAndAddress(payload.regeocode);
  // 坐标合法但查不到地名（海上/境外未覆盖）不是错误，空串让前端退回显示坐标
  return { status: 200, body: { ok: true, name, address } };
}
