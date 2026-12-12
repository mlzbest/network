# ASR 外部承载说明

语音转文字有双份实现，契约一致（`{ asr: true, audioUrl }` → `{ text }`）：

- 承载层：`providers/asr/index.ts`（TCB Node.js），前端配 `VITE_CLOUD_FN_BASE_URL` 时走 `/asr`
- 回落：`functions/ai-chat/index.ts` 的 asr 分支（该函数只剩 ASR，文本/relay 已删）

双供应商路由：配 `BAIDU_API_KEY`+`BAIDU_SECRET_KEY` 走百度短语音识别
（仅 pcm/wav/amr/m4a，按字节嗅探真实格式）；否则走 OpenAI 兼容
`/audio/transcriptions`（`ASR_BASE_URL`/`ASR_API_KEY`/`ASR_MODEL`，
基址须 https 且命中服务商白名单）。密钥只在服务端环境变量。

安全约束（双份同步）：audioUrl 必须命中自有存储域名后缀 + `chat-media`
桶 public 路径；下载与上游请求做私网/保留地址拦截（含 DNS 解析后校验与
重定向逐跳校验，Edge 内网存储兜底地址除外）；进程内限流。平台差异：
Edge 版多一条内网存储兜底下载，TCB 版只有公网直链。
