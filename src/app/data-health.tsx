import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  Beaker,
  ChevronDown,
  Database,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Trash2,
  TrendingUp,
} from '@/components/icons';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge, type StatusTone } from '@/components/StatusBadge';
import { EmptyState } from '@/components/EmptyState';
import { useSettings, useTransactions } from '@/hooks/usePortfolio';
import { useLedger } from '@/hooks/useLedger';
import type { LedgerCheck } from '@/lib/calc/ledgerChecks';
import { useDemoDcaData } from '@/hooks/useDemoDcaData';
import {
  usePerformanceCacheStatus,
  useRefreshPerformanceCache,
} from '@/hooks/usePerformanceCache';
import { useSchwabAuthStatus, useSchwabReauthorize, useSchwabSyncStatus } from '@/hooks/useSchwabAuth';
import type { SchwabAuthStatus } from '@/lib/schwab';
import { supabase } from '@/lib/supabase';
import { backfillTrackedTargets, type BackfillRunProgress } from '@/lib/trackedSymbols';
import { addIsoDays, isoDateInNewYork } from '@/lib/nyse-calendar';
import { getSelectedBenchmark } from '@/lib/settings';
import { cn } from '@/lib/utils';
import { LOCAL_MODE } from '@/lib/localMode';
import { READ_ONLY_SHARE } from '@/lib/shareSession';
import { getLocalData } from '@/lib/localData';
import type { Database as Db } from '@/lib/database.types';

type ShareRow = Db['public']['Tables']['share_links']['Row'];
type TrackedSymbolCoverageRow = Db['public']['Functions']['tracked_symbol_coverage']['Returns'][number];
type TrackedSymbolCoverageRpcRow = Omit<TrackedSymbolCoverageRow, 'daily_rows' | 'adjusted_rows' | 'missing_days'> & {
  daily_rows: number | string;
  adjusted_rows: number | string;
  missing_days: number | string;
  coverage: number | string;
};

type Coverage = {
  ticker: string;
  name: string | null;
  assetType: string | null;
  points: number;
  adjustedPoints: number;
  missingDays: number;
  requiredStart: string | null;
  requiredEnd: string | null;
  priceMinDate: string | null;
  priceMaxDate: string | null;
  coveragePct: number;
  firstDate: string | null;
  lastDate: string | null;
  currentPosition: string;
  lastBackfillAt: string | null;
  backfillStatus: TrackedSymbolCoverageRow['backfill_status'];
  backfillError: string | null;
  firstTradeDate: string | null;
  status: 'ok' | 'warn' | 'bad';
  note: string;
};

export function DataHealthPage() {
  const qc = useQueryClient();
  const transactionsQuery = useTransactions();
  const txns = transactionsQuery.data ?? [];
  const { data: settings, isLoading: settingsLoading } = useSettings();
  const txnsLoading = transactionsQuery.isLoading;
  const selectedBenchmark = useMemo(() => getSelectedBenchmark(settings), [settings]);
  const [deletedLocalClosedSymbols, setDeletedLocalClosedSymbols] = useState<string[]>([]);

  const earliestDate = useMemo(() => {
    const tradeDates = txns.map((t) => t.trade_date);
    return [...tradeDates].sort()[0] ?? null;
  }, [txns]);
  const cacheStatus = usePerformanceCacheStatus(selectedBenchmark);
  const refreshCache = useRefreshPerformanceCache(selectedBenchmark);
  const ledger = useLedger({ live: true });
  const [backfillProgress, setBackfillProgress] = useState<BackfillRunProgress | null>(null);
  const schwabAuth = useSchwabAuthStatus();
  const schwabSync = useSchwabSyncStatus();
  const reauthorize = useSchwabReauthorize();

  const priceRows = useQuery<TrackedSymbolCoverageRow[]>({
    queryKey: ['tracked_symbol_coverage', selectedBenchmark],
    queryFn: async () => {
      if (LOCAL_MODE) return [];
      const { data, error } = await supabase.rpc('tracked_symbol_coverage', { p_benchmark: selectedBenchmark });
      if (error) throw error;
      return ((data as TrackedSymbolCoverageRpcRow[]) ?? []).map(normalizeCoverageRow);
    },
    enabled: !LOCAL_MODE && !READ_ONLY_SHARE,
    staleTime: 5 * 60_000,
  });

  const shareLinks = useQuery<ShareRow[]>({
    queryKey: ['share_links'],
    queryFn: async () => {
      if (LOCAL_MODE) return getLocalData().localShareLinks;
      const { data, error } = await supabase
        .from('share_links')
        .select('*')
        .order('created_at', { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
    enabled: !READ_ONLY_SHARE,
    staleTime: 60_000,
  });

  const coverage = useMemo(
    () => LOCAL_MODE ? buildLocalCoverage(deletedLocalClosedSymbols) : buildCoverage(priceRows.data ?? []),
    [deletedLocalClosedSymbols, priceRows.data],
  );
  const symbols = useMemo(() => coverage.map((row) => row.ticker), [coverage]);
  const backfillTargets = useMemo(
    () => coverage
      .filter((row) => row.requiredStart)
      .map((row) => ({
        symbol: row.ticker,
        requiredStart: row.requiredStart,
        requiredEnd: row.requiredEnd,
      })),
    [coverage],
  );

  const activeShares = (shareLinks.data ?? []).filter((s) => !s.revoked);
  const stalePrices = coverage.filter((c) => c.status !== 'ok');
  const adjustedMissing = coverage.filter((c) => c.points > 0 && c.adjustedPoints < c.points);
  const hasEvents = txns.length > 0;
  const cacheDirty = cacheStatus.data?.dirty ?? false;
  const cacheExists = cacheStatus.data?.exists ?? false;
  const cachePoints = cacheStatus.data?.points;
  const newestBenchmark = coverage.find((c) => c.ticker === selectedBenchmark)?.lastDate ?? null;
  const healthLoading = txnsLoading
    || settingsLoading
    || cacheStatus.isLoading
    || (!LOCAL_MODE && (priceRows.isLoading || shareLinks.isLoading));

  const backfillPrices = useMutation({
    mutationFn: async () => {
      if (LOCAL_MODE) return coverage.reduce((sum, row) => sum + row.points, 0);
      if (backfillTargets.length === 0) return 0;
      setBackfillProgress(null);
      const series = await backfillTrackedTargets(backfillTargets, {
        calendarSymbol: selectedBenchmark,
        limit: 10,
        onProgress: setBackfillProgress,
      });
      return series.reduce((sum, s) => sum + (s.points?.length ?? 0), 0);
    },
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['tracked_symbol_coverage'] }),
        qc.invalidateQueries({ queryKey: ['price_coverage'] }),
        qc.invalidateQueries({ queryKey: ['performance_cache_status'] }),
        qc.invalidateQueries({ queryKey: ['portfolio_history'] }),
        qc.invalidateQueries({ queryKey: ['quotes'] }),
      ]);
      await Promise.all([
        qc.refetchQueries({ queryKey: ['tracked_symbol_coverage'] }),
        qc.refetchQueries({ queryKey: ['price_coverage'] }),
        qc.refetchQueries({ queryKey: ['performance_cache_status'] }),
        qc.refetchQueries({ queryKey: ['portfolio_history'] }),
        qc.refetchQueries({ queryKey: ['quotes'] }),
      ]);
    },
  });

  const deleteClosedSymbol = useMutation({
    mutationFn: async (ticker: string) => {
      if (LOCAL_MODE) {
        setDeletedLocalClosedSymbols((items) => items.includes(ticker) ? items : [...items, ticker]);
        return;
      }
      const { error } = await supabase.rpc('hide_closed_tracked_symbol', {
        p_symbol: ticker,
        p_benchmark: selectedBenchmark,
      });
      if (error) throw error;
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['tracked_symbol_coverage'] });
      await qc.invalidateQueries({ queryKey: ['price_coverage'] });
    },
  });

  return (
    <div className="workbench-page space-y-5">
      <header className="workbench-intro">
        <p className="workbench-lede">
          {READ_ONLY_SHARE
            ? '账务核对：现金、持仓与对账单逐项核对的结果。'
            : LOCAL_MODE
              ? '本地 Debug 模式使用内置 10 年 QQQ 数据，不连接 Supabase / Quote Worker。'
              : '检查价格覆盖、业绩缓存、分享安全和计算输入状态。'}
        </p>
      </header>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <HealthTile
          icon={Activity}
          label="账务对账"
          value={ledger.loading ? '检查中' : !hasEvents && ledger.ledger.cash.length === 0 ? '缺数据' : ledger.unreconciled ? '未对账' : '已对账'}
          tone={ledger.loading ? 'info' : !hasEvents && ledger.ledger.cash.length === 0 ? 'bad' : ledger.unreconciled ? 'bad' : ledger.checks.some((c) => c.status === 'warn') ? 'warn' : 'ok'}
          detail={ledger.loading ? '正在读取账本' : `${txns.length} 笔交易 · ${ledger.ledger.cash.length} 条现金事件`}
        />
        {!READ_ONLY_SHARE && <HealthTile
          icon={Database}
          label="价格覆盖"
          value={healthLoading ? '检查中' : stalePrices.length === 0 ? '正常' : `${stalePrices.length} 项需检查`}
          tone={healthLoading ? 'info' : stalePrices.length === 0 ? 'ok' : 'warn'}
          detail={healthLoading ? '正在读取价格覆盖' : `${coverage.reduce((sum, c) => sum + c.points, 0)} 个日线点`}
        />}
        {!READ_ONLY_SHARE && <HealthTile
          icon={TrendingUp}
          label="计算缓存"
          value={healthLoading ? '检查中' : refreshCache.isPending ? '刷新中' : !cacheExists ? '未初始化' : cacheDirty ? '待刷新' : '最新'}
          tone={healthLoading || refreshCache.isPending ? 'info' : !cacheExists ? 'warn' : cacheDirty ? 'warn' : 'ok'}
          detail={healthLoading ? '正在读取缓存状态' : cachePoints != null ? `${cachePoints} 个曲线点` : refreshCache.isPending ? '正在重算' : '暂无缓存'}
        />}
        {!READ_ONLY_SHARE && <HealthTile
          icon={ShieldCheck}
          label="分享安全"
          value={healthLoading ? '检查中' : `${activeShares.length} 个有效`}
          tone={healthLoading ? 'info' : 'ok'}
          detail={healthLoading ? '正在读取分享链接' : `${(shareLinks.data ?? []).length} 个总链接`}
        />}
      </div>

      <LedgerChecksCard checks={ledger.checks} loading={ledger.loading} />

      {/* Maintenance reads owner-only server state, so a read-only share skips it. */}
      {!READ_ONLY_SHARE && (
        <>
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <CardTitle className="text-lg">运维操作</CardTitle>
                <CardDescription className="text-xs">
                  {LOCAL_MODE
                    ? '本地模式下价格和缓存来自内置样本；操作按钮只演示状态，不写外部服务。'
                    : '按顺序：先补价格，再刷缓存。业绩曲线使用当前基准的实际价格日，处理完成后回到「业绩」页确认曲线。'}
                </CardDescription>
              </div>
              {!READ_ONLY_SHARE && <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => backfillPrices.mutate()}
                  disabled={backfillPrices.isPending || (!LOCAL_MODE && backfillTargets.length === 0)}
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', backfillPrices.isPending && 'animate-spin')} />
                  补齐日线价格
                </Button>
                <Button
                  size="sm"
                  onClick={() => refreshCache.mutate()}
                  disabled={refreshCache.isPending || !hasEvents}
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', refreshCache.isPending && 'animate-spin')} />
                  刷新业绩缓存
                </Button>
              </div>}
            </div>
            {backfillPrices.isSuccess && (
              <p className="text-xs text-gain">
                {LOCAL_MODE ? '本地日线样本已确认完整。' : `日线价格已写入 ${backfillPrices.data ?? 0} 个数据点。`}
              </p>
            )}
            {backfillPrices.isPending && backfillProgress && (
              <p className="text-xs text-muted-foreground">
                正在补齐 {backfillProgress.currentTicker ?? '价格'}：已完成 {backfillProgress.completed}/{backfillProgress.total}，
                剩余 {backfillProgress.remaining}。中断后会从当前批次继续。
              </p>
            )}
            {backfillPrices.isError && (
              <p className="text-xs text-loss break-words">
                补齐失败：{(backfillPrices.error as Error)?.message ?? '未知错误'}。进度已保留，下次会继续当前批次。
              </p>
            )}
            {refreshCache.isSuccess && (
              <p className="text-xs text-gain">
                刷新完成。
                {cacheDirty && ' 缓存仍待更新，可能是日线价格刚写入，请稍后再刷新一次。'}
              </p>
            )}
            {refreshCache.isError && (
              <p className="text-xs text-loss break-words">
                刷新失败：{(refreshCache.error as Error)?.message ?? '未知错误'}
              </p>
            )}
          </CardHeader>
          <CardContent className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
            <StatusLine label="最早计算日期" value={earliestDate ?? '暂无'} />
            <StatusLine label="缓存更新时间" value={formatDateTime(cacheStatus.data?.updated_at)} />
            <StatusLine
              label="最近刷新耗时"
              value={cacheStatus.data?.refresh_ms != null ? `${cacheStatus.data.refresh_ms} ms` : '暂无'}
            />
            <StatusLine
              label="缓存错误"
              value={cacheStatus.data?.error ?? '无'}
              tone={cacheStatus.data?.error ? 'bad' : 'ok'}
            />
            <StatusLine
              label="交易日历"
              value={newestBenchmark ? `${selectedBenchmark} 价格日至 ${newestBenchmark}` : `等待 ${selectedBenchmark} 价格`}
              tone={newestBenchmark ? 'ok' : 'warn'}
            />
            <StatusLine
              label="复权价覆盖"
              value={adjustedMissing.length === 0 ? '完整' : `${adjustedMissing.length} 个 ticker 缺复权价`}
              tone={adjustedMissing.length === 0 ? 'ok' : 'warn'}
            />
            <StatusLine label="当前基准" value={selectedBenchmark} />
            <StatusLine label="监控代码" value={symbols.join(', ') || '暂无'} />
          </CardContent>
        </Card>

        {LOCAL_MODE ? (
          <LocalQuoteSourceCard />
        ) : (
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                <CardTitle className="text-lg">Schwab 授权与交易同步</CardTitle>
                  <CardDescription className="text-xs">
                    Schwab refresh token 有效期 7 天，过期后行情自动降级到 Yahoo 备用源，交易同步暂停。失效时点「重新授权」跳转 Schwab 登录，漏掉的交易会自动补上。
                  </CardDescription>
                </div>
                {!READ_ONLY_SHARE && <Button
                  size="sm"
                  variant={schwabAuth.data?.state === 'invalid_grant' ? 'default' : 'outline'}
                  onClick={() => reauthorize.mutate()}
                  disabled={reauthorize.isPending || schwabAuth.data?.state === 'unconfigured'}
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  {reauthorize.isPending ? '跳转中…' : '重新授权'}
                </Button>}
              </div>
              {reauthorize.isError && (
                <p className="text-xs text-loss break-words">
                  {(reauthorize.error as Error)?.message ?? '获取授权链接失败'}
                </p>
              )}
            </CardHeader>
            <CardContent className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
              <StatusLine
                label="Token 状态"
                value={schwabAuthValue(schwabAuth.isLoading, schwabAuth.data)}
                tone={schwabAuthTone(schwabAuth.isLoading, schwabAuth.data)}
              />
              <StatusLine
                label="Access token 有效期"
                value={
                  schwabAuth.data?.state === 'ok' && schwabAuth.data.expiresIn != null
                    ? `${schwabAuth.data.expiresIn}s`
                    : '—'
                }
              />
              <StatusLine
                label="详情"
                value={schwabAuth.data?.message ?? '无'}
                tone={schwabAuth.data?.message ? 'warn' : 'ok'}
              />
              {!READ_ONLY_SHARE && (
                <>
                  <StatusLine
                    label="交易同步"
                    value={schwabSync.isLoading ? '检测中…' : schwabSync.isError ? '状态未知' : schwabSync.data?.message ?? '尚未运行'}
                    tone={schwabSync.data ? { ok: 'ok' as const, stopped: 'bad' as const, error: 'bad' as const }[schwabSync.data.state] : 'warn'}
                  />
                  <StatusLine
                    label="上次同步成功"
                    value={schwabSync.data?.lastSuccessAt ? new Date(schwabSync.data.lastSuccessAt).toLocaleString('zh-CN') : '—'}
                  />
                  {(schwabSync.data?.issues ?? []).map((issue) => (
                    <StatusLine
                      key={issue.id}
                      label={`未入账 · ${issue.date} ${issue.type}`}
                      value={`${issue.description || '无说明'}：${issue.reason}`}
                      tone="warn"
                    />
                  ))}
                </>
              )}
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-lg">价格覆盖</CardTitle>
            <CardDescription className="text-xs">
              历史业绩曲线优先使用复权收盘价（含分红）；缺失时使用普通收盘价。
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0 sm:px-5 sm:pb-5">
            <div className="relative overflow-x-auto">
              <table className="w-full min-w-[920px] text-sm">
                <caption className="sr-only">价格覆盖：每个代码的历史价格区间与缺失天数</caption>
                <thead>
                  <tr className="border-b border-border bg-surface-elevated/50 text-muted-foreground">
                    <th className="px-4 py-2 text-left text-[11px] font-medium uppercase tracking-wider">Ticker</th>
                    <th className="px-4 py-2 text-left text-[11px] font-medium uppercase tracking-wider">名称</th>
                    <th className="px-4 py-2 text-left text-[11px] font-medium uppercase tracking-wider">监控状态</th>
                    <th className="px-4 py-2 text-left text-[11px] font-medium uppercase tracking-wider">Required Start</th>
                    <th className="px-4 py-2 text-left text-[11px] font-medium uppercase tracking-wider">Price Min</th>
                    <th className="px-4 py-2 text-left text-[11px] font-medium uppercase tracking-wider">Price Max</th>
                    <th className="px-4 py-2 text-right text-[11px] font-medium uppercase tracking-wider">Coverage</th>
                    <th className="px-4 py-2 text-right text-[11px] font-medium uppercase tracking-wider">复权覆盖</th>
                    <th className="px-4 py-2 text-left text-[11px] font-medium uppercase tracking-wider">状态</th>
                    <th className="px-4 py-2 text-right text-[11px] font-medium uppercase tracking-wider">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {coverage.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="px-4 py-6 text-center text-xs text-muted-foreground">
                        还没有监控代码 — 录入交易后会自动开始监控。
                      </td>
                    </tr>
                  ) : (
                    coverage.map((c) => (
                      <tr key={c.ticker} className="border-b border-border last:border-0">
                        <td className="px-4 py-2.5 font-medium">{c.ticker}</td>
                        <td className="px-4 py-2.5 text-muted-foreground">{c.name ?? '—'}</td>
                        <td className="px-4 py-2.5 text-muted-foreground">{positionLabel(c.currentPosition)}</td>
                        <td className="px-4 py-2.5 tnum text-muted-foreground">{c.requiredStart ?? '—'}</td>
                        <td className="px-4 py-2.5 tnum text-muted-foreground">{c.priceMinDate ?? '—'}</td>
                        <td className="px-4 py-2.5 tnum text-muted-foreground">{c.priceMaxDate ?? '—'}</td>
                        <td className="px-4 py-2.5 text-right tnum">{Math.round(c.coveragePct)}%</td>
                        <td className="px-4 py-2.5 text-right tnum">
                          {c.points > 0 ? `${Math.round((c.adjustedPoints / c.points) * 100)}%` : '—'}
                        </td>
                        <td className="px-4 py-2.5">
                          <StatusBadge tone={toStatusTone(c.status)} dot>
                            {c.note}
                          </StatusBadge>
                          {c.backfillError && (
                            <p className="mt-1 max-w-[260px] break-words text-[11px] text-loss">{c.backfillError}</p>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          {c.currentPosition === 'closed' && !READ_ONLY_SHARE ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-8 px-2 text-loss"
                              disabled={deleteClosedSymbol.isPending}
                              onClick={() => deleteClosedSymbol.mutate(c.ticker)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              删除
                            </Button>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
        </>
      )}

      {/* Share links belong to settings, which a read-only share cannot see. */}
      {!READ_ONLY_SHARE && <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-lg">分享链接审计</CardTitle>
          <CardDescription className="text-xs">
            报告视图只公开收益率曲线和持仓比例；完整只读另含金额与交易明细，由所有者逐条授权。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {(shareLinks.data ?? []).length === 0 ? (
            <EmptyState
              icon={ShieldCheck}
              title="还没有分享链接"
              description="在「设置」里生成第一个只读链接。"
            />
          ) : (
            (shareLinks.data ?? []).map((s) => (
              <div
                key={s.token}
                className={cn(
                  'flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2 text-xs',
                  s.revoked && 'opacity-60',
                )}
              >
                <code className="min-w-0 flex-1 truncate font-mono">
                  {maskToken(s.token)}
                </code>
                <StatusBadge tone={s.revoked ? 'neutral' : 'ok'} dot>
                  {s.revoked ? '已撤销' : '有效'}
                </StatusBadge>
                <StatusBadge tone={s.scope === 'full' ? 'warn' : 'neutral'}>
                  {s.scope === 'full' ? '完整只读' : '报告视图'}
                </StatusBadge>
                <span className="text-muted-foreground tnum">访问 {s.access_count ?? 0} 次</span>
                <span className="text-muted-foreground tnum">最近 {formatDateTime(s.last_accessed_at)}</span>
              </div>
            ))
          )}
        </CardContent>
      </Card>}

      {/* Seeding writes real rows, so it exists only in development builds. */}
      {!LOCAL_MODE && !READ_ONLY_SHARE && import.meta.env.DEV && <DemoDataPanel />}

      {healthLoading && (
        <p className="text-xs text-muted-foreground">正在读取数据健康状态…</p>
      )}
    </div>
  );
}

function LocalQuoteSourceCard() {
  const latest = getLocalData().localPortfolioHistory.series.at(-1)?.date ?? '暂无';
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-lg">本地行情源</CardTitle>
        <CardDescription className="text-xs">
          本地 Debug 版使用内置 10 年 QQQ 样本和派生股票价格，不需要登录、授权或连接 Quote Worker。
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
        <StatusLine label="行情源状态" value="本地样本可用" tone="ok" />
        <StatusLine label="授权逻辑" value="不需要 token" tone="ok" />
        <StatusLine label="最新样本日期" value={latest} />
      </CardContent>
    </Card>
  );
}

function HealthTile({
  icon: Icon,
  label,
  value,
  detail,
  tone,
}: {
  icon: typeof Activity;
  label: string;
  value: string;
  detail: string;
  tone: StatusTone;
}) {
  const toneClass: Record<StatusTone, string> = {
    ok: 'text-gain',
    warn: 'text-warn',
    bad: 'text-loss',
    info: 'text-brand',
    night: 'text-night',
    neutral: 'text-foreground',
  };
  const iconBg: Record<StatusTone, string> = {
    ok: 'bg-gain-soft',
    warn: 'bg-warn-soft',
    bad: 'bg-loss-soft',
    info: 'bg-brand-soft',
    night: 'bg-night-soft',
    neutral: 'bg-surface-elevated text-muted-foreground',
  };
  return (
    <Card className="p-4">
      <div className="flex items-start gap-3">
        <div className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-lg', iconBg[tone])}>
          <Icon className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[11px] uppercase tracking-wider text-muted-foreground">{label}</div>
          <div className={cn('mt-0.5 truncate text-base font-semibold', toneClass[tone])}>{value}</div>
          <div className="mt-0.5 truncate text-[11px] text-muted-foreground tnum">{detail}</div>
        </div>
      </div>
    </Card>
  );
}

function buildLocalCoverage(deletedClosedSymbols: string[]): Coverage[] {
  const { LOCAL_BENCHMARK } = getLocalData();
  const activeSymbols = ['SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'SMH', 'SGOV'];
  const rows = activeSymbols.map((ticker) => localCoverageRow(ticker, ticker === LOCAL_BENCHMARK ? 'benchmark' : 'active'));
  if (!deletedClosedSymbols.includes('VOO')) {
    rows.push({
      ...localCoverageRow('VOO', 'closed'),
      name: 'Vanguard S&P 500 ETF',
      assetType: 'ETF',
      requiredEnd: '2025-12-31',
      priceMaxDate: '2025-12-31',
      lastDate: '2025-12-31',
      note: '可删除',
    });
  }
  return rows;
}

function localCoverageRow(ticker: string, currentPosition: Coverage['currentPosition']): Coverage {
  const { LOCAL_BENCHMARK, localPriceMap, localPortfolioHistory } = getLocalData();
  const points = localPriceMap.get(ticker) ?? localPriceMap.get(LOCAL_BENCHMARK) ?? new Map<string, number>();
  const dates = [...points.keys()].sort();
  const first = dates[0] ?? null;
  const last = dates.at(-1) ?? null;
  return {
    ticker,
    name: localSymbolName(ticker),
    assetType: ticker === 'SGOV' ? 'Cash / Treasury' : ticker === 'NVDA' || ticker === 'AAPL' || ticker === 'MSFT' ? 'Stock' : 'ETF',
    points: dates.length,
    adjustedPoints: dates.length,
    missingDays: 0,
    requiredStart: first,
    requiredEnd: last,
    priceMinDate: first,
    priceMaxDate: last,
    coveragePct: 100,
    firstDate: first,
    lastDate: last,
    currentPosition,
    lastBackfillAt: localPortfolioHistory.generated_at,
    backfillStatus: 'ok',
    backfillError: null,
    firstTradeDate: first,
    status: 'ok',
    note: '完整',
  };
}

function localSymbolName(ticker: string) {
  const names: Record<string, string> = {
    QQQ: 'Invesco QQQ Trust',
    SPY: 'SPDR S&P 500 ETF',
    NVDA: 'NVIDIA',
    AAPL: 'Apple',
    MSFT: 'Microsoft',
    SMH: 'VanEck Semiconductor ETF',
    SGOV: 'iShares 0-3 Month Treasury Bond ETF',
    VOO: 'Vanguard S&P 500 ETF',
  };
  return names[ticker] ?? ticker;
}

function schwabAuthValue(loading: boolean, status?: SchwabAuthStatus): string {
  if (loading) return '检测中…';
  switch (status?.state) {
    case 'ok':
      return 'Schwab 行情正常';
    case 'invalid_grant':
      return 'Token 已失效 · 已降级 Yahoo';
    case 'unconfigured':
      return '行情源未配置';
    case 'error':
      return '状态未知';
    default:
      return '—';
  }
}

function schwabAuthTone(loading: boolean, status?: SchwabAuthStatus): 'ok' | 'warn' | 'bad' | undefined {
  if (loading || !status) return undefined;
  switch (status.state) {
    case 'ok':
      return 'ok';
    case 'invalid_grant':
      return 'bad';
    case 'error':
    case 'unconfigured':
      return 'warn';
    default:
      return undefined;
  }
}

function StatusLine({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: 'ok' | 'warn' | 'bad';
}) {
  const toneClass: Record<NonNullable<typeof tone>, string> = {
    ok: 'text-gain',
    warn: 'text-warn',
    bad: 'text-loss',
  };
  return (
    <div className="rounded-lg border border-border bg-surface px-3 py-2">
      <div className="text-[11px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className={cn('mt-1 truncate text-sm font-medium tnum', tone && toneClass[tone])}>{value}</div>
    </div>
  );
}

const CHECK_TONE: Record<LedgerCheck['status'], StatusTone> = {
  pass: 'ok',
  fail: 'bad',
  warn: 'warn',
  unavailable: 'neutral',
};

const CHECK_LABEL: Record<LedgerCheck['status'], string> = {
  pass: '通过',
  fail: '未通过',
  warn: '需关注',
  unavailable: '无法校验',
};

/** Accounting checks: the numbers are only shown as reconciled when these pass. */
function LedgerChecksCard({ checks, loading }: { checks: LedgerCheck[]; loading: boolean }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-lg">账务核对</CardTitle>
        <CardDescription className="text-xs">
          标记“阻断”的检查未通过时，总览和业绩页会在相关数字旁显示“数据未对账”。
        </CardDescription>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="h-40 animate-pulse rounded-lg bg-surface-elevated" aria-busy="true" />
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {checks.map((check) => (
              <li key={check.id} className="flex flex-col gap-1 px-3 py-2.5 sm:flex-row sm:items-start sm:gap-3">
                <div className="flex shrink-0 items-center gap-2 sm:w-44">
                  <StatusBadge tone={CHECK_TONE[check.status]} dot>{CHECK_LABEL[check.status]}</StatusBadge>
                  <span className="text-sm font-medium">{check.label}</span>
                </div>
                <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
                  {check.blocking && <span className="mr-1 rounded border border-border px-1 text-[10px]">阻断</span>}
                  {check.message}
                </p>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function DemoDataPanel() {
  const demo = useDemoDcaData();
  const [open, setOpen] = useState(false);
  const [confirmSeed, setConfirmSeed] = useState(false);
  return (
    <Card>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-3 px-5 py-3 text-left"
      >
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-surface-elevated text-muted-foreground">
            <Beaker className="h-4 w-4" />
          </div>
          <div>
            <div className="text-sm font-medium">测试数据</div>
            <div className="text-[11px] text-muted-foreground">
              生成 10 年 QQQ 月定投，便于与 IBKR 对照曲线。会写真实数据库行，可一键清除。
            </div>
          </div>
        </div>
        <ChevronDown className={cn('h-4 w-4 text-muted-foreground transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="border-t border-border px-5 py-4">
          <div className="flex flex-wrap items-center gap-2">
            {confirmSeed ? (
              <>
                <Button
                  size="sm"
                  variant="destructive"
                  onClick={() => { demo.seed(); setConfirmSeed(false); }}
                  disabled={demo.busy}
                >
                  {demo.seeding ? '生成中…' : '确认写入数据库'}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmSeed(false)} disabled={demo.busy}>
                  取消
                </Button>
              </>
            ) : (
              <Button size="sm" onClick={() => setConfirmSeed(true)} disabled={demo.busy}>
                {demo.seeding ? '生成中…' : '生成 10 年定投'}
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={demo.clear} disabled={demo.busy}>
              {demo.clearing ? '清除中…' : '清除测试数据'}
            </Button>
            {demo.message && (
              <span className={cn('text-xs', demo.message.includes('失败') ? 'text-loss' : 'text-muted-foreground')}>
                {demo.message}
              </span>
            )}
          </div>
          <p className="mt-3 text-[11px] text-muted-foreground">
            操作会触发缓存重算，可能需要几秒。完成后到「业绩」页查看曲线。
          </p>
        </div>
      )}
    </Card>
  );
}

function buildCoverage(rows: TrackedSymbolCoverageRow[]): Coverage[] {
  const today = isoDateInNewYork(new Date());
  const freshEnough = addIsoDays(today, -10);
  return rows.map((row) => {
    const points = row.daily_rows;
    const adjustedPoints = row.adjusted_rows;
    const first = row.first_daily_date;
    const last = row.last_daily_date;
    const requiredStart = row.required_start;
    const requiredEnd = row.required_end;
    const priceMinDate = row.price_min_date ?? row.first_daily_date;
    const priceMaxDate = row.price_max_date ?? row.last_daily_date;
    const coveragePct = Number(row.coverage ?? 0) * 100;
    let status: Coverage['status'] = 'ok';
    let note = '正常';
    if (row.backfill_status === 'failed' || row.backfill_status === 'unsupported') {
      status = 'bad';
      note = row.backfill_status === 'failed' ? '补齐失败' : '暂不支持';
    } else if (requiredStart && requiredEnd && requiredStart > requiredEnd) {
      // 当天新开仓:首笔交易日晚于基准最新收盘价日,必需窗口为空,
      // 还没有需要覆盖的交易日,零行不是缺价格(今晚收盘价同步后自愈)。
      status = 'ok';
      note = '新开仓·待收盘价';
    } else if (points === 0) {
      status = row.backfill_status === 'pending' ? 'warn' : 'bad';
      note = row.backfill_status === 'pending' ? '等待补齐' : '缺价格';
    } else if (row.backfill_status === 'partial' || row.missing_days > 0) {
      status = 'warn';
      note = `缺 ${row.missing_days} 个交易日`;
    } else if (requiredStart && first && first > addIsoDays(requiredStart, 7)) {
      status = 'bad';
      note = '起始覆盖不足';
    } else if (priceMaxDate && priceMaxDate < freshEnough) {
      status = 'warn';
      note = '价格偏旧';
    } else if (adjustedPoints < points) {
      status = 'warn';
      note = '缺复权价';
    }
    return {
      ticker: row.symbol,
      name: row.name,
      assetType: row.asset_type,
      points,
      adjustedPoints,
      missingDays: row.missing_days,
      requiredStart,
      requiredEnd,
      priceMinDate,
      priceMaxDate,
      coveragePct,
      firstDate: first,
      lastDate: last,
      lastBackfillAt: row.last_backfill_at,
      backfillStatus: row.backfill_status,
      backfillError: row.backfill_error,
      firstTradeDate: row.first_trade_date,
      currentPosition: row.current_position ?? 'closed',
      status,
      note,
    };
  });
}

function normalizeCoverageRow(row: TrackedSymbolCoverageRpcRow): TrackedSymbolCoverageRow {
  return {
    ...row,
    daily_rows: Number(row.daily_rows) || 0,
    adjusted_rows: Number(row.adjusted_rows) || 0,
    missing_days: Number(row.missing_days) || 0,
    coverage: Number(row.coverage) || 0,
  };
}

function positionLabel(value: string) {
  if (value === 'benchmark') return 'benchmark';
  if (value === 'watchlist') return 'watchlist';
  if (value === 'active') return 'active';
  return 'closed';
}

function toStatusTone(status: 'ok' | 'warn' | 'bad'): StatusTone {
  if (status === 'ok') return 'ok';
  if (status === 'warn') return 'warn';
  return 'bad';
}

function formatDateTime(value: string | null | undefined) {
  if (!value) return '暂无';
  try {
    return new Date(value).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return value;
  }
}

function maskToken(token: string) {
  if (token.length <= 12) return token;
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}
