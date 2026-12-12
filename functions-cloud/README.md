# functions-cloud — 承载层（TCB）与 Edge Function 双份对照

外部能力有两套实现，靠前端 `VITE_CLOUD_FN_BASE_URL` 二选一（`src/supabase/client.ts`
的 `resolveCloudFnUrl`）：配置了走 TCB 承载层 `providers/*`，未配置回落
`functions/*` Edge Function（legacy）或自建后端同名路由（selfhost）。

| 能力 | 承载层（TCB Node.js） | 回落入口 | 前端调用点 |
|------|----------------------|----------|------------|
| ASR 语音转文字 | `providers/asr/index.ts` | `functions/ai-chat`（仅 asr 分支） | `src/api/asr.ts` |
| 找回密码·发信 | `providers/smtp-recovery/index.ts` | `functions/set-account-email` 发信通道 | `src/api/auth.ts` `sendPasswordRecoveryCode` |
| 网络诊断 9 项 | `providers/net-diagnose/index.ts` | `functions/net-diagnose` | `src/api/net-diagnose.ts` |
| 逆地理编码 | `providers/reverse-geocode/index.ts` | `functions/net-diagnose`（`geocode-reverse` 通道） | `src/api/geocode.ts` |

不在承载层、只有 Edge/后端实现：改登录邮箱 + 找回密码·校验
（`functions/set-account-email`，改密需 service_role）、微信步数
（`functions/net-diagnose/shared/we-run-steps.ts`，前端恒走旧入口）、
微信登录（`functions/wx-mp-login`，legacy 分支仍在用；cloud 分支走 SDK）。

AI 文本/relay 已下线：`providers/ai-relay` 与 `functions/ai-chat` 的文本/relay
分支均已删除，前端无消费者（`resolveRelayUrl`/`VITE_CLOUD_FN_RELAY_URL` 一并移除）。
若线上曾部署 ai-relay Worker，需在 Cloudflare 控制台手动下线。

密钥全部注入承载层运行时环境变量，前端零接触。部署见 `DEPLOY.md`，
选型与回落契约见 `deployment.md`，单项说明见 `asr-bridge.md` /
`password-recovery.bridge.md` / `wx-mp-login.retired.md`。

⚠️ 双份一致性约定：安全相关逻辑（私网拦截、限流、哈希格式、白名单）改一处必须
同步另一处；平台差异（Deno vs Node API、入口形态、存储域名）保留并在代码注释标注。
