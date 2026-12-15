/**
 * 应用更新日志——**版本号的唯一真源**。
 *
 * ⚠️ 版本口径（2026-12-14 起，语义化版本纪元；发版只改这一处）：
 * - 当前纪元用**语义化版本**（如 `2.0.1`），与 GitHub Actions 上传微信时填的版本号
 *   完全一致，对外渲染成 `v2.0.1`；每轮优化 patch+1（见仓库 AGENTS.md 发布流程）；
 * - 2026-10 的 V60~V75 是**旧纪元**（Meoo 时代纯数字发布序号），条目保留可查，
 *   渲染为 `V75` 并在列表中以「旧纪元」分隔线归档，排序恒在语义化版本之后；
 * - `CHANGELOG[0].version` 即「当前发布版本」。profile 页「关于」行取构建期注入的全局常量
 *   `APP_RELEASE_VERSION`，`<ChangelogList>` 的「当前版本」徽标取本文件导出的
 *   `RELEASE_VERSION`——两者由同一处派生，永远相等，不存在第二份人工维护的副本；
 * - `config/index.ts` 在**构建期**读取本文件顶部条目，把 `package.json` 的 version 自动对齐
 *   过去，并把同一个值注入为全局常量。人工只需维护本文件，杜绝版本漂移；
 * - 正式版里微信会回包真实版本号（`getAccountInfoSync().miniProgram.version`，即上传时
 *   填的语义化版本），此时以微信为准；开发版/体验版该字段为空串，回落到本文件的值。
 * - 根目录 CHANGELOG.md / VERSION_HISTORY.json 只是本文件的镜像摘要，真源永远是这里；
 *   `scripts/bump-version.js` 会同步改这三处，`scripts/upload.js` 已废弃（走 GitHub Actions）。
 */

import { logDbg } from './logger';

export interface ChangelogEntry {
  /** 版本号：当前纪元语义化（如 '2.0.1'，渲染 v2.0.1）；旧纪元纯数字（如 '75'，渲染 V75） */
  version: string;
  /** 上线日期 YYYY-MM-DD（取自该版本最后一次提交的日期） */
  date: string;
  /** 一句话主题 */
  title: string;
  /** 主要改动点，面向使用者描述，不写内部实现术语 */
  items: string[];
}

/**
 * 更新日志列表项：在 ChangelogEntry 基础上允许「只有版本号与日期、没有改动说明」。
 *
 * ⚠️ 为什么需要它（缺陷⑮，用户报「更新日志有跳版本，比如 V73--V64-V63」）：
 *   微信后台每次上传发布都会把发布号 +1，但**不是每次发布都值得写一条更新日志**
 *   （可能只是修个错别字、调个文案）。于是 CHANGELOG 里只记录「有内容可写」的版本，
 *   发布号序列天然会出现空档（如 73 之后直接是 64）。
 *   旧实现把「关于」行的真实发布号（73）硬覆盖到 CHANGELOG 顶部条目（原本是 65）上，
 *   结果列表渲染成 73 → 64 → 63：既不是降幂连续、又让人以为中间版本被漏掉了。
 *   正解：**发布记录（RELEASES）与更新日志（CHANGELOG）分开**——发布记录负责
 *   「每个发布号 + 真实发布日期」的完整序列，更新日志只负责「有内容可写的版本」的说明文案；
 *   列表按发布号降幂合并两者，没有说明文案的版本只显示版本号与日期。
 */
export interface ChangelogListItem {
  version: string;
  date: string;
  /** 无说明文案的版本为 undefined（列表只显示版本号与日期） */
  title?: string;
  items?: string[];
}

/**
 * 发布记录——**发布号与真实发布日期的唯一真源**。
 *
 * ⚠️ 与 CHANGELOG 的分工（勿再合并成一份）：
 *   - 本数组记录**每一次真实发布**（发布号 + 发布日期），是「关于」行版本号与列表排序的依据；
 *   - CHANGELOG 只记录**有内容可写的版本**的改动说明，允许与发布号序列存在空档。
 *
 * ⚠️ 维护方式：每次在微信后台上传发布后，在**顶部**追加一条 `{ version, date }`。
 *   `version` 必须与微信后台的发布号完全一致（纯数字字符串），`date` 填真实发布当天。
 *   若这次发布有值得说明的改动，再在 CHANGELOG 顶部追加同版本号的说明条目。
 *
 * ⚠️ 为什么不能只靠 CHANGELOG 推断发布号：CHANGELOG 会跳号（见 ChangelogListItem 注释），
 *   用它当发布序列会让列表出现「73 → 64」这种断崖，用户会以为版本被漏掉了。
 */
export const RELEASES: { version: string; date: string }[] = [
  { version: '2.5.0', date: '2026-12-15' },
  { version: '2.4.1', date: '2026-12-15' },
  { version: '2.4.0', date: '2026-12-15' },
  { version: '2.3.0', date: '2026-12-15' },
  { version: '2.2.0', date: '2026-12-15' },
  { version: '2.1.0', date: '2026-12-14' },
  { version: '2.0.2', date: '2026-12-14' },
  { version: '2.0.1', date: '2026-12-14' },
  { version: '2.0.0', date: '2026-12-14' },
  // ── 旧纪元（Meoo 时代纯数字发布序号，2026-10）──
  { version: '75', date: '2026-10-16' },
  { version: '74', date: '2026-10-11' },
  { version: '73', date: '2026-10-10' },
  { version: '72', date: '2026-10-10' },
  { version: '71', date: '2026-10-10' },
  { version: '70', date: '2026-10-10' },
  { version: '69', date: '2026-10-09' },
  { version: '68', date: '2026-10-09' },
  { version: '67', date: '2026-10-08' },
  { version: '66', date: '2026-10-08' },
  { version: '65', date: '2026-10-08' },
  { version: '64', date: '2026-10-08' },
  { version: '63', date: '2026-10-03' },
  { version: '62', date: '2026-09-30' },
  { version: '61', date: '2026-09-27' },
  { version: '60', date: '2026-09-24' },
];

/**
 * 更新日志。条目内容按 git 提交记录的功能上线时间归并整理，日期为真实提交日期。
 * 顺序：新 → 旧。**第一条永远是当前发布版本。**
 * ⚠️ 每次发版都要在顶部追加一条新条目（version 取上一个 +1），否则「关于」的版本号
 *    与更新日志会停在旧版本、和微信后台对不上。
 */
export const CHANGELOG: ChangelogEntry[] = [
  {
    version: '2.5.0',
    date: '2026-12-15',
    title: '稳定性与体验优化',
    items: [
      '修复冷启动时偶发收不到新消息的问题',
      '会话列表在后台不再空转刷新，更省电省流量',
      '批量诊断仅在 Wi-Fi 下预下载，移动数据更省流量',
      '诊断运行中防重复触发，单项重试更稳定',
      '搜索框可一键清除，改邮箱可重发验证码',
      '头像加载失败自动显示首字占位',
    ],
  },
  {
    version: '2.4.1',
    date: '2026-12-15',
    title: '修复样式兼容问题',
    items: ['修复样式兼容问题'],
  },
  {
    version: '2.4.0',
    date: '2026-12-15',
    title: '启动更快、图片更清晰',
    items: [
      '批量诊断与位置轨迹改为按需加载，首次打开下载更少、启动更快',
      '聊天图片预览清晰度提升，高清屏不再发软，流量仍省八成以上',
      '账号注销时同步清理图片小图，不留残留文件',
      '内部结构与依赖升级，后续迭代更稳',
    ],
  },
  {
    version: '2.3.0',
    date: '2026-12-15',
    title: '图片更省流量、界面细节打磨',
    items: [
      '图片列表与聊天图泡改用小图预览，点击仍看原图，省流量约九成',
      '登录防重复点击，长昵称与长搜索词不再挤压版式',
      '空状态与错误提示样式统一，窄屏卡片不再溢出',
      '会话列表与聊天页渲染性能优化，滑动更顺',
    ],
  },
  {
    version: '2.2.0',
    date: '2026-12-15',
    title: '会话置顶/免打扰、消息搜索与输入体验升级',
    items: [
      '会话列表长按可置顶、开启消息免打扰（免打扰会话不计入角标）',
      '搜索框可搜聊天记录：输入关键词即可找到历史消息并跳转会话',
      '聊天输入框支持多行：长文本自动增高，发送键发送',
      '全站字号上移一档，正文与次级文字更易读',
      '聊天页内部结构重构，后续迭代更稳',
    ],
  },
  {
    version: '2.1.0',
    date: '2026-12-14',
    title: '产品级优化：隐私收口、账号与数据、UI 打磨',
    items: [
      '位置隐私收口：只有会话对方能看到你的位置，陌生人不再可见',
      '新增账号注销与个人数据导出（「我的」页面），注销需输密码二次确认',
      '新增用户协议与隐私说明入口，登录与「我的」页面均可查看',
      '界面打磨：文字对比度、按钮触控面积、点击反馈与加载状态全面优化，各页顶栏统一',
      '聊天草稿自动保存，会话列表支持按昵称/用户名搜索',
      '新版本更新提示与断网感知：断网时有明确提示，恢复后自动续连',
      '修复统计与清空记录等若干问题；微信账号换设备后「设置/修改密码」判定更准确',
    ],
  },
  {
    version: '2.0.2',
    date: '2026-12-14',
    title: '修复删除整个会话报错',
    items: [
      '修复自建后端模式下删除整个会话直接报错的问题（适配层补齐 upsert，后端同步支持）',
      '单方删除仅对自己隐藏、双方都删除才彻底清理的语义不变',
    ],
  },
  {
    version: '2.0.1',
    date: '2026-12-14',
    title: '版本号体系统一与隐私遮罩图案',
    items: [
      '版本号改为语义化版本，与微信后台上传版本号一致；旧版 V60~V75 记录归档保留',
      '更新日志补齐 2.0 大版本以来的改动说明',
      '切后台返回时的隐私遮罩加上网络节点图案，不再是纯色一整片',
    ],
  },
  {
    version: '2.0.0',
    date: '2026-12-14',
    title: '全面升级：新后端、安全与深色模式',
    items: [
      '后端整体迁移到自建服务（Cloudflare），数据全新开始，账号需重新注册',
      '多轮安全加固：登录限流、防枚举、改邮箱两步验证、令牌可吊销、媒体签名链接',
      '速度优化：聊天轮询与已读回执修复、列表渲染提速、包体积瘦身',
      '新增深色模式：默认跟随系统，也可手动切换浅色/深色',
      '网络诊断、微信步数、语音转文字、找回密码邮件全部迁入新后端',
      '发版改为自动上传开发版并出预览二维码，更新更快',
    ],
  },
  // ── 旧纪元（Meoo 时代，V60~V75）──
  {
    version: '75',
    date: '2026-10-16',
    title: '批量诊断指令说明与结果排版',
    items: [
      '批量诊断页新增 help 说明：选中哪条指令就显示哪条的用法与结果解读',
      '新增 all 指令，一次列出全部可用指令的总览清单',
      '修复在线状态查询结果排版粘连、字段连成一片看不清的问题',
      'ping 页按钮组调整：移除「强制重测」，改为「批量诊断」入口并统一图标风格',
    ],
  },
  {
    version: '74',
    date: '2026-10-11',
    title: '更新日志补全与版本号对齐',
    items: [
      '更新日志补齐 V66~V73 的改动说明，列表从最新版本连续排到 V60',
      '「关于」的版本号与更新日志首条严格同源，不再出现两处对不上',
      '修复预览环境下读取版本号报错的问题',
    ],
  },
  {
    version: '73',
    date: '2026-10-10',
    title: '更新日志与发布记录分离',
    items: [
      '更新日志改为只列出有改动说明的版本，不再出现空档版本占位',
      '版本号与日期统一取自发布记录，排序固定为从新到旧',
      '修复「关于」版本号与更新日志首条对不上的问题',
    ],
  },
  {
    version: '72',
    date: '2026-10-10',
    title: '会话列表刷新与在线状态修复',
    items: [
      '修复发完消息返回会话列表看不到最新摘要、必须下拉刷新的问题',
      '修复好友发消息后仍显示不在线、最后活跃时间停在旧值的问题',
      '会话列表新增「刚刚上线」轻提示，对方上线时一眼可见',
      '顶栏显示对方本次已在线时长',
    ],
  },
  {
    version: '71',
    date: '2026-10-10',
    title: '消息状态与删除修复',
    items: [
      '消息状态细化为发送中 / 已送达 / 已读，用对勾图标表示',
      '发送中的转圈图标加上旋转动画',
      '修复双方都删除后消息复活、重进会话闪退的问题',
      '修复已读状态被误标为双勾的问题',
    ],
  },
  {
    version: '70',
    date: '2026-10-10',
    title: '消息引用回复',
    items: [
      '长按消息可以引用回复，气泡上方显示被引用的原文',
      '点击引用块可定位到原消息',
    ],
  },
  {
    version: '69',
    date: '2026-10-09',
    title: '运动步数对比',
    items: [
      '新增每日运动步数对比，可查看双方最近几天的步数',
      '步数日期改为从新到旧排列',
      '首次同步会自动绑定微信身份，无需额外操作',
    ],
  },
  {
    version: '68',
    date: '2026-10-09',
    title: '语音转文字与文件收发',
    items: [
      '语音消息支持转文字，识别不成功时会说明具体原因',
      '可以发送文件，会话列表直接显示文件名',
      '图片、语音在会话列表里显示中文摘要，不再出现英文标记',
      '多图发送提速，气泡内逐张显示进度并可中途取消',
    ],
  },
  {
    version: '67',
    date: '2026-10-08',
    title: '顶栏与连点区域调整',
    items: [
      '修复顶栏图标被微信胶囊按钮遮挡的问题',
      '在线圆点与连点返回区域改为贴合对方昵称长度自适应',
      '步数对比改为顶栏入口弹层，不再占用消息区',
    ],
  },
  {
    version: '66',
    date: '2026-10-08',
    title: '版本号与更新日志对齐发布号',
    items: [
      '「关于」的版本号改为显示微信后台的实际发布号，格式统一为 V + 数字',
      '更新日志的版本号与「关于」同源同格式，不再出现两处对不上的情况',
      '新增可展开的更新日志，列出最近几个版本的主要改动',
    ],
  },
  {
    version: '65',
    date: '2026-10-08',
    title: '版本号构建期自动派生',
    items: [
      '版本号改为构建期从更新日志顶部自动派生，不再手工维护副本',
      '修复预览环境变量缺失导致的构建失败',
    ],
  },
  {
    version: '64',
    date: '2026-10-08',
    title: '语音转文字与文件收发',
    items: [
      '语音消息支持转文字，识别不成功时会说明具体原因',
      '可以发送文件，会话列表直接显示文件名',
      '图片、语音在会话列表里显示中文摘要，不再出现英文标记',
      '多图发送提速，气泡内逐张显示进度并可中途取消',
    ],
  },
  {
    version: '63',
    date: '2026-10-03',
    title: '在线状态与登录安全',
    items: [
      '新增三态在场状态：在线 / 离开 / 不在线，不在线时显示最后活跃时间',
      '可查看对方登录明细，进入需校验暗号',
      '登录页接入隐私遮罩并自绘顶栏，修复一批登录卡住与误报问题',
      '长会话支持分页加载历史消息',
    ],
  },
  {
    version: '62',
    date: '2026-09-30',
    title: '批量诊断与会话删除调整',
    items: [
      '多个地址一次测：批量诊断独立成页，结果可下钻查看全量检测项',
      '批量探测结果支持一键复制，含时间戳与逐项结论',
      '删除会话改为只对自己隐藏，双方都删除才彻底清理记录',
      '未读提示改为头像内的红点，去掉标签栏数字角标',
    ],
  },
  {
    version: '61',
    date: '2026-09-27',
    title: '个人资料与诊断 AI 解读',
    items: [
      '支持设置昵称与头像，头像自动压缩后上传、本地缓存秒开',
      '诊断结论可一键交给 AI 解读，输出照着做的排查步骤',
      '支持修改登录邮箱，并通过邮件验证码找回登录密码',
      '图片上传前先压缩，减少等待与流量',
    ],
  },
  {
    version: '60',
    date: '2026-09-24',
    title: '首个可用版本',
    items: [
      '消息收发：文字 / 图片 / 语音消息，支持撤回与已读回执',
      '网络诊断：DNS、Ping 等多项检测，结果可与历史记录对比',
      '页面闲置 120 秒自动退回诊断页，避免信息留在前台',
    ],
  },
];

/**
 * 当前发布版本号（语义化，如 '2.0.1'，不带 v 前缀）——由 CHANGELOG 顶部条目派生，**不单独维护副本**。
 * 构建期 `config/index.ts` 会把同一个值注入为全局常量 `APP_RELEASE_VERSION`（供 profile 页
 * 「关于」行使用），这里再导出同名常量供 `<ChangelogList>` 等运行时消费，两者永远相等。
 */
export const RELEASE_VERSION: string = CHANGELOG[0]?.version ?? '0';

/**
 * 是否旧纪元版本（Meoo 时代纯数字发布序号，如 '75'）。
 * 当前纪元是语义化版本（含 '.'，如 '2.0.1'）。两纪元靠格式区分，不另加字段。
 */
export function isLegacyVersion(version: string | undefined | null): boolean {
  const raw = normalizeVersion(version);
  return /^\d+$/.test(raw);
}

/**
 * 版本号对外展示格式：语义化版本补小写 v（`2.0.1` → `v2.0.1`），
 * 旧纪元纯数字补大写 V（`75` → `V75`，与当年叫法一致）。
 * ⚠️ 唯一格式化出口——「关于」行与更新日志条目都必须走它。
 * 已带 V/v 前缀的输入会被归一，防止出现 `vv2.0.1`。
 */
export function formatVersionLabel(version: string | undefined | null): string {
  const raw = normalizeVersion(version);
  if (!raw) return '';
  return isLegacyVersion(raw) ? `V${raw}` : `v${raw}`;
}

/** 版本号归一化：剥掉 V/v 前缀与空白，供比较与排序使用 */
export function normalizeVersion(version: string | undefined | null): string {
  return (version ?? '').trim().replace(/^[Vv]/, '');
}

/** 解析语义化版本为 [major, minor, patch]；非语义化返回 null */
function parseSemver(version: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(normalizeVersion(version));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/**
 * 版本号降幂比较（新 → 旧）。
 *
 * 规则：语义化版本（当前纪元）恒排在旧纪元纯数字之前；语义化内部按
 * major/minor/patch 数值降幂；旧纪元内部按数值降幂（不能按字符串，
 * '9' vs '73' 会排错）；其余异常格式排最后按字符串降序兜底。
 */
export function compareVersionDesc(a: string, b: string): number {
  const sa = parseSemver(a);
  const sb = parseSemver(b);
  if (sa && sb) {
    for (let i = 0; i < 3; i++) {
      if (sa[i] !== sb[i]) return sb[i] - sa[i];
    }
    return 0;
  }
  if (sa) return -1;
  if (sb) return 1;
  const na = Number(normalizeVersion(a));
  const nb = Number(normalizeVersion(b));
  const aNum = Number.isFinite(na) && normalizeVersion(a) !== '';
  const bNum = Number.isFinite(nb) && normalizeVersion(b) !== '';
  if (aNum && bNum) return nb - na;
  if (aNum) return -1;
  if (bNum) return 1;
  return normalizeVersion(b).localeCompare(normalizeVersion(a));
}

/**
 * 合并「发布记录」与「更新日志」，产出更新日志列表数据。
 *
 * 规则（缺陷⑮的修复核心 + 缺陷⑰「关于显示 V75、更新日志只到 V74」的修复）：
 * 1. 以 **RELEASES 为骨架**——每一次真实发布都进列表，保证「关于」行的版本号
 *    一定能在列表首条找到对应条目，不会再出现「关于比列表新」的错位；
 * 2. 有改动说明的版本（CHANGELOG 里写了 title/items）挂上说明文案；
 *    只发版、没写说明的版本只显示版本号与日期（渲染层给一句轻量说明）；
 * 3. 日期优先取 RELEASES 里的发布日期（发布记录是日期真源），
 *    RELEASES 未登记的版本回退用 CHANGELOG 自己的日期；
 * 4. 按发布号**降幂**排序（数值比较，见 compareVersionDesc）。
 *
 * ⚠️ 为什么骨架必须是 RELEASES 而不是 CHANGELOG（缺陷⑰的真实根因）：
 *   旧实现以 CHANGELOG 为骨架，只显示「写了说明」的版本。但发版时**很容易忘记**
 *   在 CHANGELOG 顶部追加条目（微信没有读取历史发布记录的接口，文案只能手写），
 *   一旦漏写，新发布号就不在列表里，用户看到「关于显示 V75、更新日志最新 V74」，
 *   反复反馈「版本更新还是没到最新版本」。以 RELEASES 为骨架后，只要发版时补一条
 *   发布记录（比写改动说明容易得多），列表首条就永远与「关于」一致。
 *
 * ⚠️ 日期口径（缺陷⑯，用户明确要求「后继版本日期以代码提交日期为准」）：
 *   微信后台的发布号与发布日期**只存在于微信服务器**，应用内拿不到
 *   （`getAccountInfoSync().miniProgram.version` 只回发布号、不回日期），
 *   所以「某次发布发生在哪一天」在本地无法核实。用户已确认：**后继版本的日期一律以
 *   代码提交日期为准**，界面上**不做「估算」之类的额外标注**——列表里所有日期口径统一，
 *   不再区分「真实发布日」与「代码提交日」。
 *
 * @param releases 发布记录，默认用本文件的 RELEASES
 * @param changelog 更新日志，默认用本文件的 CHANGELOG
 */
export function buildChangelogList(
  releases: { version: string; date: string }[] = RELEASES,
  changelog: ChangelogEntry[] = CHANGELOG,
): ChangelogListItem[] {
  // 发布号 → 改动说明（有说明的版本才在 map 里）
  const notes = new Map<string, ChangelogEntry>();
  for (const c of changelog) {
    const key = normalizeVersion(c.version);
    if (key) notes.set(key, c);
  }
  // 以发布记录为骨架：每个真实发布号都进列表
  const list: ChangelogListItem[] = [];
  const seen = new Set<string>();
  for (const r of releases) {
    const key = normalizeVersion(r.version);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const note = notes.get(key);
    list.push({ version: key, date: r.date, title: note?.title, items: note?.items });
  }
  // 兜底：CHANGELOG 里有、但 RELEASES 漏登记的版本也要显示（否则说明文案会凭空消失）
  for (const c of changelog) {
    const key = normalizeVersion(c.version);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    list.push({ version: key, date: c.date, title: c.title, items: c.items });
  }
  list.sort((a, b) => compareVersionDesc(a.version, b.version));
  // 关键证据日志：列表顺序与条数是排查「跳版本 / 排序不对 / 关于与列表错位」的第一手依据。
  // 正常应看到发布号严格降幂，且首条版本号 == RELEASE_VERSION（=「关于」行的构建版本）。
  const withNotes = list.filter((i) => i.title).length;
  logDbg(
    `[app-release] 🧾 更新日志列表已合并: 共 ${list.length} 条（其中 ${withNotes} 条有改动说明），` +
      `首条 ${formatVersionLabel(list[0]?.version)}，当前版本 ${formatVersionLabel(RELEASE_VERSION)}，` +
      `顺序 ${list.map((i) => formatVersionLabel(i.version)).join(' → ')}`,
  );
  return list;
}

/**
 * 用「关于」行显示的真实版本号补齐更新日志列表顶部。
 *
 * 【为什么必须补（用户连续 3 次反馈的真实根因）】
 *   更新日志列表以**随代码打包的静态 CHANGELOG** 为唯一骨架，而「关于」行的版本号在正式版里
 *   取自微信服务器回包（`getAccountInfoSync().miniProgram.version`）。两者是**两条独立的数据源**：
 *   微信后台每次上传发布都会把发布号 +1，但代码里的 CHANGELOG 只能靠人工在发版时追加条目。
 *   只要有一次发版忘记追加，用户就会看到「关于显示 V77、更新日志只到 V74」的错位——
 *   中间 V75/V76/V77 在代码里根本不存在，展示层再怎么排序也变不出来。
 *
 * 【为什么不能靠「自动同步」根治】
 *   微信**没有提供读取历史发布记录的接口**：`getAccountInfoSync()` 只回当前版本号，
 *   不回历史版本列表、发布日期或改动说明。所以「改动说明文案」永远只能人工编写，
 *   但「列表首条版本号与关于行一致」这件事**可以**在展示层做到——就是本函数。
 *
 * 【补什么】只在真实版本号**高于**列表首条时，于顶部插入一条**占位条目**：
 *   - version = 真实发布号（如 '77'）
 *   - date = 本机今天（东八区）
 *   - 无 title / items（不编造改动说明，只显示版本号与日期）
 *   占位条目由渲染层给一句轻量说明，避免用户以为界面坏了。
 *
 * 【幂等与安全】真实版本号与列表首条相等、或低于首条（开发版回落构建常量、或数据异常）时
 *   **原样返回**，不插入任何条目——保证开发版/体验版与历史数据完全不受影响。
 *
 * @param currentVersion 「关于」行显示的真实版本号（微信回包，可能带 V 前缀或为空）
 * @param list 已合并好的更新日志列表（默认用 buildChangelogList() 的产物）
 * @param today 占位条目的日期，默认取东八区今天（便于测试注入）
 */
export function withCurrentVersionPlaceholder(
  currentVersion: string | undefined | null,
  list: ChangelogListItem[] = buildChangelogList(),
  today: string = todayKeyShanghai(),
): ChangelogListItem[] {
  const cur = normalizeVersion(currentVersion);
  if (!cur) return list;
  // 只处理当前纪元的语义化版本；旧纪元纯数字（旧正式版回包）不往新列表顶部塞
  if (!parseSemver(cur)) return list;
  // 列表首条已 >= 当前版本（含相等）时不补；列表为空则直接补一条占位
  if (list.length > 0 && compareVersionDesc(cur, list[0].version) >= 0) return list;
  // 已存在同版本号条目（数据已补齐）时不重复插入
  if (list.some((i) => normalizeVersion(i.version) === cur)) return list;
  logDbg(
    `[app-release] 🩹 更新日志顶部补齐占位条目: ${formatVersionLabel(cur)}` +
      `（代码内最新为 ${list.length > 0 ? formatVersionLabel(list[0].version) : '无'}，` +
      `微信后台发布号已领先，说明发版时未追加改动说明）`,
  );
  return [{ version: cur, date: today }, ...list];
}

/** 东八区「今天」的 YYYY-MM-DD（与步数卡片同口径，避免设备时区异常导致日期错位） */
function todayKeyShanghai(): string {
  const now = new Date();
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    if (map.year && map.month && map.day) return `${map.year}-${map.month}-${map.day}`;
  } catch {
    /* 运行时不支持该 timeZone 时回落本地时区 */
  }
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

