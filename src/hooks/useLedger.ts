import { useEffect, useMemo, useState } from 'react';
import { useAccounts, useCashflows, usePortfolioHistory, useSettings, useTransactions } from '@/hooks/usePortfolio';
import { useDailyPrices, type PriceMap } from '@/hooks/useDailyPrices';
import { aggregatePositions, type Position } from '@/lib/calc/position';
import {
  bookedCashflows,
  bookedTrades,
  buildLedger,
  prepareLedgerSeries,
  summarizeLedger,
  type Ledger,
  type LedgerSeries,
  type LedgerSummary,
} from '@/lib/calc/portfolioLedger';
import { hasBlockingFailure, runLedgerChecks, type LedgerCheck, type StatementCash } from '@/lib/calc/ledgerChecks';
import type { HistoryPoint } from '@/lib/calc/history';
import { isoDateInNewYork } from '@/lib/nyse-calendar';
import { getSelectedBenchmark } from '@/lib/settings';
import type { Quote } from '@/lib/quote';
import { useQuotes } from '@/hooks/useQuotes';

export interface LedgerModel {
  loading: boolean;
  /** True once core records have loaded without error; prices may still be loading. */
  ready: boolean;
  coreLoading: boolean;
  coreError: boolean;
  pricesLoading: boolean;
  priceCalculating: boolean;
  priceError: boolean;
  priceBackfillPending: boolean;
  priceComplete: boolean;
  retryCore: () => void;
  retryPrices: () => void;
  benchmark: string;
  ledger: Ledger;
  series: LedgerSeries;
  summary: LedgerSummary;
  checks: LedgerCheck[];
  /** A blocking accounting check failed: figures must be marked unreconciled. */
  unreconciled: boolean;
  /** The ledger series in the shape the existing chart components read. */
  history: HistoryPoint[];
}

interface Options {
  /** Live quotes; when given, the last point is valued at them as of today. */
  quotes?: readonly Quote[];
  /** Fetch live quotes for held tickers and the benchmark when `quotes` is absent. */
  live?: boolean;
  /** The overview already computed the same positions, including closed lots. */
  positions?: readonly Position[];
  statementCash?: readonly StatementCash[];
}

const EMPTY_SERIES: LedgerSeries = {
  points: [],
  warnings: [],
  complete: true,
  minCashUsd: 0,
  minCashDate: null,
  tickerCurrency: new Map(),
};

interface SeriesCalculation {
  ledger: Ledger;
  closes: PriceMap | undefined;
  benchmarkPrices: PriceMap | undefined;
  benchmark: string;
  asOfDate: string | undefined;
  revalue: ReturnType<typeof prepareLedgerSeries>;
  baseSeries: LedgerSeries;
  historyPrefix: HistoryPoint[];
}

/**
 * The private, amount-bearing view of the portfolio. Every page that shows a
 * return reads it from here, so overview, performance and health cannot
 * disagree. The public share page reads the percentage cache, which the quote
 * Worker writes with the same `portfolioLedger` module.
 */
export function useLedger(options: Options = {}): LedgerModel {
  const transactions = useTransactions();
  const cashflows = useCashflows();
  const settings = useSettings();
  const coreLoading = transactions.isPending || cashflows.isPending || settings.isPending;
  const coreError = transactions.isError || cashflows.isError || settings.isError;
  const ready = !coreLoading && !coreError;
  const benchmark = getSelectedBenchmark(settings.data);
  const shareCache = usePortfolioHistory(benchmark);

  const txns = useMemo(() => bookedTrades(transactions.data ?? []), [transactions.data]);
  const flows = useMemo(() => bookedCashflows(cashflows.data ?? []), [cashflows.data]);
  const ledger = useMemo(() => buildLedger(txns, flows), [txns, flows]);

  // The normalized ledger is already chronological.
  const startDate = [ledger.trades[0]?.date, ledger.cash[0]?.date].sort()[0] ?? null;
  const today = isoDateInNewYork(new Date());
  const { tickers, heldTickers, tickerBounds } = useMemo(() => {
    const tickerBounds = new Map<string, { startDate: string; endDate: string }>();
    const quantities = new Map<string, number>();
    for (const { ticker, date, side, shares } of ledger.trades) {
      const bounds = tickerBounds.get(ticker);
      if (bounds) bounds.endDate = date;
      else tickerBounds.set(ticker, { startDate: date, endDate: date });
      quantities.set(ticker, (quantities.get(ticker) ?? 0) + (side === 'buy' ? shares : -shares));
    }
    const heldTickers = [];
    for (const [ticker, quantity] of quantities) {
      if (Math.abs(quantity) <= 1e-9) continue;
      tickerBounds.get(ticker)!.endDate = today;
      heldTickers.push(ticker);
    }
    return { tickers: [...tickerBounds.keys()], heldTickers, tickerBounds };
  }, [ledger, today]);
  const closes = useDailyPrices(tickers, startDate, 'close', tickerBounds);
  const benchmarkTickers = useMemo(() => [benchmark], [benchmark]);
  const benchmarkPrices = useDailyPrices(benchmarkTickers, startDate, 'adjusted');
  const pricesLoading = (tickers.length > 0 && closes.isPending) || (!!startDate && benchmarkPrices.isPending);
  const priceBackfillPending = closes.backfillPending || benchmarkPrices.backfillPending;
  const priceError = closes.isError || benchmarkPrices.isError;
  const ownQuotes = useQuotes(options.live && !options.quotes && allSettled(transactions, cashflows) ? [...heldTickers, benchmark] : []);
  const quotes = options.quotes ?? (options.live ? ownQuotes.data : undefined);
  const latestPrices = useMemo(() => {
    if (!quotes) return undefined;
    const map = new Map<string, number>();
    for (const quote of quotes) if (quote.price != null && quote.price > 0) map.set(quote.ticker, quote.price);
    return map;
  }, [quotes]);

  const asOfDate = latestPrices ? today : undefined;
  const [calculation, setCalculation] = useState<SeriesCalculation | null>(null);
  const seriesReady = ready && !pricesLoading && !priceBackfillPending
    && calculation?.ledger === ledger
    && calculation.closes === closes.data
    && calculation.benchmarkPrices === benchmarkPrices.data
    && calculation.benchmark === benchmark
    && calculation.asOfDate === asOfDate;
  // Let a lazy route commit its loading state before calculating a long history.
  useEffect(() => {
    if (!ready || pricesLoading || priceBackfillPending) return;
    const revalue = prepareLedgerSeries({
      ledger,
      closes: closes.data ?? new Map(),
      benchmark: benchmarkPrices.data?.get(benchmark),
      asOfDate,
    });
    const baseSeries = revalue();
    setCalculation({
      ledger, closes: closes.data, benchmarkPrices: benchmarkPrices.data, benchmark, asOfDate,
      revalue, baseSeries, historyPrefix: baseSeries.points.slice(0, -1).map(toHistoryPoint),
    });
  }, [ready, pricesLoading, priceBackfillPending, ledger, closes.data, benchmarkPrices.data, benchmark, asOfDate]);
  const prepared = seriesReady ? calculation : null;
  const series = useMemo(() => {
    if (!prepared) return EMPTY_SERIES;
    if (!latestPrices) return prepared.baseSeries;
    return prepared.revalue({ latestPrices, latestBenchmark: latestPrices.get(benchmark) ?? null });
  }, [prepared, latestPrices, benchmark]);
  const priceCalculating = ready && !pricesLoading && !priceBackfillPending && !seriesReady;
  const summary = useMemo(() => summarizeLedger(ledger, series), [ledger, series]);

  const displayedShares = useMemo(() => {
    const map = new Map<string, number>();
    for (const position of options.positions ?? aggregatePositions(txns)) map.set(position.ticker, position.shares);
    return map;
  }, [txns, options.positions]);

  const shareSeries = shareCache.data?.series;
  const shareCacheReturn = shareSeries && shareSeries.length > 0
    ? Number(shareSeries[shareSeries.length - 1].return_pct_user)
    : null;

  const accounts = useAccounts();
  const statementCash = useMemo<readonly StatementCash[] | undefined>(() => {
    if (options.statementCash) return options.statementCash;
    const rows = (accounts.data ?? []).filter((account) => account.statement_cash_usd != null && account.statement_as_of);
    if (rows.length === 0) return undefined;
    return rows.map((account) => {
      const asOf = account.statement_as_of!;
      let cash = 0;
      for (const trade of ledger.trades) if (trade.account === account.id && trade.date <= asOf) cash += trade.cashUsd;
      for (const event of ledger.cash) {
        if (event.account === account.id && event.role !== 'excluded' && event.date <= asOf) cash += event.amountUsd;
      }
      return {
        label: account.name,
        asOf,
        statementCashUsd: Number(account.statement_cash_usd),
        ledgerCashUsd: Math.round(cash * 1e8) / 1e8,
      };
    });
  }, [options.statementCash, accounts.data, ledger]);
  const checks = useMemo(
    () => runLedgerChecks({
      ledger,
      series,
      summary,
      displayedCashUsd: summary.cashUsd,
      displayedShares,
      statementCash,
      shareCacheReturn: shareCache.isLoading ? undefined : shareCacheReturn,
    }),
    [ledger, series, summary, displayedShares, statementCash, shareCache.isLoading, shareCacheReturn],
  );

  const terminal = series.points.at(-1);
  const history = useMemo(
    () => prepared && terminal ? prepared.historyPrefix.concat(toHistoryPoint(terminal)) : [],
    [prepared, terminal],
  );
  const priceComplete = seriesReady && !priceError
    && closes.coverageComplete && benchmarkPrices.coverageComplete
    && !series.warnings.some((warning) => warning.code === 'missing_price');

  return {
    loading: coreLoading || pricesLoading || priceBackfillPending || priceCalculating,
    ready,
    coreLoading,
    coreError,
    pricesLoading,
    priceCalculating,
    priceError,
    priceBackfillPending,
    priceComplete,
    retryCore: () => { void Promise.all([transactions.refetch(), cashflows.refetch(), settings.refetch()]); },
    retryPrices: () => { void Promise.all([closes.retry(), benchmarkPrices.retry()]); },
    benchmark,
    ledger,
    series,
    summary,
    checks,
    unreconciled: ready && priceComplete && hasBlockingFailure(checks),
    history,
  };
}

function allSettled(...queries: Array<{ isPending: boolean }>) {
  return queries.every((query) => !query.isPending);
}

function toHistoryPoint(point: LedgerSeries['points'][number]): HistoryPoint {
  return {
    date: point.date,
    tradingDate: point.date,
    asOfTimestamp: null,
    provisional: false,
    invested: point.netInvestedUsd,
    costBasis: 0,
    navUser: point.navUsd,
    navSpy: 0,
    returnPctUser: point.cumulativeTwr,
    returnPctSpy: point.benchmarkCumulative ?? 0,
    pnlUser: point.pnlUsd,
    pnlSpy: 0,
    txns: point.trades.map((trade) => ({
      side: trade.side,
      ticker: trade.ticker,
      shares: trade.shares,
      price: trade.shares > 0 ? Math.abs(trade.cashUsd) / trade.shares : 0,
      settled_amount_usd: trade.cashUsd,
      kind: 'dca' as const,
    })),
  };
}
