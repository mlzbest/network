/**
 * 会话列表纯格式化函数（自 index.tsx 抽出，低风险拆分第一步）：
 * 时间文案、最后一条消息摘要、摘要缩略图、显示名。无 hooks/JSX/副作用，
 * 可独立单测；页面只负责渲染与状态。
 */
import type { ConversationWithPeer } from '@/api/conversations';

export function formatTime(dateStr: string | null): string {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  const hm = `${h}:${m}`;
  const now = new Date();
  const dayDiff = Math.floor(
    (new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() -
      new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) /
      86400000,
  );
  // 今天：时分；昨天：「昨天 HH:mm」；本周内（7天内）：「周X」；更早：月日（跨年带年份）
  if (dayDiff <= 0) return hm;
  if (dayDiff === 1) return `昨天 ${hm}`;
  if (dayDiff < 7) {
    const weekNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return weekNames[d.getDay()];
  }
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() < now.getFullYear() ? `${d.getFullYear()}-${mm}-${dd}` : `${mm}-${dd}`;
}

/**
 * 会话列表最后一条消息摘要。
 * conversations.last_message 是发送时写入的冗余快照，非文字消息存的是类型占位符
 * （'[file]' / '[image]' / '[voice]' 等）。这里统一按 RPC 带回的 last_message_type
 * 重建可读文案：
 * - file → 「[文件] 真实文件名」（文件名取 last_visible_content）
 * - voice → 「[语音] 0:12」（时长来自语音消息 content，形如 '[12s]'，见 chat 页 handleUploadVoice）
 * - image → 「[图片]」（缩略图由渲染层用 last_message_media_url 单独画）、emoji → 「[表情]」
 * 其他类型（含 text）维持原快照口径；RPC 不可用时 type 缺失 → 对快照做占位符翻译兜底。
 */
export const TYPE_LABEL: Record<string, string> = {
  image: '[图片]',
  voice: '[语音]',
  emoji: '[表情]',
  // ⚠️ location 必须在这里登记：位置消息的 content 是 `{lat,lng,name,address}` 的 JSON 串，
  //    漏登记会让会话列表直接把原始 JSON 渲染出来（用户会看到 {"lat":39.9,...} 这种脏数据）。
  location: '[位置]',
  // 暗号回执（where_ack）是纯信号消息，content 形如 `where_ack:<uuid>`。
  // 它不该出现在会话列表摘要里——登记成空串，由 summarizeLastMessage 跳过该条取上一条。
  where_ack: '',
};

/**
 * 语音时长串 → 'm:ss'。语音消息的 content 落库形态是 `[12s]`（秒数向上取整），
 * 也兼容历史里可能出现的裸数字/`12s`。解析不出来就返回空串，摘要退回纯 `[语音]`。
 */
export function formatVoiceDuration(raw?: string): string {
  const m = /\[?(\d+(?:\.\d+)?)s?\]?/i.exec(raw || '');
  if (!m) return '';
  const total = Math.max(0, Math.round(Number(m[1])));
  if (!Number.isFinite(total)) return '';
  const mm = Math.floor(total / 60);
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

/**
 * 摘要行是否需要展示左侧缩略图（目前仅图片消息有 media_url 可用）。
 * 优先用小图地址（selfhost 双传约定小图/legacy transform），缺失或加载失败时降级回原图直链——
 * 宁可多耗一点流量也不能让列表画不出图。
 */
export function getSummaryThumbUrl(item: ConversationWithPeer): string {
  if (item.last_message_revoked) return '';
  if (item.last_message_type !== 'image') return '';
  return item.last_message_thumb_url || item.last_message_media_url || '';
}

export function summarizeLastMessage(item: ConversationWithPeer): string {
  const snap = item.last_message || '';
  // 暗号回执（where_ack）是纯信号消息，不该出现在摘要里。
  // ⚠️ 必须在最前面拦截：它的 content_type 是 'text'，会一路走到最后的 fallback
  //    把 `where_ack:<uuid>` 原样显示在会话列表上（用户会看到一串内部协议串）。
  if (snap.startsWith('where_ack:')) return '暂无消息';
  if (item.last_message_type === 'file') {
    // 优先 RPC 直出的真实文件名；缺失时退回快照（剥掉可能的 '[文件] ' 前缀）
    const name = item.last_message_content || snap.replace(/^\[(?:file|文件)\]\s*/, '');
    return `[文件] ${name || '文件'}`;
  }
  if (item.last_message_type === 'voice') {
    const dur = formatVoiceDuration(item.last_message_content);
    return dur ? `[语音] ${dur}` : TYPE_LABEL.voice;
  }
  const label = item.last_message_type ? TYPE_LABEL[item.last_message_type] : undefined;
  if (label) return label;
  // RPC 不可用（降级轮询/旧缓存快照）时，把英文占位符就地翻译，避免列表露出 [image]/[voice]
  const fallback = snap.replace(/^\[(image|voice|emoji|location)\]$/, (_m, t) => TYPE_LABEL[t]);
  return fallback || '暂无消息';
}

export function getDisplayName(nickname: string | null, username: string | null): string {
  return nickname || username || '微信用户';
}
