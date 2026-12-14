import { View, Text } from '@tarojs/components';
import Taro from '@tarojs/taro';
import { useState } from 'react';
import BatchProbePanel from '@/components/batch-probe-panel';
import FullDiagPanel from '@/components/full-diag-panel';
import { saveDeepDiagnoseTarget, takeBatchInput } from '@/lib/batch-diag-handoff';
import { markChatExit } from '@/lib/secret-entry';
import { reportPresence } from '@/lib/presence';
import ErrorBoundary from '@/components/error-boundary';
import { useThemeClass } from '@/store/theme-store';
import TopBar from '@/components/top-bar';
import OfflineBar from '@/components/offline-bar';
import { logDbg } from '@/lib/logger';

/**
 * 批量诊断独立页：从 ping 页输入区「多个地址一起测？」入口 navigateTo 进入。
 * 面板本体复用 components/batch-probe-panel（withCardShell=false，标题与外壳由本页提供）。
 *
 * 「详情」下钻在**本页内**展开全量分层诊断（components/full-diag-panel）——
 * 批量列表只跑 DNS + Ping 轻量两项，点详情后补齐多DNS比对/端口/路由/HTTP/TLS/
 * 多点拨测/吞吐等后续各项，不再跳回 ping 页。同时仍写入一次性交接 key：
 * 若用户之后手动返回 ping 页，可自动回填该目标并跑一次全量诊断（take 后即焚）。
 */
export default function BatchDiagPage() {
  const themeClass = useThemeClass();
  // 初始输入由 ping 页经 Storage 一次性交接（take 后即焚）
  const [initialText] = useState(() => {
    const v = takeBatchInput();
    logDbg(`[batch-diag] 📥 初始输入长度: ${v.length}`);
    return v;
  });

  // 下钻中的目标：非空时在本页内渲染全量诊断面板（null=停留在批量结果列表）
  const [deepTarget, setDeepTarget] = useState('');

  /** 下钻全量诊断：本页内展开完整分层诊断面板，并留一份交接给 ping 页备用 */
  const handleDeepDiagnose = (target: string) => {
    logDbg('[batch-diag] 🔬 页内下钻全量诊断:', target);
    saveDeepDiagnoseTarget(target);
    setDeepTarget(target);
  };

  return (
    <ErrorBoundary route="pages/batch-diag/index">
    <View className={`min-h-screen bg-background flex flex-col px-4 pb-6 ${themeClass}`}>
      <OfflineBar />
      <TopBar
        title="批量诊断"
        variant="plain"
        onBack={() => {
          if (deepTarget !== '') {
            logDbg('[batch-diag] ↩️ 从全量诊断收起面板，回到批量结果');
            setDeepTarget('');
            return;
          }
          logDbg('[batch-diag] 点击返回, navigateBack');
          markChatExit();
          reportPresence('offline');
          Taro.navigateBack().catch(() => Taro.reLaunch({ url: '/pages/ping/index' }));
        }}
      />
      <Text className="text-muted-foreground text-xs mb-5 leading-relaxed">
        {deepTarget !== ''
          ? '正在对该目标执行全量分层诊断（含 DNS、Ping 之后的端口、路由、HTTP、TLS、多点拨测、吞吐等各项）。'
          : '一次输入多个地址，轮流做 DNS + Ping 轻量探测，快速判断是不是只有某个网站打不开；点某行「详情」可在本页跑完全部检测项。仅检测自有或已获授权目标。'}
      </Text>

      {/* 两面板常驻挂载、display 切换：下钻再返回不丢批量输入/结果 state */}
      <View style={{ display: deepTarget !== '' ? 'none' : 'block' }}>
        <BatchProbePanel initialText={initialText} onDeepDiagnose={handleDeepDiagnose} withCardShell={false} />
      </View>
      {deepTarget !== '' && (
        <FullDiagPanel target={deepTarget} onClose={() => { logDbg('[batch-diag] 关闭全量诊断，回到批量结果'); setDeepTarget(''); }} />
      )}
    </View>
    </ErrorBoundary>
  );
}
