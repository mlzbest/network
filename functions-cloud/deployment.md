# 承载层选型与回落契约

## 能力与运行时

4 类外部能力走腾讯云 TCB 云函数（Node.js，境内出站：百度 / 高德 / SMTP / 拨测），
源码在 `providers/{asr,smtp-recovery,net-diagnose,reverse-geocode}/index.ts`，
各自独立部署包（`deploy.sh tcb [函数名]`，esbuild 编译 CJS + `--path /<name>`
创建 HTTP 访问路径，环境变量经 `tcb.local.json` 写入，勿提交真实密钥）。

| 能力 | 承载层路径 | 环境变量（服务端） | 回落旧入口 |
|------|-----------|-------------------|------------|
| ASR | `/asr` | `BAIDU_API_KEY`/`BAIDU_SECRET_KEY` 或 `ASR_BASE_URL`/`ASR_API_KEY`/`ASR_MODEL` | `ai-chat` asr 分支 |
| 找回密码·发信 | `/smtp-recovery` | `WX_CLOUD_*`、`RECOVERY_SMTP_*`、`RECOVERY_MAIL_FROM`、`RECOVERY_CODE_PEPPER` | `set-account-email` 发信通道 |
| 网络诊断 | `/net-diagnose` | `PROBE_17CE_TOKEN`（可选） | `net-diagnose` |
| 逆地理 | `/reverse-geocode` | `AMAP_WEB_KEY` | `net-diagnose` geocode-reverse 通道 |

## 前端切换与回滚

- `VITE_CLOUD_FN_BASE_URL`（TCB 网关根）已配置 → 4 类能力一起切承载层；
  未配置 → `resolveCloudFnUrl` 自动回落 `${supabaseUrl}/functions/v1/<legacy>`。
  因此 4 个函数未全部部署前不要填该值，否则未部署的能力 404。
- 例外：找回密码·校验恒走 `set-account-email`（承载层无校验通道，改密需
  service_role）；发信走承载层时两侧须配同一 `RECOVERY_CODE_PEPPER` 且写同一
  `profiles` 表。微信步数恒走旧 `net-diagnose` 入口。
- 回滚：注释掉 `VITE_CLOUD_FN_BASE_URL` 重新构建即可，零代码改动。

部署操作与验收见 `DEPLOY.md`。
