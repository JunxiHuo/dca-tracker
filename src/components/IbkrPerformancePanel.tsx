import { useEffect, useMemo, useState } from 'react';
import {
  CartesianGrid,
  Tooltip,
  Line,
  LineChart,
  ResponsiveContainer,
  XAxis,
  YAxis,
} from 'recharts';
import { ChevronDown, ChevronLeft, ChevronRight, Info } from '@/components/icons';
import { Card } from '@/components/ui/card';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { EmptyState } from '@/components/EmptyState';
import { changeColor, signedPct } from '@/lib/format';
import { cn } from '@/lib/utils';
import { sliceByRange, type HistoryPoint, type RangeKey } from '@/lib/calc/history';

const MAX_CHART_POINTS = 720;

// Chart line colors come from CSS variables so dark/light themes pick up automatically.
const PORTFOLIO_STROKE = 'hsl(var(--chart-1))';
const BENCHMARK_STROKE = 'hsl(var(--benchmark))';
const GRID_STROKE = 'hsl(var(--chart-grid))';
const AXIS_FILL = 'hsl(var(--chart-axis))';
const CROSSHAIR_STROKE = 'hsl(var(--crosshair))';

interface Props {
  history: HistoryPoint[];
  range: RangeKey;
  onRangeChange: (range: RangeKey) => void;
  availableRanges: RangeKey[];
  showBenchmark: boolean;
  onShowBenchmarkChange: (show: boolean) => void;
  benchmarkLabel?: string;
  loading?: boolean;
  /** Hide the benchmark toggle entirely (used by Share view where the toggle adds noise). */
  hideBenchmarkToggle?: boolean;
  emptyMessage?: string;
  emptyDescription?: string;
}

type ChartRow = {
  date: string;
  spyPeriodReturn: number;
  portfolioPeriodReturn: number;
  spyCumulativeReturn: number;
  portfolioCumulativeReturn: number;
  excessCumulativeReturn: number;
  spyCumulativePct: number;
  portfolioCumulativePct: number;
};

const RANGE_OPTIONS: ReadonlyArray<{ value: RangeKey; label: string }> = [
  { value: '1M', label: '1M' },
  { value: '3M', label: '3M' },
  { value: '6M', label: '6M' },
  { value: 'YTD', label: 'YTD' },
  { value: '1Y', label: '1Y' },
  { value: 'ALL', label: 'All' },
];

export { PerformancePanel as IbkrPerformancePanel };

export function PerformancePanel({
  history,
  range,
  onRangeChange,
  availableRanges,
  showBenchmark,
  onShowBenchmarkChange,
  benchmarkLabel = 'SPY',
  loading = false,
  hideBenchmarkToggle = false,
  emptyMessage,
  emptyDescription,
}: Props) {
  const [page, setPage] = useState(0);
  const [infoOpen, setInfoOpen] = useState(false);
  const [showDetail, setShowDetail] = useState(false);

  const filteredRanges = RANGE_OPTIONS.filter((r) => availableRanges.includes(r.value));
  const safeRange = filteredRanges.find((r) => r.value === range)
    ? range
    : (filteredRanges[filteredRanges.length - 1]?.value ?? range);
  const visibleRows = useMemo(() => sliceByRange(history, safeRange), [history, safeRange]);
  const chartRows = useMemo<ChartRow[]>(() => {
    const base = visibleRows[0];
    if (!base) return [];
    // Sample the chart only. Daily returns still use the preceding trading day,
    // even at the left edge of the range. The table keeps the full history.
    const count = Math.min(MAX_CHART_POINTS, visibleRows.length);
    const last = visibleRows.length - 1;
    const step = last / Math.max(1, count - 1);
    const start = history.length - visibleRows.length;
    return Array.from({ length: count }, (_, i) => {
      const index = i === count - 1 ? last : Math.round(i * step);
      const row = visibleRows[index];
      const prev = history[start + index - 1];
      const portfolio = (1 + row.returnPctUser) / (1 + base.returnPctUser) - 1;
      const spy = (1 + row.returnPctSpy) / (1 + base.returnPctSpy) - 1;
      return {
        date: row.date,
        spyPeriodReturn: prev ? periodReturn(prev.returnPctSpy, row.returnPctSpy) : 0,
        portfolioPeriodReturn: prev ? periodReturn(prev.returnPctUser, row.returnPctUser) : 0,
        portfolioCumulativeReturn: portfolio,
        spyCumulativeReturn: spy,
        excessCumulativeReturn: (1 + portfolio) / (1 + spy) - 1,
        spyCumulativePct: spy * 100,
        portfolioCumulativePct: portfolio * 100,
      };
    });
  }, [history, visibleRows]);
  const periodEnd = chartRows.at(-1);
  const dateLabel = visibleRows.length > 0
    ? `${visibleRows[0].date} 至 ${visibleRows[visibleRows.length - 1].date}`
    : '暂无日期范围';

  useEffect(() => setPage(0), [safeRange, history.length]);

  return (
    <div className="space-y-4">
      <Card className="overflow-hidden p-0">
        <div className="flex flex-col gap-3 border-b border-border bg-surface-elevated/50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          {/* Mobile: label + controls row */}
          <div className="flex items-center justify-between gap-2 sm:hidden">
            <h2 className="text-sm font-semibold">业绩曲线</h2>
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label="查看业绩计算说明"
                aria-expanded={infoOpen}
                onClick={() => setInfoOpen((v) => !v)}
                className={cn(
                  'inline-flex h-9 w-9 items-center justify-center rounded-md border border-border bg-surface text-muted-foreground transition-colors hover:text-foreground',
                  infoOpen && 'border-brand/40 text-brand',
                )}
              >
                <Info className="h-4 w-4" />
              </button>
              {!hideBenchmarkToggle && (
                <BenchmarkToggle
                  checked={showBenchmark}
                  onCheckedChange={onShowBenchmarkChange}
                  benchmarkLabel={benchmarkLabel}
                />
              )}
            </div>
          </div>

          {/* Desktop: label + segmented control */}
          <div className="hidden items-center gap-3 sm:flex">
            <h2 className="shrink-0 text-sm font-semibold">业绩曲线</h2>
            {filteredRanges.length > 0 ? (
              <SegmentedControl
                value={safeRange}
                onChange={(v) => onRangeChange(v as RangeKey)}
                options={filteredRanges}
                size="sm"
                name="perf-range"
                ariaLabel="选择时间段"
              />
            ) : (
              <span className="text-xs text-muted-foreground">暂无数据</span>
            )}
          </div>

          {/* Mobile: scrollable segmented control */}
          <div className="relative overflow-x-auto sm:hidden">
            {filteredRanges.length > 0 ? (
              <SegmentedControl
                value={safeRange}
                onChange={(v) => onRangeChange(v as RangeKey)}
                options={filteredRanges}
                size="sm"
                name="perf-range-mobile"
                ariaLabel="选择时间段"
              />
            ) : (
              <span className="text-xs text-muted-foreground">暂无数据</span>
            )}
          </div>

          {/* Desktop: info + benchmark toggle */}
          <div className="hidden items-center gap-2 sm:flex">
            <button
              type="button"
              aria-label="查看业绩计算说明"
              aria-expanded={infoOpen}
              onClick={() => setInfoOpen((v) => !v)}
              className={cn(
                'inline-flex h-7 w-7 items-center justify-center rounded-md border border-border bg-surface text-muted-foreground transition-colors hover:text-foreground',
                infoOpen && 'border-brand/40 text-brand',
              )}
            >
              <Info className="h-3.5 w-3.5" />
            </button>
            {!hideBenchmarkToggle && (
              <BenchmarkToggle
                checked={showBenchmark}
                onCheckedChange={onShowBenchmarkChange}
                benchmarkLabel={benchmarkLabel}
              />
            )}
          </div>
        </div>

        {infoOpen && (
          <div className="border-b border-border bg-surface px-4 py-3 text-[12px] leading-5 text-muted-foreground">
            累积基准比较采用时间加权回报 (TWR)，按券商入金 / 出金切分子区间。组合线来自账本（交易、现金事件与收盘价）；{benchmarkLabel} 基准线为同期复权价总回报。超额收益按
            {' '}(1+组合)/(1+{benchmarkLabel})-1 计算。曲线日期采用 {benchmarkLabel} 实际价格日，休市日不纳入统计。
          </div>
        )}

        {history.length === 0 && loading ? (
          // Keep the same summary and chart frame while loading so incoming
          // history does not push the supporting sections down.
          <div aria-busy="true">
            <PeriodSummary dateLabel="正在拉取历史数据" showBenchmark={showBenchmark} benchmarkLabel={benchmarkLabel} />
            <div className="h-[340px] px-2 pb-1 pt-4 sm:h-[400px]" />
            <div className="border-t border-border px-4 py-2.5 text-sm text-muted-foreground">
              每日明细
            </div>
          </div>
        ) : history.length === 0 ? (
          <div className="px-4 py-8">
            <EmptyState
              icon={Info}
              title={emptyMessage ?? '暂无业绩数据'}
              description={emptyDescription ?? '录入交易后会自动生成时间加权收益率曲线。'}
            />
          </div>
        ) : (
          <>
            <PeriodSummary dateLabel={dateLabel} end={periodEnd} showBenchmark={showBenchmark} benchmarkLabel={benchmarkLabel} />
            <PerformanceChart rows={chartRows} showBenchmark={showBenchmark} benchmarkLabel={benchmarkLabel} />
            <div className="border-t border-border">
              <button
                type="button"
                aria-expanded={showDetail}
                onClick={() => setShowDetail((v) => !v)}
                className="flex w-full items-center justify-between px-4 py-2.5 text-sm transition-colors hover:bg-surface-elevated/40"
              >
                <span className="font-medium">每日明细</span>
                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                  {showDetail ? '收起' : `展开 ${visibleRows.length} 个交易日`}
                  <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', showDetail && 'rotate-180')} />
                </span>
              </button>
            </div>
            {showDetail && (
              <PerformanceDetailTable
                tableRows={visibleRows}
                showBenchmark={showBenchmark}
                benchmarkLabel={benchmarkLabel}
                page={page}
                onPageChange={setPage}
              />
            )}
          </>
        )}
      </Card>

      <details className="text-[11px] leading-5 text-muted-foreground">
        <summary className="cursor-pointer">业绩数据说明</summary>
        业绩基于账本中的交易、现金事件与日线收盘价；曲线为按入金 / 出金切分的时间加权回报 (TWR)，以 {benchmarkLabel} 实际价格日作为交易日历。历史数据仅供分析参考，不构成投资建议。
      </details>
    </div>
  );
}

function BenchmarkToggle({
  checked,
  onCheckedChange,
  benchmarkLabel,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  benchmarkLabel: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
      className="inline-flex min-h-6 items-center gap-2 text-xs"
    >
      <span
        className={cn(
          'relative inline-flex h-4 w-7 items-center rounded-full transition-colors',
          checked ? 'bg-benchmark' : 'bg-muted',
        )}
      >
        <span
          className={cn(
            'inline-block h-3 w-3 rounded-full bg-white shadow transition-transform',
            checked ? 'translate-x-3.5' : 'translate-x-0.5',
          )}
        />
      </span>
      <span className={cn(checked ? 'text-foreground' : 'text-muted-foreground')}>
        显示 {benchmarkLabel} 基准
      </span>
    </button>
  );
}

function PeriodSummary({ dateLabel, end, showBenchmark, benchmarkLabel }: {
  dateLabel: string;
  end?: ChartRow;
  showBenchmark: boolean;
  benchmarkLabel: string;
}) {
  const metrics = [
    { label: '组合 · 区间收益', value: end?.portfolioCumulativeReturn },
    ...(showBenchmark ? [
      { label: `${benchmarkLabel} · 同期基准`, value: end?.spyCumulativeReturn },
      { label: `相对 ${benchmarkLabel} · 超额收益`, value: end?.excessCumulativeReturn },
    ] : []),
  ];
  return (
    <div className="px-3 py-4 sm:px-4" aria-live="polite">
      <div className="grid grid-cols-3 gap-2 sm:gap-4">
        {metrics.map(({ label, value }) => (
          <div key={label} className="min-w-0">
            <div className="text-[10px] text-muted-foreground sm:text-xs">{label}</div>
            <div className={cn('mt-1 font-num text-lg font-semibold tnum sm:text-3xl', value == null ? 'text-muted-foreground' : changeColor(value))}>
              {value == null ? '—' : signedPct(value)}
            </div>
          </div>
        ))}
      </div>
      <div className="mt-3 text-[11px] text-muted-foreground tnum">{dateLabel} · 区间起点归零</div>
    </div>
  );
}

function PerformanceChart({ rows, showBenchmark, benchmarkLabel }: { rows: ChartRow[]; showBenchmark: boolean; benchmarkLabel: string }) {
  const domain = chartDomain(
    rows.flatMap((row) => [showBenchmark ? row.spyCumulativePct : 0, row.portfolioCumulativePct]),
  );

  return (
    <div className="h-[340px] px-2 pb-1 pt-4 sm:h-[400px]">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart
          key={showBenchmark ? 'with-benchmark' : 'portfolio-only'}
          data={rows}
          margin={{ top: 8, right: 14, left: 6, bottom: 24 }}
        >
          <CartesianGrid stroke={GRID_STROKE} strokeWidth={1} vertical={false} />
          <Tooltip
            cursor={<CrosshairCursor domain={domain} />}
            content={<PerformanceTooltip showBenchmark={showBenchmark} benchmarkLabel={benchmarkLabel} />}
            isAnimationActive={false}
          />
          <XAxis
            dataKey="date"
            axisLine={false}
            tickLine={false}
            minTickGap={28}
            tick={<AxisTick />}
            interval="preserveStartEnd"
            height={36}
          />
          <YAxis
            axisLine={false}
            tickLine={false}
            tick={{ fontSize: 11, fill: AXIS_FILL }}
            width={axisWidth(domain)}
            domain={domain}
            tickFormatter={formatAxisPct}
          />
          {showBenchmark && (
            <Line
              type="monotone"
              dataKey="spyCumulativePct"
              stroke={BENCHMARK_STROKE}
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 3, strokeWidth: 0, fill: BENCHMARK_STROKE }}
              isAnimationActive={false}
            />
          )}
          <Line
            type="monotone"
            dataKey="portfolioCumulativePct"
            stroke={PORTFOLIO_STROKE}
            strokeWidth={2.2}
            dot={false}
            activeDot={{ r: 3.5, strokeWidth: 0, fill: PORTFOLIO_STROKE }}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

function PerformanceTooltip({
  active,
  payload,
  label,
  showBenchmark,
  benchmarkLabel,
}: {
  active?: boolean;
  payload?: Array<{ dataKey?: string; value?: number; payload?: ChartRow }>;
  label?: string;
  showBenchmark: boolean;
  benchmarkLabel: string;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const row = payload[0]?.payload;
  if (!row) return null;
  return (
    <div className="rounded-lg border border-border bg-popover px-3 py-2 text-[12px] shadow-md min-w-[170px] max-w-[280px]">
      <div className="mb-1.5 text-[11px] text-muted-foreground tnum">{label ?? row.date}</div>
      <Row
        swatch={PORTFOLIO_STROKE}
        label="组合累计"
        value={row.portfolioCumulativeReturn}
        bold
      />
      {showBenchmark && (
        <Row swatch={BENCHMARK_STROKE} label={`${benchmarkLabel}累计`} value={row.spyCumulativeReturn} />
      )}
      {showBenchmark && (
        <Row label="超额" value={row.excessCumulativeReturn} dashed />
      )}
      <div className="my-1 border-t border-border" />
      <Row label="组合当日" value={row.portfolioPeriodReturn} />
      {showBenchmark && (
        <Row label={`${benchmarkLabel}当日`} value={row.spyPeriodReturn} />
      )}
    </div>
  );
}

function Row({
  swatch,
  label,
  value,
  bold,
  dashed,
}: {
  swatch?: string;
  label: string;
  value: number;
  bold?: boolean;
  dashed?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-0.5 text-[12px]">
      <span className="inline-flex items-center gap-2">
        {swatch ? (
          <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: swatch }} />
        ) : (
          <span aria-hidden className={cn('inline-block h-0.5 w-3', dashed ? 'border-t border-dashed border-muted-foreground' : 'bg-muted-foreground/40')} />
        )}
        <span className="text-muted-foreground">{label}</span>
      </span>
      <span className={cn('tnum', bold && 'font-semibold', changeColor(value))}>
        {signedPct(value)}
      </span>
    </div>
  );
}

function CrosshairCursor({
  points,
  left = 0,
  top = 0,
  width = 0,
  height = 0,
  domain,
  payload,
}: {
  points?: Array<{ x?: number; y?: number }>;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  domain?: [number, number];
  payload?: Array<{ payload?: ChartRow }>;
}) {
  const x = points?.[0]?.x;
  const row = payload?.[0]?.payload;
  const yValue = row?.portfolioCumulativePct;
  const [min, max] = domain ?? [0, 0];
  const y = typeof yValue === 'number' && max !== min
    ? top + ((max - yValue) / (max - min)) * height
    : undefined;

  if (typeof x !== 'number') return null;

  return (
    <g pointerEvents="none">
      <line x1={x} x2={x} y1={top} y2={top + height} stroke={CROSSHAIR_STROKE} strokeWidth={1} strokeDasharray="3 3" opacity={0.6} />
      {typeof y === 'number' && (
        <line x1={left} x2={left + width} y1={y} y2={y} stroke={CROSSHAIR_STROKE} strokeWidth={1} strokeDasharray="3 3" opacity={0.45} />
      )}
    </g>
  );
}

function PerformanceDetailTable({
  tableRows,
  showBenchmark,
  benchmarkLabel,
  page,
  onPageChange,
}: {
  tableRows: HistoryPoint[];
  showBenchmark: boolean;
  benchmarkLabel: string;
  page: number;
  onPageChange: (page: number) => void;
}) {
  const pageSize = 10;
  const pageCount = Math.max(1, Math.ceil(tableRows.length / pageSize));
  const safePage = Math.min(page, pageCount - 1);
  const end = tableRows.length - safePage * pageSize;
  const pageRows = tableRows.slice(Math.max(0, end - pageSize), end).reverse();

  return (
    <div className="border-t border-border">
      <div className="relative overflow-x-auto">
        <table className="w-full text-[13px] sm:min-w-[520px]">
          <caption className="sr-only">每日累计回报</caption>
          <thead>
            <tr className="border-b border-border bg-surface-elevated/50 text-muted-foreground">
              <th className="px-4 py-2 text-left text-[11px] font-medium uppercase tracking-wider whitespace-nowrap">日期</th>
              {showBenchmark && (
                <th className="hidden px-4 py-2 text-right text-[11px] font-medium uppercase tracking-wider whitespace-nowrap sm:table-cell">{benchmarkLabel} 累计 %</th>
              )}
              <th className="px-4 py-2 text-right text-[11px] font-medium uppercase tracking-wider whitespace-nowrap">组合 累计 %</th>
              {showBenchmark && (
                <th className="hidden px-4 py-2 text-right text-[11px] font-medium uppercase tracking-wider whitespace-nowrap sm:table-cell">超额 %</th>
              )}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((row) => {
              const excess = periodReturn(row.returnPctSpy, row.returnPctUser);
              return (
                <tr key={row.date} className="border-b border-border last:border-0 hover:bg-surface-elevated/40">
                  <td className="px-4 py-2 text-left tnum">{row.date}</td>
                  {showBenchmark && (
                    <td className={cn('hidden px-4 py-2 text-right tnum sm:table-cell', changeColor(row.returnPctSpy))}>
                      {signedPct(row.returnPctSpy)}
                    </td>
                  )}
                  <td className={cn('px-4 py-2 text-right font-medium tnum', changeColor(row.returnPctUser))}>
                    {signedPct(row.returnPctUser)}
                  </td>
                  {showBenchmark && (
                    <td className={cn('hidden px-4 py-2 text-right tnum sm:table-cell', changeColor(excess))}>
                      {signedPct(excess)}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Pager page={safePage} pageCount={pageCount} onPageChange={onPageChange} />
    </div>
  );
}

function Pager({
  page,
  pageCount,
  onPageChange,
}: {
  page: number;
  pageCount: number;
  onPageChange: (page: number) => void;
}) {
  return (
    <div className="flex items-center justify-end gap-2 px-4 py-2 text-[11px] text-muted-foreground">
      <span>第</span>
      <span className="tnum text-foreground">{page + 1}</span>
      <span>/</span>
      <span className="tnum">{pageCount}</span>
      <button
        type="button"
        className="ml-2 inline-flex h-8 w-8 items-center justify-center rounded-md border border-border bg-surface disabled:opacity-40 sm:h-6 sm:w-6"
        disabled={page === 0}
        onClick={() => onPageChange(Math.max(0, page - 1))}
        aria-label="上一页"
      >
        <ChevronLeft className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border bg-surface disabled:opacity-40 sm:h-6 sm:w-6"
        disabled={page >= pageCount - 1}
        onClick={() => onPageChange(Math.min(pageCount - 1, page + 1))}
        aria-label="下一页"
      >
        <ChevronRight className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

function AxisTick({ x, y, payload }: { x?: number; y?: number; payload?: { value: string } }) {
  if (x == null || y == null || !payload?.value) return null;
  const [year, month, day] = payload.value.split('-');
  return (
    <g transform={`translate(${x},${y + 8})`}>
      <text textAnchor="middle" fill={AXIS_FILL} fontSize={11}>
        <tspan x={0} dy={0}>{year}</tspan>
        <tspan x={0} dy={12}>{Number(month)}/{Number(day)}</tspan>
      </text>
    </g>
  );
}

function periodReturn(prevCumulative: number, currentCumulative: number): number {
  const base = 1 + prevCumulative;
  if (!Number.isFinite(base) || Math.abs(base) < 1e-9) return 0;
  const value = (1 + currentCumulative) / base - 1;
  return Number.isFinite(value) ? value : 0;
}

// Long histories reach four-digit percentages; a decimal there only costs
// axis width, which the 48px gutter could not fit on a phone.
function formatAxisPct(value: number) {
  const n = Number(value);
  return `${Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1)}%`;
}

function axisWidth([min, max]: [number, number]) {
  const chars = Math.max(formatAxisPct(min).length, formatAxisPct(max).length);
  return Math.max(44, Math.ceil(chars * 6.6 + 6));
}

function chartDomain(values: number[]): [number, number] {
  const finite = values.filter(Number.isFinite);
  if (finite.length === 0) return [-1, 1];
  const min = Math.min(0, ...finite);
  const max = Math.max(0, ...finite);
  if (Math.abs(max - min) < 0.01) return [-1, 1];
  const pad = Math.max(0.25, (max - min) * 0.15);
  return [roundDown(min - pad), roundUp(max + pad)];
}

function roundDown(value: number) {
  return Math.floor(value * 2) / 2;
}

function roundUp(value: number) {
  return Math.ceil(value * 2) / 2;
}
