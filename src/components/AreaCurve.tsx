import { useMemo, useState, type PointerEvent, type ReactNode } from 'react';
import { curveHeights, monotoneCurvePath, nearestPointIndex } from '@/lib/calc/curve';
import { cn } from '@/lib/utils';

export interface CurvePoint {
  date: string;
  value: number;
}

/**
 * Filled curve with a crosshair and tooltip, without axes or grid. Fills its
 * positioned parent; `className` insets the plot so the stroke is not clipped.
 * Plain SVG so the overview and the share page do not download recharts.
 */
export function AreaCurve({
  points,
  color,
  gradientId,
  strokeWidth,
  fillOpacity,
  className,
  draw = false,
  tooltip,
}: {
  points: CurvePoint[];
  color: string;
  gradientId: string;
  strokeWidth: number;
  fillOpacity: number;
  className: string;
  draw?: boolean;
  tooltip: (point: CurvePoint) => ReactNode;
}) {
  const { path, heights } = useMemo(() => {
    const values = points.map((point) => point.value);
    return { path: monotoneCurvePath(values), heights: curveHeights(values) };
  }, [points]);
  const [hover, setHover] = useState<{ index: number; top: number } | null>(null);
  const point = hover ? points[hover.index] : undefined;
  const left = hover ? (hover.index / (points.length - 1)) * 100 : 0;

  const track = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    setHover({
      index: nearestPointIndex((event.clientX - box.left) / box.width, points.length),
      top: ((event.clientY - box.top) / box.height) * 100,
    });
  };

  return (
    <div
      className={cn('absolute touch-pan-y', className)}
      onPointerDown={track}
      onPointerMove={track}
      onPointerLeave={() => setHover(null)}
      onPointerCancel={() => setHover(null)}
    >
      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        className={cn('block h-full w-full overflow-visible', draw && 'curve-draw')}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity={fillOpacity} />
            <stop offset="100%" stopColor={color} stopOpacity={0} />
          </linearGradient>
        </defs>
        <path d={`${path}V100H0Z`} fill={`url(#${gradientId})`} fillOpacity={0.6} />
        <path d={path} fill="none" stroke={color} strokeWidth={strokeWidth} vectorEffect="non-scaling-stroke" />
        {point && (
          <line
            x1={left}
            x2={left}
            y1={0}
            y2={100}
            stroke="hsl(var(--crosshair))"
            strokeDasharray="3 3"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
      {point && hover && (
        <span
          className="pointer-events-none absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white"
          style={{ left: `${left}%`, top: `${heights[hover.index]}%`, background: color }}
        />
      )}
      {point && hover && (
        <div
          className="pointer-events-none absolute z-10 whitespace-nowrap"
          style={{
            left: `${left}%`,
            top: `${hover.top}%`,
            transform: `translate(${left > 50 ? 'calc(-100% - 10px)' : '10px'}, ${hover.top > 50 ? 'calc(-100% - 10px)' : '10px'})`,
          }}
        >
          {tooltip(point)}
        </div>
      )}
    </div>
  );
}
