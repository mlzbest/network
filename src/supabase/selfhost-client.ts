/**
 * 自建后端客户端适配器（selfhost）。
 *
 * 提供与 `@supabase/supabase-js` 高度兼容的调用面：`.from().select/insert/upsert/update/delete`
 * 链式构造器（可 await）、`.rpc()`、`.auth.*`、`.storage.*`、`.channel()`。
 * 业务代码（15+ 文件）无需逐处改写，只需把 `VITE_AUTH_BACKEND` 设为 `selfhost`，
 * 底层即从 Meoo Cloud 网关切到本地 Node + Postgres 后端。
 *
 * 实时（Realtime）：自建后端用 Socket.IO 推送，但本适配器第一版把 `.channel()` 实现为
 * 「主动失败」占位——subscribe 回调收到 'TIMED_OUT'，触发应用已有的轮询兜底
 * （`realtimeOkRef`），聊天实时性由轮询保证。后续版本可接入 socket.io-client 升级为真实时。
 */
import Taro from '@tarojs/taro';

const BASE: string =
  (import.meta.env.VITE_SELFHOST_API_BASE as string | undefined)?.replace(/\/+$/, '') ||
  'http://localhost:4000';

const TOKEN_KEY = 'selfhost_auth_token';
const UID_KEY = 'selfhost_auth_uid';

// ─── token 存取（Taro 存储，web/小程序通用）──────────────────────────────────
export function getSelfhostToken(): string {
  try {
    return (Taro.getStorageSync(TOKEN_KEY) as string) || '';
  } catch {
    return '';
  }
}
function setToken(t: string, uid?: string) {
  try {
    Taro.setStorageSync(TOKEN_KEY, t);
    if (uid) Taro.setStorageSync(UID_KEY, uid);
  } catch {
    /* ignore */
  }
}
function clearToken() {
  try {
    Taro.removeStorageSync(TOKEN_KEY);
    Taro.removeStorageSync(UID_KEY);
  } catch {
    /* ignore */
  }
}

// ─── 轻量 fetch 封装 ─────────────────────────────────────────────────────────
async function shFetch<T = any>(
  path: string,
  body?: unknown,
  method: 'GET' | 'POST' = 'POST',
): Promise<{
  data: T | null;
  error: { message: string; status?: number; code?: string } | null;
  count: number | null;
}> {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = getSelfhostToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
    // 15s 超时：弱网/断网时请求不能无限挂起（此前无 timeout，loading 可转到天荒地老）。
    // Taro.request 的 timeout 单位 ms，超时走 catch 分支返回 error，调用方已有失败处理。
    const res = await Taro.request({
      url: `${BASE}${path}`,
      method: method as any,
      header: headers,
      data: body as any,
      timeout: 15000,
    });
    const payload = (res.data ?? {}) as any;
    if (res.statusCode >= 400) {
      // error 可能是字符串（路由层）或 {message, code}（query-engine）；
      // code 必须透传：前端靠 23505 做唯一冲突幂等。
      const rawErr = payload?.error;
      return {
        data: null,
        error: {
          message: (typeof rawErr === 'string' ? rawErr : rawErr?.message) || `请求失败(${res.statusCode})`,
          status: res.statusCode,
          code: rawErr?.code ?? payload?.code,
        },
        count: null,
      };
    }
    // 后端成功响应统一为 `{ data, error, count? }` 包裹；这里解一层，
    // 让各调用点直接拿到业务数据（rows / { session } / { publicUrl }）。
    // count 是 select({count:'exact'}) 的同 WHERE 计数，与 data 并列返回。
    return {
      data: (payload?.data ?? null) as T,
      error: payload?.error ?? null,
      count: typeof payload?.count === 'number' ? payload.count : null,
    };
  } catch (e: any) {
    return { data: null, error: { message: e?.message || String(e) }, count: null };
  }
}

// ─── auth 事件订阅（替代 onAuthStateChange）────────────────────────────────
type AuthCb = (event: string, session: any) => void;
const authListeners = new Set<AuthCb>();
function emitAuth(event: string, session: any) {
  authListeners.forEach((cb) => {
    try {
      cb(event, session);
    } catch {
      /* ignore */
    }
  });
}

// ─── 查询构造器（thenable，对齐 supabase 的 await 用法）──────────────────────
type Filter = {
  t: string;
  c?: string;
  v?: unknown;
  op?: string;
  raw?: string;
  parts?: Array<{ c: string; op: string; v: unknown }>;
};

class ShQueryBuilder {
  private op: 'select' | 'insert' | 'upsert' | 'update' | 'delete' = 'select';
  private columns = '*';
  private values: Record<string, unknown> | Record<string, unknown>[] = {};
  private onConflict?: string;
  private filters: Filter[] = [];
  private orderBy: Array<{ c: string; asc?: boolean; nullsFirst?: boolean }> = [];
  private limitN?: number;
  private offsetN?: number;
  private singleFlag = false;
  private maybeSingleFlag = false;
  private countMode?: 'exact' | 'planned' | 'estimated';
  private headFlag = false;

  constructor(private table: string) {}

  select(columns?: string, options?: { count?: 'exact' | 'planned' | 'estimated'; head?: boolean }) {
    // 注意：不能在这里把 op 改成 'select'。
    // PostgREST 语义下 `.insert(x).select('*')` / `.update(y).select('id')`
    // 表示「写入后回读受影响行」，op 必须保持 insert/update。
    // count/head 必须记录并透传后端：此前忽略导致 check stats 恒 0、
    // backfillLocationHistory 误判存量（count 恒 null→当 0 反复补录）。
    if (columns) this.columns = columns;
    if (options?.count) this.countMode = options.count;
    if (options?.head) this.headFlag = true;
    return this;
  }
  insert(values: Record<string, unknown> | Record<string, unknown>[]) {
    this.op = 'insert';
    this.values = values;
    return this;
  }
  upsert(
    values: Record<string, unknown> | Record<string, unknown>[],
    options?: { onConflict?: string },
  ) {
    // ⚠️ 曾缺失此方法：deleteConversation 的删除标记 upsert 在 selfhost 下
    // 直接 TypeError（legacy PostgREST 有 upsert，适配层漏了）→ 删整个会话报错。
    this.op = 'upsert';
    this.values = values;
    this.onConflict = options?.onConflict;
    return this;
  }
  update(values: Record<string, unknown>) {
    this.op = 'update';
    this.values = values;
    return this;
  }
  delete() {
    this.op = 'delete';
    return this;
  }
  private add(f: Filter) {
    this.filters.push(f);
    return this;
  }
  eq(c: string, v: unknown) {
    return this.add({ t: 'eq', c, v });
  }
  neq(c: string, v: unknown) {
    return this.add({ t: 'neq', c, v });
  }
  gt(c: string, v: unknown) {
    return this.add({ t: 'gt', c, v });
  }
  gte(c: string, v: unknown) {
    return this.add({ t: 'gte', c, v });
  }
  lt(c: string, v: unknown) {
    return this.add({ t: 'lt', c, v });
  }
  lte(c: string, v: unknown) {
    return this.add({ t: 'lte', c, v });
  }
  is(c: string, v: unknown) {
    return this.add({ t: 'is', c, v });
  }
  in(c: string, v: unknown[]) {
    return this.add({ t: 'in', c, v });
  }
  or(expr: string) {
    return this.add({ t: 'or', raw: expr });
  }
  filter(c: string, op: string, v: unknown) {
    return this.add({ t: 'filter', c, op, v });
  }
  not(c: string, op: string, v: unknown) {
    // .not('revoked_at', 'is', null)：后端 query-engine 支持 not.is 等取反
    return this.add({ t: 'not', c, op, v });
  }
  order(c: string, opts?: { ascending?: boolean; nullsFirst?: boolean }) {
    this.orderBy.push({ c, asc: opts?.ascending, nullsFirst: opts?.nullsFirst });
    return this;
  }
  limit(n: number) {
    this.limitN = n;
    return this;
  }
  range(from: number, to: number) {
    this.offsetN = from;
    this.limitN = to - from + 1;
    return this;
  }
  single() {
    this.singleFlag = true;
    return this;
  }
  maybeSingle() {
    this.maybeSingleFlag = true;
    return this;
  }

  async execute() {
    const spec = {
      op: this.op,
      table: this.table,
      columns: this.columns,
      values: this.values,
      onConflict: this.onConflict,
      filters: this.filters,
      order: this.orderBy,
      limit: this.limitN,
      offset: this.offsetN,
      single: this.singleFlag,
      maybeSingle: this.maybeSingleFlag,
      count: this.countMode,
      head: this.headFlag || undefined,
    };
    const res = await shFetch('/api/db', spec);
    return { data: res.data, error: res.error, count: res.count };
  }

  then<TResult1 = { data: any; error: any; count: number | null }, TResult2 = never>(
    onFulfilled?: ((value: { data: any; error: any; count: number | null }) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onFulfilled as any, onRejected as any);
  }
}

// ─── rpc（thenable）─────────────────────────────────────────────────────────
class ShRpc {
  constructor(private name: string, private params: Record<string, unknown>) {}
  async execute() {
    const res = await shFetch('/api/rpc', { name: this.name, params: this.params });
    return { data: res.data, error: res.error, count: res.count };
  }
  then<TResult1 = { data: any; error: any }, TResult2 = never>(
    onFulfilled?: ((value: { data: any; error: any }) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onFulfilled as any, onRejected as any);
  }
}

// ─── storage ────────────────────────────────────────────────────────────────
async function toBase64(body: any): Promise<string> {
  let buf: ArrayBuffer;
  if (typeof body === 'string') return body;
  if (body instanceof ArrayBuffer) buf = body;
  else if (body?.arrayBuffer) buf = await body.arrayBuffer();
  else if (Array.isArray(body) && body instanceof Uint8Array) buf = body.buffer as ArrayBuffer;
  else buf = new Uint8Array(body).buffer as ArrayBuffer;
  // 小程序/Web 通用：优先 Taro 提供的 base64（小程序无全局 btoa）
  const anyTaro = Taro as any;
  if (typeof anyTaro.arrayBufferToBase64 === 'function') {
    return anyTaro.arrayBufferToBase64(buf);
  }
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

const selfhostStorage = {
  from(bucket: string) {
    return {
      async upload(path: string, body: any, options?: { contentType?: string }) {
        const base64 = await toBase64(body);
        const res = await shFetch('/api/storage/upload', {
          bucket,
          path,
          contentBase64: base64,
          contentType: options?.contentType || 'application/octet-stream',
        });
        if (res.error) return { data: null, error: res.error };
        // 后端未配置 PUBLIC_BASE_URL 时返回相对路径；补齐成绝对地址，
        // 否则小程序 <Image> 无法加载（小程序没有同源概念）。
        const raw = res.data?.publicUrl as string | undefined;
        const publicUrl = raw && !/^https?:\/\//i.test(raw) ? `${BASE}${raw}` : raw;
        // 服务端会把文件落到 <uid>/ 前缀下，真实路径以响应为准，
        // 否则前端按原 path 拼的公开 URL 会 404。
        return { data: { path: (res.data?.path as string) || path, publicUrl }, error: null };
      },
      getPublicUrl(path: string) {
        const url = `${BASE}/api/storage/public/${encodeURIComponent(bucket)}/${String(path).replace(
          /^\/+/,
          '',
        )}`;
        return { data: { publicUrl: url }, error: null };
      },
      async remove(paths: string | string[]) {
        const list = (Array.isArray(paths) ? paths : [paths]).map(String);
        const res = await shFetch('/api/storage/remove', { bucket, paths: list });
        if (res.error) return { data: null, error: res.error };
        return { data: res.data ?? {}, error: null };
      },
    };
  },
  getPublicUrl(bucket: string, path: string) {
    return this.from(bucket).getPublicUrl(path);
  },
};

// ─── channel（realtime 占位：触发轮询兜底）──────────────────────────────────
function selfhostChannel(_name: string) {
  return {
    on(_event: string, _filter?: unknown, _cb?: unknown) {
      return this;
    },
    subscribe(cb?: (status?: string) => void) {
      // 主动上报 TIMED_OUT，让应用切换到轮询兜底
      if (cb) cb('TIMED_OUT');
      return this;
    },
    // typing broadcast 在 selfhost 下无实时通道：空实现返回 'ok' 形状，
    // 调用方 void ch.send(...) 不抛错（此前缺 send 会 TypeError）。
    send(_payload?: unknown) {
      return Promise.resolve('ok' as const);
    },
    unsubscribe() {
      return Promise.resolve({ error: null });
    },
  };
}

// ─── auth ───────────────────────────────────────────────────────────────────
// getSession 30s 内存缓存 + 单飞：冷启动多处并发调 getSession 此前每处
// 一次 /api/auth/session 往返。缓存键绑定 token 本身，token 变化自动失效；
// signOut / 登录 / 注册 / 改密 / 外部注入 session 时显式失效。
const SESSION_CACHE_MS = 30_000;
let sessionCache: { token: string; session: any; at: number } | null = null;
let sessionInflight: { token: string; promise: Promise<{ data: { session: any } }> } | null = null;
function invalidateSessionCache() {
  sessionCache = null;
  sessionInflight = null;
}

const selfhostAuth = {
  async signInWithPassword({ email, password }: { email: string; password: string }) {
    const res = await shFetch('/api/auth/login', { email, password });
    if (res.error || !res.data?.session) {
      return { data: null, error: res.error || { message: '登录失败' } };
    }
    const session = res.data.session;
    invalidateSessionCache();
    setToken(session.access_token, session.user?.id);
    emitAuth('SIGNED_IN', session);
    return { data: { session, user: session.user }, error: null };
  },

  async signUp({
    email,
    password,
    options,
  }: {
    email: string;
    password: string;
    options?: { data?: { username?: string } };
  }) {
    const username = options?.data?.username;
    const res = await shFetch('/api/auth/register', { username, password, email });
    if (res.error || !res.data?.session) {
      return { data: null, error: res.error || { message: '注册失败' } };
    }
    const session = res.data.session;
    invalidateSessionCache();
    setToken(session.access_token, session.user?.id);
    emitAuth('SIGNED_IN', session);
    return { data: { user: res.data.user, session }, error: null };
  },

  async signOut(arg?: { scope?: string }) {
    // 先带 token 调服务端吊销当前 jti，再清本地——顺序反了请求不带
    // Authorization，服务端无从吊销（旧实现即如此，登出不失效）。
    // scope='local'（会话失效静默清理）不请求服务端。
    if (arg?.scope !== 'local') {
      await shFetch('/api/auth/logout').catch(() => {});
    }
    invalidateSessionCache();
    clearToken();
    emitAuth('SIGNED_OUT', null);
    return { error: null };
  },

  async getSession() {
    const token = getSelfhostToken();
    if (!token) {
      invalidateSessionCache();
      return { data: { session: null } };
    }
    // 30s 缓存命中（且 token 未变）直接回，不发请求
    if (sessionCache && sessionCache.token === token
      && Date.now() - sessionCache.at < SESSION_CACHE_MS) {
      return { data: { session: sessionCache.session } };
    }
    // 单飞：并发调用共享同一次请求
    if (sessionInflight && sessionInflight.token === token) {
      return sessionInflight.promise;
    }
    const promise = (async (): Promise<{ data: { session: any } }> => {
      // 本地先查 exp：已过期直接清残留，不发注定 401 的请求
      try {
        const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
        if (payload.exp && payload.exp * 1000 < Date.now()) {
          invalidateSessionCache();
          clearToken();
          return { data: { session: null } };
        }
      } catch { /* 解析失败交给服务端判定 */ }
      const res = await shFetch('/api/auth/session', undefined, 'GET');
      if (res.error || !res.data?.session) {
        // 服务端判定失效（过期/已吊销/版本不符，200+session:null）→ 清本地残留；
        // 网络错误保留 token，恢复后仍可续用
        if (!res.error || res.error.status === 401) {
          invalidateSessionCache();
          clearToken();
        }
        return { data: { session: null } };
      }
      // session 续签返回新 token：落盘替换（旧 jti 不吊销，靠 exp 自然过期）
      if (res.data.session.access_token) {
        setToken(res.data.session.access_token, res.data.session.user?.id);
      }
      // 期间若已登出（token 被清），不要把缓存写回
      if (getSelfhostToken()) {
        sessionCache = {
          token: getSelfhostToken(),
          session: res.data.session,
          at: Date.now(),
        };
      }
      return { data: { session: res.data.session } };
    })();
    sessionInflight = { token, promise };
    try {
      return await promise;
    } finally {
      if (sessionInflight?.promise === promise) sessionInflight = null;
    }
  },

  async getUser() {
    const { data } = await selfhostAuth.getSession();
    return { data: { user: data.session?.user ?? null }, error: null };
  },

  async updateUser({ password, currentPassword }: { password: string; currentPassword?: string }) {
    const res = await shFetch('/api/auth/update-password', { password, currentPassword });
    if (res.error) return { data: null, error: res.error };
    // 改密后服务端 bump token 版本并重签 session：换新 token，
    // 否则本机旧 token 立即失效会被踢下线（其他设备旧 token 已失效，符合预期）
    invalidateSessionCache();
    if (res.data?.session?.access_token) {
      setToken(res.data.session.access_token, res.data.session.user?.id);
      // 回填新 session（含 has_password=true）到 auth store，profile 页文案即时翻转
      emitAuth('USER_UPDATED', res.data.session);
    }
    return { data: { user: res.data?.session?.user ?? {} }, error: null };
  },

  onAuthStateChange(cb: AuthCb) {
    authListeners.add(cb);
    return {
      data: {
        subscription: {
          unsubscribe() {
            authListeners.delete(cb);
          },
        },
      },
    };
  },

  // 微信 OTP / 微信登录：自建后端需单独实现微信 code 换取，本版本暂不支持
  async verifyOtp(_args: unknown) {
    return {
      data: null,
      error: { message: 'selfhost 模式暂不支持微信 OTP 登录，请使用用户名 + 密码' },
    };
  },
  async signInWithWechat(_code: string, _appid?: string) {
    return {
      data: null,
      error: { message: 'selfhost 模式暂不支持微信登录，请使用用户名 + 密码' },
    };
  },
};

// ─── 导出与 supabase 兼容的对象 ─────────────────────────────────────────────
/**
 * 供 wx-mp-login 等外部流程在拿到后端签发的会话后写入本地登录态。
 * （自建后端的微信登录直接返回 JWT 会话，无需 verifyOtp 交换。）
 */
export function applySelfhostSession(session: {
  access_token: string;
  user?: { id?: string; email?: string; username?: string; has_password?: boolean };
}) {
  invalidateSessionCache();
  setToken(session.access_token, session.user?.id);
  emitAuth('SIGNED_IN', session);
}

export const selfhostClient = {
  from(table: string) {
    return new ShQueryBuilder(table);
  },
  rpc(name: string, params: Record<string, unknown> = {}) {
    return new ShRpc(name, params);
  },
  auth: selfhostAuth,
  storage: selfhostStorage,
  channel: selfhostChannel,
  realtime: { channel: selfhostChannel },
  removeChannel(channel: any) {
    return channel?.unsubscribe?.() ?? Promise.resolve({ error: null });
  },
  getBusinessUserId() {
    return getSelfhostToken() ? getSelfUid() : null;
  },
};

function getSelfUid(): string | null {
  try {
    return (Taro.getStorageSync(UID_KEY) as string) || null;
  } catch {
    return null;
  }
}
