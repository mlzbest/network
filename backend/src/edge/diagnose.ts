/**
 * 网络分层诊断九项（原 functions/net-diagnose 与承载层版迁入 backend）。
 *
 * 每次调用只跑一个检测项，前端并行发起、独立渲染；响应形状与旧函数一致
 * （{ item, status, summary, detail, durationMs }），前端零改动。
 *
 * 与原实现的差异（平台适配，如实降级不伪造）：
 * - DNS 解析：Deno.resolveDns 不可用，统一改公共 DoH（见 ssrf.ts）；
 *   dnscompare 原为「系统 DNS vs 公共 DoH」，backend 无系统解析器，
 *   改为两公共 DoH 源交叉比对（detail 键名保持 systemDns/publicDns 兼容，
 *   另带 systemDnsSource/publicDnsSource 标明真实来源）。
 * - ports：Cloudflare Workers 的 fetch 只允许一组标准/代理端口，
 *   非标准端口在 Workers 下无法探测——标 filtered + degraded 明示，
 *   不判死为 closed/fail；Node 入口无此限制，照常探测。
 * - 限流：不在本模块，由路由层走 DB 版限流（auth/rate-limit-db）。
 * - ping/route 仍为 HTTP 近似（无 ICMP），与原实现一致。
 */
import {
  DOH_SOURCES,
  dohQuery,
  dohQuerySource,
  fetchWithTimeout,
  guardedFetch,
  isPrivateOrReservedIp,
  isWorkersRuntime,
  readCapped,
  type FetchImpl,
} from './ssrf.js';

export type ItemStatus = 'pass' | 'warn' | 'fail' | 'na';

export interface ItemResult {
  item: string;
  status: ItemStatus;
  summary: string;
  detail: Record<string, unknown>;
  durationMs: number;
}

export interface DiagnoseDeps {
  fetchImpl?: FetchImpl;
  /** 17CE 增强源 token（可选，缺省读 env 由路由层传入） */
  probe17ceToken?: string;
  /** 是否 Workers 运行时（ports 降级判定；缺省自动探测，单测可注入） */
  workersRuntime?: boolean;
}

const ITEM_TIMEOUT_MS = 8000; // 单项最长 8s（路由层再 +2s 兜底）
const PROBE_COUNT = 4; // ping 项探测次数

/** Cloudflare Workers fetch 允许的出站端口（标准 + CF 代理端口集） */
export const WORKERS_ALLOWED_PORTS = [
  80, 443, 8080, 8443, 2052, 2053, 2082, 2083, 2086, 2087, 2095, 2096,
];

export const DIAGNOSE_ITEMS = [
  'ping', 'dns', 'dnscompare', 'ports', 'http', 'tls', 'throughput', 'route', 'multiprobe',
] as const;

// ---------- 通用工具 ----------

export function isIPv4(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

export function extractPort(host: string): number | null {
  const v = stripProtocol(host);
  // [v6]:port 只认右括号后的端口；裸 v6 无端口歧义，一律不剥（末段不是端口）
  const m = v.startsWith('[') ? v.match(/^\[[^\]]+\]:(\d{1,5})$/) : (v.match(/:/g) || []).length >= 2 ? null : v.match(/:(\d{1,5})$/);
  if (!m) return null;
  const p = parseInt(m[1], 10);
  return Number.isFinite(p) && p > 0 && p <= 65535 ? p : null;
}

export function stripPort(host: string): string {
  const v = stripProtocol(host);
  if (v.startsWith('[')) return v.replace(/\]:\d{1,5}$/, ']');
  if ((v.match(/:/g) || []).length >= 2) return v; // 裸 IPv6
  return v.replace(/:\d{1,5}$/, '');
}

function stripProtocol(host: string): string {
  return host.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
}

export function buildProbeUrls(rawHost: string): string[] {
  if (/^https?:\/\//i.test(rawHost)) return [rawHost];
  const bare = stripPort(rawHost);
  const explicitPort = extractPort(rawHost);
  if (explicitPort !== null) {
    return [`http://${bare}:${explicitPort}`, `https://${bare}:${explicitPort}`];
  }
  if (isIPv4(bare)) {
    return [`http://${bare}`, `https://${bare}`, `http://${bare}:8080`];
  }
  return [`https://${bare}`, `http://${bare}`, `http://${bare}:8080`];
}

function ok(item: string, status: ItemStatus, summary: string, detail: Record<string, unknown>, durationMs: number): ItemResult {
  return { item, status, summary, detail, durationMs };
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 超时(${ms}ms)`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface Ctx {
  fetchImpl: FetchImpl;
  probe17ceToken: string;
  workersRuntime: boolean;
}

// ---------- ping 项（HTTP HEAD 多次探测） ----------

async function singleProbe(ctx: Ctx, url: string): Promise<{ ok: boolean; durationMs: number }> {
  const start = Date.now();
  try {
    const { response } = await guardedFetch(url, { method: 'HEAD' }, ctx.fetchImpl);
    try { await response.body?.cancel(); } catch { /* 忽略 */ }
    return { ok: true, durationMs: Date.now() - start };
  } catch {
    return { ok: false, durationMs: Date.now() - start };
  }
}

async function runPing(ctx: Ctx, host: string): Promise<ItemResult> {
  const start = Date.now();
  const candidates = buildProbeUrls(host);
  let reachable: string | null = null;
  for (const url of candidates) {
    const p = await withTimeout(singleProbe(ctx, url), 5000, 'ping-probe').catch(() => ({ ok: false, durationMs: 5000 }));
    if (p.ok) { reachable = url; break; }
  }
  if (!reachable) {
    const detail: Record<string, unknown> = { candidates };
    const explicit = extractPort(host);
    if (ctx.workersRuntime && explicit !== null && !WORKERS_ALLOWED_PORTS.includes(explicit)) {
      detail.limitation = `Cloudflare Workers 不支持探测非标准端口 ${explicit}，该结果不代表目标不可达`;
    }
    return ok('ping', 'fail', '目标不可达或探测失败', detail, Date.now() - start);
  }
  const probes = await Promise.allSettled(
    Array.from({ length: PROBE_COUNT }, () =>
      withTimeout(singleProbe(ctx, reachable as string), 5000, 'ping-probe')),
  );
  const latencies: number[] = [];
  let received = 0;
  for (const p of probes) {
    if (p.status === 'fulfilled' && p.value.ok) {
      received += 1;
      latencies.push(p.value.durationMs);
    }
  }
  const sorted = [...latencies].sort((a, b) => a - b);
  const avg = latencies.length > 0 ? latencies.reduce((s, v) => s + v, 0) / latencies.length : 0;
  const lossRate = ((PROBE_COUNT - received) / PROBE_COUNT) * 100;
  const status: ItemStatus = received === 0 ? 'fail' : lossRate > 0 ? 'warn' : 'pass';
  return ok('ping', status, `平均延迟 ${avg.toFixed(1)}ms，丢包率 ${lossRate.toFixed(0)}%`, {
    resolvedUrl: reachable,
    packetsSent: PROBE_COUNT,
    packetsReceived: received,
    packetLoss: `${Number(lossRate.toFixed(0))}%`,
    min: (sorted[0] ?? 0).toFixed(1),
    avg: avg.toFixed(1),
    max: (sorted[sorted.length - 1] ?? 0).toFixed(1),
  }, Date.now() - start);
}

// ---------- dns 项（nslookup/dig 等价，DoH 实现） ----------

async function runDns(ctx: Ctx, host: string): Promise<ItemResult> {
  const bare = stripPort(host);
  if (isIPv4(bare)) {
    return ok('dns', 'na', '输入为 IP 地址，无需域名解析', { host: bare }, 0);
  }
  const start = Date.now();
  const detail: Record<string, unknown> = { host: bare };
  try {
    const [a, aaaa, cname] = await Promise.all([
      dohQuery(bare, 'A', ctx.fetchImpl),
      dohQuery(bare, 'AAAA', ctx.fetchImpl),
      dohQuery(bare, 'CNAME', ctx.fetchImpl),
    ]);
    const durationMs = Date.now() - start;
    detail.a = a?.records ?? [];
    detail.aaaa = aaaa?.records ?? [];
    detail.cname = cname?.records ?? [];
    detail.multiIp = (a?.records.length ?? 0) > 1; // 多 IP 通常意味着负载均衡/CDN
    detail.source = a?.source ?? aaaa?.source ?? '';
    if (!a && !aaaa) {
      return ok('dns', 'fail', '公共 DNS 查询全部失败，无法判定域名状态', detail, durationMs);
    }
    if ((a?.records.length ?? 0) === 0 && (aaaa?.records.length ?? 0) === 0) {
      const nx = a?.status === 3 || aaaa?.status === 3;
      return ok('dns', 'fail', nx
        ? '域名不存在（NXDOMAIN），可能未注册或已过期'
        : '未解析到任何 A/AAAA 记录，域名可能不存在或已过期', detail, durationMs);
    }
    return ok('dns', 'pass',
      `解析成功：A 记录 ${a?.records.length ?? 0} 条 / AAAA 记录 ${aaaa?.records.length ?? 0} 条`,
      detail, durationMs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return ok('dns', 'fail', `DNS 解析异常: ${message}`, detail, Date.now() - start);
  }
}

// ---------- dnscompare 项（两公共 DoH 源交叉比对） ----------

async function runDnsCompare(ctx: Ctx, host: string): Promise<ItemResult> {
  const bare = stripPort(host);
  if (isIPv4(bare)) {
    return ok('dnscompare', 'na', '输入为 IP 地址，无需 DNS 比对', {}, 0);
  }
  const start = Date.now();
  try {
    // 原实现为「系统 DNS vs 公共 DoH」；backend（尤其 Workers）无系统解析器，
    // 改为 Cloudflare DoH vs 阿里 DoH 两源比对，detail 键名保持兼容并标注来源。
    const [srcA, srcB] = DOH_SOURCES;
    const [ansA, ansB] = await Promise.all([
      dohQuerySource(srcA, bare, 'A', ctx.fetchImpl, 2500),
      dohQuerySource(srcB, bare, 'A', ctx.fetchImpl, 2500),
    ]);
    const ipsA = (ansA?.records ?? []).filter((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x));
    const ipsB = (ansB?.records ?? []).filter((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x));
    const dohError = !ansA && !ansB
      ? '两公共 DNS 源均查询失败'
      : !ansA ? `${srcA.name} 查询失败`
        : !ansB ? `${srcB.name} 查询失败`
          : ansA.status === 3 && ansB.status === 3 ? 'NXDOMAIN（两源均判定域名不存在）'
            : null;
    const durationMs = Date.now() - start;
    const detail = {
      systemDns: ipsA,
      systemDnsSource: srcA.name,
      publicDns: ipsB,
      publicDnsSource: srcB.name,
      dohError,
    };
    if (ipsA.length === 0 && ipsB.length === 0) {
      return ok('dnscompare', 'fail', '两个 DNS 源均无结果，域名大概率不存在', detail, durationMs);
    }
    if ((!ansA || !ansB) && (ipsA.length > 0 || ipsB.length > 0)) {
      return ok('dnscompare', 'warn', `一侧公共 DNS 查询受阻（${dohError}），另一侧结果仅供参考`, detail, durationMs);
    }
    const same = ipsA.slice().sort().join(',') === ipsB.slice().sort().join(',');
    if (same) {
      return ok('dnscompare', 'pass', '两公共 DNS 源解析结果一致，未见劫持迹象', detail, durationMs);
    }
    return ok('dnscompare', 'warn', '两公共 DNS 源结果不一致，可能存在运营商 DNS 调度差异或 CDN 分区域调度', detail, durationMs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return ok('dnscompare', 'fail', `DNS 比对异常: ${message}`, {}, Date.now() - start);
  }
}

// ---------- ports 项（端口连通性矩阵） ----------

interface PortProbe {
  port: number;
  protocol: 'http' | 'https';
  state: 'open' | 'closed' | 'filtered';
  latencyMs: number;
  /** Workers 非标准端口降级标注（未实际探测） */
  degraded?: boolean;
  note?: string;
}

async function probePort(ctx: Ctx, host: string, port: number, protocol: 'http' | 'https'): Promise<PortProbe> {
  if (ctx.workersRuntime && !WORKERS_ALLOWED_PORTS.includes(port)) {
    return {
      port,
      protocol,
      state: 'filtered',
      latencyMs: 0,
      degraded: true,
      note: 'Cloudflare Workers 不支持探测非标准端口，未实际探测',
    };
  }
  const url = `${protocol}://${host}${port === 80 || port === 443 ? '' : `:${port}`}`;
  const start = Date.now();
  try {
    const res = await fetchWithTimeout(ctx.fetchImpl, url, { method: 'HEAD', redirect: 'manual' }, 4000);
    try { await res.body?.cancel(); } catch { /* 忽略 */ }
    return { port, protocol, state: 'open', latencyMs: Date.now() - start };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // 证书错误说明 TLS 握手已完成 → 端口实际是开的
    const certRelated = /certificate|ssl|tls/i.test(msg);
    return { port, protocol, state: certRelated ? 'open' : 'closed', latencyMs: Date.now() - start };
  }
}

async function runPorts(ctx: Ctx, host: string): Promise<ItemResult> {
  const bare = stripPort(host);
  const explicit = extractPort(host);
  const targets: Array<{ port: number; protocol: 'http' | 'https' }> = explicit !== null
    ? [{ port: explicit, protocol: 'http' }, { port: explicit, protocol: 'https' }]
    : [
        { port: 80, protocol: 'http' },
        { port: 443, protocol: 'https' },
        { port: 8080, protocol: 'http' },
        { port: 8443, protocol: 'https' },
      ];
  const start = Date.now();
  const probes = await Promise.all(targets.map((t) => probePort(ctx, bare, t.port, t.protocol)));
  const durationMs = Date.now() - start;
  const openCount = probes.filter((p) => p.state === 'open').length;
  const degraded = probes.filter((p) => p.degraded);
  const anyFiltered = probes.some((p) => p.state === 'filtered');
  const detail: Record<string, unknown> = { probes };
  if (degraded.length > 0) {
    detail.degradedPorts = [...new Set(degraded.map((p) => p.port))];
    detail.limitation = 'Cloudflare Workers 的 fetch 只允许标准/代理端口，非标准端口未实际探测（标 filtered），不代表端口关闭';
  }
  if (openCount === 0) {
    if (degraded.length === probes.length) {
      // 全部被平台降级：不能判死为 fail，如实 warn 明示
      return ok('ports', 'warn',
        `非标准端口 ${[...new Set(degraded.map((p) => p.port))].join('/')} 在 Workers 下无法探测，已降级标注`,
        detail, durationMs);
    }
    return ok('ports', 'fail', '常见端口均不可达：服务未监听或被防火墙拦截', detail, durationMs);
  }
  const status: ItemStatus = anyFiltered || openCount < 2 ? 'warn' : 'pass';
  return ok('ports', status, `开放端口 ${openCount}/${probes.length} 个`, detail, durationMs);
}

// ---------- http 项（curl 等价） ----------

async function runHttp(ctx: Ctx, host: string): Promise<ItemResult> {
  const start = Date.now();
  const candidates = buildProbeUrls(host);
  let lastError = '';
  for (const url of candidates) {
    const t0 = Date.now();
    try {
      const { response: res, finalUrl } = await withTimeout(
        guardedFetch(url, { method: 'GET' }, ctx.fetchImpl),
        ITEM_TIMEOUT_MS, 'http',
      );
      const totalMs = Date.now() - t0;
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { headers[k] = v; });
      try { await res.body?.cancel(); } catch { /* 只需响应头，取消 body 防大响应占用 */ }
      const redirected = finalUrl.replace(/\/$/, '') !== url.replace(/\/$/, '');
      const status: ItemStatus = res.status >= 400 ? 'warn' : 'pass';
      const note = res.status >= 400 ? '（可达但返回客户端/服务端错误，不算链路故障）' : '';
      return ok('http', status, `HTTP ${res.status} ${res.statusText}${note}，总耗时 ${totalMs}ms`, {
        requestUrl: url,
        finalUrl,
        redirected,
        httpVersion: res.headers.get('server') || '',
        statusText: res.statusText,
        timing: { totalMs },
        headers,
      }, Date.now() - start);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  return ok('http', 'fail', `HTTP 请求失败: ${lastError}`, { candidates }, Date.now() - start);
}

// ---------- tls 项（证书检查，best-effort） ----------

async function runTls(ctx: Ctx, host: string): Promise<ItemResult> {
  const bare = stripPort(host);
  const target = `https://${bare}`;
  const start = Date.now();
  try {
    const res = await fetchWithTimeout(
      ctx.fetchImpl, target, { method: 'HEAD', redirect: 'manual' }, ITEM_TIMEOUT_MS,
    );
    try { await res.body?.cancel(); } catch { /* 忽略 */ }
    const durationMs = Date.now() - start;
    // fetch 对自签/过期证书直接抛错，能走到这里说明握手成功且证书链被信任
    const hsts = res.headers.get('strict-transport-security');
    return ok('tls', 'pass', 'TLS 握手成功，证书链受信任', {
      note: '服务端不透出证书明细；如需查看颁发者/到期时间，可在本机执行 openssl s_client -connect 主机:443 -servername 主机',
      hsts: hsts || '(未启用)',
      protocolHint: 'TLS1.2+',
    }, durationMs);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/certificate|ssl|tls|handshake/i.test(msg)) {
      return ok('tls', 'warn', `TLS 证书校验未通过: ${msg}`, { error: msg }, Date.now() - start);
    }
    return ok('tls', 'na', '未能建立 TLS 连接以检查证书（端口不可达或非 HTTPS 服务）', { error: msg }, Date.now() - start);
  }
}

// ---------- throughput 项（下载速率估算） ----------

async function runThroughput(ctx: Ctx, host: string): Promise<ItemResult> {
  const candidates = buildProbeUrls(host);
  const start = Date.now();
  for (const base of candidates) {
    const url = `${base.replace(/\/$/, '')}/favicon.ico`;
    const t0 = Date.now();
    try {
      const { response: res } = await withTimeout(
        guardedFetch(url, {}, ctx.fetchImpl), ITEM_TIMEOUT_MS, 'throughput',
      );
      const buf = await readCapped(res, 2 * 1024 * 1024);
      const ms = Date.now() - t0;
      const bytes = buf.byteLength;
      if (bytes === 0 || ms === 0) continue;
      const kbPerSec = (bytes / 1024) / (ms / 1000);
      return ok('throughput', 'pass', `下行吞吐估算约 ${kbPerSec.toFixed(0)} KB/s（服务器侧视角，样本 ${bytes} 字节）`, {
        sampleUrl: url,
        bytes,
        ms,
        kbPerSec: kbPerSec.toFixed(1),
      }, Date.now() - start);
    } catch {
      // 下一候选
    }
  }
  return ok('throughput', 'fail', '目标不可达，无法估算下载速率', {}, Date.now() - start);
}

// ---------- route 项（traceroute 近似） ----------

async function runRoute(ctx: Ctx, host: string): Promise<ItemResult> {
  const start = Date.now();
  const candidates = buildProbeUrls(host);
  const hops: Array<{ url: string; reachable: boolean; latencyMs: number }> = [];
  let reachable: string | null = null;
  for (const url of candidates) {
    const p = await withTimeout(singleProbe(ctx, url), 5000, 'route-probe')
      .catch(() => ({ ok: false, durationMs: 5000 }));
    hops.push({ url, reachable: p.ok, latencyMs: p.durationMs });
    if (p.ok && !reachable) reachable = url;
  }
  const durationMs = Date.now() - start;
  if (!reachable) {
    return ok('route', 'fail', '所有候选协议/端口均不可达，无法形成路由路径', { hops }, durationMs);
  }
  return ok('route', 'warn', '近似路径（平台无法获取真实逐跳 IP，此处为各候选入口可达性与延迟）', {
    limitation: '服务端无原始套接字，不能发送 ICMP TTL 超时探测；真实 traceroute 请在本机执行',
    reachable,
    hops,
  }, durationMs);
}

// ---------- multiprobe 项（多点拨测对比：第三方拨测 API + 多公共递归 DNS 兜底） ----------

interface DohNode {
  name: string;
  region: string;
  url: string;
}

const DOH_NODES: DohNode[] = [
  { name: 'AliDNS', region: '中国·杭州', url: 'https://dns.alidns.com/resolve?name={host}&type=A' },
  { name: 'DNSPod (腾讯)', region: '中国·深圳', url: 'https://doh.pub/dns-query?name={host}&type=A' },
  { name: 'Cloudflare', region: '全球任播', url: 'https://cloudflare-dns.com/dns-query?name={host}&type=A' },
];

interface IpGeo {
  country?: string;
  region?: string;
  city?: string;
  isp?: string;
  source: string;
}

interface NodeProbeResult {
  node: string;
  region: string;
  ips: string[];
  ipGeo?: Record<string, IpGeo>;
  latencyMs: number;
  error?: string;
}

/** 查询单个 IP 的地理归属：ip.sb 主源，geojs.io 备源；均失败返回 null（不伪造） */
async function lookupIpGeo(ctx: Ctx, ip: string): Promise<IpGeo | null> {
  const sources: Array<{ name: string; url: string; parse: (j: any) => IpGeo | null }> = [
    {
      name: 'ip.sb',
      url: `https://api.ip.sb/geoip/${ip}`,
      parse: (j) => (j && (j.country || j.city)
        ? { country: j.country, region: j.region, city: j.city, isp: j.isp || j.organization, source: 'ip.sb' }
        : null),
    },
    {
      name: 'geojs.io',
      url: `https://get.geojs.io/v1/ip/geo/${ip}.json`,
      parse: (j) => (j && (j.country || j.ip)
        ? { country: j.country, region: j.region, city: j.city, isp: j.organization, source: 'geojs.io' }
        : null),
    },
  ];
  for (const src of sources) {
    try {
      const res = await fetchWithTimeout(ctx.fetchImpl, src.url, {}, 2500);
      if (!res.ok) continue;
      const geo = src.parse(await res.json());
      if (geo) return geo;
    } catch {
      // 单源失败继续下一源
    }
  }
  return null;
}

interface ThirdPartyProbe {
  country: string;
  region: string;
  city: string;
  isp: string;
  dnsIp?: string;
  pingTime?: number;
  lostRate?: number;
  error?: string;
}

interface ThirdPartyResult {
  ok: boolean;
  provider: string;
  probes: ThirdPartyProbe[];
  error?: string;
}

interface GpMeasurement {
  status?: string;
  results?: Array<{
    probe?: { city?: string; country?: string; network?: string };
    result?: {
      resolvedAddress?: string;
      stats?: { avg?: number; loss?: { percentage?: number } };
    };
  }>;
}

/**
 * Globalping 免费多地 Ping（jsDelivr 公益项目，无需任何鉴权）。
 * locations 用 [{ magic: 'Europe', limit: N }]（limit 单独使用会被 API 校验拒绝；
 * worldwide 会命中纯 IPv6 节点报 no_probes_found）。预算约 6s，超时如实报错。
 */
async function probeViaGlobalping(ctx: Ctx, target: string, probeCount: number): Promise<ThirdPartyResult> {
  const start = Date.now();
  try {
    const createRes = await fetchWithTimeout(ctx.fetchImpl, 'https://api.globalping.io/v1/measurements', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'ping',
        target,
        locations: [{ magic: 'Europe', limit: probeCount }],
        measurementOptions: { packets: 4 },
      }),
    }, 3500);
    if (!createRes.ok) {
      const errText = await createRes.text().catch(() => '');
      return { ok: false, provider: 'Globalping', probes: [], error: `创建测量失败 HTTP ${createRes.status} ${errText.slice(0, 120)}` };
    }
    const created = (await createRes.json()) as { id?: string };
    if (!created.id) {
      return { ok: false, provider: 'Globalping', probes: [], error: '创建测量未返回 id' };
    }
    let meas: GpMeasurement | null = null;
    while (Date.now() - start < 6000) {
      await new Promise((r) => setTimeout(r, 1200));
      const res = await fetchWithTimeout(
        ctx.fetchImpl,
        `https://api.globalping.io/v1/measurements/${created.id}?finish=true`,
        {}, 2500,
      );
      const json = (await res.json()) as GpMeasurement;
      if (json.status === 'finished' || json.status === 'failed') { meas = json; break; }
    }
    if (!meas || !Array.isArray(meas.results) || meas.results.length === 0) {
      return { ok: false, provider: 'Globalping', probes: [], error: `测量 ${created.id} 在时限内未完成，请稍后重试` };
    }
    const probes: ThirdPartyProbe[] = [];
    for (const r of meas.results) {
      const stats = r.result?.stats;
      probes.push({
        country: r.probe?.country ?? '',
        region: '',
        city: r.probe?.city ?? '',
        isp: r.probe?.network ?? '',
        dnsIp: r.result?.resolvedAddress,
        pingTime: typeof stats?.avg === 'number' ? stats.avg : undefined,
        lostRate: typeof stats?.loss?.percentage === 'number' ? stats.loss.percentage : undefined,
      });
    }
    return { ok: true, provider: 'Globalping', probes };
  } catch (e) {
    return { ok: false, provider: 'Globalping', probes: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 17CE 云监测 Ping API（v4，需注册 token）。仅在配置 PROBE_17CE_TOKEN 后启用；
 * 失败一律如实上报，不伪造。
 */
async function probeVia17Ce(ctx: Ctx, hostname: string): Promise<ThirdPartyResult> {
  const token = ctx.probe17ceToken;
  if (!token) {
    return { ok: false, provider: '17CE', probes: [], error: '未配置 PROBE_17CE_TOKEN 密钥（17CE 为可选增强源，需注册获取 token）' };
  }
  const start = Date.now();
  try {
    const form = new URLSearchParams({ token, api_pwd: token, domain: hostname, count: '9', type: '1' });
    const createRes = await fetchWithTimeout(ctx.fetchImpl, 'https://api.17ce.com/v4/task/ping', {
      method: 'POST',
      body: form,
      headers: { accept: 'application/json' },
    }, 4000);
    const createText = await createRes.text();
    let created: { retCode?: number; retMsg?: string; data?: { taskid?: string } };
    try {
      created = JSON.parse(createText);
    } catch {
      const snippet = createText.slice(0, 80).replace(/\s+/g, ' ');
      return { ok: false, provider: '17CE', probes: [], error: `创建任务返回非JSON(HTTP ${createRes.status}): ${snippet}` };
    }
    if (created.retCode !== 0 || !created.data?.taskid) {
      return { ok: false, provider: '17CE', probes: [], error: `创建任务失败: ${created.retMsg ?? '未知错误'}(retCode=${created.retCode})` };
    }
    const taskId = created.data.taskid;
    let result: { retCode?: number; data?: unknown } | null = null;
    while (Date.now() - start < 6000) {
      await new Promise((r) => setTimeout(r, 1500));
      const res = await fetchWithTimeout(
        ctx.fetchImpl,
        `https://api.17ce.com/v4/result/ping?task_id=${taskId}&main_frame=1&sub_frame=1`,
        {}, 2500,
      );
      const json = (await res.json()) as { retCode?: number; data?: unknown; retMsg?: string };
      if (json.retCode === 0) { result = json; break; }
      if (json.retCode !== 5) { // 5 = 任务进行中
        return { ok: false, provider: '17CE', probes: [], error: `查询结果失败: ${json.retMsg ?? '未知错误'}(retCode=${json.retCode})` };
      }
    }
    if (!result) {
      return { ok: false, provider: '17CE', probes: [], error: `任务 ${taskId} 在时限内未完成（免费账户限频时常见），请稍后重试` };
    }
    const raw = result.data;
    const rows: unknown[] = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object'
        ? Object.values(raw as Record<string, unknown>).flat()
        : [];
    const probes: ThirdPartyProbe[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const num = (v: unknown): number | undefined => {
        const n = typeof v === 'string' ? parseFloat(v) : typeof v === 'number' ? v : NaN;
        return Number.isFinite(n) ? n : undefined;
      };
      probes.push({
        country: String(r.country ?? ''),
        region: String(r.region ?? r.province ?? ''),
        city: String(r.city ?? ''),
        isp: String(r.isp ?? ''),
        dnsIp: r.dns_ip ? String(r.dns_ip) : undefined,
        pingTime: num(r.ping_time ?? r.avg_time),
        lostRate: num(r.lost_rate),
      });
    }
    if (probes.length === 0) {
      return { ok: false, provider: '17CE', probes: [], error: '任务完成但未解析到探测明细（接口结构可能变更）' };
    }
    return { ok: true, provider: '17CE', probes };
  } catch (e) {
    return { ok: false, provider: '17CE', probes: [], error: e instanceof Error ? e.message : String(e) };
  }
}

async function probeDohNode(ctx: Ctx, node: DohNode, hostname: string): Promise<NodeProbeResult> {
  const url = node.url.replace('{host}', encodeURIComponent(hostname));
  const start = Date.now();
  try {
    const res = await fetchWithTimeout(
      ctx.fetchImpl, url, { headers: { accept: 'application/dns-json' } }, 4000,
    );
    const json = (await res.json()) as {
      Status?: number;
      Answer?: Array<{ type: number; data: string }>;
    };
    const ms = Date.now() - start;
    if (json.Status === 3) {
      return { node: node.name, region: node.region, ips: [], latencyMs: ms, error: 'NXDOMAIN（域名不存在）' };
    }
    if (json.Status !== 0) {
      return { node: node.name, region: node.region, ips: [], latencyMs: ms, error: `Status=${json.Status}` };
    }
    const ips = (json.Answer ?? [])
      .filter((x) => x.type === 1 && /^\d+\.\d+\.\d+\.\d+$/.test(x.data))
      .map((x) => x.data);
    return { node: node.name, region: node.region, ips, latencyMs: ms };
  } catch (e) {
    return {
      node: node.name,
      region: node.region,
      ips: [],
      latencyMs: Date.now() - start,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

function ipPrefix2(ip: string): string {
  return ip.split('.').slice(0, 2).join('.');
}

async function runMultiProbe(ctx: Ctx, host: string): Promise<ItemResult> {
  const bare = stripPort(host);
  if (isIPv4(bare)) {
    return ok('multiprobe', 'na', '输入为 IP 地址，多点拨测不适用（可直接看端口/HTTP 项）', {}, 0);
  }
  const start = Date.now();

  const [gpResult, ceResult, dohResults] = await Promise.all([
    probeViaGlobalping(ctx, bare, 4),
    probeVia17Ce(ctx, bare),
    Promise.all(DOH_NODES.map((n) => probeDohNode(ctx, n, bare))),
  ]);
  let thirdParty: ThirdPartyResult;
  if (ceResult.ok && !gpResult.ok) {
    thirdParty = ceResult;
  } else if (gpResult.ok && ceResult.ok) {
    thirdParty = { ok: true, provider: 'Globalping + 17CE', probes: [...gpResult.probes, ...ceResult.probes] };
  } else {
    thirdParty = gpResult.ok ? gpResult : ceResult.ok ? ceResult : gpResult;
  }

  const success = dohResults.filter((r) => !r.error);
  const allIps = [...new Set(success.flatMap((r) => r.ips))];
  const geoTargets = allIps.filter((ip) => !isPrivateOrReservedIp(ip)).slice(0, 6);
  const geos = await Promise.all(geoTargets.map(async (ip) => [ip, await lookupIpGeo(ctx, ip)] as const));
  const geoMap: Record<string, IpGeo> = {};
  for (const [ip, geo] of geos) {
    if (geo) geoMap[ip] = geo;
  }
  const nodesWithGeo = dohResults.map((r) => {
    const ipGeo: Record<string, IpGeo> = {};
    for (const ip of r.ips) {
      if (geoMap[ip]) ipGeo[ip] = geoMap[ip];
    }
    return Object.keys(ipGeo).length > 0 ? { ...r, ipGeo } : r;
  });

  const durationMs = Date.now() - start;
  const distinctSegments = [...new Set(allIps.map(ipPrefix2))];
  const failedNodes = dohResults.filter((r) => r.error);
  const geoFailedIps = geoTargets.filter((ip) => !geoMap[ip]);

  const ceNote = !ceResult.ok && ctx.probe17ceToken !== ''
    ? `17CE 增强源未生效：${ceResult.error ?? '未知错误'}`
    : null;

  const detail: Record<string, unknown> = {
    source: thirdParty.ok ? (thirdParty.provider.indexOf('17CE') >= 0 ? '17ce' : 'globalping') : 'doh',
    thirdParty,
    nodes: nodesWithGeo,
    uniqueIps: allIps,
    distinctSegments,
    failedNodes: failedNodes.map((r) => `${r.node}: ${r.error}`),
    geoFailedIps,
    ceNote,
  };

  if (thirdParty.ok) {
    const probes = thirdParty.probes;
    const withLatency = probes.filter((p) => p.pingTime !== undefined);
    const lossy = probes.filter((p) => (p.lostRate ?? 0) > 0);
    const regions = [...new Set(probes.map((p) => `${p.region}${p.city ? `·${p.city}` : ''}-${p.isp}`).filter((s) => s.replace(/[-]/g, '') !== ''))];
    const avgAll = withLatency.length > 0
      ? withLatency.reduce((s, p) => s + (p.pingTime as number), 0) / withLatency.length
      : null;
    const summaryParts: string[] = [`${thirdParty.provider} 真实多地拨测：${probes.length} 个探测点`];
    if (avgAll !== null) summaryParts.push(`平均延迟 ${avgAll.toFixed(1)}ms`);
    if (lossy.length > 0) summaryParts.push(`${lossy.length} 个节点有丢包`);
    const status: ItemStatus = lossy.length > 0 || withLatency.length < probes.length ? 'warn' : 'pass';
    detail.regions = regions;
    return ok('multiprobe', status, summaryParts.join('，'), detail, durationMs);
  }

  detail.limitation = `第三方拨测 API 未启用（${thirdParty.error}），以下为公共递归 DNS 地理调度视角`;
  if (success.length === 0) {
    return ok('multiprobe', 'fail', '所有拨测节点均查询失败', detail, durationMs);
  }
  if (failedNodes.length > 0 && success.length === 1) {
    return ok('multiprobe', 'warn', `仅 ${success[0].node} 节点可用，其余节点查询失败，对比结论不完整`, detail, durationMs);
  }
  const geoHint = Object.keys(geoMap).length > 0 ? '（含 IP 地理归属）' : '';
  if (distinctSegments.length <= 1) {
    return ok('multiprobe', 'pass', `${success.length} 个拨测节点返回同一网段 IP，目标未做分区域调度（或为单点服务）${geoHint}`, detail, durationMs);
  }
  return ok('multiprobe', 'pass', `${success.length} 个拨测节点返回 ${distinctSegments.length} 个不同网段，目标存在 CDN/GSLB 分区域调度${geoHint}`, detail, durationMs);
}

// ---------- 入口 ----------

const RUNNERS: Record<string, (ctx: Ctx, host: string) => Promise<ItemResult>> = {
  ping: runPing,
  dns: runDns,
  dnscompare: runDnsCompare,
  ports: runPorts,
  http: runHttp,
  tls: runTls,
  throughput: runThroughput,
  route: runRoute,
  multiprobe: runMultiProbe,
};

export function isDiagnoseItem(item: string): boolean {
  return item in RUNNERS;
}

/** 跑单个诊断项（host 合法性/SSRF/限流由路由层先行校验）。 */
export async function runDiagnoseItem(
  host: string,
  item: string,
  deps: DiagnoseDeps = {},
): Promise<ItemResult> {
  const runner = RUNNERS[item];
  if (!runner) throw new Error(`不支持的检测项: ${item}`);
  const ctx: Ctx = {
    fetchImpl: deps.fetchImpl ?? fetch,
    probe17ceToken: deps.probe17ceToken ?? '',
    workersRuntime: deps.workersRuntime ?? isWorkersRuntime(),
  };
  return withTimeout(runner(ctx, host), ITEM_TIMEOUT_MS + 2000, item);
}
