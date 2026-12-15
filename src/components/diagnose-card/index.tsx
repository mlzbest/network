import { View, Text } from '@tarojs/components';
import { memo, useState } from 'react';
import type { DiagnoseResult, ItemMeta, ItemStatus, ServerItemKey } from '@/api/net-diagnose';

interface Props {
  meta: ItemMeta;
  result?: DiagnoseResult;
  loading: boolean;
  /** 重试回调回传本项 key：调用方传稳定引用即可，memo 才有效 */
  onRetry: (key: ServerItemKey) => void;
}

const STATUS_LABEL: Record<ItemStatus, string> = {
  pass: '通过',
  warn: '警告',
  fail: '失败',
  na: '不适用',
  pending: '检测中',
  unsupported: '不支持',
};

/** 状态徽标配色：语义 token（-soft 弱底 + 状态色文字，深色自动提亮；原 0.12 弱底归 -soft） */
function badgeStyle(status: ItemStatus): { backgroundColor: string; color: string } {
  switch (status) {
    case 'pass':
      return { backgroundColor: 'var(--success-soft, rgba(21, 128, 61, 0.08))', color: 'var(--success, #15803d)' };
    case 'warn':
      return { backgroundColor: 'var(--warning-soft, rgba(180, 83, 9, 0.08))', color: 'var(--warning, #b45309)' };
    case 'fail':
      return { backgroundColor: 'var(--destructive-soft, rgba(220, 38, 38, 0.08))', color: 'var(--destructive, #dc2626)' };
    case 'unsupported':
      return { backgroundColor: 'var(--muted, #f1f5f9)', color: 'var(--muted-foreground, #64748b)' };
    default:
      return { backgroundColor: 'var(--primary-soft, rgba(3, 105, 161, 0.08))', color: 'var(--primary, #0369a1)' };
  }
}

/** 明细行：把 detail 对象拍平成 key/value 文本对（数组/对象转 JSON 预览） */
function flattenDetail(detail: Record<string, unknown>): Array<{ k: string; v: string }> {
  const rows: Array<{ k: string; v: string }> = [];
  for (const [k, v] of Object.entries(detail)) {
    if (v === undefined || v === null) continue;
    let text: string;
    if (Array.isArray(v)) {
      text = v.length === 0 ? '(空)' : v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join('、');
    } else if (typeof v === 'object') {
      text = JSON.stringify(v);
    } else {
      text = String(v);
    }
    if (text.length > 300) text = `${text.slice(0, 300)}…`;
    rows.push({ k, v: text });
  }
  return rows;
}

/**
 * 单项诊断卡（memo）：meta 是 DIAGNOSE_ITEMS 模块常量、result 按项对象引用稳定、
 * onRetry 由调用方传稳定回调——全量诊断逐项回包 / 输入框打字时，
 * 未变化的卡片整列跳过重绘，只重绘刚回包的那一张。
 */
const DiagnoseCard = memo(function DiagnoseCard({ meta, result, loading, onRetry }: Props) {
  const [expanded, setExpanded] = useState(false);

  const status: ItemStatus = loading ? 'pending' : result?.status ?? 'pending';
  const badge = badgeStyle(status);
  const summary = loading ? '正在执行检测…' : result?.summary ?? '等待诊断';
  const rows = result && expanded ? flattenDetail(result.detail) : [];

  return (
    <View className="bg-card border border-border rounded-lg mb-3 overflow-hidden">
      {/* 标题行 */}
      <View className="flex flex-row items-center px-4 py-3">
        <View className="flex flex-col flex-1">
          <View className="flex flex-row items-center">
            <Text className="text-foreground text-sm font-medium">{meta.title}</Text>
            <View className="ml-2 px-2 py-1 rounded flex flex-row items-center" style={{ backgroundColor: badge.backgroundColor }}>
              {loading && <View className="i-lucide-loader-2 w-3 h-3 animate-spin mr-1" style={{ color: badge.color }} />}
              <Text className="text-xs font-medium" style={{ color: badge.color }}>
                {STATUS_LABEL[status]}
              </Text>
            </View>
          </View>
          <Text className="text-muted-foreground text-xs mt-1 break-all">{meta.command}</Text>
        </View>
        <View className="flex flex-row items-center">
          {!loading && result && (
            <View
              className="px-3 py-3 rounded-md mr-1 bg-primary-soft active:opacity-60"
              onClick={(e) => {
                e.stopPropagation();
                onRetry(meta.key);
              }}
            >
              <Text className="text-primary text-xs">重试</Text>
            </View>
          )}
          {result && Object.keys(result.detail).length > 0 && (
            <View
              className="flex flex-row items-center px-2 py-3 -mr-2 active:opacity-60"
              onClick={() => setExpanded(!expanded)}
            >
              <Text className="text-muted-foreground text-xs">{expanded ? '收起' : '明细'}</Text>
              <View className={`i-lucide-chevron-down w-4 h-4 text-muted-foreground ${expanded ? 'rotate-180' : ''}`} />
            </View>
          )}
        </View>
      </View>

      {/* 结论行 */}
      <View className="px-4 pb-3">
        <Text className={`text-xs ${status === 'fail' ? 'text-destructive' : status === 'warn' ? 'text-warning' : 'text-muted-foreground'}`}>
          {summary}
        </Text>
        {result && !loading && result.durationMs > 0 && (
          <Text className="text-muted-foreground text-xs ml-2">{result.durationMs}ms</Text>
        )}
      </View>

      {/* 明细展开区 */}
      {rows.length > 0 && (
        <View className="px-4 pb-3 space-y-1">
          {rows.map((row) => (
            <View key={row.k} className="flex flex-row justify-between">
              <Text className="text-muted-foreground text-xs mr-2">{row.k}</Text>
              <Text className="text-foreground text-xs flex-1 text-right" style={{ wordBreak: 'break-all' }}>
                {row.v}
              </Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
});

export default DiagnoseCard;
