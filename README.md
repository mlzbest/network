# network-view

微信小程序聊天应用（Taro 4.2 + React 18 + TypeScript + zustand），从 Meoo 平台导出后持续自维护。
入口是伪装成网络诊断工具的 ping 页，暗号登录后进入聊天（chats / chat / profile）。

## 快速开始

```bash
pnpm install          # pnpm 9，见 package.json packageManager
pnpm dev:weapp        # 微信小程序 watch 构建，产物 dist/ 用微信开发者工具打开
pnpm dev:web          # H5 watch 构建
pnpm build:weapp      # 小程序正式构建
pnpm validate         # 唯一校验入口：eslint(零警告) + tsc，输出务必完整看
```

环境变量模板见 `.env.example` / `.env.miniprogram.example`（真实值不入库）。

## 后端现状（双通道）

鉴权/数据由 `VITE_AUTH_BACKEND` 选择，`src/supabase/client.ts` 是唯一收口：

- **legacy（默认）**：Meoo Cloud Supabase 网关。账号为「用户名 + 密码 + `{username}@meoo.local` 占位邮箱」，
  请求必须带 `OneDay-App-Id` 头。数据库结构在 `migrations/`（新增幂等 SQL，勿改旧文件），
  Edge Functions 在 `functions/<名>/index.ts`。
- **selfhost**：自建后端 `backend/`（Fastify + JWT + Socket.IO，Postgres / Cloudflare Workers + D1 双通道），
  API 域名 `api.maolizheng.asia`（已 ICP 备案）。部署脚本在 `deploy/`，
  容器编排见 `docker-compose*.yml` 与 `Caddyfile`。
（历史 WorkBuddy Cloud 分支已删除；旧 env 若仍写 `VITE_AUTH_BACKEND=cloud` 会回落 legacy 并 warn。`functions-cloud/` 是独立的外部能力承载层，保留。）

外部能力（ASR/SMTP/诊断/逆地理）走 `VITE_CLOUD_FN_BASE_URL` 承载层，未配置时回落 `/functions/v1/*`。

## 部署顺序（重要）

涉及数据库权限收紧类 migration 时：**先发布新前端，再执行 migration**，
否则旧版小程序的 `select('*')` 会被列级权限整单拒绝；
后端与前端存储改动需同批上线。Edge Function 改动需重新部署才生效。

2026-12-12 安全收口批次（233000 角色写语义 / 234000 认证加固）顺序：
新 Edge Function（set-account-email 两步改邮箱+防枚举）与新后端
（selfhost 需先重跑 schema 补 auth_rate_limits/auth_token_versions/
revoked_tokens/email_change_codes 四表）→ 新前端 → 两份 migration。
234000 的真实邮箱唯一索引若因存量重复失败，按文件头查询清理后重跑。
改邮箱两步验证依赖 email_change_codes 表，须与 migration 同批；
旧前端改邮箱双写 profiles.email 在列权限收回后仅告警。
签名媒体 enforce 前置已满足：前端开 `VITE_MEDIA_SIGNED_URLS=1`
发布后，再切后端 `MEDIA_SIGNING_MODE=enforce`。

小程序代码上传走 `deploy/upload-miniprogram.mjs`（私钥文件路径传参，密钥不入库）；
服务器域名配置走 `deploy/wechat-domain.mjs`（mock 测试：`node deploy/wechat-domain.test.mjs`）。

## 约定

- 架构与已知坑见 `AGENTS.md`（页面 → store → `src/api/` → 后端，页面禁止直连 supabase client）。
- `meoo-manifest.json` / `meoo-cloud-snapshot.json` 及同名隐藏副本不要删（Meoo 重新导入需要）。
- CI：`.github/workflows/ci.yml` 跑前端 validate、deploy mock 测试、后端 typecheck、后端纯逻辑单元测试与 deno check（`backend/scripts/unit-tests.mts`，无需数据库/PGlite；smoke/e2e 需起服务+PGlite，不进 CI）。
- `.npmrc` 里 `verifyStoreIntegrity` / `strictStorePkgContentCheck` 目前为 `false`（store 完整性校验关闭，供应链风险）：锁文件带 integrity 哈希且 CI 为 frozen-lockfile 全新 store，下载阶段仍校验；恢复步骤与未直接恢复的原因见 `.npmrc` 内注释，恢复前须在能跑 pnpm 的机器上清空 store 验证 install。
- `functions/` 是 Supabase Edge Functions（Deno 运行时），`functions-cloud/` 为承载层函数：CI 已加 `deno check`（两处入口全查，2026-12-12 本机 deno 2.9.9 实测全绿）。
