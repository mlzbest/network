# 产品级盘点与 2.1.0 优化记录（2026-12-14）

> 三线盘点（后端/安全、前端/UI、产品/合规）后分三切片落地：后端切片、UI 切片、
> 收尾切片。本文记录结论、已做/未做及原因、需 mao 决策项与后续路线。
> 版本：2.1.0（`src/lib/app-release.ts` 为真源）。

## 一、三线盘点结论

### 后端/安全线
- 位置列（`last_lat/lng` 等）此前对任意登录用户可读，属隐私越界：应只对会话对方可见。
- 无账号注销、无数据导出：合规与用户权利缺口（微信审核与个人信息保护均有要求）。
- `edge/routes.ts` 几处 500 直接回 `error.message`，与 worker 全局口径
  （`internal_error` + `requestId`）不一致，有内部细节外泄面。
- session 未暴露 `has_password`，前端靠本机标记判定「设置/修改密码」，换设备误判。
- CI 只跑 validate + 后端 unit，smoke/e2e（PGlite）与前端纯逻辑/适配层契约不在网内，
  适配层漏方法（如 2.0.2 的 upsert）只能靠真机暴露。
- 前端裸 `console.*` 300+ 处，生产日志口径不统一，渲染期日志刷屏。

### 前端/UI 线
- 对比度：主色 `#0ea5e9` 在白底上对比度不足（约 2.8:1），文字/按钮可读性差。
- 触控目标偏小、点击反馈缺失、加载态不统一；各页顶栏高度/留白口径不一。
- 无断网感知、无新版本更新提示；聊天草稿不保存、会话列表无搜索。
- 巨型文件：`pages/chat/index.tsx` 4200+ 行、`pages/chats` 1400+、`pages/profile`
  1200+、`api/profiles.ts` 1000+，改动回归面大，需分步拆分。

### 产品/合规线
- 无用户协议/隐私说明入口；服务类目与隐私保护指引勾选项未与实际能力核对。
- 产品定位（私人伪装工具 vs 公开产品）未定，直接影响注册策略（开放/邀请制）、
  类目选择、文案口径与审核风险。
- 离线通知（对方不在线时如何触达）无方案；legacy 双栈长期维护成本未定剪枝时点。

## 二、已做（2.1.0）

### 后端切片
- 位置隐私收口：位置/在线列按会话关系剥离，陌生人不可见、对方可见（smoke/e2e 覆盖）。
- 账号注销（匿名化保留行、清身份/位置/附属数据、token 全失效）+ 个人数据导出
  （`backend/src/auth/account.ts`、`src/api/account.ts`，profile 页入口）。
- query-engine/ownership/env/worker 等配套加固（见 git diff）。

### UI 切片
- 主色变深 `#0ea5e9 → #0369a1`（对比度达标），success/warning 同步加深；
  触控面积、点击反馈、加载态统一；顶栏抽 `components/top-bar` 统一。
- 协议与隐私入口 `components/terms-sheet`（登录 + profile）；断网提示
  `components/offline-bar`；更新提示；聊天草稿；会话列表搜索；
  统计与清空记录修复。

### 收尾切片
- `publicUser.has_password` 布尔（注册/登录/session/refresh/改密/wx 登录全链路），
  前端 profile 判定改用后端字段，本机标记仅作刚设密的缓存；改密后 session 回填。
- `edge/routes.ts` 四处 500 收口 `internal_error + requestId`，unit 源码守卫 + smoke 断言。
- 前端裸 console 全量机械替换为 logDbg/logWarn/logErr（41 文件，logger 豁免），
  eslint `no-console: error` 钉死；渲染期日志删除/降级。
- CI 补网：`backend-e2e` job（PGlite 临时库 + smoke + e2e，与本机共用
  `backend/scripts/ci-e2e.sh`，本机已跑通；CI 首次结果以 Actions 为准）；
  适配层契约清单测试（表驱动 20 项）、前端纯逻辑单测（check-command + chats/format，
  12 项）、app-release 测试纳入 CI 与 `pnpm test:frontend`。
  ⚠️ `ci.yml` 需父级走网页提交（connector 推不了 workflow 文件）。
- 巨型文件低风险拆分第一步：`pages/chats/format.ts`、`pages/profile/format.ts`
  纯函数抽取，`api/profiles.ts` 按域拆 `api/profiles-location.ts`（barrel re-export，
  调用方零改动）。只搬纯函数/文件，未动 hooks/JSX。
- `AGENTS.md` 修正脱节（date-fns 已移除、store 数、日志规范）+ legacy 冻结声明。
- 版本升 2.1.0：app-release/package.json/CHANGELOG.md/VERSION_HISTORY.json 同步。

## 三、未做及原因

| 项 | 原因 |
|---|---|
| 巨型文件 hooks/JSX 拆分（chat 4200 行等） | 回归面大，需真机验收配合，分步做（见路线） |
| 字号层级体系化 | 需设计决策（见 mao 决策项主色确认后一并定） |
| chat 输入框改 Textarea 多行 | 涉及键盘/布局真机行为，未验证前不动 |
| 消息搜索、会话置顶/免打扰 | 新功能，需产品定位先定（私人 vs 公开） |
| 缩略图 transform（服务端缩放） | 依赖存储侧能力评估，现有 thumb 兜底可用 |
| 依赖大版本升级（Taro/zustand/eslint 等） | 独立轮次，避免与功能改动混杂 |
| legacy 剪枝 | 需 mao 拍板（见决策项），冻结声明已先行 |
| 离线通知 | 需方案选型（订阅消息/邮件/第三方推送）与类目核对 |

## 四、需 mao 决策项

1. **产品定位**：私人伪装工具 vs 公开产品——决定文案、类目、审核口径与功能取舍。
2. **注册策略**：开放注册 vs 邀请制（与定位联动；邀请制可挡陌生人注册与滥用）。
3. **服务类目核对**：公众平台类目与实际功能（聊天/位置/步数/诊断）是否一致。
4. **隐私保护指引勾选核对**：位置、步数、相册、麦克风等接口勾选与实际调用对齐，
   否则真机调用会被平台拦截。
5. **离线通知方案**：订阅消息（需类目/模板）/ 邮件 / 不做——影响对方触达率。
6. **legacy 剪枝阶段**：何时删双栈（supabase-wechat-js、Edge Functions、legacy 分支），
   剪枝后无回滚路径。
7. **主色变深确认**：`#0369a1` 是否接受（对比度达标但视觉更沉），或另选达标色。

## 五、后续路线（建议顺序）

1. 真机验收 2.1.0（注销/导出、位置隐私、草稿/搜索、断网/更新提示、顶栏与对比度）。
2. mao 决策项 1/2/7 定版后，做字号层级 + 类目/隐私指引核对。
3. 巨型文件第二步：chat 页 hooks 拆分（先抽无 JSX 的逻辑 hook，逐个真机回归）。
4. chat Textarea 多行输入（真机键盘行为验证后）。
5. 消息搜索、会话置顶/免打扰（定位定版后排期）。
6. 缩略图 transform 评估（R2/Worker 侧缩放 vs 现状）。
7. 依赖大版本升级独立轮次（Taro、zustand、eslint flat config 等）。
8. legacy 剪枝（拍板后）：删双栈、收敛 env、更新文档与 CI。

## 六、第二轮（2.2.0，2026-12-15）完成情况

- **chat 页 hooks 拆分第二步**：4205→3399 行，抽 7 个无 JSX hook（录音、长按/多选、
  转写、连点出口、语音播放、表情面板、草稿）。Realtime+轮询+typing+where 共用
  ref 与互回调、发送链路、滚动锚定、图片流水线保留页面内，理由见上表风险口径。
- **chat 输入区 Textarea 多行**：autoHeight 封顶 5 行内滚、confirmType=send、
  去完成栏、maxlength 解除；键盘只经预算等式补偿一处，表情面板打开时清键盘高
  单独预算（旧版面板叠加残留键盘高双扣已修）。真机待验：封顶内滚、发送键、
  表情插入光标、多行键盘/面板贴合。
- **字号层级上移**：@theme 令牌 text-sm 28→30rpx、text-xs 24→26rpx（三级口径：
  正文 30 / 次级 26 / 辅助 22），协议正文、更新日志条目、profile 说明段等正文级
  text-xs 改 text-sm；密集诊断面板保留 text-xs（已随令牌抬升）。
- **会话置顶/免打扰**：新表 conversation_prefs + 专用路由（参与者校验、部分更新
  合并、/api/db 不可达）；长按菜单设置、置顶排序、免打扰不计角标（列表与全局
  轮询同口径）；legacy 功能隐藏。生产 D1 已建表、Worker 已部署。
- **消息搜索**：服务端全量查询（仅本人会话、排除撤回/软删/暗号、LIKE 转义、
  限流、片段返回），chats 页搜索框双区共存。选服务端因本地缓存仅 100 条/会话。
- **缩略图 transform 未落地**：selfhost 存储忽略 transform 参数（原样原图，
  发图已压 1280px，浪费有界）；Workers 无图片库、CF Images 需付费开通。
  前端双传方案已评估（canvas 同批产 160 小图、约定路径、best-effort、降级原图），
  生产者侧在 chat/upload，需与 chat 任务合并的下一轮落地，或 mao 开通 CF Images。
- **依赖大版本未升**：eslint 已出 10、zustand 已出 5；eslint 插件链
  （tailwindcss/react 插件）与 zustand/shallow 入口变化需独立轮次全量验证，
  不与功能改动混杂。typescript 5.4 同理随 Taro 升级评估。
- **界面扫尾**：硬编码色仅剩 var() fallback 与地图标记色（深浅双份），无 hover
  依赖，按压反馈覆盖无缺口。
- 验证：validate、unit、smoke、e2e、frontend-unit、adapter-contract、
  selfhost 构建全绿（数字见发版报告）；部署后 health db/storage=true，
  wx/mail=false 为待 mao 重填 Secret（已知，与本轮无关）。

## 七、第三轮（2.3.0，2026-12-15）完成情况

- **图片缩略图双传落地**（仅 selfhost，legacy 冻结不双传、消费不推导）：
  发图/头像同批 canvas 产 160px 小图，约定路径 `<dir>/<name>_thumb.jpg`
  （`src/lib/thumb-path.ts` 纯逻辑+单测），原图回包真实路径后 best-effort
  上传小图，失败/超时降级原图不阻塞发送；列表/图泡/头像小图优先、
  点击看原图，旧消息无小图首次 404 后负缓存降级。本地 37 张样本实测：
  1280px 主图中位 65.6KB → 160px 小图中位 2.9KB（约 4.4%），查看省约
  95.6% 流量，上传多约 3KB/张。遗留：账号注销后端只删原图，小图成
  孤儿，后续清理按 `_thumb.jpg` 约定一并删；图泡 200px 显示 160px
  小图高清屏略软。
- **依赖**：zustand 4.5.7→5.1.0（唯一 breaking 点 `zustand/shallow`
  第二参改 `useShallow`，config optimizeDeps 同步）。**eslint 10 阻塞**：
  eslint-config-taro 锁 eslint ^8、eslint-plugin-react 最新版 peer 上限
  ^9.7、eslint-plugin-import 上限 ^9，均无 eslint 10 兼容版；落地需
  放弃 react/import 两组规则或 peer 强行放行实测，属需拍板项，未半升。
  react 19/vite 8/babel 8/TS 7 被 Taro 4.2 peer 硬锁；Taro 4.3 整栈
  升级单独一轮。安全档 minor（tailwind 4.3 等）未批量升，避免与功能
  改动混杂、WXSS 产物需单独核对。
- **chat 拆分第三步**：抽纯函数 `computeChatLayout()` 预算等式+四态
  单测；修正输入栏高度算术（INPUT_ROW_HEIGHT 56→60，表情面板/上传条
  原重叠 4px 消除，单行视觉逐像素不变）。Realtime×typing×where 三角、
  发送链路、滚动锚定、图片流水线回归面仍大于收益，保留并已给出
  抽取顺序（typing→polling→where→realtime）待后续轮次。
- **界面扫尾**：login 输入字号/行高统一+busy 防重入；chats 名字截断
  结构、摘要行高、三态统一；chat 卡片宽/转写标题/顶栏统计/多选
  工具栏/chevron 字面量；profile 三行截断+弹层说明段升 text-sm；
  ping 图例/输入字号；batch 操作行 wrap/标签列/子命令宽/空态；
  location-track 正文层级/图例截断；OfflineBar 键盘/面板时上浮。
- **性能去重**：chats prefs 双拉消除（指纹守卫+节流）、where 双查合一、
  profile-cache 冷启动 memo 共用、chats 行 memo+双 tick 合一、
  chat store 逐字段 selector。包体积约 1.2M 全主包；batch-diag+
  location-track 分包约省 81K 主包下载，路由字符串牵动面大，单独一轮。
- 真机待验：表情面板/上传条贴合（安全区）、缩略图图泡清晰度与旧图
  降级、login busy、chats 长昵称截断与置顶收敛、断网 pill 位置。
