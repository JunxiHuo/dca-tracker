// Property tests for the pure ledger calculations: holdings (position.ts) and
// the unified cash-flow series (portfolioLedger.ts).
//
//   node --experimental-strip-types scripts/properties/ledger.properties.ts
//
// Each property cites the commit that fixed the bug it guards, or states the
// invariant it proves. Open defects are recorded with `knownBug` on a
// reproduced counterexample.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, property, example, knownBug, fc, finish } from './harness.ts';
import {
  bookedCashflows,
  bookedTrades,
  buildLedger,
  buildLedgerSeries,
  ledgerCashBalance,
  prepareLedgerSeries,
  summarizeLedger,
  solveXirr,
  summarizeLedgerWindow,
  tradeShareBalances,
  type LedgerCashflowRow,
  type LedgerSeries,
  type LedgerTransactionRow,
  type PriceSeries,
} from '../../src/lib/calc/portfolioLedger.ts';
import { aggregatePositions, unrealizedPL, type Position, type TxnRow } from '../../src/lib/calc/position.ts';
import { toUsdQuotes, usdRatesByTicker } from '../../src/lib/usdQuotes.ts';
import { buildEquityHistory } from '../../src/lib/calc/history.ts';
import { transactionCashEffect } from '../../src/lib/calc/transactionAmounts.ts';
import type { Quote } from '../../src/lib/quote.ts';

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const TICKERS = ['AAA', 'BBB', 'CCC'] as const;
const BASE = Date.UTC(2026, 0, 1);
const dayStr = (day: number) => new Date(BASE + day * 86_400_000).toISOString().slice(0, 10);

type Row = TxnRow & LedgerTransactionRow;

interface Scenario {
  rows: Row[];
  cashflows: LedgerCashflowRow[];
  closes: PriceSeries;
  /** Price table as plain data, so variants can rebuild it. */
  priceTable: Record<string, Record<string, number>>;
  lastDay: number;
}

const rawOp = fc.record({
  day: fc.integer({ min: 0, max: 364 }),
  ticker: fc.integer({ min: 0, max: TICKERS.length - 1 }),
  side: fc.constantFrom('buy', 'buy', 'sell') as fc.Arbitrary<'buy' | 'sell'>,
  // DB: shares numeric(14,6) > 0, price numeric(14,4) > 0, fees_usd numeric(14,2).
  milli: fc.integer({ min: 1, max: 20_000 }),
  sellFraction: fc.double({ min: 0.05, max: 1, noNaN: true }),
  priceCents: fc.integer({ min: 100, max: 50_000 }),
  feeCents: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 500 })),
  settled: fc.boolean(),
});

const rawFlow = fc.record({
  day: fc.integer({ min: 0, max: 364 }),
  kind: fc.constantFrom('broker_deposit', 'broker_deposit', 'broker_withdrawal', 'dividend', 'fee', 'tax'),
  cents: fc.integer({ min: 1, max: 2_000_000 }),
});

const rawPrice = fc.record({
  day: fc.integer({ min: 0, max: 364 }),
  ticker: fc.integer({ min: 0, max: TICKERS.length - 1 }),
  priceCents: fc.integer({ min: 100, max: 50_000 }),
});

interface BuildOptions {
  /** Every trade and close of a ticker uses this one price; fees are 0. */
  constantPrice?: boolean;
  /** Append sells that close every position the day after the last trade. */
  closeOut?: boolean;
  /** Keep only external flows (no dividends/fees/taxes). */
  externalOnly?: boolean;
}

function build(
  ops: any[],
  flows: any[],
  prices: any[],
  opts: BuildOptions = {},
): Scenario {
  const constPx = TICKERS.map((_, i) => (1 + i) * 37.25);
  const sorted = [...ops].sort((a, b) => a.day - b.day || (a.side === b.side ? 0 : a.side === 'buy' ? -1 : 1));
  // Holdings in integer thousandths so "never oversold" is exact. Sells are
  // processed after the day's buys, matching the DB trigger (0015) plus
  // f684cf0: a sell is covered by everything bought up to the end of its day.
  const held = TICKERS.map(() => 0);
  const rows: Row[] = [];
  let seq = 0;
  const makeRow = (day: number, ti: number, side: 'buy' | 'sell', milli: number, priceCents: number, feeCents: number, settled: boolean): Row => {
    const shares = milli / 1000;
    const price = opts.constantPrice ? constPx[ti] : priceCents / 100;
    const fee = opts.constantPrice ? 0 : feeCents / 100;
    const notional = shares * price;
    seq += 1;
    return {
      id: `t${seq}`,
      user_id: 'u',
      batch_id: null,
      trade_date: dayStr(day),
      ticker: TICKERS[ti],
      side,
      price,
      shares,
      fees_usd: fee,
      settled_amount_usd: settled ? (side === 'buy' ? -(notional + fee) : notional - fee) : null,
      source_currency: 'USD',
      kind: 'dca',
      note: null,
      source_description: null,
      import_source: null,
      import_key: null,
      // Distinct per row; equal created_at is covered separately below.
      created_at: `${dayStr(day)}T00:00:00.${String(seq).padStart(3, '0')}Z`,
    } as Row;
  };
  let lastDay = 0;
  for (const op of sorted) {
    let milli = op.milli;
    if (op.side === 'sell') {
      milli = Math.floor(held[op.ticker] * op.sellFraction);
      if (milli <= 0) continue;
      // A sell net of fees must not be negative (no broker books that).
      held[op.ticker] -= milli;
    } else {
      held[op.ticker] += milli;
    }
    let feeCents = op.feeCents;
    if (op.side === 'sell') feeCents = Math.min(feeCents, Math.floor((milli / 1000) * op.priceCents));
    rows.push(makeRow(op.day, op.ticker, op.side, milli, op.priceCents, feeCents, op.settled));
    lastDay = Math.max(lastDay, op.day);
  }
  if (opts.closeOut) {
    const closeDay = Math.min(lastDay + 1, 365);
    TICKERS.forEach((_, ti) => {
      if (held[ti] > 0) {
        rows.push(makeRow(closeDay, ti, 'sell', held[ti], 12_345 + ti, 0, false));
        held[ti] = 0;
      }
    });
    lastDay = closeDay;
  }

  const cashflows: LedgerCashflowRow[] = [];
  for (const f of flows) {
    if (opts.externalOnly && !['broker_deposit', 'broker_withdrawal'].includes(f.kind)) continue;
    const sign = f.kind === 'broker_deposit' || f.kind === 'dividend' ? 1 : -1;
    const cents = f.kind === 'broker_deposit' || f.kind === 'broker_withdrawal' ? f.cents : Math.min(f.cents, 50_000);
    cashflows.push({ id: `c${cashflows.length}`, cashflow_kind: f.kind, effective_date: dayStr(f.day), usd_amount: (sign * cents) / 100 });
  }

  const priceTable: Record<string, Record<string, number>> = {};
  for (const p of prices) {
    const tk = TICKERS[p.ticker];
    (priceTable[tk] ??= {})[dayStr(p.day)] = opts.constantPrice ? constPx[p.ticker] : p.priceCents / 100;
  }
  return { rows, cashflows, closes: toCloses(priceTable), priceTable, lastDay };
}

function toCloses(table: Record<string, Record<string, number>>): PriceSeries {
  return new Map(Object.entries(table).map(([tk, byDay]) => [tk, new Map(Object.entries(byDay))]));
}

const opsArb = fc.array(rawOp, { minLength: 1, maxLength: 30 });
const flowsArb = fc.array(rawFlow, { maxLength: 8 });
const pricesArb = fc.array(rawPrice, { maxLength: 40 });
const scenarioArb = (opts: BuildOptions = {}) =>
  fc.tuple(opsArb, flowsArb, pricesArb).map(([o, f, p]) => build(o, f, p, opts));
/** A permutation key per row, to reorder rows deterministically and shrinkably. */
const permArb = fc.array(fc.integer(), { minLength: 40, maxLength: 40 });
const permute = <T>(items: T[], keys: number[]) =>
  items.map((item, i) => ({ item, k: keys[i % keys.length], i })).sort((a, b) => a.k - b.k || b.i - a.i).map((x) => x.item);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const close = (a: number, b: number, rel = 1e-9, abs = 1e-9) => Math.abs(a - b) <= abs + rel * Math.max(Math.abs(a), Math.abs(b));
const byTicker = (ps: Position[]) => new Map(ps.map((p) => [p.ticker, p]));
const series = (s: Scenario, rows: Row[] = s.rows, cashflows = s.cashflows) =>
  buildLedgerSeries({ ledger: buildLedger(rows, cashflows), closes: s.closes });

function positionsEqual(a: Position[], b: Position[]): boolean {
  const ma = byTicker(a);
  const mb = byTicker(b);
  if (ma.size !== mb.size) return false;
  for (const [tk, p] of ma) {
    const q = mb.get(tk);
    if (!q) return false;
    for (const key of ['shares', 'avgCost', 'fifoCost', 'realizedUsd', 'totalBoughtUsd', 'buyCount'] as const) {
      if (!close(p[key], q[key], 1e-9, 1e-7)) return false;
    }
  }
  return true;
}

/** Reference FIFO, written independently of position.ts. */
function referenceFifo(rows: Row[]) {
  const out = new Map<string, { lots: Array<{ sh: number; unit: number }>; realized: number; net: number }>();
  const ordered = [...rows].sort((a, b) =>
    a.trade_date.localeCompare(b.trade_date) || Number(a.side === 'sell') - Number(b.side === 'sell') || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  for (const r of ordered) {
    const tk = r.ticker.trim().toUpperCase();
    const st = out.get(tk) ?? { lots: [], realized: 0, net: 0 };
    out.set(tk, st);
    const settled = r.settled_amount_usd;
    const fee = Number(r.fees_usd) || 0;
    if (r.side === 'buy') {
      const cost = settled != null && settled < 0 ? -settled : r.shares * r.price + fee;
      st.lots.push({ sh: r.shares, unit: cost / r.shares });
      st.net += r.shares;
    } else {
      const proceeds = settled != null && settled > 0 ? settled : r.shares * r.price - fee;
      let left = r.shares;
      while (left > 1e-9 && st.lots.length) {
        const lot = st.lots[0];
        const take = Math.min(left, lot.sh);
        st.realized += take * (proceeds / r.shares - lot.unit);
        lot.sh -= take;
        left -= take;
        if (lot.sh <= 1e-9) st.lots.shift();
      }
      st.net -= r.shares;
    }
  }
  return out;
}

function cashSum(rows: Row[], side: 'buy' | 'sell') {
  return rows
    .filter((r) => r.side === side)
    .reduce((sum, r) => {
      const fee = Number(r.fees_usd) || 0;
      const s = r.settled_amount_usd;
      if (side === 'buy') return sum + (s != null && s < 0 ? -s : r.shares * r.price + fee);
      return sum + (s != null && s > 0 ? s : r.shares * r.price - fee);
    }, 0);
}

// ---------------------------------------------------------------------------
// P-holdings conservation
// ---------------------------------------------------------------------------

describe('holdings conservation (position.ts)');

property('aggregatePositions shares == tradeShareBalances == series share balance (f684cf0)', [scenarioArb()], (s) => {
  const positions = byTicker(aggregatePositions(s.rows));
  const ledger = buildLedger(s.rows, s.cashflows);
  const { shares, oversells } = tradeShareBalances(ledger.trades);
  if (oversells.length > 0) return false;
  for (const tk of new Set([...positions.keys(), ...shares.keys()])) {
    const a = positions.get(tk)?.shares ?? 0;
    const b = shares.get(tk) ?? 0;
    if (!close(a, b, 1e-9, 1e-6)) return false;
  }
  return true;
});

property('row order (incl. same-day, distinct created_at) does not change aggregatePositions (f684cf0)', [scenarioArb(), permArb], (s, keys) =>
  positionsEqual(aggregatePositions(s.rows), aggregatePositions(permute(s.rows, keys))));

// Both aggregatePositions (normalizeSymbol) and buildLedger trim + uppercase
// the ticker, so case/whitespace variants must merge into one position.
property('ticker case/whitespace variants do not split positions (9f1233f)', [scenarioArb(), fc.array(fc.constantFrom('lower', 'pad', 'same', 'mixed'), { minLength: 40, maxLength: 40 })], (s, styles) => {
  const varied = s.rows.map((r, i) => {
    const style = styles[i % styles.length];
    const t = r.ticker;
    const ticker = style === 'lower' ? t.toLowerCase() : style === 'pad' ? ` ${t} ` : style === 'mixed' ? t[0] + t.slice(1).toLowerCase() : t;
    return { ...r, ticker };
  });
  if (!positionsEqual(aggregatePositions(s.rows), aggregatePositions(varied))) return false;
  const a = series(s);
  const b = series(s, varied);
  return a.points.length === b.points.length && a.points.every((p, i) => close(p.navUsd, b.points[i].navUsd, 1e-12, 1e-9));
});

property('FIFO remaining lots == shares >= 0 and match a reference FIFO (95274ea)', [scenarioArb()], (s) => {
  const ref = referenceFifo(s.rows);
  for (const p of aggregatePositions(s.rows)) {
    const r = ref.get(p.ticker)!;
    const lotShares = r.lots.reduce((a, l) => a + l.sh, 0);
    const lotCost = r.lots.reduce((a, l) => a + l.sh * l.unit, 0);
    if (p.shares < -1e-9) return false;
    if (!close(p.shares, lotShares, 1e-9, 1e-7) || !close(p.shares, r.net, 1e-9, 1e-6)) return false;
    if (!close(p.fifoCost * p.shares, lotCost, 1e-9, 1e-6)) return false;
    if (!close(p.realizedUsd, r.realized, 1e-9, 1e-6)) return false;
  }
  return true;
});

property('fully closed out: realized == Σ sell net proceeds − Σ buy cost (395400e)', [scenarioArb({ closeOut: true })], (s) => {
  for (const p of aggregatePositions(s.rows)) {
    const mine = s.rows.filter((r) => r.ticker === p.ticker);
    if (Math.abs(p.shares) > 1e-9) return false;
    if (!close(p.realizedUsd, cashSum(mine, 'sell') - cashSum(mine, 'buy'), 1e-9, 1e-6)) return false;
  }
  return true;
});

// ---------------------------------------------------------------------------
// P-return neutrality / ledger bridges (buildLedgerSeries)
// ---------------------------------------------------------------------------

describe('return neutrality and ledger bridges (portfolioLedger.ts)');

property('constant prices, no fees/income: cumulative TWR stays 0 (57ade32)', [scenarioArb({ constantPrice: true, externalOnly: true })], (s) =>
  series(s).points.every((p) => Math.abs(p.cumulativeTwr) < 1e-9));

property('scaling every amount and share count by k>0 leaves TWR unchanged', [scenarioArb(), fc.double({ min: 0.1, max: 100, noNaN: true })], (s, k) => {
  const scaled = s.rows.map((r) => ({
    ...r,
    shares: r.shares * k,
    fees_usd: r.fees_usd * k,
    settled_amount_usd: r.settled_amount_usd == null ? null : r.settled_amount_usd * k,
  }));
  const flows = s.cashflows.map((c) => ({ ...c, usd_amount: Number(c.usd_amount) * k }));
  const sa = series(s);
  const a = sa.points;
  // Scale invariance covers funded, non-boundary returns. The engine uses an
  // absolute denominator floor and drops returns <= -100%. Roundoff near a
  // total loss can cross the latter cutoff without emitting a warning.
  fc.pre(!sa.warnings.some((w) => w.code === 'unfunded_period' || w.code === 'negative_cash'));
  fc.pre(a.every((point, i) => {
    const denominator = (a[i - 1]?.navUsd ?? 0) + point.externalInflowUsd;
    const valueBeforeOutflow = point.navUsd + point.externalOutflowUsd;
    return denominator <= 1e-9 || Math.abs(valueBeforeOutflow) > 16 * Number.EPSILON * denominator;
  }));
  const b = series(s, scaled, flows).points;
  if (a.length !== b.length) return false;
  return a.every((p, i) => close(1 + p.cumulativeTwr, 1 + b[i].cumulativeTwr, 1e-7, 1e-9));
});

const depletedCash: LedgerCashflowRow[] = [
  { id: 'deposit', effective_date: dayStr(0), cashflow_kind: 'broker_deposit', usd_amount: 100 },
  { id: 'interest', effective_date: dayStr(1), cashflow_kind: 'interest', usd_amount: 10 },
  { id: 'fee', effective_date: dayStr(2), cashflow_kind: 'fee', usd_amount: -110 },
];

example('exactly zero NAV skips the total-loss return and emits no warning', () => {
  const ledger = buildLedger([], depletedCash);
  const result = buildLedgerSeries({ ledger, closes: new Map() });
  assert.equal(result.points.at(-1)?.navUsd, 0);
  assert.deepEqual(result.points.map((point) => point.dailyReturn), [0, 110 / 100 - 1, null]);
  assert.equal(summarizeLedger(ledger, result).twr, 110 / 100 - 1);
  assert.deepEqual(result.warnings, []);
});

example('a new deposit after zero NAV resumes TWR from the previous factor without a warning', () => {
  const ledger = buildLedger([], [...depletedCash,
    { id: 'refund', effective_date: dayStr(3), cashflow_kind: 'broker_deposit', usd_amount: 40 },
    { id: 'new-interest', effective_date: dayStr(4), cashflow_kind: 'interest', usd_amount: 10 },
  ]);
  const result = buildLedgerSeries({ ledger, closes: new Map() });
  assert.deepEqual(result.points.map((point) => point.navUsd), [100, 110, 0, 40, 50]);
  assert.deepEqual(result.points.map((point) => point.dailyReturn), [0, 110 / 100 - 1, null, 0, 50 / 40 - 1]);
  assert.equal(result.points[3].cumulativeTwr, 110 / 100 - 1);
  assert.equal(summarizeLedger(ledger, result).twr, (110 / 100) * (50 / 40) - 1);
  assert.deepEqual(result.warnings, []);
});

const lastNavBridge = (sr: LedgerSeries, from: number) => {
  const pts = sr.points;
  const startNav = from > 0 ? pts[from - 1].navUsd : 0;
  let flow = 0;
  let pnl = 0;
  for (const p of pts.slice(from)) {
    flow += p.externalInflowUsd - p.externalOutflowUsd;
    pnl += p.dailyPnlUsd;
  }
  return { startNav, flow, pnl, endNav: pts[pts.length - 1].navUsd };
};

property('NAV bridge: last nav == start nav + net external flow + Σ daily P&L (any window)', [scenarioArb(), fc.nat()], (s, pick) => {
  const sr = series(s);
  if (sr.points.length === 0) return true;
  const from = pick % sr.points.length;
  const { startNav, flow, pnl, endNav } = lastNavBridge(sr, from);
  const scale = Math.max(1, Math.abs(startNav), Math.abs(flow), Math.abs(pnl), Math.abs(endNav));
  if (Math.abs(endNav - (startNav + flow + pnl)) > 1e-6 * scale) return false;
  const w = summarizeLedgerWindow(sr, sr.points[from].date)!;
  return Math.abs(w.identityGapUsd) <= 1e-6 * scale;
});

property('ledgerCashBalance(ledger) == final point cash', [scenarioArb()], (s) => {
  const ledger = buildLedger(s.rows, s.cashflows);
  const sr = buildLedgerSeries({ ledger, closes: s.closes });
  // A ledger with no trades or flows has no points; its cash is 0.
  return close(ledgerCashBalance(ledger), sr.points.at(-1)?.cashUsd ?? 0, 1e-9, 1e-6);
});

property('cumulative TWR factor is finite and > 0 for positive price paths (826d9b1)', [scenarioArb()], (s) =>
  series(s).points.every((p) => Number.isFinite(p.cumulativeTwr) && 1 + p.cumulativeTwr > 0));

// Every ticker gets a close on its first trade date, so valuation never falls
// back to the last trade price: missing closes and FX have their own property below.
property('explicit-flow ledgers with closes: row order does not change the series', [scenarioArb(), permArb], (s, keys) => {
  const flows = [{ cashflow_kind: 'broker_deposit', effective_date: dayStr(0), usd_amount: 1 }, ...s.cashflows];
  const table = structuredClone(s.priceTable);
  for (const r of s.rows) {
    const byDay = (table[r.ticker] ??= {});
    const first = Object.keys(byDay).sort()[0];
    if (first === undefined || first > r.trade_date) byDay[r.trade_date] = r.price;
  }
  const priced = { ...s, closes: toCloses(table) };
  const a = series(priced, s.rows, flows).points;
  const b = series(priced, permute(s.rows, keys), permute(flows, keys)).points;
  return a.length === b.length && a.every((p, i) =>
    close(p.navUsd, b[i].navUsd, 1e-12, 1e-8) && close(p.cumulativeTwr, b[i].cumulativeTwr, 1e-9, 1e-9));
});

// TWR skips a day whose return is <= -100% (portfolioLedger.ts:510-522). With
// positive prices and non-negative holdings that needs cash < 0, which raises
// `negative_cash`, so the skip is not silent in that case. The remaining gap is
// an exact -100% day (cash and holdings both 0, e.g. a fee consumes the whole
// NAV): there the day is dropped with no warning. Whether TWR should then read
// -100% or warn is a product decision, so it is noted here, not a knownBug.
property('a funded day whose return is dropped is flagged by a negative_cash warning', [scenarioArb()], (s) => {
  const sr = series(s);
  let prevNav = 0;
  for (const p of sr.points) {
    const denom = prevNav + p.externalInflowUsd;
    if (denom > 1e-9 && p.dailyReturn === null && p.navUsd + p.externalOutflowUsd < -0.01) {
      if (!sr.warnings.some((w) => w.code === 'negative_cash')) return false;
    }
    prevNav = p.navUsd;
  }
  return true;
});

example('fixed: same-day sell listed before its buy keeps the holding (f684cf0)', () => {
  const rows = [
    { trade_date: '2026-01-02', ticker: 'A', side: 'sell', shares: 1, price: 10, fees_usd: 0, settled_amount_usd: null, created_at: '2026-01-01T00:00:00Z' },
    { trade_date: '2026-01-02', ticker: 'A', side: 'buy', shares: 2, price: 10, fees_usd: 0, settled_amount_usd: null, created_at: '2026-01-02T00:00:00Z' },
  ] as unknown as TxnRow[];
  return aggregatePositions(rows)[0].shares === 1;
});

// ---------------------------------------------------------------------------
// Same-day permutations
// ---------------------------------------------------------------------------

describe('same-day ledger order');

const tx = (trade_date: string, ticker: string, side: 'buy' | 'sell', shares: number, price: number, created_at = `${trade_date}T00:00:00Z`) =>
  ({ trade_date, ticker, side, shares, price, fees_usd: 0, settled_amount_usd: null, source_currency: 'USD', created_at }) as unknown as Row;

example('live foreign holdings and the ledger use the same latest trade FX in either row order', () => {
  const buys = [
    { ...tx(dayStr(0), 'AAA', 'buy', 1, 110, `${dayStr(0)}T10:00:00Z`), id: 'early', fx_rate_to_usd: 1.10 },
    { ...tx(dayStr(0), 'AAA', 'buy', 1, 120, `${dayStr(0)}T11:00:00Z`), id: 'late', fx_rate_to_usd: 1.20 },
  ].map((row) => ({ ...row, source_currency: 'EUR', source_price: 100, settled_amount_usd: -row.price }));
  const cashflows = [{ effective_date: dayStr(0), cashflow_kind: 'broker_deposit', usd_amount: 230 }];
  const quote: Quote = {
    ticker: 'AAA', currency: 'EUR', price: 100, prevClose: 99, change: 1,
    changePct: 1 / 99, marketState: null, source: 'yahoo', fetchedAt: `${dayStr(1)}T11:00:00Z`,
  };
  const value = (rows: Row[]) => {
    const ledger = buildLedger(rows, cashflows);
    const result = buildLedgerSeries({
      ledger, closes: new Map([['AAA', new Map([[dayStr(0), 99]])]]),
      asOfDate: dayStr(1), latestPrices: new Map([['AAA', 100]]),
    });
    const usdQuote = toUsdQuotes([quote], usdRatesByTicker(ledger.trades)).get('AAA')!;
    const position = aggregatePositions(rows)[0];
    const marketValue = unrealizedPL(position, usdQuote.price, 'avg').marketValue;
    const dailyPnl = position.shares * usdQuote.change!;
    const last = result.points.at(-1)!;
    assert.equal(marketValue, last.marketValueUsd);
    assert.equal(marketValue, 240);
    assert.equal(dailyPnl, 2.4);
    assert.ok(close(dailyPnl, last.dailyPnlUsd));
    assert.deepEqual(ledger.trades.map((trade) => trade.id), ['early', 'late']);
    return { result, marketValue, dailyPnl };
  };
  assert.deepEqual(value(buys), value([...buys].reverse()));
});

example('same-day fees that exhaust cash give identical series in both ID orders', () => {
  const opening = { id: 'deposit', effective_date: dayStr(0), cashflow_kind: 'broker_deposit', usd_amount: 10 };
  const fees = [
    { id: 'a', effective_date: dayStr(1), cashflow_kind: 'fee', usd_amount: -0.05 },
    { id: 'b', effective_date: dayStr(1), cashflow_kind: 'fee', usd_amount: -9.95 },
  ];
  const seriesFor = (rows: LedgerCashflowRow[]) => buildLedgerSeries({ ledger: buildLedger([], rows), closes: new Map() });
  const ascending = seriesFor([opening, ...fees]);
  assert.deepEqual(seriesFor([...fees].reverse().concat(opening)), ascending);
  assert.equal(ascending.points.at(-1)?.navUsd, 0);
  assert.equal(ascending.points.at(-1)?.cumulativeTwr, 0);
});

example('inferred funding uses same-day sale proceeds to pay fees', () => {
  const open = dayStr(0);
  const end = dayStr(365);
  const ledger = buildLedger(
    [tx(open, 'AAA', 'buy', 1, 100), tx(end, 'AAA', 'sell', 1, 100)],
    [{ effective_date: end, cashflow_kind: 'fee', usd_amount: -10 }],
  );
  const result = buildLedgerSeries({ ledger, closes: new Map([['AAA', new Map([[open, 100], [end, 100]])]]) });
  const summary = summarizeLedger(ledger, result);
  assert.equal(ledger.flowBasis, 'inferred_from_trades');
  assert.equal(ledger.cash.filter((event) => event.inferred).reduce((sum, event) => sum + event.amountUsd, 0), 100);
  assert.equal(summary.cashUsd, 90);
  assert.equal(summary.navUsd, 90);
  assert.equal(summary.twr, 90 / 100 - 1);
});

const batchAmounts = fc.array(fc.integer({ min: 1, max: 1000 }), { minLength: 2, maxLength: 8 });

property('same-day buys with equal created_at: FIFO matches ID order after any shuffle', [batchAmounts, permArb], (prices, keys) => {
  const buys = prices.map((price, i) => ({ ...tx(dayStr(0), 'AAA', 'buy', 1, price), id: `buy-${i}` }));
  const sell = { ...tx(dayStr(1), 'AAA', 'sell', 1, 500), id: 'sell' };
  const expected = aggregatePositions([...buys, sell]);
  assert.equal(expected[0].realizedUsd, 500 - prices[0]);
  assert.deepEqual(aggregatePositions([...permute(buys, keys), sell]), expected);
});

property('missing close and FX: each uses the latest eligible trade after any same-day shuffle', [fc.integer({ min: 1, max: 100 }), permArb], (price, keys) => {
  const foreignBuy = (day: number, id: string, created_at: string | null, nativePrice: number | null, fx: number | null) => ({
    ...tx(dayStr(day), 'AAA', 'buy', 1, 1), id, created_at, settled_amount_usd: -1,
    source_currency: 'EUR', source_price: nativePrice, fx_rate_to_usd: fx,
  });
  const buys = [
    foreignBuy(0, 'missing-time', null, price + 3, 4),
    foreignBuy(0, 'z', `${dayStr(0)}T01:00:00Z`, price + 2, 0.25),
    foreignBuy(0, 'a', `${dayStr(0)}T02:00:00Z`, price, 0.5),
    foreignBuy(0, 'b', `${dayStr(0)}T02:00:00Z`, null, 2),
  ];
  const nextDay = foreignBuy(1, 'next-day', null, price + 1, null);
  const flows = [{ cashflow_kind: 'broker_deposit', effective_date: dayStr(0), usd_amount: 10 }];
  const value = (rows: LedgerTransactionRow[]) => buildLedgerSeries({ ledger: buildLedger([...rows, nextDay], flows), closes: new Map(), asOfDate: dayStr(2) });
  const expected = value(buys);
  assert.deepEqual(expected.points.map((point) => point.navUsd), [6 + 4 * price * 2, 5 + 5 * (price + 1) * 2, 5 + 5 * (price + 1) * 2]);
  assert.deepEqual(value(permute(buys, keys)), expected);
});

property('inferred funding: same-day sales fund buys first after any shuffle', [batchAmounts, batchAmounts, permArb], (buys, sells, keys) => {
  const opener = { ...tx(dayStr(0), 'AAA', 'buy', sells.length, 100), id: 'opening' };
  const sameDay = [
    ...buys.map((price, i) => ({ ...tx(dayStr(1), 'BBB', 'buy', 1, price), id: `buy-${i}` })),
    ...sells.map((price, i) => ({ ...tx(dayStr(1), 'AAA', 'sell', 1, price), id: `sell-${i}` })),
  ];
  const ledger = (rows: Row[]) => buildLedger([opener, ...rows], []);
  const expected = ledger(sameDay);
  const shuffled = ledger(permute(sameDay, keys));
  assert.equal(expected.flowBasis, 'inferred_from_trades');
  const total = (amounts: number[]) => amounts.reduce((sum, amount) => sum + amount, 0);
  assert.equal(total(expected.cash.filter((event) => event.date === dayStr(1) && event.inferred).map((event) => event.amountUsd)),
    Math.max(0, total(buys) - total(sells)));
  assert.deepEqual(shuffled.cash, expected.cash);
  assert.deepEqual(buildLedgerSeries({ ledger: shuffled, closes: new Map() }), buildLedgerSeries({ ledger: expected, closes: new Map() }));
});

// ---------------------------------------------------------------------------
// Known open bugs
// ---------------------------------------------------------------------------

describe('live terminal valuation');

type PriceEntries = [string, number][];
type GoldenValuation = {
  name: string;
  transactions: LedgerTransactionRow[];
  cashflows: LedgerCashflowRow[];
  closes: [string, PriceEntries][];
  benchmark?: PriceEntries;
  fxRates?: [string, PriceEntries][];
  asOfDate?: string;
  quotes: Array<{
    live: { latestPrices?: PriceEntries; latestBenchmark?: number | null };
    expected: { series: unknown; summary: unknown };
  }>;
};

// Expected series and summaries were generated with the independent full build
// from `git show c30050c:src/lib/calc/portfolioLedger.ts` in a scratch directory.
const terminalGolden = JSON.parse(readFileSync(new URL(
  '../../tests/fixtures/ledger/terminal-valuation-c30050c.json', import.meta.url,
), 'utf8')) as { cases: GoldenValuation[] };
const priceSeries = (entries: [string, PriceEntries][]) => new Map(entries.map(([ticker, values]) => [ticker, new Map(values)]));

for (const fixture of terminalGolden.cases) {
  example(`independent c30050c baseline: ${fixture.name}`, () => {
    const ledger = buildLedger(fixture.transactions, fixture.cashflows);
    const revalue = prepareLedgerSeries({
      ledger,
      closes: priceSeries(fixture.closes),
      benchmark: fixture.benchmark && new Map(fixture.benchmark),
      fxRates: fixture.fxRates && priceSeries(fixture.fxRates),
      asOfDate: fixture.asOfDate,
    });
    for (const [index, { live, expected }] of fixture.quotes.entries()) {
      const actual = revalue({ ...live, latestPrices: live.latestPrices && new Map(live.latestPrices) });
      assert.deepEqual({ ...actual, tickerCurrency: [...actual.tickerCurrency] }, expected.series, `series for quote ${index}`);
      assert.deepEqual(summarizeLedger(ledger, actual), expected.summary, `summary for quote ${index}`);
    }
  });
}

const livePriceArb = fc.oneof(fc.double(), fc.constantFrom(0, -1, NaN, Infinity, -Infinity));
const latestPricesArb = fc.array(fc.tuple(fc.constantFrom(...TICKERS, 'OTHER'), livePriceArb), { maxLength: 6 });
property('prepared series and summary exactly match a full build across successive quote changes', [
  fc.tuple(fc.array(rawOp, { maxLength: 30 }), flowsArb, pricesArb).map(([o, f, p]) => build(o, f, p)),
  fc.option(pricesArb), fc.option(pricesArb), fc.option(fc.integer({ min: -1, max: 366 })),
  fc.array(fc.tuple(latestPricesArb, fc.option(livePriceArb)), { minLength: 2, maxLength: 4 }),
], (s, benchmark, fxRates, asOf, ticks) => {
  const ledger = buildLedger(s.rows.map((row) => row.ticker === 'BBB'
    ? { ...row, source_currency: 'SEK', source_price: row.price, fx_rate_to_usd: 0.09 } : row), s.cashflows);
  const toPrices = (prices: typeof benchmark) => new Map(prices?.map((p) => [dayStr(p.day), p.priceCents / 100]));
  const input = {
    ledger,
    closes: s.closes,
    benchmark: benchmark ? toPrices(benchmark) : undefined,
    fxRates: fxRates ? new Map([['SEK', toPrices(fxRates)]]) : undefined,
    asOfDate: asOf === null ? undefined : dayStr(asOf),
  };
  const prepared = prepareLedgerSeries(input);
  const base = prepared();
  for (const [prices, latestBenchmark] of ticks) {
    const quotes = { latestPrices: new Map(prices), latestBenchmark };
    const actual = prepared(quotes);
    const full = buildLedgerSeries({ ...input, ...quotes });
    assert.deepEqual(actual, full);
    assert.deepEqual(summarizeLedger(ledger, actual), summarizeLedger(ledger, full));
    if (actual.points.length > 1) assert.equal(actual.points[0], base.points[0]);
  }
  assert.deepEqual(prepared(), base);
  return true;
});

describe('funding, valuation and causality');

property('realized P&L summed over open and closed tickers equals a reference FIFO (ca82328)', [scenarioArb({ closeOut: true }), scenarioArb()], (closed, open) =>
  [closed, open].every((s) => {
    const expected = [...referenceFifo(s.rows).values()].reduce((sum, t) => sum + t.realized, 0);
    return close(aggregatePositions(s.rows).reduce((sum, p) => sum + p.realizedUsd, 0), expected, 1e-9, 1e-6);
  }));

property('a foreign trade settles at native price x FX, whatever its stored USD price (30b9e9d)', [
  fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 100, max: 50_000 }), fc.double({ min: 0.01, max: 5, noNaN: true }), fc.constantFrom('buy', 'sell'),
], (shares, cents, fx, side) => {
  const row = { ...tx(dayStr(0), 'VOLV.ST', side as 'buy' | 'sell', shares, 999), source_currency: 'SEK', source_price: cents / 100, fx_rate_to_usd: fx };
  const expected = (side === 'buy' ? -1 : 1) * shares * (cents / 100) * fx;
  return close(buildLedger([row], []).trades[0].cashUsd, expected) && close(transactionCashEffect(row), expected);
});

property('inferred deposits are positive, keep cash at or above zero, and are the least that does (7780f68)', [scenarioArb()], (s) => {
  const ledger = buildLedger(s.rows, []);
  const deposits = ledger.cash.filter((e) => e.inferred);
  // Least total funding = the deepest end-of-day shortfall of the unfunded ledger.
  let cash = 0, low = 0;
  for (const date of [...new Set(ledger.trades.map((t) => t.date))].sort()) {
    for (const t of ledger.trades) if (t.date === date) cash += t.cashUsd;
    low = Math.min(low, cash);
  }
  return deposits.every((e) => e.amountUsd > 0) && close(deposits.reduce((sum, e) => sum + e.amountUsd, 0), -low, 1e-9, 1e-6)
    && series(s, s.rows, []).minCashUsd > -1e-6;
});

property('while shares are held and nothing is owed, NAV stays positive however sparse the closes are (32fa310, 69e6978)', [scenarioArb()], (s) => {
  const ledger = buildLedger(s.rows, []);
  return series(s, s.rows, []).points.every((p) => {
    const held = tradeShareBalances(ledger.trades.filter((t) => t.date <= p.date)).shares;
    return Number.isFinite(p.navUsd) && ([...held.values()].every((q) => q < 1e-6) || p.navUsd > 0);
  });
});

property('later trades, flows and closes never change earlier points (5a119a3)', [scenarioArb(), scenarioArb()], (past, future) => {
  const funding = { id: 'open', cashflow_kind: 'broker_deposit', effective_date: dayStr(0), usd_amount: 1 };
  const shift = (date: string) => dayStr((Date.parse(`${date}T00:00:00Z`) - BASE) / 86_400_000 + 400);
  const base = series(past, past.rows, [funding, ...past.cashflows]).points;
  const closes = new Map(TICKERS.map((tk) => [tk, new Map([
    ...Object.entries(past.priceTable[tk] ?? {}),
    ...Object.entries(future.priceTable[tk] ?? {}).map(([date, px]) => [shift(date), px] as const),
  ])]));
  const extended = buildLedgerSeries({ closes, ledger: buildLedger(
    [...past.rows, ...future.rows.map((r) => ({ ...r, id: `f-${r.id}`, trade_date: shift(r.trade_date) }))],
    [funding, ...past.cashflows, ...future.cashflows.map((c) => ({ ...c, id: `f-${c.id}`, effective_date: shift(c.effective_date!) }))],
  ) }).points;
  return base.every((p, i) => extended[i].date === p.date && extended[i].navUsd === p.navUsd && extended[i].cumulativeTwr === p.cumulativeTwr);
});

property('the offline curve ends on the New York date of its as-of instant (f420a25)', [fc.integer({ min: 0, max: 365 * 24 * 60 })], (minutes) => {
  const asOf = new Date(BASE + 2 * 86_400_000 + minutes * 60_000);
  const history = buildEquityHistory({ transactions: [tx(dayStr(0), 'AAA', 'buy', 1, 10)] as never, cashflows: [], prices: new Map([['SPY', new Map([[dayStr(0), 1]])]]), asOf });
  const newYork = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(asOf);
  return history.at(-1)!.date === newYork;
});

property('a deposit alone earns nothing on its own day (95274ea)', [scenarioArb(), fc.integer({ min: 1, max: 5_000_000 }), fc.integer({ min: 0, max: 364 })], (s, cents, day) => {
  const funding = { id: 'open', cashflow_kind: 'broker_deposit', effective_date: dayStr(0), usd_amount: 1 };
  const extra = { id: 'extra', cashflow_kind: 'broker_deposit', effective_date: dayStr(day), usd_amount: cents / 100 };
  const before = new Map(series(s, s.rows, [funding, ...s.cashflows]).points.map((p) => [p.date, p.dailyPnlUsd]));
  return series(s, s.rows, [funding, ...s.cashflows, extra]).points.every((p) => close(p.dailyPnlUsd, before.get(p.date) ?? 0, 1e-9, 1e-6));
});

describe('known open bugs');

knownBug(
  'realized (always FIFO) + unrealized (avg basis) == total P&L',
  'position.ts:14 realizedUsd is FIFO regardless of basis',
  { rows: [tx('2026-01-02', 'A', 'buy', 1, 10), tx('2026-01-03', 'A', 'buy', 1, 20), tx('2026-01-04', 'A', 'sell', 1, 20)], price: 20 },
  ({ rows, price }) => {
    const p = aggregatePositions(rows)[0];
    const total = cashSum(rows, 'sell') + p.shares * price - cashSum(rows, 'buy'); // 20 + 20 - 30 = 10
    // Currently realized 10 + avg-unrealized 5 = 15.
    return close(p.realizedUsd + unrealizedPL(p, price, 'avg').unrealizedUsd, total);
  },
);

knownBug(
  'solveXirr finds a root when one exists (multiple sign changes)',
  'portfolioLedger.ts:770 bracket [-0.9999, hi] has equal-sign ends',
  [-100, 230, -132, 0.0001].map((amount, y) => ({ amount, when: new Date(Date.UTC(2020 + y, 0, 1)) })),
  (events) => {
    // NPV(0.0999) < 0 < NPV(0.15): a root ~0.1034 exists, yet the solver returns null.
    const rate = solveXirr(events);
    if (rate === null) return false;
    const t0 = events[0].when.getTime();
    const npv = events.reduce((a, e) => a + e.amount / Math.pow(1 + rate, (e.when.getTime() - t0) / 86_400_000 / 365), 0);
    return Math.abs(npv) < 1e-6;
  },
);

describe('future-dated rows');

property('rows dated in the future change no holding or balance; a date already reached somewhere on Earth counts', [
  fc.integer({ min: 0, max: 86_400 * 700 }).map((s) => new Date(Date.UTC(2026, 0, 1) + s * 1000)), fc.integer({ min: -3, max: 3 }), fc.integer({ min: 1, max: 1_000_000 }),
], (now, offset, cents) => {
  const day = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  const deposit = (date: string, amount: number) => ({ cashflow_kind: 'broker_deposit', effective_date: date, usd_amount: amount });
  const flows = bookedCashflows([deposit(day(-500), 100), deposit(day(offset), cents / 100)], now);
  const trades = bookedTrades([tx(day(offset), 'AAA', 'buy', 1, 1)], now);
  const anywhere = ['Pacific/Kiritimati', 'Asia/Shanghai', 'America/New_York'].map((timeZone) => now.toLocaleDateString('en-CA', { timeZone }));
  const counted = anywhere.some((today) => day(offset) <= today);
  return trades.length === Number(counted) && close(ledgerCashBalance(buildLedger([], flows)), 100 + (counted ? cents / 100 : 0));
});

finish();
