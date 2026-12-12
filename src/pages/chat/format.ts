/**
 * chat 页纯格式化/摘要函数（自 index.tsx 抽出）。
 * 均为无状态纯函数：模块级函数引用恒定，消息列表每行调用时
 * 不会因父组件 tick 重建闭包（原 useCallback 固定引用的同义替代）。
 */
import type { Message } from '@/api/messages';
import { LOCATION_LABEL, decodeLocation, locationTitle } from '@/lib/location-message';
import { isWhereAck } from '@/lib/where-command';

export function formatTime(iso: string): string {
  const d = new Date(iso);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${h}:${m}`;
}

/** 消息列表日期分隔头：跨天时插入居中灰字（今天/昨天/周X/MM-DD，跨年带年份），
 * 与会话列表 formatTime 分级口径一致。同一天多条消息只出现一个头。 */
// ⚠️ 这两个是纯函数（不依赖任何 state），模块级函数引用恒定：
//    消息列表每行都会调它们，引用稳定后行内闭包不会因父组件 tick 而全部重建。
export function dateKey(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}
export function formatDateHeader(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const dayDiff = Math.floor(
    (new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() -
      new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) /
      86400000,
  );
  if (dayDiff <= 0) return '今天';
  if (dayDiff === 1) return '昨天';
  if (dayDiff < 7) {
    const weekNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return weekNames[d.getDay()];
  }
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() < now.getFullYear() ? `${d.getFullYear()}-${mm}-${dd}` : `${mm}-${dd}`;
}

// 消息的引用摘要文本（非文字消息用类型占位符表示）
export function quoteSummary(msg: Message): string {
  // 暗号回执是纯信号，不该被引用；真被引用时给个中性占位而不是露出协议串
  if (isWhereAck(msg)) return '[暗号]';
  if (msg.content_type === 'text') return msg.content;
  if (msg.content_type === 'emoji') return `[表情] ${msg.content}`;
  if (msg.content_type === 'image') return '[图片]';
  if (msg.content_type === 'voice') return '[语音]';
  if (msg.content_type === 'file') return `[文件] ${msg.content}`;
  // 位置：content 是 JSON 串，引用条里必须显示地点名而不是原始 JSON
  if (msg.content_type === 'location') {
    const loc = decodeLocation(msg.content);
    return loc ? `${LOCATION_LABEL} ${locationTitle(loc)}` : LOCATION_LABEL;
  }
  return msg.content;
}
