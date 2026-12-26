// Property tests that execute the real migrations on a throwaway PostgreSQL.
//
//   node --experimental-strip-types scripts/properties/sql.properties.ts
//
// They cover bugs that lived in triggers, RPCs, grants and cache functions.
// Without local PostgreSQL binaries the suite is skipped, except in CI.
import { readFileSync } from 'node:fs';
import { describe, example, fc, finish, property } from './harness.ts';
import { startScratchPostgres } from './scratchPostgres.ts';
import { addIsoDays, isNyseTradingDay } from '../../src/lib/nyse-calendar.ts';
import { buildLedger, ledgerCashBalance, tradeShareBalances, type LedgerCashflowRow, type LedgerTransactionRow } from '../../src/lib/calc/portfolioLedger.ts';
import { aggregatePositions, type TxnRow } from '../../src/lib/calc/position.ts';
import { usdRatesByTicker } from '../../src/lib/usdQuotes.ts';

const db = startScratchPostgres();
if (!db) {
  console.log('PostgreSQL binaries not found: SQL properties skipped.');
  process.exit(process.env.CI ? 1 : 0);
}
const RUNS = 30;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const A = '00000000-0000-0000-0000-00000000000a';
const B = '00000000-0000-0000-0000-00000000000b';
const USERS = `insert into auth.users values ('${A}', 'a@example.test'), ('${B}', 'b@example.test');`;
/** Direct writes and RPCs run as a signed-in user, through RLS and grants. */
const as = (user: string) => `set local role authenticated; set local request.jwt.claim.sub = '${user}'; set local dca.import_portfolio_ledger = '';`;
const ANON = `set local role anon; set local request.jwt.claim.sub = '';`;
const OWNER = 'reset role;';
const lit = (value: unknown) => `'${(typeof value === 'string' ? value : JSON.stringify(value)).replace(/'/g, "''")}'`;
const attempt = (sql: string) => `select probe.try(${lit(sql)});`;
const date = (day: number) => addIsoDays('2026-03-02', day);

interface Trade { day: number; side: 'buy' | 'sell'; ticker: string; shares: number; cents: number }
const tradeArb: fc.Arbitrary<Trade> = fc.record({
  day: fc.integer({ min: 0, max: 6 }), side: fc.constantFrom('buy', 'buy', 'sell'), ticker: fc.constantFrom('AAA', 'BBB'),
  shares: fc.integer({ min: 1, max: 5 }), cents: fc.integer({ min: 100, max: 50_000 }),
});
const tradesArb = fc.array(tradeArb, { minLength: 1, maxLength: 12 });
/** Drops sells that end their day oversold, so the ledger is one a broker could hold. */
function solvent(trades: Trade[]): Trade[] {
  const kept: Trade[] = [];
  for (const t of [...trades].sort((a, b) => a.day - b.day || a.side.localeCompare(b.side))) {
    const held = kept.filter((k) => k.ticker === t.ticker).reduce((n, k) => n + (k.side === 'buy' ? k.shares : -k.shares), 0);
    if (t.side === 'buy' || held >= t.shares) kept.push(t);
  }
  return kept;
}
const netByDayOk = (trades: Trade[]) => tradeShareBalances(buildLedger(trades.map((t, i) => ({
  id: String(i), trade_date: date(t.day), ticker: t.ticker, side: t.side, shares: t.shares, price: 1,
})), []).trades).oversells.length === 0;

/** `seq` sets created_at: rows written in one transaction would otherwise tie and fall back to random IDs. */
const insertTrade = (t: Trade, seq = 0) =>
  `insert into transactions (user_id, trade_date, ticker, side, price, shares, kind, created_at) values (auth.uid(), '${date(t.day)}', '${t.ticker}', '${t.side}', ${t.cents / 100}, ${t.shares}, 'dca', '2026-01-01T00:00:${String(seq).padStart(2, '0')}Z')`;
const insertAll = (trades: Trade[]) => trades.map((t, i) => `${insertTrade(t, i)};`).join('');
const payload = (trades: Trade[], prefix = 'k') => trades.map((t, i) => {
  const usd = ((t.side === 'buy' ? -1 : 1) * t.shares * t.cents) / 100;
  return { source_index: i + 1, effective_date: date(t.day), side: t.side, ticker: t.ticker, shares: t.shares, price: t.cents / 100, usd_amount: usd, source_action: t.side, duplicate_ordinal: 1, import_key: `${prefix}${i}` };
});
const importCall = (trades: Trade[], mode = 'append', prefix = 'k', source = 'schwab') =>
  `select import_portfolio_ledger('${source}', ${lit(payload(trades, prefix))}, '[]', '${mode}')`;
/** The importer's temporary tables live until commit; a second import in one transaction needs them gone. */
const NEXT_IMPORT = `${OWNER} drop table if exists tmp_portfolio_ledger_trades, tmp_portfolio_ledger_cash_events; ${as(A)}`;
const TIMELINES_OK = `select coalesce(bool_and(running >= 0), true) from (
  select sum(sum(case when side = 'buy' then shares else -shares end)) over (partition by ticker order by trade_date) as running
  from transactions group by ticker, trade_date) t;`;

/** Closes on NYSE trading days for the benchmark and both tickers. */
const tradingDays = Array.from({ length: 12 }, (_, i) => date(i)).filter(isNyseTradingDay);
const priceRows = (cents: number[]) => ['SPY', 'AAA', 'BBB'].flatMap((ticker, t) => tradingDays.map((trade_date, i) => {
  const close = cents[(t * tradingDays.length + i) % cents.length] / 100;
  return { ticker, trade_date, close, adjusted_close: close };
}));
const centsArb = fc.array(fc.integer({ min: 100, max: 50_000 }), { minLength: 5, maxLength: 36 });
const seedPrices = (cents: number[]) => `select upsert_daily_prices(${lit(priceRows(cents))}) is null;`;

// ---------------------------------------------------------------------------
describe('trade timelines (0015-0018, 0055-0057)');

property('manual writes are accepted exactly when no day ends oversold, whatever order they arrive in (2bb350b)', [tradesArb], (trades) => {
  const statuses = db.run(`${USERS}${as(A)}${trades.map((t, i) => attempt(insertTrade(t, i))).join('')}`);
  const kept: Trade[] = [];
  return trades.every((t, i) => {
    const ok = netByDayOk([...kept, t]);
    if (ok) kept.push(t);
    return statuses[i] === (ok ? 'ok' : '23514');
  });
}, RUNS);

property('no accepted edit, move to another ticker, or delete leaves either ticker oversold (88bc5f9)', [
  tradesArb, fc.array(fc.record({ pick: fc.nat(), ticker: fc.constantFrom('AAA', 'BBB'), shares: fc.integer({ min: 1, max: 5 }), remove: fc.boolean() }), { minLength: 1, maxLength: 5 }),
], (raw, edits) => {
  const trades = solvent(raw);
  if (trades.length === 0) return true;
  const target = (pick: number) => `id = (select id from transactions order by trade_date, side, created_at, id offset ${pick % trades.length} limit 1)`;
  const out = db.run(`${USERS}${as(A)}${insertAll(trades)}
    ${edits.map((e) => attempt(e.remove ? `delete from transactions where ${target(e.pick)}` : `update transactions set ticker = '${e.ticker}', shares = ${e.shares} where ${target(e.pick)}`) + TIMELINES_OK).join('')}`);
  return out.filter((_, i) => i % 2 === 1).every((ok) => ok === 't');
}, RUNS);

property('a signed-in import succeeds exactly when every day nets to a covered position, in any row order (8d1d710, 28a8557, 5313860)', [tradesArb], (trades) =>
  db.run(`${USERS}${as(A)}${attempt(importCall(trades))}`)[0] === (netByDayOk(trades) ? 'ok' : '23514'), RUNS);

property('a covered ledger imports whatever order its file lists the rows in, for example newest first (8d1d710)', [
  fc.array(tradeArb.map((t) => ({ ...t, day: t.day % 2, ticker: 'AAA' })), { minLength: 4, maxLength: 10, size: 'max' }), fc.array(fc.integer(), { minLength: 10, maxLength: 10 }),
], (raw, keys) => {
  const trades = solvent(raw).map((t, i) => ({ t, k: keys[i] })).sort((a, b) => a.k - b.k).map((x) => x.t);
  return trades.length === 0 || db.run(`${USERS}${as(A)}${attempt(importCall(trades))}`)[0] === 'ok';
}, RUNS);

property('imported rows keep their file order within a day (28a8557)', [tradesArb], (raw) => {
  const trades = solvent(raw);
  if (trades.length === 0) return true;
  const stored = db.run(`${USERS}${as(A)}${attempt(importCall(trades))} select import_key from transactions order by trade_date, created_at, id;`).slice(1);
  const expected = trades.map((t, i) => ({ day: t.day, i })).sort((a, b) => a.day - b.day || a.i - b.i).map((x) => `k${x.i}`);
  return stored.join() === expected.join();
}, RUNS);

property('append is idempotent; replace_source and reset_all remove exactly their own scope (168351d, a459e9f)', [tradesArb, tradesArb], (first, second) => {
  const [a, b] = [solvent(first), solvent(second)];
  if (a.length === 0 || b.length === 0) return true;
  const count = `select count(*) filter (where import_source = 'schwab') || ',' || count(*) filter (where import_source = 'ibkr') from transactions;`;
  const run = (sql: string) => attempt(sql) + count;
  const out = db.run(`${USERS}${as(A)}${run(importCall(a))}${NEXT_IMPORT}
    ${run(importCall(b, 'append', 'i', 'ibkr'))}${NEXT_IMPORT}
    ${run(importCall(a))}${NEXT_IMPORT}
    ${run(importCall(b, 'replace_source', 'n'))}${NEXT_IMPORT}
    ${run(importCall(a, 'reset_all', 'z'))}`);
  const [n, m] = [a.length, b.length];
  return out.join('|') === ['ok', `${n},0`, 'ok', `${n},${m}`, 'ok', `${n},${m}`, 'ok', `${m},${m}`, 'ok', `${n},0`].join('|');
}, RUNS);

// ---------------------------------------------------------------------------
describe('daily prices and coverage (0019-0034)');

const priceArb = fc.record({ ticker: fc.constantFrom('aaa', ' AAA ', 'BBB'), day: fc.integer({ min: 0, max: 8 }), cents: fc.integer({ min: -100, max: 50_000 }), provisional: fc.boolean() });
const batchesArb = fc.array(fc.array(priceArb, { maxLength: 8 }), { minLength: 1, maxLength: 4 });
interface Stored { cents: number; provisional: boolean }
/** One row per ticker and date; within a batch the latest update wins; provisional never replaces final. */
function reference(batches: Array<Array<typeof priceArb extends fc.Arbitrary<infer T> ? T : never>>) {
  const table = new Map<string, Stored>();
  for (const batch of batches) {
    const latest = new Map<string, Stored>();
    for (const r of batch) if (r.cents > 0) latest.set(`${r.ticker.trim().toUpperCase()}|${date(r.day)}`, r);
    for (const [key, r] of latest) if (!(r.provisional && table.has(key) && !table.get(key)!.provisional)) table.set(key, r);
  }
  return table;
}
const upserts = (batches: Parameters<typeof reference>[0]) => batches.map((batch) => `select upsert_daily_prices(${lit(batch.map((r, i) => ({
  ticker: r.ticker, trade_date: date(r.day), close: r.cents / 100, adjusted_close: r.cents / 100, is_provisional: r.provisional, updated_at: `2026-01-01T00:00:${10 + i}Z`,
})))}) is null;`).join('');

property('price upserts keep the latest value per ticker and date, and final beats provisional (a58b831, 34e21d4)', [batchesArb], (batches) => {
  const expected = [...reference(batches)].map(([key, r]) => `${key}|${r.cents}|${r.provisional ? 't' : 'f'}`).sort();
  const out = db.run(`${upserts(batches)} select ticker || '|' || trade_date || '|' || (close * 100)::int || '|' || case when is_provisional then 't' else 'f' end from daily_prices;`);
  return out.slice(batches.length).sort().join() === expected.join();
}, RUNS);

property('coverage counts each ticker from its own start date (17db971, e80ec21)', [batchesArb, fc.integer({ min: 0, max: 8 }), fc.integer({ min: 0, max: 8 })], (batches, startA, startB) => {
  const keys = [...reference(batches).keys()];
  const expected = ([['AAA', startA], ['BBB', startB]] as const).map(([ticker, start]) => {
    const dates = keys.filter((k) => k.startsWith(`${ticker}|`)).map((k) => k.slice(4)).filter((d) => d >= date(start)).sort();
    return `${ticker}|${dates.length}|${dates[0] ?? ''}|${dates.at(-1) ?? ''}`;
  });
  const items = [{ ticker: 'aaa', start_date: date(startA) }, { ticker: 'BBB', start_date: date(startB) }];
  return db.run(`${upserts(batches)} select ticker, points, first_date, last_date from daily_price_coverage_v2(${lit(items)});`).slice(batches.length).join() === expected.join();
}, RUNS);

property('any price, trade or cash change marks a clean cache dirty (e4d5ffb, 88bc5f9)', [centsArb, fc.constantFrom('price', 'trade', 'cash')], (cents, change) => {
  const write = {
    price: `${OWNER} select upsert_daily_prices(${lit([{ ticker: 'AAA', trade_date: date(1), close: 9999, adjusted_close: 9999 }])}) is null;`,
    trade: `${insertTrade({ day: 2, side: 'buy', ticker: 'BBB', shares: 1, cents: 100 })};`,
    cash: `insert into cashflows (user_id, cashflow_kind, cny_out_date, effective_date, usd_amount) values (auth.uid(), 'broker_deposit', '${date(0)}', '${date(0)}', 5);`,
  }[change];
  const dirty = `select performance_cache_status('SPY')->>'dirty';`;
  const out = db.run(`${USERS}${seedPrices(cents)}${as(A)}${insertTrade({ day: 0, side: 'buy', ticker: 'AAA', shares: 1, cents: 100 })};
    select refresh_performance_history_cache('SPY')->>'ok'; ${dirty} ${write} ${as(A)} ${dirty}`);
  return out.filter((v) => v === 'true' || v === 'false').join() === 'true,false,true';
}, 10);

example('coverage on a full calendar reports no missing day, weekends included (de980a1)', () => {
  const out = db.run(`${USERS}${seedPrices([100, 200])}${as(A)}${insertTrade({ day: 0, side: 'buy', ticker: 'AAA', shares: 1, cents: 100 })};
    select missing_days from tracked_symbol_coverage('SPY') where symbol = 'AAA';`);
  return out.at(-1) === '0';
});

// ---------------------------------------------------------------------------
describe('performance cache (0004-0028, 0042, 0053)');

property('refresh succeeds on any solvent ledger; private and shared history show the same curve (72606a0, ba63d59, e8fce80, 24b2c9b, a5e4aab)', [tradesArb, centsArb], (raw, cents) => {
  const trades = solvent(raw);
  if (trades.length === 0) return true;
  const out = db.run(`${USERS}${seedPrices(cents)}${as(A)}${insertAll(trades)}
    select refresh_performance_history_cache('SPY')->>'ok';
    insert into share_links (token, user_id) values ('tok', auth.uid());
    select coalesce(performance_history('SPY')->'series', 'null');
    ${ANON} select coalesce(shared_performance_history('tok')->'series', 'null'); select coalesce(shared_history('tok')->'series', 'null');`);
  const [ok, own, shared, alias] = out.slice(1);
  const curve = (text: string) => JSON.parse(text).map((p: any) => [p.date, p.return_pct_user, p.return_pct_spy]);
  const series = curve(own);
  return ok === 'true' && JSON.stringify(series) === JSON.stringify(curve(shared)) && JSON.stringify(series) === JSON.stringify(curve(alias))
    && series.every((p: any[], i: number) => i === 0 || series[i - 1][0] < p[0]) && series.every((p: any[]) => p[1] === null || p[1] > -1);
}, RUNS);

property('the refresh duration survives a later status read (70c075f, 14f0ada)', [centsArb], (cents) => {
  const out = db.run(`${USERS}${seedPrices(cents)}${as(A)}${insertTrade({ day: 0, side: 'buy', ticker: 'AAA', shares: 1, cents: 100 })};
    select refresh_performance_history_cache('SPY')->>'refresh_ms'; select performance_cache_status('SPY')->>'refresh_ms';`);
  return /^\d+$/.test(out[1]) && out[1] === out[2];
}, 10);

example('the diagnostic script runs without a signed-in user (7564f6c, 36edd37, a8cd421)', () => {
  const out = db.run(`${USERS}${seedPrices([100, 200])}${as(A)}${insertTrade({ day: 0, side: 'buy', ticker: 'AAA', shares: 1, cents: 100 })};${OWNER}set local request.jwt.claim.sub = '';
    ${readFileSync(new URL('../../supabase/diagnose_performance.sql', import.meta.url), 'utf8')}`);
  return out.some((line) => line.startsWith('Step 1'));
});

example('date-only history lookups are indexed (4fdb9ae)', () =>
  db.run(`select count(*) from pg_indexes where indexname in ('daily_prices_trade_date_ticker_idx', 'cashflows_user_usd_in_date_idx');`)[0] === '2');

// ---------------------------------------------------------------------------
describe('public share and grants (0035-0057)');

const warningsArb = fc.array(fc.dictionary(fc.constantFrom('date', 'type', 'ticker', 'original_date', 'nav_user', 'nav_benchmark', 'flow', 'x'), fc.oneof(fc.integer(), fc.string({ maxLength: 5 }))), { maxLength: 5 });
property('an anonymous share returns only allowlisted warning keys (61def4e)', [warningsArb], (warnings) => {
  const out = db.run(`${USERS} insert into share_links (token, user_id) values ('tok', '${A}');
    insert into performance_history_cache (user_id, benchmark, method, history, dirty) values ('${A}', 'SPY', 'TWR', ${lit({ series: [], warnings })}, false);
    ${ANON} select shared_performance_history('tok');`);
  const shown = JSON.parse(out.at(-1)!).warnings ?? [];
  return shown.every((w: object) => Object.keys(w).every((k) => ['date', 'type', 'original_date', 'ticker'].includes(k)));
}, RUNS);

property('USD share weights match share counts x quotes, and sum to one (9b500cb)', [tradesArb, fc.integer({ min: 100, max: 50_000 }), fc.integer({ min: 100, max: 50_000 })], (raw, pa, pb) => {
  const trades = solvent(raw);
  const out = db.run(`${USERS}${as(A)}${insertAll(trades)} insert into share_links (token, user_id) values ('tok', auth.uid());
    ${OWNER} insert into quote_snapshots (ticker, price) values ('AAA', ${pa / 100}), ('BBB', ${pb / 100}); ${ANON} select shared_portfolio('tok');`);
  const share = JSON.parse(out.at(-1)!);
  const value = (tk: string, cents: number) => cents * trades.filter((t) => t.ticker === tk).reduce((n, t) => n + (t.side === 'buy' ? t.shares : -t.shares), 0);
  const values: Record<string, number> = { AAA: value('AAA', pa), BBB: value('BBB', pb) };
  const total = values.AAA + values.BBB;
  return share.cash_weight_pct >= 0 && share.cash_weight_pct <= 1
    && share.positions.length === Object.values(values).filter((v) => v > 0).length
    && share.positions.every((p: any) => Math.abs(p.weight_pct - values[p.ticker] / total) < 1e-9);
}, RUNS);

example('no private definer function is callable by anon, and symbol and validator helpers stay internal (67d9a56, d02eeb7, 5313860)', () => {
  const internal = ['_upsert_tracked_symbol', '_track_transaction_symbol', '_track_settings_symbols', '_track_market_data_symbol', '_validate_import_transaction_timelines'];
  const [open] = db.run(`select count(*) from pg_proc p where pronamespace = 'public'::regnamespace and (
      (prosecdef and starts_with(proname, '_') and has_function_privilege('anon', p.oid, 'execute'))
      or (proname in (${internal.map(lit).join()}) and has_function_privilege('authenticated', p.oid, 'execute')));`);
  return open === '0';
});

// ---------------------------------------------------------------------------
describe('ledger rules shared by SQL and the app (0063-0066)');

property('any covered import leaves its tickers editable, in any row order (0064)', [tradesArb], (raw) => {
  const trades = solvent(raw).reverse();
  if (trades.length === 0) return true;
  return db.run(`${USERS}${as(A)}${attempt(importCall(trades))} set local dca.import_portfolio_ledger = '';
    ${attempt("update transactions set note = 'x'")}${attempt(insertTrade({ day: 6, side: 'buy', ticker: trades[0].ticker, shares: 1, cents: 1000 }))}`).join() === 'ok,ok,ok';
}, RUNS);

interface Flow { day: number; kind: string; cents: number }
const flowArb: fc.Arbitrary<Flow> = fc.record({
  day: fc.integer({ min: 0, max: 6 }),
  kind: fc.constantFrom('broker_deposit', 'broker_withdrawal', 'fx_transfer', 'fx_conversion', 'dividend', 'fee'),
  cents: fc.integer({ min: 100, max: 500_000 }),
}).map((f) => (['broker_withdrawal', 'fee'].includes(f.kind) ? { ...f, cents: -f.cents } : f));
const flowsArb = fc.oneof(
  fc.array(flowArb, { maxLength: 6 }),
  // Without a broker deposit the cash basis changes: manual transfers, then inferred funding.
  fc.array(flowArb.filter((f) => !f.kind.startsWith('broker')), { maxLength: 4 }),
  fc.array(flowArb.filter((f) => ['dividend', 'fee'].includes(f.kind)), { maxLength: 3 }),
);
property('a public share shows the weights, returns and cash of the app ledger, in any currency and funding basis (0063, 0067)', [
  tradesArb, flowsArb, fc.array(fc.record({ fx: fc.integer({ min: 50, max: 150 }), fee: fc.integer({ min: 0, max: 500 }), settled: fc.boolean() }), { minLength: 12, maxLength: 12 }),
  fc.integer({ min: 100, max: 50_000 }), fc.integer({ min: 100, max: 50_000 }),
], (raw, flows, extras, quoteA, quoteB) => {
  // BBB trades in SEK, with a different rate on each trade.
  const rows: LedgerTransactionRow[] = solvent(raw).map((t, i) => {
    const { fx, settled } = extras[i];
    const sek = t.ticker === 'BBB';
    const rate = sek ? fx / 1000 : 1;
    const price = Number(((t.cents / 100) * rate).toFixed(10));
    // The table rejects a sell whose fee is not below its proceeds.
    const fee = Math.min(extras[i].fee, Math.floor(t.shares * price * 50));
    const cash = (t.side === 'buy' ? -1 : 1) * t.shares * price - fee / 100;
    return {
      trade_date: date(t.day), ticker: t.ticker, side: t.side, shares: t.shares, price, fees_usd: fee / 100,
      settled_amount_usd: settled && (t.side === 'buy' ? cash < 0 : cash > 0) ? Number(cash.toFixed(2)) || null : null,
      source_currency: sek ? 'SEK' : 'USD', source_price: t.cents / 100, fx_rate_to_usd: rate,
      created_at: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`,
    };
  });
  const events: LedgerCashflowRow[] = flows.map((f) => ({
    cashflow_kind: f.kind, effective_date: date(f.day), usd_amount: f.cents / 100, cny_amount: f.kind === 'fx_transfer' ? f.cents / 14 : null,
  }));
  const sqlValue = (v: unknown) => (v == null ? 'null' : typeof v === 'number' ? String(v) : `'${v}'`);
  const insert = (table: string, items: object[]) => items.map((row) =>
    `insert into ${table} (user_id, ${Object.keys(row).join()}${table === 'transactions' ? ', kind' : ', cny_out_date'}) values ('${A}', ${Object.values(row).map(sqlValue).join()}, ${table === 'transactions' ? "'dca'" : `'${date(0)}'`});`).join('');
  const out = db.run(`${USERS}${insert('transactions', rows)}${insert('cashflows', events)}
    insert into share_links (token, user_id) values ('tok', '${A}'); insert into quote_snapshots (ticker, price) values ('AAA', ${quoteA / 100}), ('BBB', ${quoteB / 100});
    ${ANON} select shared_portfolio('tok');`);
  const share = JSON.parse(out.at(-1)!);
  const ledger = buildLedger(rows, events);
  const rates = usdRatesByTicker(ledger.trades);
  const values = [...tradeShareBalances(ledger.trades).shares]
    .map(([ticker, shares]) => [ticker, shares * (ticker === 'AAA' ? quoteA : quoteB) / 100 * (rates.get(ticker) ?? 1)] as const)
    .filter(([, value]) => value > 1e-9);
  const market = values.reduce((sum, [, value]) => sum + value, 0);
  const costs = new Map(aggregatePositions(rows as TxnRow[]).map((p) => [p.ticker, p.shares * p.avgCost]));
  const cash = Math.max(0, ledgerCashBalance(ledger));
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  return share.positions.length === values.length
    && values.every(([ticker, value]) => near(share.positions.find((p: any) => p.ticker === ticker).weight_pct, value / market))
    && values.every(([ticker, value]) => near(share.positions.find((p: any) => p.ticker === ticker).return_pct / (value / costs.get(ticker)!), 1 - costs.get(ticker)! / value))
    && near(share.cash_weight_pct, market + cash > 0.005 ? cash / (market + cash) : share.cash_weight_pct);
}, 100);

example('a share ignores rows dated in the future (0063)', () => {
  const out = db.run(`${USERS}${as(A)}${insertTrade({ day: 0, side: 'buy', ticker: 'AAA', shares: 1, cents: 100 })};${insertTrade({ day: 36_500, side: 'buy', ticker: 'BBB', shares: 1, cents: 100 })};
    insert into share_links (token, user_id) values ('tok', auth.uid()); ${ANON} select shared_portfolio('tok');`);
  return JSON.parse(out.at(-1)!).positions.map((p: any) => p.ticker).join() === 'AAA';
});

example('a signed-in user sees only their own symbols; the Worker still sees all (0065)', () => {
  const out = db.run(`${USERS}${as(A)}${insertTrade({ day: 0, side: 'buy', ticker: 'AAA', shares: 1, cents: 100 })};${as(B)}${insertTrade({ day: 0, side: 'buy', ticker: 'BBB', shares: 1, cents: 100 })};
    select 'b1:' || string_agg(symbol, ',' order by symbol) from active_monitor_universe('SPY'); select 'b2:' || string_agg(symbol, ',' order by symbol) from tracked_symbol_coverage('SPY');
    select 'b3:' || count(*) from tracked_symbols; ${attempt("select * from _current_price_universe('SPY')")}
    ${OWNER} set local role service_role; set local request.jwt.claim.sub = ''; select 'w:' || string_agg(symbol, ',' order by symbol) from active_monitor_universe('SPY');`);
  // QQQM, SMH and VOO are every new account's default watchlist.
  return out.join('|') === 'b1:BBB,QQQM,SMH,SPY,VOO|b2:BBB,QQQM,SMH,SPY,VOO|b3:0|42501|w:AAA,BBB,QQQM,SMH,SPY,VOO';
});

example('the shared registry never shows a signed-in user the trade dates of others (0065)', () => {
  const out = db.run(`${USERS}${as(A)}${insertTrade({ day: 0, side: 'buy', ticker: 'AAA', shares: 1, cents: 100 })};${as(B)}${insertTrade({ day: 5, side: 'buy', ticker: 'AAA', shares: 1, cents: 100 })};
    ${OWNER} update tracked_symbols set created_at = '2020-01-01' where symbol = 'AAA'; ${as(B)}
    select first_trade_date from tracked_symbol_coverage('SPY') where symbol = 'AAA';
    select coalesce(first_trade_date::text, 'none') || '|' || (created_at > '2020-01-02') from add_tracked_symbol('AAA');
    ${OWNER} set local role service_role; set local request.jwt.claim.sub = ''; select first_trade_date from add_tracked_symbol('AAA');`);
  return out.join() === `${date(5)},none|true,${date(0)}`;
});

property('a failed refresh keeps its reason, returns it, and does not stop the batch (0066)', [fc.stringMatching(/^[a-z ]{1,20}$/)], (message) => {
  const out = db.run(`${USERS}${seedPrices([100, 200])}${as(A)}${insertTrade({ day: 0, side: 'buy', ticker: 'AAA', shares: 1, cents: 100 })}; select refresh_performance_history_cache('SPY')->>'ok';
    ${OWNER} create or replace function _performance_history_for_user_fast(p_user_id uuid, p_benchmark text default 'SPY') returns jsonb language plpgsql as $$ begin raise exception '${message}'; end $$;
    ${as(A)} select 'returned:' || (refresh_performance_history_cache('SPY')->>'error'); select 'status:' || (performance_cache_status('SPY')->>'error');
    ${OWNER} select 'kept:' || (jsonb_array_length(history->'series') > 0) from performance_history_cache where method = 'TWR';
    select 'batch:' || (refresh_due_performance_caches(5)->>'failed');`);
  return out.slice(-4).join('|') === `returned:${message}|status:${message}|kept:true|batch:1`;
}, 5);

property('coverage reports exactly the benchmark days a ticker lacks (0065)', [
  fc.uniqueArray(fc.integer({ min: 0, max: 8 }), { minLength: 1 }), fc.uniqueArray(fc.integer({ min: 0, max: 8 })),
], (spyDays, ownDays) => {
  const rows = [...spyDays.map((d) => ({ ticker: 'SPY', trade_date: date(d), close: 1 })), ...ownDays.map((d) => ({ ticker: 'AAA', trade_date: date(d), close: 1 }))];
  const [missing, coverage] = db.run(`${USERS} select upsert_daily_prices(${lit(rows)}) is null; ${as(A)}${insertTrade({ day: 0, side: 'buy', ticker: 'AAA', shares: 1, cents: 100 })};
    select missing_days || '|' || coverage from tracked_symbol_coverage('SPY') where symbol = 'AAA';`).at(-1)!.split('|').map(Number);
  const expected = spyDays.filter((d) => !ownDays.includes(d)).length;
  return missing === expected && Math.abs(coverage - (1 - expected / spyDays.length)) < 1e-4;
}, RUNS);

example('the automatic Schwab sync books for the named user only, once, and only for the Worker (0068)', () => {
  const rows = lit(payload([{ day: 0, side: 'buy', ticker: 'AAA', shares: 2, cents: 100 }]));
  const cash = lit([{ source_index: 2, effective_date: date(0), event_type: 'broker_deposit', usd_amount: 5, source_amount: 5, source_action: 'Wire Received', duplicate_ordinal: 1, import_key: 'c' }]);
  const call = (trades = rows) => `sync_schwab_ledger('${A}', ${trades}, ${cash})`;
  const worker = `${OWNER} drop table if exists tmp_portfolio_ledger_trades, tmp_portfolio_ledger_cash_events; set local role service_role; set local request.jwt.claim.sub = '';`;
  const oversold = lit(payload([{ day: 1, side: 'sell', ticker: 'AAA', shares: 3, cents: 100 }], 's'));
  const out = db.run(`${USERS}${as(A)}${attempt(`select ${call()}`)} ${ANON}${attempt(`select ${call()}`)}
    ${worker} select ${call()}->>'added'; ${worker} select ${call()}->>'added'; ${worker} ${attempt(`select ${call(oversold)}`)}
    ${OWNER} select count(*) || '|' || count(*) filter (where t.user_id = '${A}' and import_source = 'schwab' and a.broker = 'schwab') from transactions t left join accounts a on a.id = account_id;
    select count(*) from cashflows where user_id = '${A}';`);
  return out.join() === '42501,42501,2,0,23514,1|1,1';
});

finish();
