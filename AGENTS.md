# AGENTS.md

## Dependencies
- `supabase-wechat-js`：微信小程序端 Supabase client（构建时 alias `@supabase/supabase-js`），realtime 走 `wx.connectSocket`
  - ⚠️ 单点风险（2026-12-12 评估）：版本已锁死精确版 `0.1.1`（去掉 `^`，防小版本静默漂移；升级须人工验证 realtime/上传/断网错误码后再改）。该包是小程序端唯一 Supabase client 实现，维护活跃度与上游 `@supabase/supabase-js`（已到 2.x）差距大，API 面靠构建 alias 对齐、`src/lib/realtime-socket-patch.ts` 打补丁兜底。替代评估结论：暂不换实现——官方 supabase-js 在小程序缺 fetch/WebSocket/storage 环境需自备 polyfill 且 realtime 仍要适配 `wx.connectSocket`，自研 client 要重做 PostgREST/Realtime/Storage 三面，成本与回归面都远大于收益；selfhost 模式已有 `selfhost-client.ts` 适配层可作长期退路。若该包停止维护或与新版 supabase-js API 分叉到 alias 失效，再评估「官方包 + polyfill」或全量切 selfhost。
- `zustand` v5：全局状态（auth / profiles / chats / messages / theme 五个 store）
- 时间处理无第三方日期库（`date-fns` 已移除，勿再引用）：东八区切日与格式化用原生 `Date` + `Intl`（`timeZone: 'Asia/Shanghai'`），见 `src/lib/check-command.ts` / `app-release.ts`

## Architecture
- 页面（Taro 4.2.0 + React 18）→ store（zustand）→ api（`src/api/`，禁止页面直接 import supabase client）→ Supabase
- `profiles-store`：全局唯一资料真源，模块加载即 hydrate 本地缓存；`ensure` 命中即返回、缺失批量补拉；末尾有 profiles 表全局 Realtime 订阅（`payload.new` 直接 upsert，零网络往返）
- `messages-store`：消息快照缓存按「用户+会话」隔离（`chat_msg_cache_${uid}_${cid}`，上限 100 条）；`receiveMessage` 带 100ms 批量合并窗口，连发多条只触发一次 setState
- Realtime 三层订阅：① app.tsx 全局 messages INSERT（登录态就绪才建，登出即停）② chats 页（conversations UPDATE + messages INSERT 双通道，300ms 防抖）③ chat 页（本会话 INSERT/UPDATE + typing broadcast）
- 鉴权/数据默认走 Meoo Cloud Supabase 网关（`VITE_AUTH_BACKEND=legacy`）：账号是「用户名 + 密码 + `{username}@meoo.local` 占位邮箱」，所有请求必须带 `OneDay-App-Id` 头（缺了 `/auth/v1/signup` 返回空 400）。`selfhost` 模式走自建后端（`backend/`，`selfhost-client.ts` 适配成同形状）；历史 WorkBuddy Cloud 分支已删除，旧 env 值 `cloud` 回落 legacy 并 warn。媒体上传统一走 `supabase.storage.from(bucket).upload()`，media_url 统一经 `lib/upload.ts` 的 `publicMediaUrl()` 生成（legacy `/storage/v1/object/public/...`、selfhost `/api/storage/public/...`），禁止再手拼。selfhost 签名媒体 URL：后端 `POST /api/storage/sign` 批量换短时 HMAC 签名（`MEDIA_SIGNING_MODE=compat` 默认无签名仍可读、`=enforce` 已知桶无签名 403），前端 `lib/signed-media.ts` 开关 `VITE_MEDIA_SIGNED_URLS=1` 默认关，已接聊天图片/语音/文件/头像/列表缩略图，enforce 前置已满足（前端开开关发布后切）。用户名登录回落（已改真实邮箱账号）走服务端 username-login 通道（legacy Edge action / selfhost `/api/auth/username-login`），禁止前端直查 `profiles.email`（该列已收回客户端读权限，migration `20261212_223000`，部署顺序：新函数/backend → 新前端 → migration）。ASR/找回发信/诊断/逆地理/步数等外部能力已迁入 backend `/functions/v1/*` 兼容路径（ai-chat/net-diagnose/set-account-email，限流 DB 版、DNS 走 DoH、ports 非标准端口 Workers 降级明示）；selfhost 前端恒打 backend、忽略 `VITE_CLOUD_FN_BASE_URL`（配了会把找回发信劫到 TCB 致 pepper 不一致），legacy 仍走承载层或 Edge 回落。

- Cloudflare 迁移（2026-12-13 第二步）：前端 env 模板默认 selfhost + `https://api.maolizheng.asia`（legacy 降为注释回滚路径，代码默认仍 legacy、靠 env 显式切换）；老账号口令兼容 GoTrue bcrypt（`auth.users.encrypted_password` → `profiles.password_hash`，bcryptjs 纯 JS 校验、登录透明升级 scrypt、cost>16 拒、统一 401 防枚举；cost=10 约 125ms CPU 有撞 Workers Free 上限风险，预案见手册）；数据/媒体迁移脚本 `deploy/migrate-to-d1.mjs`（ON CONFLICT(id) upsert 幂等、URL 重写、孤儿跳过）与 `deploy/migrate-media-to-r2.mjs`（HEAD 跳过幂等），本地实测 `deploy/migrate.test.mjs`；全流程/停机/回滚/验证/secrets 名单见 `docs/cloudflare-migration.md`。selfhost 实时：poll statusChanges 含对方撤回、app 级 15s 角标签名轮询；typing broadcast 仍是占位降级。

## legacy 冻结声明（2026-12-14）
- **新能力只做 selfhost**（自建后端 `backend/` + Cloudflare Worker/D1，生产入口 `api.maolizheng.asia`）；legacy（Meoo Cloud Supabase 网关）进入冻结：仅保登录与消息收发等存量链路不回归，不再为 legacy 新增功能、不再补 legacy 专属适配。
- 代码默认仍 legacy、靠 env 显式切 selfhost（`.env.example` / `.env.miniprogram.example` 已默认 selfhost）；回滚路径保留到剪枝拍板为止。
- **legacy 剪枝（删 supabase-wechat-js alias、Edge Functions、双栈分支）需 mao 拍板后另行立项**，不在日常优化轮次里顺手删；剪枝前任何改动不得破坏 legacy 登录/收发。

## What Didn't Work
- ❌ 用 `Taro.showActionSheet` 展示动态列表（如全部联系人）→ H5 与微信小程序都硬限 `itemList` 最多 6 项，超过直接 fail 且不弹任何东西；若 `fail` 回调只处理 cancel 就变成「点按钮毫无反应」→ 动态列表一律用自定义可滚动弹层（居中卡片，避开 tabBar 原生层级）
- ❌ Realtime 触发的 `fetchConversations()` 不带 force → 会复用在途请求（inflightFetch），复用的可能是「消息发出之前」发起的旧请求，事件到了列表却拿旧结果 → Realtime 路径必须 `fetchConversations(true)`
- ❌ chat 页 Realtime 回调里同步调 `markAsRead` → 这是一次 200-500ms 的 PostgREST UPDATE，阻塞同批后续事件处理 → 改 500ms 防抖 + `void` 不等待，连续多条消息只发一次已读请求
- ❌ `receiveMessage` 每条消息一次 `set` → 连发时聊天页全量重渲染风暴 → 100ms 合并窗口批量提交
- ❌ 在 Realtime UPDATE 回调里无条件同步 `payload.new` 的 read_at → 本端自己 markAsRead 触发的 UPDATE 被推回形成回环，把「我发的消息」污染成已读双勾 → UPDATE 回调只同步对方发来的消息
- ❌ 补拉「待回复暗号」用 `.order('created_at', ascending: true).limit(200)` → 升序+limit 取到的是最早的 200 条，活跃会话里最新的 where 永远取不到 → 必须 descending 取最新再反转回升序
- ❌ 离线补发基线取消息数组末项的 created_at → temp- 乐观占位行是本机时钟拼的，设备时钟领先会漏掉对方随后发的消息 → 基线必须取「最后一条真实消息行」的 created_at

## Lessons
- 日志统一 `src/lib/logger.ts`（logDbg/logWarn/logErr），生产构建静默 logDbg；`src/**` 裸 `console.*` 已由 eslint `no-console: error` 拦截（logger.ts 本身豁免），渲染期日志只许 logDbg 或直接删
- messages.content_type 是裸 TEXT 列、无 DB CHECK，写入必须过 `assertMessageType` 闸门，非法值抛错而非静默落库
- Realtime 订阅受 RLS 过滤：过渡态（bootstrapped=true）无 access token，此时建立的订阅会被当匿名挡掉——需要真实登录态的订阅必须门控 `user && !bootstrapped`
- 微信端 Realtime WebSocket 会被基础库回收（`closeSocket:fail wcwss taskID not exist`），`src/lib/realtime-socket-patch.ts` 在模块顶层包装已存在的 realtime 实例的 disconnect/_sendHeartbeat/connect 三条 close 出口；包装 `_initRealtimeClient` 无效（createClient 在模块加载时已执行完）
- ❌ 撤回倒计时 60s 定时器无条件 setState → 4200 行页面每次全量重渲染 → 改为「仅当存在 2 分钟内未读可撤回消息时才 tick」，无候选时定时器空转不触发渲染
- ❌ Realtime UPDATE 回执逐条 setState → 对方批量已读 50 条 = 50 次全量 map 遍历重渲染 → 150ms 窗口 Map 合并（后到覆盖先到）批量提交
- ❌ receiveMessage 里每条消息同步 setStorageSync 写缓存 → 同步 IO 每次序列化+磁盘写 5-20ms，连发时阻塞主线程 → 缓存写入移入 100ms 合并窗口，只写一次
- ❌ 图片消息 Image 不加 lazy-load → 长会话几百个 Image 同时挂载并发请求 → 加 `lazy-load` 属性
- 延迟量化日志是排查消息实时性的关键：chat 页与 app.tsx 全局订阅都打印「服务端 created_at → 本机收到」的毫秒差，先看日志确认延迟发生在推送层还是渲染层，再对症下药

## 发布流程（mao 2026-12-14 定）
- 每轮优化完成并推送 main 后，直接触发 GitHub Actions workflow「Upload WeChat Mini Program」上传开发版，版本号在上次基础上 patch+1（首版 2.0.0），desc 写本轮要点；下载 preview-qr artifact，把预览二维码发给 mao 扫码验收，不用再等他确认。
- 正式版提交审核/发布/强制更新仍由 mao 在公众平台操作。
