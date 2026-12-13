# Cloudflare 迁移手册（Meoo / TCB → Workers + D1 + R2）

目标形态：小程序/H5 前端 `VITE_AUTH_BACKEND=selfhost` →
`https://api.maolizheng.asia`（Cloudflare Workers `detect-network-worker`）
→ D1 `detect-network-db` + R2 `detect-network-prod`。
后端代码与 Node/VPS 形态共用 `backend/`，Workers 入口
`deploy/cloudflare/src/worker.ts`，配置 `deploy/cloudflare/wrangler.workers.jsonc`。

## 现状（2026-12-13 第二步完成时）

- 第一步已完成：backend 四个外部能力端点补齐（net-diagnose / 逆地理 /
  微信步数 / ASR 迁入 `/functions/v1/*` 兼容路径），selfhost 前端恒打 backend。
- 第二步已完成（本手册随附代码）：GoTrue bcrypt 口令兼容 + 登录透明升级
  scrypt、数据迁移脚本 `deploy/migrate-to-d1.mjs`、媒体迁移脚本
  `deploy/migrate-media-to-r2.mjs`、前端 env 模板默认 selfhost、
  privacy-shield 遮罩图本地化、对方撤回 poll 同步 + 全局角标轻轮询。
- Cloudflare 线上现状（迁移执行前需复核）：`detect-network-worker` 仍是
  旧版在跑；D1 `detect-network-db` 只有旧 9 表（仓库 `schema.d1.sql`
  现为 13 表 = 9 业务表 + 4 auth 安全表）；R2 桶 `detect-network-prod`
  已建；`api.maolizheng.asia` 已绑 Worker；5 个必填 secrets 在线
  （JWT + R2 四件套）；邮件 / 微信登录 / ASR / 高德等可选 secrets 未配。

## 全流程顺序

严格按序，前一步验证不过不要进下一步。命令均在仓库根执行，
密钥只经环境变量注入、只列名不落文件（dump 文件除外，见下）。

### 0. 准备

- [ ] 确认回滚窗口与停机窗口（见「停机窗口」），通知用户低峰期操作。
- [ ] 本地验证全绿：`pnpm validate`、backend `pnpm test:unit`、
  `node deploy/migrate.test.mjs`、weapp selfhost 构建。
- [ ] 备好源库连接串（环境变量 `SOURCE_DATABASE_URL`）与 Supabase
  Storage 的 `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`（媒体迁移用）。
  连接串不要写进命令行参数（会进 shell 历史/ps），只 export 到环境。

### 1. D1 schema 补齐（9 表 → 13 表）

```bash
cd deploy/cloudflare
npx wrangler d1 execute detect-network-db --remote \
  --file ../../backend/src/db/schema.d1.sql
```

`CREATE TABLE/INDEX/TRIGGER IF NOT EXISTS` 幂等，存量 9 表数据不动，
只补 4 张 auth 安全表与新索引。执行后核对表数：

```bash
npx wrangler d1 execute detect-network-db --remote \
  --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
```

### 2. 部署新版 Worker

```bash
cd backend && pnpm install && pnpm build
cd ../deploy/cloudflare
# 本机 egress 代理下 Node 工具需强制 IPv4，否则 Cloudflare API 可能 fetch failed
NODE_OPTIONS="--dns-result-order=ipv4first" \
  npx wrangler deploy -c wrangler.workers.jsonc
curl -s https://api.maolizheng.asia/__worker/health
curl -s https://api.maolizheng.asia/api/health
```

可选 secrets 在这一步一并补齐（名单见「所需 secrets」），用
`wrangler secret put <NAME> -c wrangler.workers.jsonc` 逐个注入，
或走 `deploy/cloudflare/scripts/put-secrets.mjs`。注意：新版 Worker
上线而数据未迁时，`api.maolizheng.asia` 上是空/旧数据——此时**不要**
发布 selfhost 前端，先完成第 3、4 步。

### 3. 数据迁移（Postgres → D1）

两种输入二选一，推荐 JSON dump（可离线核对计数）：

```bash
# 导出（dump 含口令哈希，按密钥文件对待：权限 600、迁完即删）
node deploy/migrate-to-d1.mjs --print-export-sql > /tmp/export.sql
psql "$SOURCE_DATABASE_URL" -At -f /tmp/export.sql > /tmp/dump.json
chmod 600 /tmp/dump.json

# 先只生成 SQL 核对计数（源 → 导入 / 孤儿跳过、URL 重写数）
node deploy/migrate-to-d1.mjs --input /tmp/dump.json --out /tmp/import.sql

# 导入 D1 并自动计数校验
node deploy/migrate-to-d1.mjs --input /tmp/dump.json --apply-d1
```

或直连源库（省 dump 文件，但无离线核对环节）：

```bash
SOURCE_DATABASE_URL=... node deploy/migrate-to-d1.mjs --from-pg --apply-d1
```

迁移语义（脚本头注释有完整版）：

- 覆盖 9 张业务表，ID 原样保留；幂等策略
  `INSERT ... ON CONFLICT(id) DO UPDATE`，重跑只更新不重复
  （刻意不用 `INSERT OR REPLACE`，防 FK 级联误删子表）。
  因此增量补跑可安全重复执行，但**源库的删除不会传播**到 D1。
- `profiles.password_hash` 来源是源库 `auth.users.encrypted_password`
  （GoTrue bcrypt 哈希），按 id 合并；`auth.users` 有而 `profiles` 无的
  账号补建 profile，避免老账号迁完登不进去。
- `messages.media_url` / `profiles.avatar_url` 默认重写：
  旧 `…/storage/v1/object/public/chat-media/<path>` →
  `https://api.maolizheng.asia/api/storage/public/chat-media/<path>`
  （`--no-rewrite-media` 可关，`--rewrite-media-base` 可换域名）。
- 孤儿行跳过并计数；4 张 auth 安全表不迁移（旧 token 本就失效，
  用户需重新登录，数据不丢）。

### 4. 媒体迁移（Supabase Storage → R2）

```bash
export SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=...
export R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=...
# R2_BUCKET 默认 detect-network-prod
node deploy/migrate-media-to-r2.mjs --dry-run   # 先看对象数/总大小
node deploy/migrate-media-to-r2.mjs             # 正式迁移
```

落点 `chat-media/<uid>/<file>` 与现有后端一致；HEAD 大小一致即跳过
（幂等，可重跑补失败）；失败清单 `--failures-out failures.json`，
有失败退出码非 0。**媒体必须在前端切换前迁完**，否则历史图片/语音
在新端 404（URL 已在第 3 步重写指向新域）。

### 5. 前端切换构建与发布

```bash
# .env / .env.miniprogram 已默认 selfhost + https://api.maolizheng.asia
# （模板见 .env.example / .env.miniprogram.example；现网文件用切换脚本）
node deploy/switch-backend.mjs selfhost --check
pnpm build:weapp
# 上传/发布小程序（沿用既有 upload 流程），尽量开强制更新
```

微信合法域名（公众平台 → 开发管理 → 服务器域名）：

| 类别 | 域名 | 说明 |
|---|---|---|
| request | `https://api.maolizheng.asia` | 全部 API / 上传（request 通道） |
| downloadFile | `https://api.maolizheng.asia` | 媒体下载/文件预览 |
| uploadFile | `https://api.maolizheng.asia` | 预留同域（当前上传走 request） |
| socket | 不需要 | selfhost 无 WebSocket，实时靠轮询 |

历史域名（Meoo 网关 / TCB 网关 / 旧媒体域）在迁移完成、回滚窗口
关闭前**保留**在白名单，下线阶段再移除。

⚠ 双写分叉风险：旧版小程序仍连 Meoo，新版连 Cloudflare，两边数据
互不可见。发布后应强制更新并尽快让存量用户升到新版；窗口期内旧版
产生的新消息只在 Meoo，事后需再跑一次第 3 步增量补迁（upsert 幂等，
但两边同 id 内容冲突时以补迁的源库为准，会覆盖新端同 id 行——
补迁前先确认新端无同 id 新数据，正常情况下 id 为 uuid 不撞）。

### 6. 验证（见「验证清单」）

### 7. 下线 Meoo / TCB

回滚窗口（建议 ≥1 周且无异常）关闭后：

- [ ] 微信合法域名移除历史域名。
- [ ] 前端代码 legacy 分支与 `supabase-wechat-js` 依赖评估删除
  （单独一轮，不与迁移同批）。
- [ ] Meoo 项目 / TCB 环境停用前做最后一次全量导出归档
  （dump + 媒体清单），确认无回滚需求再停。
- [ ] 删除本地 `/tmp/dump.json`、`/tmp/import.sql` 等含哈希文件。

## 停机窗口

无现成的维护开关，窗口本质是「导出 → 导入 → 发布新版」期间的
双写分叉风险期。建议：

1. 选低峰期；提前用 `--dry-run` / 生成 SQL 摸清数据量与耗时
   （脚本本身分钟级，主要耗时在小程序审核/发布与用户更新）。
2. 正式窗口内顺序：导出 dump → 数据导入 D1 → 媒体增量补迁
   （HEAD 跳过已迁，只补新增）→ 发布 selfhost 前端。
3. 发布前最后一刻可再跑一次增量数据迁移捕捉窗口内新消息
   （upsert 幂等）；删除不传播是已知限制，窗口内在旧端删的
   消息会在新端残留，靠事后人工核对。
4. 旧版用户未更新前仍在旧端活跃——这是最长的尾巴，强制更新 +
   观察 Meoo 侧活跃量归零后再下线。

## 回滚

- **前端回滚**：`node deploy/switch-backend.mjs legacy` → 重新构建
  发布。legacy 变量与历史合法域名都保留着，就是为这一步。
- **数据回滚**：没有 D1 → Postgres 的反向工具。切换后新端产生的
  数据（新消息/新账号）回滚即丢失/不可见。因此回滚决策点在
  「新版发布后、用户产生新数据前」；过了这个点，优先向前修复
  而不是回滚。bcrypt 已升级为 scrypt 的账号在旧端无法用原口令
  登录（旧端认 bcrypt），回滚后这类账号需走找回密码——又一个
  尽早决策的理由。
- Worker/D1/R2 本身不回滚：旧版 Worker 覆盖部署即可，
  D1 数据保留不动。

## 验证清单

- [ ] `GET /__worker/health`、`GET /api/health` 200。
- [ ] 老账号用户名+原口令登录成功（bcrypt 兼容）；登录后查 D1
  `SELECT substr(password_hash,1,7) FROM profiles WHERE username=...`
  应为 `scrypt$`（透明升级完成）；邮箱登录同理。
- [ ] 错误口令 / 不存在账号统一 401 同一文案。
- [ ] 会话列表、历史消息、未读数与迁移前一致；计数与迁移脚本
  输出一致（`[verify]` 行全 ✓）。
- [ ] 历史图片/语音/头像可打开（media_url 已重写 + R2 对象在位）；
  新发图片/语音/文件可发可看。
- [ ] 双人互发消息：对方在会话页 poll 秒级收到；对方撤回未读
  消息，本端即时变「已撤回」；停在 profile 页时未读角标 ≤15s 更新。
- [ ] 找回密码全流程（需邮件 secrets 已配）；微信登录（需 WX secrets）。
- [ ] ASR 转文字、逆地理、步数、网络诊断按已配 secrets 逐项验；
  未配的应如实降级报错而非白屏。
- [ ] 隐私遮罩切后台/回前台正常（本地渐变，无网络依赖）。
- [ ] 旧版小程序仍可打开（回滚路径活着），直至下线阶段。

## 所需 secrets（只列名）

Worker 必填（已在线 5 个）：

- `JWT_SECRET`、`R2_ACCOUNT_ID`、`R2_BUCKET`、`R2_ACCESS_KEY_ID`、
  `R2_SECRET_ACCESS_KEY`

Worker 可选（未配则对应能力如实降级，迁移时按需补）：

- 邮件找回：`RESEND_API_KEY` + `RECOVERY_MAIL_FROM`
  （或 `RECOVERY_MAIL_API_URL` / `RECOVERY_MAIL_API_KEY` 网关方案；
  Workers 无 TCP，`RECOVERY_SMTP_*` 在 Workers 上无效）
- 微信登录：`WX_APP_ID`、`WX_APP_SECRET`
- ASR：`BAIDU_API_KEY` + `BAIDU_SECRET_KEY`（成对优先），
  或 `ASR_BASE_URL` + `ASR_API_KEY` + `ASR_MODEL`
- 逆地理：`AMAP_WEB_KEY`
- 网络诊断增强源：`PROBE_17CE_TOKEN`
- 媒体签名：无独立密钥（由 `JWT_SECRET` 派生），
  开关走 vars `MEDIA_SIGNING_MODE`（默认 compat）

迁移脚本专用（只在本机环境变量，不进 Worker）：

- `SOURCE_DATABASE_URL`（或 `SUPABASE_DATABASE_URL`）
- `SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY`

非密钥 vars 已在 `wrangler.workers.jsonc`：
`PUBLIC_BASE_URL=https://api.maolizheng.asia`、`STORAGE_DRIVER=r2` 等。

## bcrypt 兼容与 CPU

- 实现：`bcryptjs` 纯 JS（无 native 依赖，可进 Workers bundle，
  源码约 41KB）；只认 `$2a$/$2b$/$2y$` + cost 4–16 的严格形状，
  格式异常/未知 scheme 一律校验失败，登录层统一 401 防枚举；
  cost 上限防脏数据把单次登录烧成 CPU DoS。
- 升级：bcrypt 校验通过即重哈希 scrypt 并带旧哈希条件写回，
  每个老账号只走一次 bcrypt；改密/找回重置直接写 scrypt。
- CPU 风险（已知，需线上实测）：cost=10 纯 JS 本地约 125ms CPU，
  Workers Free 单请求 CPU 预算远小于此，**老账号首次登录可能被
  CPU 上限截断**。预案：①重试（截断不写坏数据）；②走找回密码
  重置（直接写 scrypt，不经 bcrypt，需邮件 secrets 已配）；
  ③若大面积发生，评估 Workers Paid 或迁移期临时放宽。
  切换验证清单第一项就是老账号登录，务必先用自己的老账号实测。

## 已知降级（selfhost / Workers 形态）

- **typing「对方正在输入」**：broadcast 通道在 selfhost 是占位实现，
  输入状态不下发（消息本身靠 poll 秒级到达，不受影响）。
- **Realtime 事件**：无 WebSocket 推送。会话页 poll（800ms→5s 自适应）、
  列表页 10s 降级轮询、app 级 15s 角标签名轮询、资料 30s tick 兜底。
  对方撤回已随 poll 同步；别设备已读、对方资料变更有 ≤30s 级延迟。
- **在线状态**：靠 45s 心跳写 `last_active_at` + 展示端超时推断，
  非实时 presence。
- **net-diagnose ports 项**：Workers 无任意 TCP，非标准端口探测
  降级明示（其余九项正常）。
- **SMTP 发信**：Workers 无 TCP socket，找回邮件必须走 HTTP API
  （Resend/网关），SMTP 配置在 Workers 上无效。
- **Socket.IO**：仅 Node/VPS 形态有，Workers 形态不启用
  （前端轮询兜底已覆盖）。
