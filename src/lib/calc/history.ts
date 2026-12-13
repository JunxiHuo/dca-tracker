import type { TransactionRow, CashflowRow } from '@/lib/database.types';
import type { PriceMap } from '@/lib/priceBackfill';
import { addIsoDays, isoDateInNewYork } from '../nyse-calendar.ts';
import { transactionCashAmount, transactionUsdPrice } from './transactionAmounts.ts';

export const BENCHMARK_TICKER = 'SPY';

export interface HistoryPoint {
  date: string;
  tradingDate?: string;
  asOfTimestamp?: string | null;
  provisional?: boolean;
  invested: number;          // cumulative trade-funding flows up to and including this day
  costBasis: number;         // cumulative buy notional minus sell notional (signed cost)
  navUser: number;           // user's portfolio NAV: Σ netShares(d) × close(d)
  navSpy: number;            // SPY benchmark NAV under the same trade-funding flow model
  returnPctUser: number;     // cumulative daily-linked TWR
  returnPctSpy: number;      // cumulative daily-linked TWR for the SPY benchmark
  pnlUser: number;           // navUser - invested
  pnlSpy: number;
  /** Transactions that landed on this date (for marker rendering). */
  txns: Array<{
    side: 'buy' | 'sell';
    ticker: string;
    shares: number;
    price: number;
    fees_usd?: number;
    settled_amount_usd?: number;
    kind: 'dca' | 'lumpsum';
  }>;
}

export interface BuildHistoryInput {
  transactions: TransactionRow[];
  cashflows: CashflowRow[];
  prices: PriceMap;
  /** Today's real-time quotes (used only for the very last day). */
  todayQuotes?: Map<string, number>;
  /** Today's SPY price (used for the very last day's benchmark NAV). */
  todaySpyPrice?: number;
  asOf?: Date;
  /** Tickers treated as cash substitutes and omitted from the value curve. */
  excludedValueTickers?: Iterable<string>;
}

/**
 * Build the daily equity-history series with a SPY benchmark obtained by the
 * trade-funding model: the curve starts on the first trade date, sell proceeds
 * fund later buys first, and only the unfunded portion of a buy is treated as a
 * new external flow. Those same inferred flows virtually buy SPY.
 *
 * returnPctUser / returnPctSpy are daily-linked time-weighted returns, similar
 * to PortfolioAnalyst performance reporting: external trade-funding flows are
 * removed from that day's return calculation, while sells and cash reuse remain
 * internal portfolio transfers. Cashflows are intentionally ignored here; they
 * affect account NAV elsewhere, but not the trading-performance curve.
 *
 * Cache-backed dashboard/share charts are generated in SQL on SPY price dates
 * only, so holidays and weekends are not counted as observations. This local
 * helper is retained for legacy/offline callers and still forward-fills missing
 * ticker prices while iterating calendar days.
 */
export function buildEquityHistory(input: BuildHistoryInput): HistoryPoint[] {
  const { transactions, prices, todayQuotes, todaySpyPrice, asOf } = input;

  // Earliest date to start the series from: earliest trade.
  if (transactions.length === 0) return [];
  const startIso = transactions.reduce((first, t) => t.trade_date < first ? t.trade_date : first, transactions[0].trade_date);

  // Warn early if SPY isn't in the prices map — that means the benchmark line
  // will be flat and any benchmark line stuck at 0% bug in the UI starts here.
  if (!prices.has(BENCHMARK_TICKER) || (prices.get(BENCHMARK_TICKER)?.size ?? 0) === 0) {
    // eslint-disable-next-line no-console
    console.warn(`[history] no daily prices for ${BENCHMARK_TICKER} — SPY benchmark will be flat at 0%`);
  }

  const today = asOf ?? new Date();
  const todayIso = isoDateInNewYork(today);

  // Pre-index events by date
  const flowByDate = inferTradeFundingFlows(transactions);
  const txnsByDate = new Map<string, HistoryPoint['txns']>();
  for (const t of transactions) {
    const list = txnsByDate.get(t.trade_date) ?? [];
    list.push({
      side: t.side,
      ticker: t.ticker,
      shares: Number(t.shares),
      price: transactionUsdPrice(t),
      fees_usd: Number(t.fees_usd) || 0,
      settled_amount_usd: t.settled_amount_usd == null
        ? undefined
        : Number(t.settled_amount_usd),
      kind: t.kind,
    });
    txnsByDate.set(t.trade_date, list);
  }

  // Per-ticker latest known close (for forward-fill)
  const lastClose = new Map<string, number>();
  const lastTradePrice = new Map<string, number>();
  const netShares = new Map<string, number>();
  let spyShares = 0;
  let pendingSpyCash = 0; // cash sitting in queue waiting for the next SPY trading day
  let invested = 0;
  let costBasis = 0;
  let prevNavUser: number | null = null;
  let prevNavSpy: number | null = null;
  let cumulativeUser = 1;
  let cumulativeSpy = 1;

  // Pre-compute every date's close per ticker (with forward-fill in date order)
  // We iterate day-by-day to keep lastClose monotonically updated.

  const out: HistoryPoint[] = [];
  for (let iso = startIso; iso <= todayIso; iso = addIsoDays(iso, 1)) {
    // Update forward-fill for every ticker we know about (from prices map)
    for (const [ticker, dailyMap] of prices) {
      const c = dailyMap.get(iso);
      if (typeof c === 'number') lastClose.set(ticker, c);
    }

    // 1) Apply this day's external trade-funding flow before the market close.
    const flow = flowByDate.get(iso);
    if (flow && flow > 0) {
      invested += flow;
      pendingSpyCash += flow;
    }

    // 2) Drain any pending SPY cash if today is a SPY trading day
    //    (i.e., we have an actual close price for SPY on this date — not just a forward-filled prior close).
    const spyCloseToday = prices.get(BENCHMARK_TICKER)?.get(iso);
    if (spyCloseToday && spyCloseToday > 0 && pendingSpyCash > 0) {
      spyShares += pendingSpyCash / spyCloseToday;
      pendingSpyCash = 0;
    }

    // 3) Apply this day's transactions
    const dayTxns = txnsByDate.get(iso) ?? [];
    for (const t of dayTxns) {
      const delta = t.side === 'buy' ? t.shares : -t.shares;
      netShares.set(t.ticker, (netShares.get(t.ticker) ?? 0) + delta);
      lastTradePrice.set(t.ticker, transactionUsdPrice(t));
      const cashAmount = transactionCashAmount(t);
      costBasis += t.side === 'buy' ? cashAmount : -cashAmount;
    }

    // 3) Compute end-of-day NAV (stock holdings + cash generated/reused by trades)
    const isLastDay = iso === todayIso;
    let stockMv = 0;
    for (const [ticker, sh] of netShares) {
      if (Math.abs(sh) < 1e-9) continue;
      const px = isLastDay && todayQuotes?.get(ticker) != null
        ? (todayQuotes.get(ticker) as number)
        : (lastClose.get(ticker) ?? lastTradePrice.get(ticker) ?? 0);
      stockMv += sh * px;
    }
    // cash = cumulative trade-funding flows minus cumulative buy-cost plus sell-proceeds.
    // We've been tracking costBasis as buys - sells, so cash = invested - costBasis.
    const cashOnDay = invested - costBasis;
    const navUser = stockMv + cashOnDay;
    const spyPxToday = isLastDay && todaySpyPrice != null
      ? todaySpyPrice
      : (lastClose.get(BENCHMARK_TICKER) ?? 0);
    // On the last day, if SPY has a live price and there's still pending flow
    // from a non-trading day, drain it against the live price.
    if (isLastDay && todaySpyPrice != null && todaySpyPrice > 0 && pendingSpyCash > 0) {
      spyShares += pendingSpyCash / todaySpyPrice;
      pendingSpyCash = 0;
    }
    const navSpy = spyShares * spyPxToday + pendingSpyCash;

    if (prevNavUser !== null && prevNavUser > 0) {
      const dailyReturnUser = (navUser - (flow ?? 0)) / prevNavUser - 1;
      if (Number.isFinite(dailyReturnUser) && 1 + dailyReturnUser > 0) {
        cumulativeUser *= 1 + dailyReturnUser;
      } else if (Number.isFinite(dailyReturnUser)) {
        // eslint-disable-next-line no-console
        console.warn(`[history] skipping extreme daily return for user on ${iso}: dailyReturn=${dailyReturnUser} (1+r <= 0 would contaminate cumulative product)`);
      }
    }
    if (prevNavSpy !== null && prevNavSpy > 0) {
      const dailyReturnSpy = (navSpy - (flow ?? 0)) / prevNavSpy - 1;
      if (Number.isFinite(dailyReturnSpy) && 1 + dailyReturnSpy > 0) {
        cumulativeSpy *= 1 + dailyReturnSpy;
      } else if (Number.isFinite(dailyReturnSpy)) {
        // eslint-disable-next-line no-console
        console.warn(`[history] skipping extreme daily return for SPY on ${iso}: dailyReturn=${dailyReturnSpy} (1+r <= 0 would contaminate cumulative product)`);
      }
    }
    prevNavUser = navUser;
    prevNavSpy = navSpy;

    out.push({
      date: iso,
      invested,
      costBasis,
      navUser,
      navSpy,
      returnPctUser: cumulativeUser - 1,
      returnPctSpy: cumulativeSpy - 1,
      pnlUser: navUser - invested,
      pnlSpy: navSpy - invested,
      txns: dayTxns,
    });
  }

  return out;
}

export function inferTradeFundingFlows(transactions: TransactionRow[]): Map<string, number> {
  const out = new Map<string, number>();
  let cash = 0;

  const ordered = [...transactions].sort((a, b) =>
    a.trade_date.localeCompare(b.trade_date)
    || a.created_at.localeCompare(b.created_at)
    || a.id.localeCompare(b.id)
  );

  for (const t of ordered) {
    const cashAmount = transactionCashAmount(t);
    if (!Number.isFinite(cashAmount) || cashAmount <= 0) continue;

    if (t.side === 'sell') {
      cash += cashAmount;
      continue;
    }

    const flow = Math.max(cashAmount - cash, 0);
    if (flow > 0) {
      out.set(t.trade_date, (out.get(t.trade_date) ?? 0) + flow);
    }
    cash = Math.max(cash - cashAmount, 0);
  }

  return out;
}

export function totalTradeFunding(transactions: TransactionRow[]): number {
  let total = 0;
  for (const amount of inferTradeFundingFlows(transactions).values()) total += amount;
  return total;
}

/** Slice the history to the requested range, anchored on the last point. */
export type RangeKey = '1M' | '3M' | '6M' | 'YTD' | '1Y' | 'ALL';

export function sliceByRange(history: HistoryPoint[], range: RangeKey): HistoryPoint[] {
  if (range === 'ALL' || history.length === 0) return history;
  const last = history[history.length - 1];
  if (range === 'YTD') {
    const startOfYear = `${last.date.slice(0, 4)}-01-01`;
    return history.filter((p) => p.date >= startOfYear);
  }
  const days = { '1M': 30, '3M': 92, '6M': 184, '1Y': 365 }[range];
  const cutoff = addIsoDays(last.date, -days);
  return history.filter((p) => p.date >= cutoff);
}

/** What ranges have enough data to display (≥ 5 points). */
export function availableRanges(history: HistoryPoint[]): RangeKey[] {
  if (history.length === 0) return ['ALL'];
  const all: RangeKey[] = ['1M', '3M', '6M', 'YTD', '1Y', 'ALL'];
  // Chronological history: only the last five observations can affect eligibility.
  const tail = history.slice(-5);
  return all.filter((r) => sliceByRange(tail, r).length >= 5);
}
