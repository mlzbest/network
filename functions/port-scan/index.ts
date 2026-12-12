/**
 * Port Scan Edge Function
 *
 * 使用 Deno.connect 探测指定端口的 TCP 连接状态。
 * 部署：edge-runtime deploy --name port-scan
 */

interface PortScanRequest {
  host: string;
  ports?: number[];
}

interface PortResult {
  port: number;
  status: 'open' | 'closed' | 'timeout';
  responseTime?: number;
}

interface PortScanResult {
  host: string;
  ports: PortResult[];
  openCount: number;
  closedCount: number;
}

const DEFAULT_PORTS = [21, 22, 53, 80, 443, 8080, 8443, 3306, 5432, 6379, 27017];
const PORT_TIMEOUT_MS = 2000; // 每个端口超时 2 秒

/** SSRF 收口：拒绝私网/保留地址字面量与 localhost（域名解析到私网的 rebinding 需解析后校验，此处不覆盖） */
function isPrivateOrReservedHost(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/:\d{1,5}$/, '').replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
    || a >= 224;
}

Deno.serve(handleRequest);

async function handleRequest(req: Request): Promise<Response> {
  const functionName = 'port-scan';
  const headers = { 'Content-Type': 'application/json' };

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: '仅支持 POST 请求' }), { status: 405, headers });
  }

  try {
    const { host, ports = DEFAULT_PORTS }: PortScanRequest = await req.json();
    console.info(`[${functionName}] scanning host=${host} ports=${ports.join(',')}`);

    if (!host || typeof host !== 'string') {
      return new Response(JSON.stringify({ error: '缺少 host 参数' }), { status: 400, headers });
    }

    const validPattern = /^[a-zA-Z0-9.\-:]+$/;
    if (!validPattern.test(host)) {
      return new Response(JSON.stringify({ error: '无效的域名或IP格式' }), { status: 400, headers });
    }
    if (isPrivateOrReservedHost(host)) {
      return new Response(JSON.stringify({ error: '不允许探测内网/保留地址' }), { status: 400, headers });
    }

    if (!Array.isArray(ports) || ports.length === 0) {
      return new Response(JSON.stringify({ error: '请提供要扫描的端口列表' }), { status: 400, headers });
    }

    const results: PortResult[] = [];

    for (const port of ports) {
      const result = await probePort(host, port);
      results.push(result);
      await new Promise(r => setTimeout(r, 50));
    }

    const openCount = results.filter(r => r.status === 'open').length;
    const closedCount = results.filter(r => r.status === 'closed' || r.status === 'timeout').length;

    const scanResult: PortScanResult = { host, ports: results, openCount, closedCount };
    console.info(`[${functionName}] scanned ${ports.length} ports, open=${openCount}, closed=${closedCount}`);
    return new Response(JSON.stringify(scanResult), { headers });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[${functionName}] failed: ${message}`);
    return new Response(JSON.stringify({ error: message }), { status: 500, headers });
  }
}

async function probePort(host: string, port: number): Promise<PortResult> {
  const startTime = Date.now();
  try {
    const conn = await Promise.race([
      Deno.connect({ hostname: host, port, transport: 'tcp' }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), PORT_TIMEOUT_MS)
      )
    ]);
    const responseTime = Date.now() - startTime;
    conn.close();
    return { port, status: 'open', responseTime };
  } catch (error) {
    const responseTime = Date.now() - startTime;
    const errName = error instanceof Error ? error.name : 'unknown';
    const errMsg = error instanceof Error ? error.message : '';
    return { 
      port, 
      status: (errName === 'ConnectionRefused' || errName === 'NetworkUnreachable' || errMsg === 'timeout') ? 'closed' : 'timeout',
      responseTime 
    };
  }
}
