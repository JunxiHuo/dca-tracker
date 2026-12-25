// Property tests for market sessions, calendars, quotes, price coverage and the
// other pure helpers whose bugs were fixed outside the ledger and the importers.
//
//   node --experimental-strip-types scripts/properties/market.properties.ts
//
// `exhaustive` walks the whole finite domain, so those checks are proofs for
// the stated range. Each check cites the commit that fixed the bug it guards.
import { asyncProperty, describe, exhaustive, fc, finish, knownBug, property } from './harness.ts';
import { loadPrivate } from './loadPrivate.ts';
import { getUsMarketSession } from '../../src/lib/marketClock.ts';
import { addIsoDays, isNyseHoliday, isNyseTradingDay, isoDateInNewYork } from '../../src/lib/nyse-calendar.ts';
import { fetchAllRows, fetchHistoryPages, symbolsNeedingBackfill, type PriceMap } from '../../src/lib/priceBackfill.ts';
import { getQuoteTimeLabel } from '../../src/lib/quoteStatus.ts';
import { toUsdQuotes } from '../../src/lib/usdQuotes.ts';
import { monotoneCurvePath, nearestPointIndex } from '../../src/lib/calc/curve.ts';
import { isMissingRpc } from '../../src/lib/rpcErrors.ts';
import { normalizeSymbol, normalizeSymbols } from '../../src/lib/symbols.ts';
import { availableRanges, sliceByRange, type HistoryPoint } from '../../src/lib/calc/history.ts';
import { buildMonthCalendar, CALENDAR_CELLS, dailyPnlFromHistory, monthDateRange, shiftMonth } from '../../src/lib/calc/performanceCalendar.ts';
import { buildSchwabDepositImportDiff, buildSchwabEtfCashPlan, buildSchwabImportDiff } from '../../src/lib/schwabTransactions.ts';
import { firstNyseTradingDayOfMonth, monthlyReminderCandidate } from '../../workers/email-cron/src/nyse-calendar.ts';
import type { Quote } from '../../src/lib/quote.ts';

const calendar = await loadPrivate('workers/quote/src/nyseCalendar.ts', [
  'usMarketSessionAt', 'usMarketSessionForQuoteTime', 'lastCompletedNyseTradingDate',
]);
const market = await loadPrivate('workers/quote/src/marketData.ts', ['normalizeSchwabQuote', 'percentToRatio']);
const worker = await loadPrivate('workers/quote/src/index.ts', [
  'historySeriesToSnapshot', 'pctFromV7', 'historyCacheKey', 'isUsMarketDataActive',
]);
const etf = await loadPrivate('workers/quote/src/etfHoldings.ts', ['normalizeRows']);

const MINUTE = 60_000;
const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 1);
const END = Date.UTC(2029, 0, 1);
const instantArb = fc.integer({ min: START / 1000, max: END / 1000 - 1 }).map((s) => new Date(s * 1000));
const isoDateArb = fc.integer({ min: 0, max: 1095 }).map((d) => addIsoDays('2026-01-01', d));

/**
 * Session code reads only the New York date, weekday and minute, and compares
 * the minute with multiples of 30. New York's offset is a whole number of
 * hours, so a half-hour UTC block never straddles a boundary: checking its
 * first and last minute covers every instant in it.
 */
function* halfHours() {
  for (let t = START; t < END; t += 30 * MINUTE) {
    yield t;
    yield t + 29 * MINUTE;
  }
}
function* days(from: string, to: string) {
  for (let date = from; date <= to; date = addIsoDays(date, 1)) yield date;
}
function* months(fromYear: number, toYear: number) {
  for (let y = fromYear; y <= toYear; y += 1) for (let m = 1; m <= 12; m += 1) yield `${y}-${String(m).padStart(2, '0')}`;
}

/** Early closes listed at nyse.com/trade/hours-calendars on 2026-12-23. */
const EARLY_CLOSES = ['2026-11-27', '2026-12-24', '2027-11-26', '2028-07-03', '2028-11-24'];

// ---------------------------------------------------------------------------
describe('sessions and trading days, 2026-2028');

exhaustive('UI and Worker agree on the session at every instant (4f1a68a, 1d9b8ec)', halfHours(), (t) =>
  getUsMarketSession(new Date(t)).key === calendar.usMarketSessionAt(new Date(t)));

exhaustive('quotes refresh exactly while a session is open, overnight included (601d379)', halfHours(), (t) => {
  const open = calendar.usMarketSessionAt(new Date(t)) !== 'closed';
  return getUsMarketSession(new Date(t)).isTrading === open && worker.isUsMarketDataActive(new Date(t)) === open;
});

exhaustive('a NYSE holiday is never an open session (1d9b8ec)', halfHours(), (t) =>
  !isNyseHoliday(isoDateInNewYork(new Date(t))) || getUsMarketSession(new Date(t)).key === 'closed');

exhaustive('the last completed session is a trading day, not in the future, with none skipped (f420a25)', halfHours(), (t) => {
  const now = new Date(t);
  const today = isoDateInNewYork(now);
  const last = calendar.lastCompletedNyseTradingDate(now);
  if (!isNyseTradingDay(last) || last > today) return false;
  for (let date = addIsoDays(last, 1); date < today; date = addIsoDays(date, 1)) if (isNyseTradingDay(date)) return false;
  return true;
});

property('a closing print belongs to the session that just ended (40f003d)', [isoDateArb, fc.constantFrom(16, 20), fc.integer({ min: 0, max: 59_999 })], (date, hour, ms) => {
  if (!isNyseTradingDay(date)) return true;
  // The bell, found by scanning the UTC hours that can hold it.
  const closing = EARLY_CLOSES.includes(date) ? hour - 3 : hour;
  const bell = [4, 5].map((offset) => Date.parse(`${date}T00:00:00Z`) + (closing + offset) * 60 * MINUTE)
    .find((t) => calendar.usMarketSessionAt(new Date(t - 1)) !== calendar.usMarketSessionAt(new Date(t)))!;
  return calendar.usMarketSessionForQuoteTime(new Date(bell + ms)) === (hour === 16 ? 'regular' : 'after_hours');
});

/** NYSE closure rules, written independently of the table. */
function ruleHolidays(year: number): string[] {
  const iso = (m: number, d: number) => new Date(Date.UTC(year, m - 1, d)).toISOString().slice(0, 10);
  const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
  const nth = (m: number, n: number, wd: number) => iso(m, 1 + ((wd - weekday(iso(m, 1)) + 7) % 7) + (n - 1) * 7);
  const observed = (date: string) => weekday(date) === 6 ? addIsoDays(date, -1) : weekday(date) === 0 ? addIsoDays(date, 1) : date;
  // Anonymous Gregorian computus.
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const easter = iso(Math.floor((h + l - 7 * m + 114) / 31), ((h + l - 7 * m + 114) % 31) + 1);
  const lastMondayOfMay = addIsoDays(nth(6, 1, 1), -7);
  const newYear = iso(1, 1);
  return [
    ...(weekday(newYear) === 6 ? [] : [observed(newYear)]), // Rule 7.2: a Saturday New Year is not observed.
    nth(1, 3, 1), nth(2, 3, 1), addIsoDays(easter, -2), lastMondayOfMay,
    observed(iso(6, 19)), observed(iso(7, 4)), nth(9, 1, 1), nth(11, 4, 4), observed(iso(12, 25)),
  ].sort();
}
exhaustive('the holiday table equals the NYSE closure rules on every day', days('2026-01-01', '2028-12-31'), (date) =>
  isNyseHoliday(date) === ruleHolidays(Number(date.slice(0, 4))).includes(date));

exhaustive('after the published years, holidays keep following the closure rules, 2029-2100', days('2029-01-01', '2100-12-31'), (date) =>
  isNyseHoliday(date) === ruleHolidays(Number(date.slice(0, 4))).includes(date));

exhaustive('short days are exactly the published ones: regular ends at 13:00 and late trading at 17:00', days('2026-01-01', '2028-12-31'), (date) => {
  if (!isNyseTradingDay(date)) return true;
  const noon = Date.parse(`${date}T12:00:00Z`);
  const sessions = Array.from({ length: 24 }, (_, i) => new Date(noon + i * 30 * MINUTE)).map((at) => ({
    minutes: Number(at.toLocaleString('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', hour: '2-digit' })) * 60 + at.getUTCMinutes(),
    ui: getUsMarketSession(at),
  }));
  const [close, late] = EARLY_CLOSES.includes(date) ? [780, 1020] : [960, 1200];
  return sessions.filter((x) => x.minutes >= 570 && x.minutes < 1200).every(({ minutes, ui }) =>
    ui.key === (minutes < close ? 'regular' : minutes < late ? 'after_hours' : 'closed') && (ui.key !== 'regular' || ui.window!.end === close));
});

exhaustive('a session completes at its own closing bell', EARLY_CLOSES, (date) => {
  const bell = [18, 17].map((hour) => Date.parse(`${date}T${hour}:00:00Z`)).find((t) => getUsMarketSession(new Date(t - 1)).key === 'regular' && getUsMarketSession(new Date(t)).key === 'after_hours')!;
  return calendar.lastCompletedNyseTradingDate(new Date(bell - 1)) < date && calendar.lastCompletedNyseTradingDate(new Date(bell)) === date
    && calendar.usMarketSessionForQuoteTime(new Date(bell)) === 'regular';
});

exhaustive('a daily cron sends one reminder a month, for its first trading day, in any zone (b4cebb7)', ['Asia/Shanghai', 'America/New_York', 'UTC'], (zone) => {
  const sent = [...days('2026-01-31', '2028-11-29')]
    .map((date) => monthlyReminderCandidate(new Date(`${date}T03:00:00Z`), zone))
    .filter((r) => r.shouldSend).map((r) => r.candidate);
  const expected = [...months(2026, 2028)].slice(1, -1).map((m) => firstNyseTradingDayOfMonth(...m.split('-').map(Number) as [number, number]));
  return sent.join() === expected.join();
});

// ---------------------------------------------------------------------------
describe('dates and calendars');

exhaustive('addIsoDays is a bijection that steps the weekday by one, 1999-2100', days('1999-01-01', '2100-12-31'), (date) => {
  const next = addIsoDays(date, 1);
  const weekday = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();
  return next > date && addIsoDays(next, -1) === date && weekday(next) === (weekday(date) + 1) % 7;
});

exhaustive('the month grid holds every weekday once, in its own column, 1999-2100', months(1999, 2100), (month) => {
  const cells = buildMonthCalendar(month);
  const { start, end } = monthDateRange(month);
  const weekdays = [...days(start, end)].filter((d) => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()));
  return cells.length === CALENDAR_CELLS
    && cells.filter(Boolean).join() === weekdays.join()
    && cells.every((d, i) => d === null || new Date(`${d}T00:00:00Z`).getUTCDay() === (i % 5) + 1)
    && shiftMonth(shiftMonth(month, 1), -1) === month;
});

const historyArb = fc.uniqueArray(fc.integer({ min: 0, max: 900 }), { maxLength: 60 }).map((offsets) =>
  offsets.sort((a, b) => a - b).map((d) => ({ date: addIsoDays('2026-01-01', d) }) as HistoryPoint));
property('range eligibility from the last five points equals the full-history definition', [historyArb], (history) => {
  const all = ['1M', '3M', '6M', 'YTD', '1Y', 'ALL'] as const;
  const expected = history.length === 0 ? ['ALL'] : all.filter((r) => sliceByRange(history, r).length >= 5);
  return availableRanges(history).join() === expected.join();
});

// ---------------------------------------------------------------------------
describe('price reads and coverage');

await asyncProperty('paged reads return every row once and in order, at any page boundary (4f37e44, c30050c)', [
  fc.integer({ min: 0, max: 60 }), fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 5 }),
], async (total, pageSize, parallel) => {
  const table = Array.from({ length: total }, (_, i) => i);
  const rows = await fetchAllRows(async (from, to) => table.slice(from, to + 1), pageSize, parallel);
  return rows.length === total && rows.every((value, i) => value === i);
});

await asyncProperty('a failed page the serial reader would reach rejects; later speculative failures do not', [
  fc.integer({ min: 0, max: 40 }), fc.integer({ min: 1, max: 8 }), fc.integer({ min: 1, max: 5 }), fc.integer({ min: 0, max: 10 }),
], async (total, pageSize, parallel, failing) => {
  const table = Array.from({ length: total }, (_, i) => i);
  const reached = failing <= Math.floor(total / pageSize);
  const outcome = await fetchAllRows(async (from, to) => {
    if (from === failing * pageSize) throw new Error('page');
    return table.slice(from, to + 1);
  }, pageSize, parallel).then((rows) => rows.length === total, () => 'rejected');
  return reached ? outcome === 'rejected' : outcome === true;
});

await asyncProperty('history batches cover each symbol once, at most ten at a time (fcdd9f5)', [fc.uniqueArray(fc.stringMatching(/^[A-Z]{1,5}$/), { maxLength: 45, size: 'max' })], async (symbols) => {
  const batches = await fetchHistoryPages(symbols, '1y', async (params) => params.get('symbols')!.split(','));
  return batches.flat().join() === symbols.join() && batches.every((b) => b.length > 0 && b.length <= 10);
});

const priceDaysArb = fc.uniqueArray(fc.integer({ min: 0, max: 400 }), { maxLength: 30 });
const toPrices = (offsets: number[]): PriceMap => new Map([['AAA', new Map(offsets.map((d) => [addIsoDays('2026-01-01', d), 1]))]]);
const windowArb = fc.tuple(fc.integer({ min: 0, max: 400 }), fc.integer({ min: 0, max: 400 })).map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as const);
const needs = (offsets: number[], [from, to]: readonly [number, number]) => symbolsNeedingBackfill(
  toPrices(offsets), ['AAA'], '2020-01-01', '2030-01-01',
  new Map([['AAA', { startDate: addIsoDays('2026-01-01', from), endDate: addIsoDays('2026-01-01', to) }]]),
).length === 1;

property('a series accepted as covered has a price near both ends of its window (4f37e44)', [priceDaysArb, windowArb], (offsets, window) => {
  if (needs(offsets, window)) return true;
  const first = Math.min(...offsets), last = Math.max(...offsets);
  return offsets.length > 0 && first <= window[0] + 7 && last >= window[0] - 4 && (window[0] + 7 >= window[1] || last >= window[1] - 10);
});
property('more stored prices never create a gap, and insertion order is irrelevant (4f37e44)', [priceDaysArb, priceDaysArb, windowArb], (a, b, window) => {
  const union = [...new Set([...a, ...b])];
  return (needs(a, window) || !needs(union, window)) && needs(union, window) === needs([...union].reverse(), window);
});

// ---------------------------------------------------------------------------
describe('quotes');

const priceArb = fc.integer({ min: 1, max: 1_000_000 }).map((c) => c / 100);
const schwabArb = fc.record({
  last: priceArb, regular: priceArb, prev: priceArb, extended: priceArb, at: instantArb, gap: fc.integer({ min: -DAY, max: DAY }),
});
property('the newer of the regular and extended trades sets the price and session (6ee46eb)', [schwabArb], (q) => {
  const at = q.at.getTime();
  const out = market.normalizeSchwabQuote('AAA', {
    quote: { lastPrice: q.last, closePrice: q.prev, tradeTime: at, quoteTime: at },
    regular: { regularMarketLastPrice: q.regular },
    extended: { lastPrice: q.extended, tradeTime: at + q.gap },
  }, new Date(at));
  const traded = q.gap > 0 ? at + q.gap : at;
  return out.price === (q.gap > 0 ? q.extended : q.last)
    && out.session === calendar.usMarketSessionForQuoteTime(new Date(traded))
    && out.isExtended === ['pre_market', 'after_hours', 'overnight'].includes(out.session);
});

property('after the bell, change is measured from the regular close; before it, from the previous close (40f003d)', [schwabArb], (q) => {
  const at = q.at.getTime();
  const out = market.normalizeSchwabQuote('AAA', {
    quote: { lastPrice: q.last, closePrice: q.prev, tradeTime: at }, regular: { regularMarketLastPrice: q.regular },
  }, new Date(at));
  const base = ['after_hours', 'overnight'].includes(out.session) ? q.regular : q.prev;
  return Math.abs(out.change - (q.last - base)) < 1e-9 && Math.abs(out.changePct - (q.last - base) / base) < 1e-9;
});

property('provider percentages are always divided by 100, whatever their size (88bb0fe, c159ebb)', [fc.double({ min: -500, max: 500, noNaN: true })], (pct) =>
  worker.pctFromV7(pct) === pct / 100 && market.percentToRatio(pct) === pct / 100 && worker.pctFromV7(String(pct)) === pct / 100);

property('a backfilled snapshot is the latest point, whatever the input order (7ac0e13)', [
  fc.uniqueArray(fc.record({ day: fc.integer({ min: 0, max: 400 }), close: priceArb }), { minLength: 1, maxLength: 20, selector: (p) => p.day }),
], (points) => {
  const rows = points.map((p) => ({ date: addIsoDays('2026-01-01', p.day), close: p.close }));
  const snap = (list: typeof rows) => worker.historySeriesToSnapshot({ ticker: 'aaa', points: list }, {}, new Date(START))[0];
  const ordered = [...points].sort((a, b) => a.day - b.day);
  const out = snap(rows);
  return out.price === ordered.at(-1)!.close && out.prevClose === (ordered.at(-2)?.close ?? null)
    && JSON.stringify(out) === JSON.stringify(snap([...rows].reverse()));
});

const symbolArb = fc.stringMatching(/^[A-Z]{1,5}$/);
property('history cache keys differ whenever the provider, range or bounds differ (00f72a2)', [
  fc.uniqueArray(symbolArb, { minLength: 1, maxLength: 5 }), isoDateArb, isoDateArb,
], (symbols, from, to) => {
  const key = (provider: string, range: string, start: string | null) => worker.historyCacheKey(provider, symbols, range, new Map(), new Map(), start, null);
  return key('schwab', '1y', from) !== key('yahoo', '1y', from) && key('yahoo', '1y', from) !== key('yahoo', '5y', from)
    && (from === to || key('yahoo', '1y', from) !== key('yahoo', '1y', to));
});

property('the fetch time shows exactly when the quote lags it by over five minutes; bad dates never throw (b8b2120)', [
  instantArb, fc.integer({ min: -DAY, max: DAY }), fc.constantFrom('', 'not-a-date', undefined),
], (asOf, lag, invalid) => {
  const fetchedAt = new Date(asOf.getTime() + lag).toISOString();
  const label = getQuoteTimeLabel({ asOf: asOf.toISOString(), fetchedAt } as Quote);
  getQuoteTimeLabel({ asOf: invalid, fetchedAt: invalid } as Quote);
  return label.includes('拉取') === (lag > 5 * MINUTE);
});

property('converting a quote to USD scales every price by one rate and leaves percentages alone (30b9e9d)', [priceArb, priceArb, fc.double({ min: 0.001, max: 10, noNaN: true })], (price, prevClose, rate) => {
  const quote = { ticker: 'AAA', price, prevClose, change: price - prevClose, changePct: price / prevClose - 1, currency: 'SEK' } as Quote;
  const out = toUsdQuotes([quote], new Map([['AAA', rate]])).get('AAA')!;
  return out.price === price * rate && out.changePct === quote.changePct
    && Math.abs(out.change! - (out.price! - out.prevClose!)) < 1e-9 * (1 + price * rate + prevClose * rate);
});

property('symbol normalization is idempotent, sorted and free of duplicates (9f1233f, c159ebb)', [fc.array(fc.stringMatching(/^ ?[A-Za-z.]{0,5} ?$/), { maxLength: 12 })], (raw) => {
  const once = normalizeSymbols(raw);
  return normalizeSymbols(once).join() === once.join() && new Set(once).size === once.length
    && raw.every((s) => normalizeSymbol(s) === '' || once.includes(normalizeSymbol(s)));
});

// ---------------------------------------------------------------------------
describe('ETF weights and legacy Schwab plans');

property('a holdings file reads the same with percent signs, bare percentages or fractions, small weights included (bb09267)', [
  // Basis points of about 100 holdings; the first takes what is left of 100%.
  fc.array(fc.integer({ min: 1, max: 100 }), { minLength: 5, maxLength: 99, size: 'max' }),
], (small) => {
  const bps = [10_000 - small.reduce((a, b) => a + b, 0), ...small];
  const read = (write: (bp: number) => string) => new Map(etf.normalizeRows(bps.map((bp, i) => ({ ticker: `T${i}`, weight: write(bp) })))
    .map((row: { ticker: string; weight: number }) => [row.ticker, row.weight]));
  return [read((bp) => `${bp / 100}%`), read((bp) => String(bp / 100)), read((bp) => String(bp / 10_000))]
    .every((rows) => bps.every((bp, i) => Math.abs((rows.get(`T${i}`) as number) - bp / 10_000) < 1e-12));
});

const schwabRowArb = fc.record({
  day: fc.integer({ min: 0, max: 20 }), side: fc.constantFrom('buy', 'sell'), ticker: fc.constantFrom('VOO', 'NVDA'), shares: fc.integer({ min: 1, max: 5 }), cents: fc.integer({ min: 100, max: 50_000 }),
}).map((r) => ({
  source_index: 1, trade_date: addIsoDays('2026-01-01', r.day), side: r.side as 'buy' | 'sell', ticker: r.ticker, shares: r.shares, price: r.cents / 100,
  fees_usd: 0, amount: ((r.side === 'buy' ? -1 : 1) * r.shares * r.cents) / 100, source_action: r.side, source_description: '', kind: 'dca', duplicate_ordinal: 1, import_key: '',
}) as any);
const depositArb = fc.record({ day: fc.integer({ min: 0, max: 20 }), cents: fc.integer({ min: 1, max: 5_000_000 }) }).map((d) => ({
  source_index: 1, deposit_date: addIsoDays('2026-01-01', d.day), source_action: 'Deposit', source_description: '', amount: d.cents / 100, duplicate_ordinal: 1, import_key: '',
}) as any);

property('a temporary cash gap warns on the lowest day and never blocks (56a068a)', [fc.array(schwabRowArb, { maxLength: 10 }), fc.array(depositArb, { minLength: 1, maxLength: 5 })], (etfRows, deposits) => {
  const plan = buildSchwabEtfCashPlan({ deposits, etfRows, stockRows: [] });
  const dates = [...new Set([...etfRows.map((r) => r.trade_date), ...deposits.map((d) => d.deposit_date)])].sort();
  let cash = 0, low = 0, lowDate = '';
  for (const date of dates) {
    for (const d of deposits) if (d.deposit_date === date) cash += Math.round(d.amount * 100);
    for (const r of etfRows) if (r.trade_date === date) cash += Math.round(r.amount * 100);
    if (cash < low) { low = cash; lowDate = date; }
  }
  return plan.errors.length === 0 && Math.abs(plan.endingCash * 100 - cash) < 1e-4
    && (low < 0 ? plan.warnings.length === 1 && plan.warnings[0].message.startsWith(lowDate) : plan.warnings.length === 0);
});

property('reset replaces everything; append splits the file and uses each stored row once (a459e9f)', [fc.array(schwabRowArb, { maxLength: 10 }), fc.array(schwabRowArb, { maxLength: 10 })], (incoming, stored) => {
  const existing = stored.map((r, i) => ({ ...r, id: `e${i}` }));
  const reset = buildSchwabImportDiff(incoming, existing, 'reset_all');
  const append = buildSchwabImportDiff(incoming, existing, 'append');
  const again = buildSchwabImportDiff(incoming, incoming.map((r, i) => ({ ...r, id: `x${i}` })), 'append');
  return reset.added.length === incoming.length && reset.removed.length === existing.length
    && append.removed.length === 0 && append.added.length + append.unchanged.length === incoming.length
    && new Set(append.unchanged.map((u) => u.existingId)).size === append.unchanged.length
    && again.added.length === 0;
});
property('appending the same deposits twice adds nothing (a459e9f)', [fc.array(depositArb, { maxLength: 10 })], (deposits) =>
  buildSchwabDepositImportDiff(deposits, deposits.map((d, i) => ({ id: `d${i}`, usd_in_date: d.deposit_date, usd_amount: d.amount })), 'append').added.length === 0);

// ---------------------------------------------------------------------------
describe('known open bugs');

knownBug('the month grid carries every point of daily P&L', 'performanceCalendar.ts drops weekend dates, but a live as-of point can fall on one', [
  { date: '2026-12-04', invested: 100, navUser: 100, returnPctUser: 0 }, { date: '2026-12-05', invested: 100, navUser: 160, returnPctUser: 0.6 },
], (history) => {
  const shown = new Set(buildMonthCalendar('2026-12'));
  return [...dailyPnlFromHistory(history)].every(([date, pnl]) => !pnl || shown.has(date));
});

describe('curves and RPC fallback');

const curveNumbers = (values: number[]) => monotoneCurvePath(values).slice(1).split('C').map((part) => part.split(',').map(Number));

property('a curve passes through every point and never overshoots its two neighbours', [
  fc.array(fc.double({ min: -1e7, max: 1e7, noNaN: true }), { minLength: 2, maxLength: 130 }),
], (values) => {
  const [start, ...segments] = curveNumbers(values);
  const min = Math.min(...values);
  const span = Math.max(...values) - min;
  const y = values.map((v) => (span > 0 ? 100 - ((v - min) / span) * 100 : 50));
  let from = start[1];
  return segments.length === values.length - 1 && Math.abs(from - y[0]) < 0.01 && segments.every((s, i) => {
    const [lo, hi] = [Math.min(from, s[5]) - 0.01, Math.max(from, s[5]) + 0.01];
    from = s[5];
    return s.every(Number.isFinite) && Math.abs(s[5] - y[i + 1]) < 0.01
      && s[1] >= lo && s[1] <= hi && s[3] >= lo && s[3] <= hi;
  });
});

property('the crosshair picks an existing point, the nearest one', [
  fc.double({ min: -0.5, max: 1.5, noNaN: true }), fc.integer({ min: 2, max: 400 }),
], (ratio, length) => {
  const index = nearestPointIndex(ratio, length);
  const target = Math.min(1, Math.max(0, ratio)) * (length - 1);
  return Number.isInteger(index) && index >= 0 && index < length && Math.abs(index - target) <= 0.5 + 1e-9;
});

exhaustive('every reported form of an undeployed RPC triggers the fallback; a permission error does not (8600530)', [
  [{ code: 'PGRST202' }, true], [{ code: '404' }, true], [{ status: 404 }, true], [{ message: 'Not Found' }, true],
  [{ message: 'function public.f() does not exist' }, true], [{ message: 'Could not find the function public.f' }, true],
  [{ code: '42501', message: 'permission denied for function f' }, false], [{ code: 'PGRST301', status: 401 }, false], [{}, false],
] as const, ([error, expected]) => isMissingRpc(error) === expected);

finish();
