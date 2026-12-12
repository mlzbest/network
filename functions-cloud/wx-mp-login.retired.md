# wx-mp-login — 状态说明（未退役，勿删）

微信登录按鉴权后端分三支（`src/supabase/wx-mp-login.ts`）：

| 分支 | 路径 | 服务端 |
|------|------|--------|
| legacy（默认） | `legacyWxLogin` | `functions/wx-mp-login/index.ts` Edge Function：code → jscode2session → `{openid}@wx.local` 建号 → magiclink hashed_token → 前端 verifyOtp |
| cloud | `cloudWxLogin` | WorkBuddy `cloudAuth.signInWithWechat(code, appid)`，无自有函数 |
| selfhost | `selfhostWxLogin` | 后端 `/functions/v1/wx-mp-login` 路由直接签发 JWT 会话 |

因此 Edge 版仍是默认登录路径之一，`WX_APP_ID`/`WX_APP_SECRET` 仍需配置，
部署为 `-j false`（登录前无 token），函数内有进程内 IP 限流。
