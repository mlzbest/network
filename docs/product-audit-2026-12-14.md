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
