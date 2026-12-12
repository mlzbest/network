# 找回密码 —— 双份实现说明

| 通道 | 承载层 | 回落 / 恒定入口 |
|------|--------|-----------------|
| 发信 | `providers/smtp-recovery/index.ts`（TCB，外部 SMTP） | `functions/set-account-email` 发信通道（内置 SMTP 优先、外部兜底） |
| 校验改密 | 无（改密需 service_role，TCB 侧拿不到） | 恒走 `functions/set-account-email` 校验通道（selfhost 时为后端同名路由） |
| 改登录邮箱 | 无 | 恒走 `functions/set-account-email`（需登录态） |

验证码：6 位数字、10 分钟有效，哈希存 `profiles.recovery_token_hash`，
格式 `v2:sha256(recovery:v2:<pepper>:<code>)`；校验兼容旧无盐哈希。
pepper 来源：Edge 默认 service_role、承载层默认 `RECOVERY_SMTP_PASS`，
两者互不兼容——**发信走承载层时，两侧必须配同一 `RECOVERY_CODE_PEPPER`
专用值**（不要把 service_role 复制到 TCB），且承载层写的 `profiles`
须与校验侧同一张表。pepper 缺失时承载层明确 503，不降级无盐。

限频：IP / 账号 / 校验三级进程内滑动窗口（重启清零，非风控方案）。
发信失败回滚刚写入的哈希，避免作废上一枚仍有效的码。
