import { useEffect, useMemo, useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Clock } from '@/components/icons';
import type { Quote } from '@/lib/quote';
import { getQuoteStatusSummary } from '@/lib/quoteStatus';
import { StatusBadge, type StatusTone } from '@/components/StatusBadge';
import { cn } from '@/lib/utils';
import { LOCAL_MODE } from '@/lib/localMode';
import { formatEtWindowInZone, getNewYorkClock, getUsMarketSession, localZoneLabel, type UsMarketSessionKey } from '@/lib/marketClock';

interface Props {
  className?: string;
  compact?: boolean;
}

const etClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false,
});

// TradingView-aligned session colors: closed=gray, pre/after=amber-orange,
// regular=green, overnight=deep blue.
const sessionTone: Record<UsMarketSessionKey, StatusTone> = {
  pre_market: 'warn',
  regular: 'ok',
  after_hours: 'warn',
  overnight: 'night',
  closed: 'neutral',
};

function readQuoteCache(queryClient: QueryClient): Quote[] {
  return queryClient
    .getQueriesData<Quote[]>({ queryKey: ['quotes'] })
    .flatMap(([, data]) => data ?? [])
    .filter((q) => q.price != null);
}

export function MarketStatusBar({ className, compact = false }: Props) {
  const queryClient = useQueryClient();
  const [now, setNow] = useState(() => new Date());
  const [quotes, setQuotes] = useState<Quote[]>(() => readQuoteCache(queryClient));
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (LOCAL_MODE || compact) return;
    let active = true;
    const refresh = () => { if (active) setQuotes(readQuoteCache(queryClient)); };
    const unsubscribe = queryClient.getQueryCache().subscribe(({ query, type }) => {
      if (query.queryKey[0] !== 'quotes') return;
      if (type === 'updated' || type === 'removed' || type === 'added') queueMicrotask(refresh);
    });
    refresh();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [queryClient, compact]);

  const session = useMemo(() => getUsMarketSession(now), [now]);
  const nyClock = useMemo(() => getNewYorkClock(now), [now]);
  const localWindow = useMemo(() => session.window ? formatEtWindowInZone(session.window) : null, [session]);
  const sessionText = localWindow ? `${session.detail}（${localZoneLabel()} ${localWindow}）` : session.detail;
  const clockTitle = nyClock.nextChange
    ? `纽约${nyClock.label} ${nyClock.utcOffset}，${nyClock.nextChange.date.slice(5).replace('-', '/')} 起切换为${nyClock.nextChange.label}`
    : `纽约${nyClock.label} ${nyClock.utcOffset}`;
  const quoteSummary = useMemo(() => getQuoteStatusSummary(quotes), [quotes]);
  const summaryText = LOCAL_MODE ? '内置 QQQ 样本 · 不连接 Supabase / Quote Worker' : quoteSummary.text;
  const summaryTitle = LOCAL_MODE ? '本地 Debug 模式使用内置 10 年 QQQ 数据' : quoteSummary.title;

  return (
    <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground tnum', className)}>
      <StatusBadge tone={sessionTone[session.key]} dot title={compact ? `${sessionText} · ${clockTitle}` : undefined}>
        美股{session.label}
      </StatusBadge>
      {!compact && (
        <span className="inline-flex items-center gap-1" title={clockTitle}>
          <Clock className="h-3 w-3" />
          NYC {etClock.format(now)} ET · {nyClock.label}
          {nyClock.nextChange && `（${nyClock.nextChange.date.slice(5).replace('-', '/')} 起${nyClock.nextChange.label}）`}
        </span>
      )}
      {!compact && (
        <span className="inline" title={summaryTitle}>
          · {sessionText} · {summaryText}
        </span>
      )}
    </div>
  );
}
