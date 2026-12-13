import { useMemo } from 'react';
import { useReducedMotion } from 'framer-motion';
import { ResponsiveContainer, AreaChart, Area, YAxis, Tooltip } from 'recharts';
import { TrendingUp } from '@/components/icons';
import type { HistoryPoint } from '@/lib/calc/history';
import { signedPct, changeColor, usd } from '@/lib/format';
import { cn } from '@/lib/utils';

const SPARK_POINTS = 220;

/** Area spark with a left-to-right "draw" reveal. `colorVar` is a CSS var name. */
export function EquitySpark({
  history,
  colorVar = 'var(--brand)',
  height = 220,
  gradientId = 'spark-fill',
  mode = 'return',
}: {
  history: HistoryPoint[];
  colorVar?: string;
  height?: number;
  gradientId?: string;
  mode?: 'return' | 'value';
}) {
  const reduceMotion = useReducedMotion();
  const rows = useMemo(() => {
    const step = Math.max(1, Math.floor(history.length / SPARK_POINTS));
    const out: { date: string; value: number }[] = [];
    const sample = (p: HistoryPoint) => ({ date: p.date, value: mode === 'return' ? p.returnPctUser * 100 : p.navUser });
    for (let i = 0; i < history.length; i += step) out.push(sample(history[i]));
    const last = history.at(-1);
    if (last && out.at(-1)?.date !== last.date) out.push(sample(last));
    return out;
  }, [history, mode]);
  if (rows.length < 2) {
    return (
      <div
        className="flex items-center justify-center px-4 text-xs text-muted-foreground"
        style={{ height }}
      >
        <TrendingUp className="mr-2 h-4 w-4 opacity-60" />
        曲线数据待生成
      </div>
    );
  }
  return (
    <div className="relative min-w-0 max-w-full overflow-hidden px-0 sm:px-1" style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={rows} margin={{ top: 8, right: 6, left: 6, bottom: 6 }}>
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={`hsl(${colorVar})`} stopOpacity={0.34} />
              <stop offset="100%" stopColor={`hsl(${colorVar})`} stopOpacity={0} />
            </linearGradient>
          </defs>
          <YAxis hide domain={['dataMin', 'dataMax']} />
          <Tooltip
            cursor={{ stroke: 'hsl(var(--crosshair))', strokeDasharray: '3 3' }}
            content={({ active, payload }) =>
              active && payload && payload[0]?.payload ? (
                <div className="font-num rounded-lg border border-border bg-popover px-2.5 py-1.5 text-[11px] shadow">
                  <div className="text-muted-foreground">{payload[0].payload.date}</div>
                  <div className={cn('font-semibold', changeColor(payload[0].payload.value))}>
                    {mode === 'return' ? signedPct(payload[0].payload.value / 100) : usd.format(payload[0].payload.value)}
                  </div>
                </div>
              ) : null
            }
          />
          <Area
            type="monotone"
            dataKey="value"
            stroke={`hsl(${colorVar})`}
            strokeWidth={2.2}
            fill={`url(#${gradientId})`}
            isAnimationActive={!reduceMotion}
            animationDuration={1400}
            animationEasing="ease-in-out"
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
