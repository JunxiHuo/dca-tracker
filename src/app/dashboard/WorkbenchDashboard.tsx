import { useMemo, useState, type ReactNode } from 'react';
import { TickerAvatar } from '@/components/TickerAvatar';
import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowUpRight,
  CheckCircle2,
  Database,
  FileUp,
  Plus,
  RefreshCw,
  WalletCards,
  type LucideIcon,
} from '@/components/icons';
import { Area, AreaChart, ResponsiveContainer, Tooltip, YAxis } from 'recharts';
import { HoldingsList } from '@/components/HoldingsList';
import { StatusBadge } from '@/components/StatusBadge';
import { UnreconciledBadge } from '@/components/UnreconciledBadge';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { formatGoalYears, signedPct, signedUsd, usd, changeColor } from '@/lib/format';
import { cn } from '@/lib/utils';
import { LOCAL_MODE } from '@/lib/localMode';
import { READ_ONLY_SHARE } from '@/lib/shareSession';
import type { DashboardModel } from './model';
import type { HistoryPoint } from '@/lib/calc/history';
import { summarizeLedgerWindow } from '@/lib/calc/portfolioLedger';

/** Ranges the overview offers, matching the performance page's vocabulary. */
const OVERVIEW_RANGES = ['1M', '3M', '6M', 'YTD', '1Y', 'ALL'] as const;
type OverviewRange = (typeof OVERVIEW_RANGES)[number];

const RANGE_LABELS: Record<OverviewRange, string> = {
  '1M': '近 1 个月',
  '3M': '近 3 个月',
  '6M': '近 6 个月',
  YTD: '今年以来',
  '1Y': '近 1 年',
  ALL: '全部区间',
};

/** Trailing window of a daily series. Pure — the caller owns the state. */
function sliceByRange(points: HistoryPoint[], range: OverviewRange): HistoryPoint[] {
  if (points.length === 0 || range === 'ALL') return points;
  const last = points[points.length - 1];
  const end = new Date(`${last.date}T00:00:00Z`);
  const start = new Date(end);
  if (range === 'YTD') start.setUTCMonth(0, 1);
  else if (range === '1M') start.setUTCMonth(start.getUTCMonth() - 1);
  else if (range === '3M') start.setUTCMonth(start.getUTCMonth() - 3);
  else if (range === '6M') start.setUTCMonth(start.getUTCMonth() - 6);
  else start.setUTCFullYear(start.getUTCFullYear() - 1);
  const from = start.toISOString().slice(0, 10);
  const sliced = points.filter((point) => point.date >= from);
  return sliced.length > 1 ? sliced : points;
}

export function WorkbenchDashboard({ model }: { model: DashboardModel }) {
  const {
    loading,
    coreError,
    pricesLoading,
    priceCalculating,
    priceBackfillPending,
    priceError,
    priceComplete,
    retryCore,
    retryPrices,
    retryQuotes,
    positions,
    selectedBenchmark,
    quoteByTicker,
    quotesLoading,
    quotesError,
    quotesNone,
    quotesPartial,
    cacheDirty,
    history: source,
    aggregates,
    dayChangePct,
    totalReturnPct,
    target,
    goal,
    contributionPace,
    xirr,
    portfolioCumulative,
    excessVsBenchmark,
    isEmpty,
    costBasisMode,
    ledgerChecks,
    ledgerSeries,
  } = model;

  const [range, setRange] = useState<OverviewRange>('1Y');

  const rangedSource = useMemo(() => sliceByRange(source, range), [source, range]);

  // The hero change follows the selected range and is split into its two
  // causes, so a deposit is never read as a return: NAV change = net external
  // flow + investment gain. The percentage is the range TWR, labelled as such.
  const rangeChange = useMemo(() => {
    const window = summarizeLedgerWindow(ledgerSeries, rangedSource[0]?.date ?? null);
    if (!window) return null;
    return {
      navChange: window.endingNavUsd - window.startingNavUsd,
      flow: window.externalFlowUsd,
      gain: window.pnlUsd,
      twr: window.periodTwr,
    };
  }, [ledgerSeries, rangedSource]);

  const chartRows = useMemo(() => {
    const step = Math.max(1, Math.ceil(rangedSource.length / 120));
    const rows = [];
    let index = 0;
    for (const point of rangedSource) {
      if (Number.isFinite(point.navUser) && index++ % step === 0) rows.push({ date: point.date, value: point.navUser });
    }
    const last = rangedSource.at(-1);
    if (last && rows.at(-1)?.date !== last.date) rows.push({ date: last.date, value: last.navUser });
    return rows;
  }, [rangedSource]);

  const dataState = quotesError || quotesNone
    ? { tone: 'bad' as const, label: '行情不可用', detail: '账户净值按最近可用收盘价估值' }
    : quotesPartial
      ? { tone: 'warn' as const, label: '行情不完整', detail: '部分持仓缺少最新价格' }
      : quotesLoading
        ? { tone: 'info' as const, label: '正在取价', detail: '等待行情源返回' }
        : { tone: 'ok' as const, label: '数据可用', detail: '持仓与现金已载入' };
  const quotesUnsettled = quotesLoading || quotesError || quotesNone || quotesPartial;

  if (loading) return <DashboardLoading />;

  if (coreError) {
    return <LoadNotice title="账本读取失败" detail="交易、现金事件或设置未能载入。请重试。" onRetry={retryCore} />;
  }

  if (!priceComplete && !isEmpty) {
    return (
      <div key="price-pending" className="workbench-page space-y-4">
        <LoadNotice
          title={pricesLoading ? '正在读取历史价格' : priceBackfillPending ? '正在补齐历史价格' : priceCalculating ? '正在计算账本' : '历史价格不完整'}
          detail={pricesLoading || priceBackfillPending || priceCalculating
            ? '账本已载入；需要价格的净值与收益将在价格齐备后显示。'
            : priceError ? '价格请求失败，净值与收益暂不可用。' : '部分价格仍缺失，净值与收益暂不可用。'}
          onRetry={pricesLoading || priceBackfillPending || priceCalculating ? undefined : retryPrices}
        />
        <Link className="workbench-link" to="/health">查看数据健康 <ArrowUpRight className="h-3.5 w-3.5" /></Link>
        <section className="workbench-panel" aria-label="已载入的持仓">
          <h2 className="text-sm font-semibold">当前持仓</h2>
          <p className="mt-2 text-xs text-muted-foreground">{positions.length} 个标的 · 估值待确认</p>
          <div className="mt-3 flex flex-wrap gap-2 text-sm">{positions.map((position) => <span key={position.ticker} className="inline-flex items-center gap-1.5"><TickerAvatar ticker={position.ticker} className="h-6 w-6 text-[9px]" />{position.ticker}</span>)}</div>
        </section>
      </div>
    );
  }

  if (isEmpty) {
    return (
      <div key="empty" className="workbench-page">
        <PageIntro
          eyebrow="Overview"
          title="先建立一份可核对的账本"
          description="导入完整历史或录入第一笔交易。确认前只做本地预览，不会直接写入数据。"
        />
        <section className="workbench-empty" aria-labelledby="empty-title">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-brand-soft text-brand">
            <WalletCards className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h2 id="empty-title" className="text-base font-semibold">组合还是空的</h2>
            <p className="mt-1 max-w-xl text-sm leading-6 text-muted-foreground">
              推荐先使用统一导入预览；它会识别 Schwab、IBKR 券商文件，并逐行标出导入、重复、忽略或阻止。
            </p>
          </div>
          {!READ_ONLY_SHARE && (
            <div className="flex flex-wrap gap-2">
              <Button asChild>
                <Link to="/transactions"><FileUp className="h-4 w-4" />开始导入</Link>
              </Button>
              <Button asChild variant="outline">
                <Link to="/transactions"><Plus className="h-4 w-4" />手工录入</Link>
              </Button>
            </div>
          )}
        </section>
      </div>
    );
  }

  const targetProgress = target > 0 ? Math.min(100, Math.max(0, (aggregates.nav / target) * 100)) : 0;
  const dateRange = source.length > 0
    ? `${source[0].date} 至 ${source[source.length - 1].date}`
    : '尚未生成历史曲线';

  return (
    <div key="ready" className="workbench-page">
      {/* A direction: one hero number beside a full-bleed curve, then sections. */}
      <section className="overview-hero" aria-label="总览核心数据">
        <header className="overview-hero-copy">
          <div className="min-w-0">
            <div className="workbench-eyebrow">{quotesUnsettled ? '账户净值 · 行情待确认' : '当前账户净值'}</div>
            <HeroValue value={aggregates.nav} />
            <UnreconciledBadge checks={ledgerChecks} className="mt-2" />
            {rangeChange && (
              <div className="mt-2 space-y-1 text-[13px]">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className={cn('font-num font-semibold', changeColor(rangeChange.navChange))}>{signedUsd(rangeChange.navChange)}</span>
                  <span className="text-muted-foreground">{RANGE_LABELS[range]}</span>
                </div>
                <div className="text-xs text-muted-foreground">
                  净投入 <span className="font-num text-foreground">{signedUsd(rangeChange.flow)}</span>
                  <span className="mx-1">·</span>
                  投资收益 <span className={cn('font-num', changeColor(rangeChange.gain))}>{signedUsd(rangeChange.gain)}</span>
                </div>
                <div className="text-xs text-muted-foreground">
                  区间时间加权收益 (TWR){' '}
                  <span className={cn('font-num', changeColor(rangeChange.twr ?? 0))}>
                    {rangeChange.twr === null ? '—' : signedPct(rangeChange.twr)}
                  </span>
                </div>
              </div>
            )}
          </div>
          <div className="overview-hero-actions flex flex-wrap gap-2">
            {/* Phones stack these full width: the primary action leads and
                takes the larger share. */}
            <Button asChild variant="outline" size="sm" className="max-sm:!flex-[1_1_0%]">
              <Link to="/health"><RefreshCw className="h-4 w-4" />数据健康</Link>
            </Button>
            {!READ_ONLY_SHARE && (
              <Button asChild size="sm" className="max-sm:order-first max-sm:!flex-[1.4_1_0%]">
                <Link to="/transactions"><FileUp className="h-4 w-4" />导入或录入</Link>
              </Button>
            )}
          </div>
        </header>

      <section className="overview-chart mt-3 min-w-0" aria-labelledby="value-chart-title">
        <h2 id="value-chart-title" className="sr-only">账户价值曲线</h2>
        {chartRows.length > 1 ? (
          <div className="h-56 min-w-0 sm:h-72" role="img" aria-label={`账户价值曲线，${dateRange}`}>
            {/*
              Recharts draws its own <svg> with an empty <title>/<desc>, which
              Chrome exposes as a second, unnamed image inside this labelled
              one — a screen reader reads the label and then just "image". The
              wrapper above is the accessible presentation of the chart, so the
              drawing itself is hidden. Found by the accessibility-tree audit.
            */}
            <div className="h-full w-full" aria-hidden="true">
              <ResponsiveContainer width="100%" height="100%">
                {/* dataMin/dataMax puts the extremes on the plot edges; the vertical
                    margin keeps half of the stroke from being clipped by the svg. */}
                <AreaChart data={chartRows} margin={{ top: 4, right: 0, bottom: 4, left: 0 }}>
                  <defs>
                    <linearGradient id="overview-value-fill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="hsl(var(--chart-2))" stopOpacity={0.28} />
                      <stop offset="100%" stopColor="hsl(var(--chart-2))" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <YAxis hide domain={['dataMin', 'dataMax']} />
                  <Tooltip
                    cursor={{ stroke: 'hsl(var(--crosshair))', strokeDasharray: '3 3' }}
                    content={({ active, payload }) => active && payload?.[0]?.payload ? (
                      <div className="workbench-tooltip">
                        <div className="text-muted-foreground">{payload[0].payload.date}</div>
                        <div className="font-num mt-0.5 font-semibold">{usd.format(payload[0].payload.value)}</div>
                      </div>
                    ) : null}
                  />
                  <Area
                    type="monotone"
                    dataKey="value"
                    stroke="hsl(var(--chart-2))"
                    strokeWidth={2}
                    fill="url(#overview-value-fill)"
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>
        ) : (
          <div className="workbench-chart-empty">历史价格不足，完成数据修复后生成曲线。</div>
        )}

        <div className="mt-3 flex justify-center">
          <SegmentedControl
            value={range}
            onChange={setRange}
            name="overview-range"
            ariaLabel="选择区间"
            size="sm"
            options={OVERVIEW_RANGES.map((value) => ({ value, label: value }))}
          />
        </div>

        <div className="mt-3 flex flex-wrap justify-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
          <span className="basis-full text-balance text-center text-[11px]">成立以来 · {dateRange}</span>
          <span>TWR <strong className={changeColor(portfolioCumulative)}>{signedPct(portfolioCumulative)}</strong></span>
          <span>超额 vs {selectedBenchmark} <strong className={changeColor(excessVsBenchmark)}>{signedPct(excessVsBenchmark)}</strong></span>
          <span>年化 XIRR <strong className={changeColor(xirr ?? 0)}>{xirr === null ? '—' : signedPct(xirr)}</strong></span>
          <Link className="workbench-link" to="/performance">查看完整绩效 <ArrowUpRight className="h-3.5 w-3.5" /></Link>
        </div>
      </section>
      </section>

      <div className={cn('workbench-grid overview-grid', positions.length <= 2 && 'overview-grid-compact')}>
        <section className="min-w-0" aria-labelledby="holdings-title">
        <PanelHeader title="当前持仓" id="holdings-title" detail={`${positions.length} 个标的 · 成本口径 ${costBasisMode === 'fifo' ? 'FIFO' : 'AVG'}`} action={<Link className="workbench-link" to="/exposure">查看穿透敞口 <ArrowUpRight className="h-3.5 w-3.5" /></Link>} />
          <div className="mt-3">
          <HoldingsList positions={positions} quoteByTicker={quoteByTicker} totalMarketValue={aggregates.stockMv} basis={costBasisMode} />
          </div>
        </section>

        <aside aria-label="账本与操作" className="space-y-4">
          <section className="workbench-panel" aria-labelledby="summary-title">
            <PanelHeader title="组合摘要" id="summary-title" />
            <dl className="mt-4 space-y-3">
              <SummaryRow label="今日盈亏" value={quotesUnsettled ? '—' : signedUsd(aggregates.dayPL)} detail={quotesUnsettled ? '等待完整行情' : Number.isFinite(dayChangePct) ? signedPct(dayChangePct) : '—'} tone={quotesUnsettled ? undefined : aggregates.dayPL} />
              <SummaryRow label="总收益 · 净值 − 净投入" value={signedUsd(aggregates.totalPL)} detail={Number.isFinite(totalReturnPct) ? `${signedPct(totalReturnPct)} / 净投入` : '—'} tone={aggregates.totalPL} />
              <SummaryRow label="现金余额" value={usd.format(aggregates.cash)} detail={`${aggregates.nav > 0 ? ((aggregates.cash / aggregates.nav) * 100).toFixed(1) : '0.0'}% 净值`} />
            </dl>
          </section>

          <section className="workbench-panel" aria-labelledby="status-title">
            <PanelHeader title="账本状态" id="status-title" />
            <div className="mt-4 space-y-3">
              <StateRow icon={dataState.tone === 'ok' ? CheckCircle2 : Activity} label="行情与持仓" value={dataState.label} detail={dataState.detail} tone={dataState.tone} />
              {(quotesError || quotesNone) && <Button variant="outline" size="sm" onClick={retryQuotes}><RefreshCw className="h-3.5 w-3.5" />重试行情</Button>}
              <StateRow icon={cacheDirty ? RefreshCw : CheckCircle2} label="绩效缓存" value={cacheDirty ? '待刷新' : '已同步'} detail={cacheDirty ? '交易或现金事件发生了变化' : '当前结果可继续查看'} tone={cacheDirty ? 'warn' : 'ok'} />
            </div>
          </section>

          <section className="workbench-panel" aria-labelledby="target-title">
            <PanelHeader title="目标进度" id="target-title" detail="QQQM 研究模型 · 按实际入金" action={READ_ONLY_SHARE ? undefined : <Link className="workbench-link" to="/settings/goal">概率规划 <ArrowUpRight className="h-3.5 w-3.5" /></Link>} />
            <div className="mt-4 flex items-end justify-between gap-3">
              <div>
                <div className="font-num text-2xl font-semibold">{targetProgress.toFixed(1)}%</div>
                <div className="mt-1 text-xs text-muted-foreground">{usd.format(aggregates.nav)} / {usd.format(target)}</div>
              </div>
              <div className="shrink-0 whitespace-nowrap text-right text-xs text-muted-foreground">
                {goal ? (
                  <>
                    <div className="font-num text-base text-foreground">P50 {formatGoalYears(goal.p50Years)}</div>
                    <div>20 年内达标 {goal.within20Years === null ? '—' : `${Math.round(goal.within20Years * 100)}%`}</div>
                  </>
                ) : (
                  <div>入金记录不足一个月，暂无法估算</div>
                )}
              </div>
            </div>
            <div className="mt-4 h-2 overflow-hidden rounded-full bg-surface-elevated">
              <div className="h-full rounded-full bg-brand transition-[width]" style={{ width: `${targetProgress}%` }} />
            </div>
            {contributionPace && (
              <p className="mt-3 text-xs text-muted-foreground">
                近 {Math.max(1, Math.round(contributionPace.windowMonths))} 个月实际入金 ≈ {usd.format(contributionPace.monthlyUsd)}/月
                {` · 入金 ${contributionPace.depositCount} 次`}
              </p>
            )}
          </section>
        </aside>
      </div>

      {/* Repeats the hero actions; on phones the hero row is still one thumb away. */}
      {!READ_ONLY_SHARE && <section className="mt-4 hidden flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border pt-3 lg:flex" aria-labelledby="next-title">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 id="next-title" className="text-xs font-medium">日常维护</h2>
          <p className="text-xs text-muted-foreground">导入后先核对，再刷新绩效。</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline" size="sm"><Link to="/transactions"><FileUp className="h-4 w-4" />统一导入</Link></Button>
          <Button asChild variant="outline" size="sm"><Link to="/health"><Database className="h-4 w-4" />检查数据</Link></Button>
        </div>
      </section>}

      {LOCAL_MODE && <div className="text-xs text-muted-foreground max-lg:mt-3">本地演示数据 · 仅写入浏览器内存</div>}
    </div>
  );
}

/** Hero figure: the cents step back so the headline number reads first. */
function HeroValue({ value }: { value: number }) {
  const text = usd.format(value);
  const [whole, cents] = text.split('.');
  return (
    <div className="overview-hero-value font-num text-[34px] font-semibold leading-none tracking-tight sm:text-[40px]">
      {whole}
      {cents !== undefined && <span className="text-muted-foreground">.{cents}</span>}
    </div>
  );
}

function SummaryRow({ label, value, detail, tone }: { label: string; value: string; detail: string; tone?: number }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-right">
        <div className={cn('font-num text-[15px] font-semibold', tone === undefined ? '' : changeColor(tone))}>{value}</div>
        <div className="mt-0.5 font-num text-[11px] text-muted-foreground">{detail}</div>
      </dd>
    </div>
  );
}

/**
 * The shell's tab row carries page identity now, so a route opens with its
 * explanatory line and its actions, not with a banner.
 */
function PageIntro({ description, action }: { eyebrow?: string; title?: string; description: string; action?: ReactNode }) {
  return (
    <header className="workbench-intro">
      <p className="workbench-lede">{description}</p>
      {action}
    </header>
  );
}

function PanelHeader({ title, id, detail, action }: { title: string; id?: string; detail?: string; action?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-start justify-between gap-3">
      <div className="min-w-0">
        {id ? <h2 id={id} className="text-sm font-semibold">{title}</h2> : <h2 className="text-sm font-semibold">{title}</h2>}
        {detail && <p className="mt-1 truncate text-xs text-muted-foreground">{detail}</p>}
      </div>
      {action}
    </div>
  );
}

function StateRow({ icon: Icon, label, value, detail, tone }: { icon: LucideIcon; label: string; value: string; detail: string; tone: 'ok' | 'warn' | 'bad' | 'info' }) {
  return (
    <div className="flex items-start gap-3">
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${tone === 'ok' ? 'text-gain' : tone === 'warn' ? 'text-warn' : tone === 'bad' ? 'text-loss' : 'text-brand'}`} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-sm">
          <span>{label}</span>
          <StatusBadge tone={tone} dot>{value}</StatusBadge>
        </div>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">{detail}</p>
      </div>
    </div>
  );
}

function LoadNotice({ title, detail, onRetry }: { title: string; detail: string; onRetry?: () => void }) {
  return (
    <section className="workbench-panel" role="status">
      <h2 className="text-sm font-semibold">{title}</h2>
      <p className="mt-2 text-xs text-muted-foreground">{detail}</p>
      {onRetry && <Button variant="outline" size="sm" className="mt-3" onClick={onRetry}><RefreshCw className="h-3.5 w-3.5" />重试</Button>}
    </section>
  );
}

function DashboardLoading() {
  return (
    <div className="workbench-page" aria-label="正在加载总览" aria-busy="true">
      <p className="text-sm text-muted-foreground">正在读取账本…</p>
      <div className="h-8 w-32 animate-pulse rounded bg-surface-elevated" />
      <div className="grid gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => <div key={index} className="h-28 animate-pulse bg-surface" />)}
      </div>
      <div className="h-80 animate-pulse rounded-lg border border-border bg-surface" />
    </div>
  );
}
