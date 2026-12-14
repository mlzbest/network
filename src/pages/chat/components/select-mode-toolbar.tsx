import { View, Text } from '@tarojs/components';

/**
 * 多选删除模式工具栏（自 chat/index.tsx 抽出的独立展示组件）：
 * props 进、事件出，无状态耦合；加大按钮与间距避免误触。
 */
export default function SelectModeToolbar({
  selectedCount,
  totalCount,
  onToggleSelectAll,
  onDeleteSelected,
  onExit,
}: {
  selectedCount: number;
  totalCount: number;
  onToggleSelectAll: () => void;
  onDeleteSelected: () => void;
  onExit: () => void;
}) {
  return (
    <View className="flex items-center gap-2 px-4 py-3 bg-secondary border-b border-border">
        <Text className="text-sm text-foreground flex-1">已选 {selectedCount} 条</Text>
        <View
          onClick={onToggleSelectAll}
          className="px-5 py-3 rounded-lg bg-card border border-border active:bg-muted"
        >
          <Text className="text-base text-primary">
            {selectedCount === totalCount && totalCount > 0 ? '取消全选' : '全选'}
          </Text>
        </View>
        <View
          onClick={onDeleteSelected}
          className={`px-6 py-3 rounded-lg ${selectedCount > 0 ? 'bg-destructive' : 'bg-muted active:opacity-60'}`}
        >
          <Text className={`text-base font-medium ${selectedCount > 0 ? 'text-destructive-foreground' : 'text-muted-foreground'}`}>删除</Text>
        </View>
        <View
          onClick={onExit}
          className="px-5 py-3 rounded-lg bg-card border border-border active:bg-muted"
        >
          <Text className="text-base text-muted-foreground">取消</Text>
        </View>
      </View>
  );
}
