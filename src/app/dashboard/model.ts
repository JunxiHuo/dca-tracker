import { useEffect, useMemo, useState } from 'react';
import { useQuotes } from '@/hooks/useQuotes';
import { registerTrackedSymbols } from '@/lib/trackedSymbols';
import {
  useTransactions,
  useCashflows,
  useSettings,
} from '@/hooks/usePortfolio';
import { usePerformanceCacheStatus } from '@/hooks/usePerformanceCache';
import { useLedger } from '@/hooks/useLedger';
import { aggregatePositions, unrealizedPL } from '@/lib/calc/position';
import { bucketGoalNav, QQQM_GOAL_UI_PATHS, simulateQqqmGoal } from '@/lib/calc/goalProbability';
import { observedContributionPace } from '@/lib/calc/contributionPace';
import { todayLocalIso } from '@/lib/format';
import { bookedTrades, type Ledger } from '@/lib/calc/portfolioLedger';
import type { Quote } from '@/lib/quote';
import { toUsdQuotes, usdRatesByTicker } from '@/lib/usdQuotes';
import { getSelectedBenchmark, getWatchlist } from '@/lib/settings';

const EMPTY_QUOTES: Quote[] = [];

export type DashboardModel = ReturnType<typeof useDashboardModel>;

export function useDashboardModel() {
  const transactionsQuery = useTransactions();
  const cashflowsQuery = useCashflows();
  const settingsQuery = useSettings();
  const txns = transactionsQuery.data ?? [];
  const cashflows = cashflowsQuery.data ?? [];
  const settings = settingsQuery.data;
  const coreLoading = transactionsQuery.isPending || cashflowsQuery.isPending || settingsQuery.isPending;
  const coreError = transactionsQuery.isError || cashflowsQuery.isError || settingsQuery.isError;
  const selectedBenchmark = useMemo(() => getSelectedBenchmark(settings), [settings]);
  const cacheStatus = usePerformanceCacheStatus(selectedBenchmark);

  const watchlist = useMemo(() => getWatchlist(settings), [settings]);
  const allPositions = useMemo(() => aggregatePositions(bookedTrades(txns)), [txns]);
  const positions = useMemo(
    () => allPositions.filter((p) => p.shares > 1e-9),
    [allPositions],
  );
  const symbols = useMemo(
    () => coreLoading
      ? []
      : [...new Set([...positions.map((p) => p.ticker), ...watchlist, selectedBenchmark])],
    [coreLoading, positions, watchlist, selectedBenchmark],
  );
  const quotesQuery = useQuotes(coreError ? [] : symbols);
  const { data: quotes = EMPTY_QUOTES, isLoading: quotesLoading, isError: quotesError } = quotesQuery;
  useEffect(() => {
    if (symbols.length === 0) return;
    void registerTrackedSymbols(symbols, 'dashboard').catch((error) => {
      if (import.meta.env.DEV) console.warn('[tracked-symbols] dashboard registration failed:', error);
    });
  }, [symbols]);

  const ledgerModel = useLedger({ quotes, positions: allPositions });
  const { summary, series } = ledgerModel;

  // Foreign listings are quoted in their own currency; the holdings view and
  // the day P&L work in USD, at the same rate the ledger values them.
  const quoteByTicker = useMemo(
    () => toUsdQuotes(quotes, usdRatesByTicker(ledgerModel.ledger.trades)),
    [quotes, ledgerModel.ledger],
  );
  const quotesNone = !quotesLoading && quotes.length === 0 && positions.length > 0;
  const quotesPartial = !quotesLoading && positions.length > 0 && positions.some((p) => {
    const q = quoteByTicker.get(p.ticker);
    return !q || q.price == null;
  });

  const costBasisMode = (settings?.cost_basis_default as 'avg' | 'fifo') ?? 'avg';

  const aggregates = useMemo(() => {
    let dayPL = 0;
    let quotedMv = 0;
    for (const p of positions) {
      const q = quoteByTicker.get(p.ticker);
      const { marketValue } = unrealizedPL(p, q?.price ?? null, costBasisMode);
      quotedMv += marketValue;
      if (q?.change != null) dayPL += p.shares * q.change;
    }
    // NAV, cash and total return come from the ledger so every page agrees.
    const stockMv = positions.length > 0 ? summary.marketValueUsd : 0;
    return {
      nav: summary.navUsd,
      stockMv: stockMv || quotedMv,
      cash: summary.cashUsd,
      dayPL,
      totalPL: summary.totalReturnUsd,
    };
  }, [positions, quoteByTicker, costBasisMode, summary]);

  const prevNav = aggregates.nav - aggregates.dayPL;
  const dayChangePct = prevNav > 0 ? aggregates.dayPL / prevNav : 0;
  const totalReturnPct = summary.totalReturnOnInvested ?? 0;

  const target = Number(settings?.target_usd ?? 1_000_000);
  const monthlyDca = Number(settings?.monthly_dca_usd ?? 0);
  const contributionPace = useMemo(
    () => observedContributionPace(ledgerModel.ledger.cash, todayLocalIso()),
    [ledgerModel.ledger],
  );
  const observedMonthly = contributionPace ? Math.round(contributionPace.monthlyUsd) : null;
  const navForGoal = bucketGoalNav(aggregates.nav);
  const [goalInputs, setGoalInputs] = useState<{
    ledger: Ledger;
    target: number;
    monthlyDca: number;
    observedMonthly: number | null;
    navUsd: number;
  } | null>(null);
  const goalInputsChanged = !goalInputs || goalInputs.ledger !== ledgerModel.ledger
    || goalInputs.target !== target || goalInputs.monthlyDca !== monthlyDca
    || goalInputs.observedMonthly !== observedMonthly;
  useEffect(() => {
    // Sample the NAV when the projection inputs settle. Market quotes keep
    // updating ledger values without invalidating an existing projection.
    if (!ledgerModel.loading && goalInputsChanged) {
      setGoalInputs({ ledger: ledgerModel.ledger, target, monthlyDca, observedMonthly, navUsd: navForGoal });
    }
  }, [ledgerModel.loading, ledgerModel.ledger, goalInputsChanged, target, monthlyDca, observedMonthly, navForGoal]);
  const projection = useMemo(() => {
    if (!goalInputs || goalInputs.observedMonthly === null || goalInputs.target <= 0 || goalInputs.navUsd < 0) return null;
    const simulation = simulateQqqmGoal({
      initialValueUsd: goalInputs.navUsd,
      monthlyContributionUsd: goalInputs.observedMonthly,
      targetUsd: goalInputs.target,
      stress: 'baseline',
      pathCount: QQQM_GOAL_UI_PATHS,
    });
    if (!simulation) return null;
    return {
      p50Years: simulation.quantiles.p50,
      within20Years: simulation.successByYear.find((point) => point.years === 20)?.probability ?? null,
    };
  }, [goalInputs]);
  const goal = ledgerModel.loading || goalInputsChanged ? null : projection;

  const isEmpty = positions.length === 0 && cashflows.length === 0 && txns.length === 0;

  return {
    loading: coreLoading,
    coreError,
    pricesLoading: ledgerModel.pricesLoading,
    priceCalculating: ledgerModel.priceCalculating,
    priceBackfillPending: ledgerModel.priceBackfillPending,
    priceError: ledgerModel.priceError,
    priceComplete: ledgerModel.priceComplete,
    retryCore: ledgerModel.retryCore,
    retryPrices: ledgerModel.retryPrices,
    retryQuotes: () => { void quotesQuery.refetch(); },
    positions,
    selectedBenchmark,
    quoteByTicker,
    quotesLoading,
    quotesError,
    quotesNone,
    quotesPartial,
    cacheDirty: !!cacheStatus.data?.dirty,
    history: ledgerModel.history,
    costBasisMode,
    aggregates,
    dayChangePct,
    totalReturnPct,
    target,
    contributionPace,
    goal,
    xirr: summary.xirr,
    portfolioCumulative: summary.twr ?? 0,
    excessVsBenchmark: summary.excessReturn ?? 0,
    isEmpty,
    ledgerSeries: series,
    ledgerChecks: ledgerModel.checks,
  };
}
