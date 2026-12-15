/**
 * 会话偏好（置顶/免打扰）与消息搜索的纯逻辑辅助。
 *
 * 为什么走专用路由而不是 /api/db 白名单（schema-map/ownership/query-engine）：
 *  - 偏好写入必须先校验「调用者是会话参与者」并做部分更新合并（只改 pinned
 *    时不能把 muted 冲掉），通用 query-engine 的 upsert 是整行覆盖语义，
 *    表达不了「未传字段保持不变」；
 *  - 搜索需要跨 conversations/messages/profiles 三表 JOIN + 软删/隐藏/
 *    撤回多重排除 + LIKE 转义 + 限流，通用单表引擎同样表达不了；
 *  - 因此 conversation_prefs 刻意不登记 schema-map，/api/db 不可达，
 *    与 auth 安全表同一口径，攻击面只剩下面两个专用端点。
 * 纯函数单独成文件：unit-tests 可直接 import，不触 DB。
 */

/** pinned/muted 入参归一化：只接受 boolean 或 0/1，其余返回 null（非法）。 */
export function normalizePrefFlag(v: unknown): 0 | 1 | null {
  if (v === true || v === 1) return 1;
  if (v === false || v === 0) return 0;
  return null;
}

/**
 * LIKE 模式转义：用户关键词里的 % / _ / \ 必须按字面匹配，
 * 否则搜「100%」会变成通配、搜「_」会命中任意单字（结果集被放大，
 * 虽仍限本人会话，但语义错误且可被用来枚举）。与 SQL 的 ESCAPE '\' 配对。
 */
export function escapeLikePattern(keyword: string): string {
  return keyword.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** 搜索结果片段：以首次命中为中心截取，命中不在截断窗内则取开头。 */
export function buildSearchSnippet(content: string, keyword: string): string {
  const text = String(content ?? '');
  const idx = text.toLowerCase().indexOf(keyword.toLowerCase());
  if (idx < 0) return text.length > 80 ? `${text.slice(0, 80)}…` : text;
  const start = Math.max(0, idx - 30);
  const end = Math.min(text.length, idx + keyword.length + 50);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/** 搜索 limit 归一化：默认 30，封顶 50（结果上限，防一次拉全历史）。 */
export function normalizeSearchLimit(v: unknown): number {
  const n = typeof v === 'number' ? Math.floor(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return 30;
  return Math.min(50, n);
}
