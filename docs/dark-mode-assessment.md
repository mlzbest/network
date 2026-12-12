# 深色模式评估（2026-12-12，已接入）

> 状态更新：已按本文四期方案接入（token 双套值 + 字面量清零 + theme.json 原生层 + 设置页外观三档：跟随系统/浅色/深色）。真机验收清单见 §5，仍待逐项真机过。手动偏好与系统不一致时原生层（tabBar/胶囊/原生弹层）只跟随系统，为微信平台限制。

> 结论先行：**地基已有一半**——语义色 token（CSS 变量）+ Tailwind 工具类已是主流用法，
> 真正的存量负担是 166 处散落的颜色字面量与原生层（tabBar/窗口）配置。
> 建议按「token 双套值 → 字面量清零 → 原生层 theme.json → 真机验收」四期推进，
> 不要半接入（只翻 token 不清字面量会出现深底上贴浅色块的半成品）。
> 本文档仅评估，未改任何现有颜色行为。

## 1. 现状盘点（2026-12-12 实测）

### 1.1 已有 token 体系（好消息）

- `src/app.css`（103 行）在 `:root, page` 定义 19 个语义色变量
  （`--background/--foreground/--card/--popover/--primary/--secondary/--muted/--accent/
  --destructive/--border/--input/--ring/--wechat` 及各自 `-foreground`），
  并经 `@theme inline` 映射为 Tailwind 颜色（`bg-background`、`text-muted-foreground` 等）。
- 语义 token 工具类在 tsx 中出现 **712 处**，是绝对主流；硬编码 Tailwind 调色板类
  （`bg-white`、`text-gray-*` 等）仅 **14 处**。
- 全部 8 个页面均为 `navigationStyle: 'custom'` 自绘顶栏——顶栏颜色走页面内 token，
  不依赖原生导航栏配色，这是深色适配最大的便利。
- 无任何 `dark:` 类（0 处）、无 `prefers-color-scheme`、无主题状态管理：
  目前是纯浅色单主题，没有半成品包袱。

### 1.2 颜色字面量存量（主要工作量）

`src` 内 hex/rgba 字面量共 **212 处**，分布在 **23 个文件**（src 共 94 个 ts/tsx）：

| 文件 | 处数 | 备注 |
|---|---|---|
| `src/app.css` | 46 | token 定义本身 + `@theme` 回退值，深色时在此加第二套值 |
| `src/pages/chat/index.tsx` | 23 | 气泡/状态色/遮罩 rgba |
| `src/pages/ping/index.tsx` | 18 | 诊断结果状态色 |
| `src/components/full-diag-panel/index.tsx` | 17 | 诊断面板 |
| `src/components/batch-probe-panel/index.tsx` | 17 | 诊断面板 |
| `src/components/diag-history-panel/index.tsx` | 12 | |
| `src/components/diagnose-card/index.tsx` | 11 | |
| `src/pages/location-track/index.tsx` | 9 | 地图覆盖物 |
| `src/pages/profile/index.tsx` | 8 | |
| `src/lib/location-track.ts` | 8 | 轨迹线色（canvas/map 绘制） |
| `src/components/multi-probe-panel/index.tsx` | 8 | |
| `src/lib/presence.ts` | 7 | 在线三态圆点色（语义色，深色需提亮） |
| `src/components/steps-compare-card/index.tsx` | 7 | |
| 其余 10 个文件 | ≤4/个 | 含 `src/app.config.ts` 4 处（见 1.3） |

高频字面量：`#dc2626`（21，=--destructive）、`#16a34a`（17，成功绿）、
`#d97706`（12，警告琥珀）、`rgba(0,0,0,0.5)`（15，弹层遮罩，深色可保留）、
`#ffffff`（9）、`#9ca3af`（6）、`#64748b`（5，=--muted-foreground）、`#2563eb`（5）。
即多数是**已有 token 或可新增语义 token（success/warning/info）的重复手写**，
不是五花八门的任意色——清零以机械替换为主。
另有 inline style 颜色约 95 行（`backgroundColor:`/`color:`），与上表大量重叠。

### 1.3 原生层现状

- `src/app.config.ts`：`window.navigationBarBackgroundColor: '#fff'`、
  `navigationBarTextStyle: 'black'`、`backgroundTextStyle: 'light'`；
  tabBar `color: '#999999'` / `selectedColor: '#07c160'` / `backgroundColor: '#ffffff'`，
  图标为 PNG（`message-square*.png`、`user*.png`，浅色版）。
- 无 `darkmode: true`、无 `themeLocation`（微信 theme.json 机制未启用）。
- 各页 `index.config.ts` 无颜色字段（custom 导航），无需逐页改。

## 2. Token 化方案（建议）

1. **双套 token 值**：`app.css` 保留浅色 `:root, page`；新增深色作用域覆盖同名变量。
   小程序端靠页面根节点 class（如 `.theme-dark`）切换变量，H5 可叠加
   `@media (prefers-color-scheme: dark)`。变量名不变 → 712 处工具类零改动自动跟随。
2. **补语义 token**：新增 `--success/--warning/--info`（及 `-foreground`/弱底色变体），
   收编 `#16a34a/#d97706/#2563eb` 家族；遮罩色抽 `--overlay`。
   状态色在深色下需提亮一档并验对比度（见 §4）。
3. **字面量清零**：166 处（app.css 外）逐文件替换为 token 工具类或 `var(--*)`；
   canvas/map 绘制色（location-track）改为运行时读 token 值或按主题选色表。
   建议加 lint 规则（或 CI grep 门禁）禁止 tsx 新增 hex/rgba 字面量，防回潮。
4. **主题来源**：跟随系统（微信 `wx.onThemeChange` / `getSystemInfoSync().theme`，
   H5 matchMedia）+ 可选手动开关存本地。注意 PrivacyShield 遮罩与启动首帧：
   主题必须在首帧渲染前确定（同步读缓存），避免深色用户开屏闪白——
   与现有「切后台不露聊天」同属首帧问题，一并真机验。

## 3. 工作量估算

| 期 | 内容 | 改动面 | 估算 |
|---|---|---|---|
| 一 | app.css 深色 token 值 + 主题状态/切换（跟随系统） | 2–3 文件 | 0.5 天 |
| 二 | 字面量清零：chat/ping 两页 + 诊断面板群（约 110 处） | ~8 文件 | 1 天 |
| 二 | 其余文件字面量 + 硬编码 Tailwind 类 14 处 | ~13 文件 | 0.5 天 |
| 三 | 原生层：app.config `darkmode`+theme.json、tabBar 深色图标 4 张、窗口背景 | 2 配置 + 素材 | 0.5 天（含素材） |
| 四 | 真机验收与对比度修正（见 §4 清单） | — | 0.5 天 |
| | **合计** | **~25 文件** | **约 3 人天** |

风险点不在代码量，在视觉验收：诊断面板状态色密度高、气泡/引用块/转写块层级多，
深色下靠 border 还是靠底色差分层需要逐屏定。

## 4. 原生层注意点

- **tabBar**：微信深色模式需 `app.json` 开 `darkmode: true` 并提供 theme.json
  （`@tabBarBackgroundColor` 等变量引用），tabBar 图标需深色版 PNG；
  未开 darkmode 时系统深色下 tabBar 仍白底——是最显眼的半成品信号，必须同批。
- **窗口/下拉背景**：`backgroundColor`、下拉刷新三点（`backgroundTextStyle`）
  同样进 theme.json；页面 custom 导航不受影响，但胶囊按钮由系统按主题渲染。
- **原生弹层**：`showToast/showModal/showActionSheet`、图片预览、选图/选文件、
  地图组件（location-track）跟随系统主题，页面内自绘弹层（登录明细/步数卡/
  表情面板/引用菜单）走 token——两者同屏时底色需接近，避免一深一浅。
- **键盘**：微信键盘跟随系统，输入栏 token 底色需与键盘深色衔接不跳色。
- **H5**：无原生层，matchMedia + 同一套变量即可；注意 H5 顶栏 preset
  （`src/presets/h5-navbar.tsx` 有 4 处字面量）。

## 5. 验收清单（接入时逐项真机过）

- [ ] 系统浅/深切换时已打开页面即时跟随（onThemeChange），冷启动首帧无闪白/闪黑
- [ ] ping/chats/chat/profile 四主屏 + 登录页：底色、卡片、分隔线层级可辨
- [ ] chat：我方/对方气泡、引用块、转写块、撤回/已读状态、表情面板、输入栏+键盘衔接
- [ ] 在线三态圆点与状态文案在深底上可辨（presence 色提亮后）
- [ ] 诊断面板群：成功/警告/失败状态色对比度 ≥ 4.5:1（正文）/ ≥ 3:1（大字与图标）
- [ ] 自绘弹层与原生弹层（toast/modal/选图）同屏底色协调；遮罩 rgba 深色下不过黑
- [ ] tabBar 深色底 + 图标、窗口下拉背景、胶囊区无白边
- [ ] PrivacyShield 遮罩在深色下仍全屏不露内容，切后台回来无一帧泄露（既有红线）
- [ ] 地图页轨迹线/标记深色可辨；图片消息不加滤镜（原图呈现）
- [ ] H5 深色（matchMedia）与小程序口径一致；手动开关（如做）持久化且不串账号
