import { useMemo } from 'react';
import { useReducedMotion } from 'framer-motion';
import { AreaCurve, type CurvePoint } from '@/components/AreaCurve';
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
    const out: CurvePoint[] = [];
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
      <AreaCurve
        points={rows}
        color={`hsl(${colorVar})`}
        gradientId={gradientId}
        strokeWidth={2.2}
        fillOpacity={0.34}
        className="inset-x-1.5 bottom-1.5 top-2"
        draw={!reduceMotion}
        tooltip={(point) => (
          <div className="font-num rounded-lg border border-border bg-popover px-2.5 py-1.5 text-[11px] shadow">
            <div className="text-muted-foreground">{point.date}</div>
            <div className={cn('font-semibold', changeColor(point.value))}>
              {mode === 'return' ? signedPct(point.value / 100) : usd.format(point.value)}
            </div>
          </div>
        )}
      />
    </div>
  );
}
