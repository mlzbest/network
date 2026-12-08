#!/usr/bin/env node
/**
 * 代开发小程序 · 服务器域名配置助手
 *
 * 背景：小程序把「开发权限集」（ID 18）授权给第三方平台后，微信公众平台后台
 * 不再允许自行配置服务器域名，只能由服务商用 authorizer_access_token 调接口。
 *
 * 本脚本封装微信开放平台接口：
 *   - modify_domain_directly（方式二，默认）：无需先把域名登记到第三方平台，
 *     配置后需发布上线才生效。适合本项目的单个自有域名。
 *   - modify_domain（方式一）：需服务商先用 component_access_token 调用
 *     modify_wxa_server_domain 把域名登记到第三方平台白名单，否则发布时会被删除。
 *   - get_effective_domain：查询发布后真正生效的域名列表。
 *   - cgi-bin/component/api_component_token + api_authorizer_token：
 *     用第三方平台长期凭据自动换取 authorizer_access_token（--from-component）。
 *
 * 域名分类：本项目 selfhost 后端把业务 API 与对象存储放在同一个域名下，
 * 因此默认一次把该域名追加到 request / uploadFile / downloadFile 三类：
 *   requestdomain    → Taro.request（数据、鉴权、base64 上传）
 *   uploaddomain     → 预留（当前上传走 Taro.request，未用 uploadFile）
 *   downloaddomain   → Taro.downloadFile（文件预览、头像自愈）与网络图片
 * socket / udp / tcp 不配：selfhost 的 .channel() 是轮询占位，无 WebSocket。
 * 脚本按 get 结果只追加缺失的分类，可安全重复执行（含补齐旧版只配 request 的情况）。
 *
 * 凭证只从环境变量读取，不落盘、不回显。默认 dry-run，必须显式 --apply 才提交。
 * 修改配额：每月 50 次；不要混用多种配置方式。
 *
 * 用法：
 *   WX_AUTHORIZER_ACCESS_TOKEN=<token> node deploy/wechat-domain.mjs --probe
 *   WX_AUTHORIZER_ACCESS_TOKEN=<token> node deploy/wechat-domain.mjs            # 空跑确认请求体
 *   WX_AUTHORIZER_ACCESS_TOKEN=<token> node deploy/wechat-domain.mjs --apply     # 提交 add（三类）
 *   WX_AUTHORIZER_ACCESS_TOKEN=<token> node deploy/wechat-domain.mjs --effective # 查生效域名
 *   WX_AUTHORIZER_ACCESS_TOKEN=<token> node deploy/wechat-domain.mjs --apply --json
 *   ... --from-component                         # 用三件套自动换取短期令牌
 *   ... --mode standard --apply / --scope request --apply
 *
 * --probe 是只读自检（get + get_effective_domain），不修改配置、不消耗每月配额，
 * 用于拿到 token 后第一步确认权限集、当前配置与线上生效状态。
 * 注意：只有 action=add 才会触发 ICP 备案校验（45082），--probe 无法预判备案。
 *
 * --from-component 所需环境变量：
 *   WX_COMPONENT_APPID / WX_COMPONENT_SECRET / WX_COMPONENT_VERIFY_TICKET
 *   WX_AUTHORIZER_APPID / WX_AUTHORIZER_REFRESH_TOKEN
 * component_verify_ticket 由微信每 10 分钟推送到服务商「授权事件接收 URL」，
 * 无法凭空生成，需由持有该接收端的服务商提供最近一次解密后的 ticket。
 *
 * 环境变量 WX_API_BASE 可覆盖 API 根地址（仅用于本地 mock 测试）。
 */

const DEFAULT_BASE = 'https://api.weixin.qq.com';
const DEFAULT_DOMAIN = 'https://api.maolizheng.asia';
const FIELDS = [
  'requestdomain', 'wsrequestdomain', 'uploaddomain',
  'downloaddomain', 'udpdomain', 'tcpdomain',
];
// 同一个域名需要同时出现在多个分类里，见文件头说明。
const DEFAULT_SCOPES = ['requestdomain', 'uploaddomain', 'downloaddomain'];

const COMPONENT_TOKEN_PATH = '/cgi-bin/component/api_component_token';
const AUTHORIZER_TOKEN_PATH = '/cgi-bin/component/api_authorizer_token';
const EFFECTIVE_PATH = '/wxa/get_effective_domain';

const COMPONENT_ENV = {
  appid: 'WX_COMPONENT_APPID',
  secret: 'WX_COMPONENT_SECRET',
  ticket: 'WX_COMPONENT_VERIFY_TICKET',
  authorizerAppid: 'WX_AUTHORIZER_APPID',
  refreshToken: 'WX_AUTHORIZER_REFRESH_TOKEN',
};

// 错误码释义以官方接口文档为准（modifyserverdomaindirectly / modifyserverdomain /
// geteffectiveserverdomain / getComponentAccessToken / getAuthorizerAccessToken）。
// 注意：方式二未备案返回 errcode=45082；no_icp_domain / invalid_requestdomain
// 是方式一 modify_domain 的返回字段，不是方式二的。
const ERR_HINTS = {
  61007: '权限集 18 未授权给该第三方平台，或已被另一家服务商占用（该权限集互斥）',
  40001: 'access_token 无效：确认使用 authorizer_access_token 而非 component_access_token',
  40013: 'AppID 不合法，检查大小写与多余字符',
  40014: 'access_token 不合法或已过期，请让服务商重新换取',
  40125: '第三方平台 appsecret 无效，核对开放平台后台显示值',
  42001: 'access_token 已过期，请让服务商重新换取',
  44002: 'POST 请求体为空（脚本已自动传 {}，若出现需检查代理是否改写请求）',
  45009: '接口调用超过每日限额',
  45082: '域名未完成 ICP 备案（need icp license for the url domain）；第三方托管不是备案豁免',
  48001: '接口未授权，检查第三方平台权限集配置',
  61004: '第三方平台出口 IP 未加入开放平台 IP 白名单',
  61005: 'component_verify_ticket 已过期（每 10 分钟推送一次，请用最近一次解密后的值）',
  61006: 'component_verify_ticket 无效，检查解密结果与推送来源',
  61011: '第三方平台 AppID 无效',
  61014: '该接口必须用 component_access_token 调用，不能用小程序/授权方 token',
  85015: '该账号不是小程序账号，请确认 authorizer 对应的是小程序而非公众号',
  85016: '域名数量超出限制（每类最多 200 个）',
  85017: '没有可修改的域名：输入为空，或域名尚未登记到第三方平台（方式一）',
  85018: '域名没有在第三方平台设置（方式一需先调 modify_wxa_server_domain 登记）',
  85301: '存在不符合域名规则的域名，导致无修改',
  85302: '存在缺少 ICP 备案的域名，导致无修改',
  85303: '同时存在不符合规则与缺少 ICP 备案的域名，导致无修改',
  86100: 'URL 协议头有误（request 合法域名必须是 https://）',
  86101: '不支持把 api.weixin.qq.com 配置为服务器域名',
  86102: '本月域名修改次数已达 50 次上限',
};

let jsonMode = false;
const jsonPayload = { ok: true };

// --json 时 stdout 只保留结构化 JSON，人类可读日志全部转到 stderr。
function log(...args) {
  (jsonMode ? console.error : console.log)(...args);
}

function emitJson() {
  if (jsonMode) console.log(JSON.stringify(jsonPayload, null, 2));
}

function usage() {
  console.log(`用法：WX_AUTHORIZER_ACCESS_TOKEN=<token> node deploy/wechat-domain.mjs [选项]

  --probe              只读自检：查当前配置 + 发布后生效域名，不修改、不消耗配额
  --apply              真实提交（默认 dry-run，只打印请求体）
  --effective          查询「发布后生效」的域名列表，不做修改
  --json               结构化结果输出到 stdout（人类可读日志走 stderr）
  --from-component     用第三方平台长期凭据自动换取 authorizer_access_token
  --mode <mode>        directly（默认，方式二）| standard（方式一）
  --scope <scope>      all（默认：request + uploadFile + downloadFile 三类）
                       | request（仅 requestdomain，兼容旧版操作单）
  --domain <url>       目标合法域名，默认 ${DEFAULT_DOMAIN}
  --token-env <name>   凭证环境变量名，默认 WX_AUTHORIZER_ACCESS_TOKEN
  --base-url <url>     API 根地址，默认 ${DEFAULT_BASE}（也可用 WX_API_BASE）
  -h, --help           显示本帮助

--from-component 需要：WX_COMPONENT_APPID / WX_COMPONENT_SECRET /
  WX_COMPONENT_VERIFY_TICKET / WX_AUTHORIZER_APPID / WX_AUTHORIZER_REFRESH_TOKEN

退出码：0 成功 / 1 接口或调用失败 / 2 参数或凭证缺失`);
}

function parseArgs(argv) {
  const opts = {
    apply: false,
    effective: false,
    probe: false,
    json: false,
    fromComponent: false,
    mode: 'directly',
    scope: 'all',
    domain: DEFAULT_DOMAIN,
    tokenEnv: 'WX_AUTHORIZER_ACCESS_TOKEN',
    base: (process.env.WX_API_BASE || DEFAULT_BASE).replace(/\/$/, ''),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--effective') opts.effective = true;
    else if (a === '--probe') opts.probe = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--from-component') opts.fromComponent = true;
    else if (a === '-h' || a === '--help') { usage(); process.exit(0); }
    else if (['--mode', '--scope', '--domain', '--token-env', '--base-url'].includes(a)) {
      const value = argv[++i];
      if (!value) { console.error(`[wechat-domain] ${a} 缺少取值`); process.exit(2); }
      if (a === '--mode') opts.mode = value;
      if (a === '--scope') opts.scope = value;
      if (a === '--domain') opts.domain = value;
      if (a === '--token-env') opts.tokenEnv = value;
      if (a === '--base-url') opts.base = value.replace(/\/$/, '');
    } else {
      console.error(`[wechat-domain] 未知参数：${a}`);
      process.exit(2);
    }
  }
  if (!['directly', 'standard'].includes(opts.mode)) {
    console.error('[wechat-domain] --mode 只能是 directly 或 standard');
    process.exit(2);
  }
  if (!['all', 'request'].includes(opts.scope)) {
    console.error('[wechat-domain] --scope 只能是 all 或 request');
    process.exit(2);
  }
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(opts.domain)) {
    console.error('[wechat-domain] --domain 必须是 https://域名，不含端口与路径');
    process.exit(2);
  }
  return opts;
}

// token 为 null 时不追加 access_token 查询串（api_component_token 不需要凭证）。
async function call(base, path, token, body) {
  const url = token
    ? `${base}${path}?access_token=${encodeURIComponent(token)}`
    : `${base}${path}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`非 JSON 响应（HTTP ${res.status}）：${text.slice(0, 200)}`);
  }
  return json;
}

function printDomains(label, obj) {
  log(`  ${label}`);
  for (const f of FIELDS) {
    const arr = Array.isArray(obj?.[f]) ? obj[f] : [];
    log(`    ${f.padEnd(16)} ${arr.length ? arr.join(', ') : '(空)'}`);
  }
}

function pickFields(obj) {
  const out = {};
  for (const f of FIELDS) out[f] = Array.isArray(obj?.[f]) ? obj[f] : [];
  return out;
}

/**
 * 方式一 modify_domain 可能在 errcode=0 时仍返回「被拒域名」字段（伪成功）。
 * 方式二 modify_domain_directly 的返回体按官方只有 errcode/errmsg，
 * 未备案走 errcode=45082；这里保留字段检查作为防御，避免混用方式时漏判。
 * 返回 true 表示存在需要当作失败处理的警告。
 */
function printWarnings(res) {
  let bad = false;
  if (Array.isArray(res.no_icp_domain) && res.no_icp_domain.length) {
    console.error(`[wechat-domain] 以下域名未完成 ICP 备案：${res.no_icp_domain.join(', ')}`);
    console.error('[wechat-domain] 第三方托管不是备案豁免，必须先完成域名 ICP 备案。');
    bad = true;
  }
  if (Array.isArray(res.invalid_requestdomain) && res.invalid_requestdomain.length) {
    console.error(`[wechat-domain] 被拒绝的 request 域名：${res.invalid_requestdomain.join(', ')}`);
    bad = true;
  }
  return bad;
}

function fail(res, context = '') {
  const errcode = res.errcode ?? -1;
  const errmsg = res.errmsg ?? '';
  console.error(`[wechat-domain] ${context}接口返回 errcode=${errcode} errmsg=${errmsg}`);
  const hint = ERR_HINTS[errcode];
  if (hint) console.error(`[wechat-domain] 提示：${hint}`);
  printWarnings(res);
  if (jsonMode) {
    jsonPayload.ok = false;
    jsonPayload.error = { context: context || 'api', errcode, errmsg, hint: hint || null };
    emitJson();
  }
  process.exit(1);
}

function readComponentEnv() {
  const out = {};
  for (const [k, name] of Object.entries(COMPONENT_ENV)) {
    out[k] = (process.env[name] || '').trim();
  }
  return out;
}

/**
 * 凭证优先级：
 *   1) 直接给 authorizer_access_token（2 小时有效）——最省事；
 *   2) --from-component：用 component_appid / appsecret / verify_ticket 换
 *      component_access_token，再用 authorizer_refresh_token 换授权方令牌。
 * 凭证只在内存中使用，不写文件、不回显。
 */
async function resolveToken(opts) {
  const direct = (process.env[opts.tokenEnv] || '').trim();
  if (direct && !opts.fromComponent) return { token: direct, source: opts.tokenEnv };

  const c = readComponentEnv();
  const missing = Object.entries(COMPONENT_ENV)
    .filter(([k]) => !c[k]).map(([, name]) => name);

  if (!opts.fromComponent && missing.length) {
    console.error(`[wechat-domain] 缺少凭证：请设置环境变量 ${opts.tokenEnv}（authorizer_access_token）`);
    console.error('[wechat-domain] 该凭证只能由持有权限集 18 的第三方服务商生成。');
    console.error('[wechat-domain] 或改用 --from-component 并配置服务商长期凭据：'
      + Object.values(COMPONENT_ENV).join(' / '));
    process.exit(2);
  }
  if (opts.fromComponent && missing.length) {
    console.error(`[wechat-domain] --from-component 缺少环境变量：${missing.join(' / ')}`);
    console.error('[wechat-domain] component_verify_ticket 由微信每 10 分钟推送到服务商'
      + '「授权事件接收 URL」，需提供最近一次解密后的值。');
    process.exit(2);
  }

  const ct = await call(opts.base, COMPONENT_TOKEN_PATH, null, {
    component_appid: c.appid,
    component_appsecret: c.secret,
    component_verify_ticket: c.ticket,
  });
  if (ct.errcode || !ct.component_access_token) {
    fail({ errcode: ct.errcode ?? -1, errmsg: 'component_access_token 换取失败' }, 'component_token ');
  }
  const at = await call(opts.base, AUTHORIZER_TOKEN_PATH, ct.component_access_token, {
    component_appid: c.appid,
    authorizer_appid: c.authorizerAppid,
    authorizer_refresh_token: c.refreshToken,
  });
  if (at.errcode || !at.authorizer_access_token) {
    fail({ errcode: at.errcode ?? -1, errmsg: 'authorizer_access_token 换取失败' }, 'authorizer_token ');
  }
  return {
    token: at.authorizer_access_token,
    source: 'component',
    expiresIn: at.expires_in,
  };
}

function missingScopes(obj, scopes, domain) {
  return scopes.filter((f) => !(Array.isArray(obj?.[f]) ? obj[f] : []).includes(domain));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  jsonMode = opts.json;
  const { token, source, expiresIn } = await resolveToken(opts);

  const scopes = opts.scope === 'request' ? ['requestdomain'] : DEFAULT_SCOPES;
  const path = opts.mode === 'directly'
    ? '/wxa/modify_domain_directly'
    : '/wxa/modify_domain';

  log(`[wechat-domain] 模式=${opts.mode} 目标=${opts.domain} 分类=${scopes.join(', ')}`);
  log(`[wechat-domain] 端点=${opts.base} 凭证=${source}（尾号 …${token.slice(-4)}）`);
  Object.assign(jsonPayload, {
    mode: opts.mode,
    domain: opts.domain,
    scopes,
    tokenSource: source,
    tokenTail: `…${token.slice(-4)}`,
    expiresIn: expiresIn ?? null,
    base: opts.base,
  });

  if (opts.probe) {
    log('[wechat-domain] 只读自检（不修改配置、不消耗每月配额）');
    const current = await call(opts.base, path, token, { action: 'get' });
    if (current.errcode) fail(current, 'get ');
    printDomains('当前服务器域名配置', current);

    const eff = await call(opts.base, EFFECTIVE_PATH, token, {});
    if (eff.errcode) fail(eff, 'get_effective_domain ');
    printDomains('mp_domain（公众平台配置）', eff.mp_domain);
    printDomains('third_domain（方式一配置）', eff.third_domain);
    printDomains('direct_domain（方式二配置）', eff.direct_domain);
    printDomains('effective_domain（发布后真正生效）★', eff.effective_domain);

    const missingInDirect = missingScopes(eff.direct_domain, scopes, opts.domain);
    const missingInEffective = missingScopes(eff.effective_domain, scopes, opts.domain);
    log(`[wechat-domain] 自检结论：direct_domain 缺失=${missingInDirect.join(', ') || '无'}；`
      + `effective_domain 缺失=${missingInEffective.join(', ') || '无'}`);
    log('[wechat-domain] 提示：备案校验只在 action=add 时触发（45082），只读自检无法预判。');
    if (jsonMode) {
      jsonPayload.probe = {
        current: pickFields(current),
        mp_domain: pickFields(eff.mp_domain),
        third_domain: pickFields(eff.third_domain),
        direct_domain: pickFields(eff.direct_domain),
        effective_domain: pickFields(eff.effective_domain),
        missingInDirect,
        missingInEffective,
      };
    }
    emitJson();
    return;
  }

  if (opts.effective) {
    const res = await call(opts.base, EFFECTIVE_PATH, token, {});
    if (res.errcode) fail(res, 'get_effective_domain ');
    printDomains('mp_domain（公众平台配置）', res.mp_domain);
    printDomains('third_domain（方式一配置）', res.third_domain);
    printDomains('direct_domain（方式二配置）', res.direct_domain);
    printDomains('effective_domain（发布后真正生效）★', res.effective_domain);
    if (jsonMode) {
      jsonPayload.effective = {
        mp_domain: pickFields(res.mp_domain),
        third_domain: pickFields(res.third_domain),
        direct_domain: pickFields(res.direct_domain),
        effective_domain: pickFields(res.effective_domain),
        missingInEffective: missingScopes(res.effective_domain, scopes, opts.domain),
      };
    }
    emitJson();
    return;
  }

  // 先 get：官方要求 add 前先 get，避免重复添加已存在的域名。
  const current = await call(opts.base, path, token, { action: 'get' });
  if (current.errcode) fail(current, 'get ');
  printDomains('当前服务器域名配置', current);

  // 逐类判断：只追加缺失的分类，支持增量补齐旧版只配 request 的情况。
  const missing = missingScopes(current, scopes, opts.domain);
  log(`\n[wechat-domain] 缺失分类：${missing.length ? missing.join(', ') : '无'}`);
  if (jsonMode) {
    jsonPayload.current = pickFields(current);
    jsonPayload.missing = missing;
  }
  if (!missing.length) {
    log(`\n[wechat-domain] ${opts.domain} 已在上述全部分类中，无需修改。`);
    log('[wechat-domain] 用 --effective 确认它是否已在发布后生效列表中。');
    jsonPayload.noChange = true;
    emitJson();
    return;
  }

  const body = { action: 'add' };
  for (const f of FIELDS) body[f] = missing.includes(f) ? [opts.domain] : [];

  log('\n[wechat-domain] 待提交请求体：');
  log(JSON.stringify(body, null, 2));
  if (jsonMode) jsonPayload.requestBody = body;
  if (!opts.apply) {
    log('\n[dry-run] 未实际提交。确认无误后追加 --apply；修改配额每月 50 次。');
    jsonPayload.applied = false;
    emitJson();
    return;
  }

  const res = await call(opts.base, path, token, body);
  if (res.errcode) fail(res, 'add ');
  if (printWarnings(res)) {
    console.error('[wechat-domain] 接口返回 ok 但存在被拒域名，配置未完成，请修复后重试。');
    if (jsonMode) {
      jsonPayload.ok = false;
      jsonPayload.error = { context: 'add', errcode: 0, errmsg: '存在被拒域名' };
      emitJson();
    }
    process.exit(1);
  }
  log(`\n[wechat-domain] 配置成功（errcode=0），本次追加分类：${missing.join(', ')}。`);
  log('[wechat-domain] 注意：域名需发布上线后才真正生效；发布前执行 --effective 核对 effective_domain。');
  if (opts.mode === 'standard') {
    log('[wechat-domain] 方式一：请确认服务商已用 component_access_token 调用');
    log('                modify_wxa_server_domain 把 api.maolizheng.xyz 登记到平台白名单，');
    log('                否则小程序发布时该域名会被删除。');
  }
  log('[wechat-domain] 官方建议不要混用公众平台 / 方式一 / 方式二配置同一小程序域名。');
  if (jsonMode) {
    jsonPayload.applied = true;
    jsonPayload.response = { errcode: res.errcode, errmsg: res.errmsg ?? 'ok' };
    jsonPayload.addedScopes = missing;
  }
  emitJson();
}

main().catch((err) => {
  console.error(`[wechat-domain] 调用失败：${err instanceof Error ? err.message : String(err)}`);
  if (jsonMode) {
    jsonPayload.ok = false;
    jsonPayload.error = { context: 'network', message: String(err) };
    emitJson();
  }
  process.exit(1);
});
