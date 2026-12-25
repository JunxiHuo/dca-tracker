import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cashEventChip, ledgerEventChip, tradeEventChip, LEDGER_EVENT_KINDS } from '../src/lib/ledgerEvents.ts';
import { todayLocalIso } from '../src/lib/format.ts';
import { countLedgerEventKinds, retainedRowReasons, summarizeImportReceipt } from '../src/lib/import/receipt.ts';
import { enterMotionProps } from '../src/lib/motionPrefs.ts';
import { DEFAULT_TXN_SORT, nextSort, sortTransactions } from '../src/lib/ledgerSort.ts';
import { exposureBarCutoff } from '../src/lib/exposureDisplay.ts';

assert.equal(todayLocalIso(new Date('2026-12-31T15:59:59Z')), '2026-12-31');
assert.equal(todayLocalIso(new Date('2026-12-31T16:00:00Z')), '2027-01-01');

const countExposureBars = (weights, width, limit) => {
  const cutoff = exposureBarCutoff(weights, width, limit);
  return weights.filter((weight) => weight >= cutoff).length;
};
const dispersedWeights = [12, 10, 9, 8, 7, 6, 5, 5, 4, 4, 4, 3, 3, 2].map((weight) => weight / 100);
assert.equal(countExposureBars(dispersedWeights, 320, 6), 6, 'mobile dispersed holdings keep a bounded bar list');
assert.equal(countExposureBars(dispersedWeights, 600, 8), 8, 'desktop uses the larger row budget');
assert.equal(countExposureBars([.6, .06, .04, .03, .02, .018, .014], 320, 6), 2, 'tiny bars move to numbers without filling the row budget');
assert.equal(countExposureBars([.12, .1, .09, .08, .07, .06, .06, .04], 320, 6), 5, 'a tied group crossing the limit stays together');
assert.equal(countExposureBars(Array(14).fill(.05), 320, 6), 0, 'equal holdings are not arbitrarily split by rank');
assert.equal(countExposureBars([], 0, 6), 0, 'empty exposure is safe before measurement');
assert.equal(countExposureBars([.01], 320, 6), 1, 'a single small holding still uses the full relative scale');

function calculateRefreshInterval(symbolCount, config) {
  const count = Math.max(0, Math.floor(symbolCount));
  if (count === 0) return config.autoRefreshMinIntervalMs;
  const batchSize = Math.max(1, Math.floor(config.maxSymbolsPerQuoteRequest));
  const requestsPerRefresh = Math.max(1, Math.ceil(count / batchSize));
  const quoteLimit = config.endpointMaxRequestsPerMinute.quote ?? config.maxRequestsPerMinute;
  const safeLimit = Math.max(1, Math.floor(Math.min(config.maxRequestsPerMinute, quoteLimit) * config.safetyMargin));
  const limitInterval = Math.ceil((requestsPerRefresh / safeLimit) * 60_000);
  return Math.max(config.autoRefreshMinIntervalMs, limitInterval);
}

function shouldAutoFillField({ isEdit, touched, currentValue }) {
  if (isEdit || touched) return false;
  return currentValue.trim() === '';
}

const cfg = {
  maxRequestsPerMinute: 30,
  endpointMaxRequestsPerMinute: { quote: 30 },
  safetyMargin: 0.5,
  maxSymbolsPerQuoteRequest: 20,
  autoRefreshMinIntervalMs: 30_000,
};

assert.equal(calculateRefreshInterval(3, cfg), 30_000, 'small watchlist uses minimum interval');
assert.equal(calculateRefreshInterval(400, cfg), 80_000, 'large watchlist lengthens interval');
assert.equal(calculateRefreshInterval(401, cfg), 84_000, 'batch boundary affects interval');
assert.equal(shouldAutoFillField({ isEdit: false, touched: false, currentValue: '' }), true, 'empty add form autofills');
assert.equal(shouldAutoFillField({ isEdit: false, touched: true, currentValue: '7.2' }), false, 'touched field is not overwritten');
assert.equal(shouldAutoFillField({ isEdit: true, touched: false, currentValue: '' }), false, 'edit form is not overwritten');

const performance = readFileSync(new URL('../src/app/performance.tsx', import.meta.url), 'utf8');
assert.match(performance, /相对 \$\{benchmark\}/, 'performance summary uses selected benchmark');
assert.match(performance, /useLedger\(/, 'performance figures come from the unified ledger');
assert.doesNotMatch(performance, /usePortfolioHistory/, 'performance figures never read amounts from the share cache');
assert.doesNotMatch(performance, /相对 SPY。/, 'performance summary must not hard-code SPY');
assert.match(performance, /MonthlyPerformanceCalendar/, 'performance page includes the monthly calendar');

const calendar = readFileSync(new URL('../src/components/MonthlyPerformanceCalendar.tsx', import.meta.url), 'utf8');
assert.match(calendar, /金额/, 'calendar shows amounts');
assert.match(calendar, /收益率/, 'calendar shows returns alongside amounts');
assert.match(calendar, /本月暂无业绩数据/, 'calendar has an empty-month state');

const dailyPnlMigration = readFileSync(new URL('../supabase/migrations/0042_private_performance_daily_pnl.sql', import.meta.url), 'utf8');
assert.match(dailyPnlMigration, /create table if not exists public\.performance_daily_pnl_cache/, 'private daily PnL cache exists');
assert.match(dailyPnlMigration, /\(select auth\.uid\(\)\) is not null and \(select auth\.uid\(\)\) = user_id/, 'private cache is owner-scoped');
assert.match(dailyPnlMigration, /p_end_date - p_start_date > 41/, 'daily PnL RPC caps requests at 42 days');
assert.match(dailyPnlMigration, /revoke all on function public\.performance_daily_pnl\(date, date, text\) from public, anon, authenticated/, 'daily PnL RPC is not public');
assert.match(dailyPnlMigration, /grant execute on function public\.performance_daily_pnl\(date, date, text\) to authenticated/, 'daily PnL RPC is authenticated-only');
assert.match(dailyPnlMigration, /v_history := v_history - 'warnings'/, 'public cache strips amount-bearing diagnostics');

const cashflow = readFileSync(new URL('../src/components/CashflowForm.tsx', import.meta.url), 'utf8');
assert.match(cashflow, /fetchCurrentExchangeRate/, 'cashflow form fetches current FX rate');
assert.match(cashflow, /rateTouched/, 'cashflow form tracks touched FX field');

const txn = readFileSync(new URL('../src/components/TxnForm.tsx', import.meta.url), 'utf8');
assert.match(txn, /useQuotes\(\[normalizedTicker\]\)/, 'transaction form fetches current symbol quote');
assert.match(txn, /priceTouched/, 'transaction form tracks touched price field');
assert.match(txn, /手续费 \(\{currency === 'USD' \? 'USD' : currency\}，可选\)/, 'transaction form supports optional fees in the trade currency');
assert.match(txn, /成交价 \(\{currency\}\)/, 'transaction form edits the native price, not a derived USD price');
assert.match(txn, /moneyUnchanged/, 'editing a note keeps the broker settlement and USD values');
assert.match(txn, /买入总支出/, 'transaction form shows fee-aware buy total');
assert.match(txn, /卖出净收入/, 'transaction form shows fee-aware sell proceeds');
assert.match(txn, /id="price"[\s\S]*?step="0\.000000000001"/, 'transaction form preserves 12-decimal prices');
assert.match(txn, /id="shares"[\s\S]*?step="0\.0000000001"/, 'transaction form preserves 10-decimal quantities');
assert.match(txn, /id="fees-usd"[\s\S]*?step="0\.0000000001"/, 'transaction form preserves 10-decimal fees');

const transactionTools = readFileSync(new URL('../src/components/SchwabTransactionTools.tsx', import.meta.url), 'utf8');
assert.match(transactionTools, /新增导入/, 'Schwab import supports append mode');
assert.match(transactionTools, /清空全部后导入/, 'Schwab import supports full reset mode');
assert.match(transactionTools, /className="sr-only"/, 'Schwab file input uses the custom accessible picker');
assert.match(transactionTools, /确认清空全部组合数据/, 'reset requires a visible full-reset confirmation');
assert.match(
  transactionTools,
  /p_cashflows:\s*\[[\s\S]*?cashPlan\.deposits\.map[\s\S]*?cashPlan\.allocations\.map/,
  'Schwab import sends original deposits and dated stock allocations',
);
assert.match(transactionTools, /selectedRows[\s\S]*confirmedEtfSymbols\.has/, 'Schwab import keeps confirmed ETF trades only');
assert.match(transactionTools, /excludedStockRows[\s\S]*confirmedStockSymbols\.has/, 'individual-stock trades are explicitly excluded');
assert.match(transactionTools, /buildSchwabEtfCashPlan/, 'the import preview uses the retained-ETF cash ledger');
assert.match(transactionTools, /cashPlan\.warnings/, 'temporary cash gaps are presented separately from blocking errors');
assert.match(transactionTools, /现金历史存在暂时缺口，不阻止导入/, 'temporary cash gaps remain explicitly non-blocking');
assert.match(transactionTools, /含个股、存款或个股划转的文件必须清空全部后导入/, 'cash reconstruction blocks append mode');
assert.match(transactionTools, /resetCoverageConfirmed[\s\S]*border-warn\/50 bg-warn-soft/, 'ETF reset confirmation has a selected state');
assert.match(transactionTools, /全部交易、全部现金流和资金批次将先清除/, 'reset explicitly clears all portfolio input data');
assert.match(transactionTools, /手工交易、手工现金流和资金批次也会删除/, 'strict reset does not preserve manual portfolio data');
assert.match(transactionTools, /确认清空并导入/, 'full reset has a second confirmation');
assert.match(transactionTools, /打开数据健康/, 'successful import points to price coverage health');
assert.match(transactionTools, /exportSchwabTransactions/, 'transaction tools expose Schwab-format export');
assert.match(transactionTools, /exportSchwabTransactions\([\s\S]*?exportRows,[\s\S]*?exportCashflows\.map/, 'Schwab export contains ETF trades and cash events');
assert.match(transactionTools, /Schwab_Transactions_/, 'combined export uses a transaction-history filename');

const portfolioImport = readFileSync(new URL('../src/components/PortfolioImportTools.tsx', import.meta.url), 'utf8');
assert.match(portfolioImport, /import_portfolio_ledger/, 'source-neutral preview writes through the generic ledger RPC');
assert.match(portfolioImport, /function importErrorMessage/, 'import failures have a dedicated error formatter');
assert.match(portfolioImport, /importErrorField\(error, 'details'\)/, 'Supabase import details are not hidden behind a generic error');
assert.match(portfolioImport, /错误码 \$\{code\}/, 'Supabase import error codes remain visible for diagnosis');
assert.match(portfolioImport, /newLedgerItemsForAppend/, 'append imports filter known duplicates before the RPC payload');
assert.match(portfolioImport, /p_trades:\s*ledgerToImport\.trades/, 'append RPC payload uses the filtered trade list');
assert.match(portfolioImport, /p_cash_events:\s*ledgerToImport\.cash_events/, 'append RPC payload uses the filtered cash-event list');
assert.match(portfolioImport, /新增行已提交，重复行未写入/, 'append success notice explains that duplicates were not written');
assert.match(portfolioImport, /replace_source/, 'source-neutral preview exposes source replacement');
assert.match(portfolioImport, /reset_all/, 'source-neutral preview exposes full reset mode');
assert.match(
  portfolioImport,
  /\(mode !== 'append' \|\| preview\.status_counts\.import > 0\)/,
  'replacement modes remain committable when every source row is currently a duplicate',
);
assert.match(portfolioImport, /导入/, 'source-neutral preview labels import rows');
assert.match(portfolioImport, /重复/, 'source-neutral preview labels duplicate rows');
assert.match(portfolioImport, /忽略/, 'source-neutral preview labels ignored rows');
assert.match(portfolioImport, /阻止/, 'source-neutral preview labels blocked rows');
assert.match(portfolioImport, /role="table"/, 'source-neutral preview exposes a semantic row table');
assert.match(portfolioImport, /aria-live/, 'source-neutral preview announces status changes');
assert.match(portfolioImport, /sm:grid-cols-\[3\.5rem_8rem_5rem/, 'row details collapse into a mobile layout');
assert.match(portfolioImport, /本地演示模式只展示预览，不写入数据库/, 'local mode never writes through the preview');
assert.match(portfolioImport, /证券识别/, 'source-neutral preview exposes descriptive asset classification');
assert.match(portfolioImport, /识别结果只用于提示/, 'asset classification cannot block supported securities');
assert.match(portfolioImport, /个股、非美市场证券和未分类代码都会继续写入/, 'individual and foreign-market securities remain importable');
assert.match(portfolioImport, /导入前对账/, 'preview exposes normalized reconciliation totals');
assert.match(portfolioImport, /cash_by_kind/, 'preview exposes cash-event reconciliation categories');

// --- Inline row fixing (review step) ----------------------------------------
assert.match(portfolioImport, /isRowFixable/, 'review step decides fixability through the pure rowFix rules, not ad hoc component logic');
assert.match(portfolioImport, /rebuildPreviewAfterRowFix/, 'a fix is recomputed through the shared buildImportPreview pipeline, not a parallel one');
assert.match(portfolioImport, /rowFieldEdits/, 'the fix form reads editable fields from the pure rowFix view, not by hand');
assert.match(portfolioImport, /修正此行/, 'fixable blocked rows offer an inline fix affordance');
assert.match(portfolioImport, /原始值：/, 'the fix form keeps the original source text visible next to an edited field');
assert.match(portfolioImport, /可在下方逐行核对中就地修正，或修好源文件后重新选择/, 'the problem banner describes both the inline fix and the source-file fallback');

const localMode = readFileSync(new URL('../src/lib/localMode.ts', import.meta.url), 'utf8');
assert.match(localMode, /VITE_LEDGER_IMPORT_V2/, 'ledger preview has an explicit rollout flag');

const quote = readFileSync(new URL('../src/lib/quote.ts', import.meta.url), 'utf8');
assert.match(quote, /limitedFetchJson<\{ quotes: Quote\[\] \}>\('quote'/, 'quote requests pass through the unified rate limiter');
assert.match(quote, /rateLimited\('history'/, 'history requests pass through the unified rate limiter');
assert.match(quote, /fetchCurrentExchangeRate/, 'FX lookup reuses the quote provider');

const exposure = readFileSync(new URL('../src/app/exposure.tsx', import.meta.url), 'utf8');
assert.match(exposure, /刷新敞口/, 'exposure page has a manual refresh action');
assert.match(exposure, /refreshEtfHoldings/, 'exposure refresh calls the authenticated Worker flow');
assert.match(exposure, /部分刷新失败/, 'exposure page reports partial provider failures');
assert.match(exposure, /if \(loading\) \{\s*return/, 'exposure shows no figures valued at cost while quotes load');

const quoteWorker = readFileSync(new URL('../workers/quote/src/index.ts', import.meta.url), 'utf8');
assert.match(quoteWorker, /\/api\/etf-holdings\/refresh/, 'quote Worker exposes the ETF refresh route');
assert.match(quoteWorker, /Access-Control-Allow-Headers': 'Authorization, Content-Type'/, 'Worker CORS permits bearer authorization');

// --- Ledger event-type chips -------------------------------------------------

// Gain-coloured events: buy, deposit, dividend, interest.
for (const kind of ['buy', 'broker_deposit', 'dividend', 'interest']) {
  assert.equal(ledgerEventChip(kind).tone, 'ok', `${kind} uses the gain tone`);
  assert.equal(ledgerEventChip(kind).direction, 'gain', `${kind} is a cash-positive event`);
}
// Loss-coloured events: sell, withdrawal, tax, fee.
for (const kind of ['sell', 'broker_withdrawal', 'tax', 'fee']) {
  assert.equal(ledgerEventChip(kind).tone, 'bad', `${kind} uses the loss tone`);
  assert.equal(ledgerEventChip(kind).direction, 'loss', `${kind} is a cash-negative event`);
}
// Transfers move existing money and stay outside the gain/loss pair.
assert.equal(ledgerEventChip('fx_transfer').direction, 'neutral', 'FX transfer is not a gain or loss event');
assert.equal(ledgerEventChip('stock_allocation').direction, 'neutral', 'stock allocation is not a gain or loss event');
assert.equal(ledgerEventChip('buy').label, '买入');
assert.equal(ledgerEventChip('sell').label, '卖出');
assert.equal(ledgerEventChip('broker_deposit').label, '入金');
assert.equal(ledgerEventChip('broker_withdrawal').label, '出金');
assert.equal(ledgerEventChip('dividend').label, '股息');
assert.equal(ledgerEventChip('interest').label, '利息');
assert.equal(ledgerEventChip('tax').label, '税款');
assert.equal(ledgerEventChip('fee').label, '费用');
assert.equal(tradeEventChip('sell').kind, 'sell', 'sell rows use the sell chip');
assert.equal(tradeEventChip('buy').kind, 'buy', 'buy rows use the buy chip');
assert.equal(tradeEventChip(null).kind, 'buy', 'a missing side falls back to buy, matching the stored default');
assert.equal(cashEventChip('dividend').group, 'cash', 'dividends are cash events');
// An unknown kind stays visible instead of being relabelled as a known event.
assert.equal(ledgerEventChip('not_a_kind').label, '未知事件', 'unknown kinds are labelled, not silently mapped');
assert.equal(ledgerEventChip(undefined).label, '未知事件', 'a missing kind is labelled, not silently mapped');
assert.equal(LEDGER_EVENT_KINDS.length, 11, 'every trade side and cashflow kind has a chip');
assert.equal(ledgerEventChip('fx_conversion').label, '换汇损益');

const txnList = readFileSync(new URL('../src/components/TxnList.tsx', import.meta.url), 'utf8');
assert.match(txnList, /tradeEventChip/, 'transaction rows use the shared event chip');
assert.doesNotMatch(txnList, /isSell \? '卖出' : '买入'/, 'transaction rows no longer inline the side label');
assert.match(txnList, /text-right font-medium tnum/, 'transaction amount column is right-aligned tabular-nums');

const cashflows = readFileSync(new URL('../src/app/cashflows.tsx', import.meta.url), 'utf8');
assert.match(cashflows, /cashEventChip\(c\.cashflow_kind\)/, 'cash rows resolve a chip from the stored event kind');
assert.match(cashflows, /w-28 shrink-0 text-right font-medium tnum/, 'cash amount column is right-aligned tabular-nums');
assert.match(cashflows, /cashEventDetail/, 'cash rows keep their source detail visible');
assert.doesNotMatch(cashflows, /\? '嘉信入金'/, 'cash rows no longer hard-code two deposit labels for every kind');

// --- Import receipt: imported / duplicates / skipped / total ------------------

const previewRows = [
  { source_index: 2, action: 'Buy', category: 'trade', default_status: 'import', status: 'import', item: { side: 'buy', ticker: 'VGT', shares: '1', usd_amount: '-100' } },
  { source_index: 3, action: 'Buy', category: 'trade', default_status: 'import', status: 'duplicate', item: { side: 'buy', ticker: 'VGT', shares: '1', usd_amount: '-100' } },
  { source_index: 4, action: 'Dividend', category: 'cash_event', default_status: 'import', status: 'import', item: { event_type: 'dividend', ticker: 'VGT', usd_amount: '1.25' } },
  { source_index: 5, action: 'Unsupported', category: 'ignored', default_status: 'ignore', status: 'ignore', reason: '来源行不属于可写入的交易或现金事件。' },
  { source_index: 6, action: 'Withdrawal', category: 'error', default_status: 'block', status: 'block', reason: '金额无法解析。' },
];
const statusCounts = { import: 2, duplicate: 1, ignore: 1, block: 1 };

// The reference receipt shape: 0 imported / 13 duplicates / 14 skipped / 14 total.
const repeatImport = summarizeImportReceipt({
  result: { added: 0, unchanged: 13, removed: 0 },
  status_counts: { import: 0, duplicate: 13, ignore: 0, block: 1 },
  total_rows: 14,
});
assert.deepEqual(
  { imported: repeatImport.imported, duplicates: repeatImport.duplicates, skipped: repeatImport.skipped, total: repeatImport.total },
  { imported: 0, duplicates: 13, skipped: 14, total: 14 },
  'a repeat import reproduces the reference four-number receipt',
);

const firstImport = summarizeImportReceipt({
  result: { added: 2, unchanged: 1, removed: 0 },
  status_counts: statusCounts,
  total_rows: previewRows.length,
});
assert.equal(firstImport.total, 5, 'total counts every source row');
assert.equal(firstImport.imported, 2, 'imported comes from the database receipt');
assert.equal(firstImport.duplicates, 1, 'duplicates come from the database receipt');
assert.equal(firstImport.skipped, 3, 'skipped is every row that produced no new record');
assert.equal(firstImport.imported + firstImport.skipped, firstImport.total, 'the four numbers reconcile');
assert.equal(firstImport.ignored, 1, 'ignored rows stay separately reported');
assert.equal(firstImport.blocked, 1, 'blocked rows stay separately reported');

const filteredAppend = summarizeImportReceipt({
  result: { added: 2, unchanged: 0, removed: 0 },
  status_counts: { import: 2, duplicate: 3, ignore: 1, block: 0 },
  total_rows: 6,
  prefiltered_duplicates: 3,
});
assert.equal(filteredAppend.duplicates, 3, 'known duplicates remain in the receipt after being filtered from the request');
assert.equal(filteredAppend.skipped, 4, 'filtered append receipt still reconciles imported and skipped rows');

// A receipt can never claim more imported rows than the file supplied.
const overreport = summarizeImportReceipt({
  result: { added: 9, unchanged: 0, removed: 0 },
  status_counts: { import: 1, duplicate: 0, ignore: 0, block: 0 },
  total_rows: 1,
});
assert.equal(overreport.imported, 1, 'imported is clamped to the source row count');
assert.equal(overreport.skipped, 0, 'skipped never goes negative');

assert.deepEqual(
  countLedgerEventKinds(previewRows, ['import', 'duplicate']),
  [{ kind: 'buy', count: 2 }, { kind: 'dividend', count: 1 }],
  'event composition groups committed rows by trade side and cash-event type',
);
assert.deepEqual(countLedgerEventKinds(previewRows), [{ kind: 'buy', count: 1 }, { kind: 'dividend', count: 1 }], 'the default composition covers importable rows only');

const reasons = retainedRowReasons(previewRows);
assert.equal(reasons.length, 2, 'blocked and ignored rows keep a visible reason');
assert.deepEqual(reasons.map((row) => row.status), ['ignore', 'block'], 'reasons keep their row status');
assert.ok(reasons.every((row) => row.reason.length > 0), 'no retained row loses its reason text');

assert.match(portfolioImport, /summarizeImportReceipt/, 'the receipt derives the four-number summary');
assert.match(portfolioImport, /label="已导入"/, 'receipt reports imported');
assert.match(portfolioImport, /label="重复"/, 'receipt reports duplicates');
assert.match(portfolioImport, /label="未写入"/, 'receipt reports skipped');
assert.match(portfolioImport, /label="总行数"/, 'receipt reports total');
assert.match(portfolioImport, /新增交易/, 'receipt keeps the existing ledger-record counts');
assert.match(portfolioImport, /retainedRowReasons/, 'receipt keeps blocked and ignored reasons visible');
assert.match(portfolioImport, /以下行未写入，原因如下/, 'receipt introduces the reasons for rows that were not written');
assert.match(portfolioImport, /事件类型构成/, 'preview groups rows by event type');
assert.match(portfolioImport, /ledgerEventChip/, 'preview rows carry a coloured event-type chip');
assert.doesNotMatch(portfolioImport, /p_trades:\s*preview\.rows/, 'the RPC payload still sends normalized ledger items');

// --- Dialog keyboard focus return (C2) ---------------------------------------
// Controlled dialogs without a DialogTrigger (import preview, row edit/delete)
// previously dropped keyboard focus to <body> on close. The shared primitive
// must remember the invoker in onOpenAutoFocus, while it still holds focus,
// and return to it in onCloseAutoFocus without clobbering call-site handlers.
const dialogUi = readFileSync(new URL('../src/components/ui/dialog.tsx', import.meta.url), 'utf8');
assert.match(dialogUi, /onOpenAutoFocus=\{\(event\) => \{\s*if \(document\.activeElement instanceof HTMLElement/, 'dialog remembers the invoker before Radix moves focus');
assert.match(dialogUi, /onCloseAutoFocus=\{\(event\) => \{\s*onCloseAutoFocus\?\.\(event\);/, 'dialog runs the call-site close handler first');
assert.match(dialogUi, /!event\.defaultPrevented && target && target\.isConnected/, 'dialog only restores focus to a still-mounted invoker');

// --- Reduced motion (C3) -----------------------------------------------------
// The CSS media block only reaches CSS transitions and keyframes. Framer and
// Recharts drive their own timelines in JS, so the app opts in explicitly:
// MotionConfig for the transform/layout family, and `useEnterMotion()` for the
// entrance animations, whose per-row `delay` framer keeps honouring even under
// reducedMotion="user".
assert.deepEqual(
  enterMotionProps(false, { opacity: 0, y: 4 }, { delay: 0.06 }),
  { initial: { opacity: 0, y: 4 }, transition: { delay: 0.06 } },
  'the default path keeps the authored entrance animation',
);
assert.deepEqual(
  enterMotionProps(true, { opacity: 0, y: 4 }, { delay: 0.06 }),
  { initial: false, transition: { duration: 0 } },
  'reduced motion drops both the entrance offset and the stagger delay',
);

const globalCss = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
assert.match(globalCss, /@media \(prefers-reduced-motion: reduce\)/, 'CSS keeps a reduced-motion degradation block');
assert.match(globalCss, /animation-duration: 0\.01ms !important/, 'CSS animations collapse under reduced motion');
assert.match(globalCss, /transition-duration: 0\.01ms !important/, 'CSS transitions collapse under reduced motion');

const entry = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
assert.match(entry, /MotionConfig reducedMotion="user"/, 'framer follows the OS reduced-motion setting app-wide');

const enterHook = readFileSync(new URL('../src/hooks/useEnterMotion.ts', import.meta.url), 'utf8');
assert.match(enterHook, /useReducedMotion\(\) === true/, 'the hook only degrades on a definite reduced-motion preference');
assert.match(enterHook, /enterMotionProps\(reduceMotion, initial, transition\)/, 'the hook delegates to the pure rule');

const animatedNumber = readFileSync(new URL('../src/components/AnimatedNumber.tsx', import.meta.url), 'utf8');
assert.match(animatedNumber, /useReducedMotion/, 'the counting number reads the reduced-motion preference');
assert.match(animatedNumber, /if \(reduceMotion\) \{[\s\S]*?mv\.set\(value\);/, 'reduced motion snaps the number instead of counting');

// Every staggered or drawn entrance goes through the shared contract.
for (const [file, label] of [
  ['../src/components/StatCard.tsx', 'stat card'],
  ['../src/components/HoldingsList.tsx', 'holdings list'],
  ['../src/components/TxnList.tsx', 'transaction list'],
  ['../src/app/exposure.tsx', 'look-through stock row'],
  ['../src/app/cashflows.tsx', 'cashflow row'],
  ['../src/app/share.tsx', 'share page'],
]) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8');
  assert.match(source, /useEnterMotion\(\)/, `${label} uses the shared entrance contract`);
  assert.match(source, /\{\.\.\.enter\(/, `${label} spreads the degraded entrance props`);
  assert.doesNotMatch(source, /transition=\{\{[^}]*delay:/, `${label} keeps no ungated stagger delay`);
}

const dashboardShared = readFileSync(new URL('../src/app/dashboard/shared.tsx', import.meta.url), 'utf8');
assert.match(dashboardShared, /isAnimationActive=\{!reduceMotion\}/, 'the shared spark chart stops drawing itself under reduced motion');

// --- Ledger table ordering and row affordances (UI alignment phase 2) --------
// The header must reorder the whole filtered set, so the ordering rule is pure
// and shared with the paginated caller instead of living inside the table.
const ledgerRows = [
  { ticker: 'QQQ', trade_date: '2026-01-05', cash: -100 },
  { ticker: 'AAPL', trade_date: '2024-06-01', cash: 250 },
  { ticker: 'SMH', trade_date: '2025-03-09', cash: -40 },
];
const cash = (row) => row.cash;

assert.deepEqual(DEFAULT_TXN_SORT, { key: 'date', direction: 'desc' }, 'the ledger opens newest-first');
assert.deepEqual(
  sortTransactions(ledgerRows, { key: 'date', direction: 'asc' }, cash).map((row) => row.trade_date),
  ['2024-06-01', '2025-03-09', '2026-01-05'],
  'ascending date ordering spans every row it is given',
);
assert.deepEqual(
  sortTransactions(ledgerRows, { key: 'ticker', direction: 'desc' }, cash).map((row) => row.ticker),
  ['SMH', 'QQQ', 'AAPL'],
  'descending ticker ordering is alphabetical',
);
assert.deepEqual(
  sortTransactions(ledgerRows, { key: 'amount', direction: 'asc' }, cash).map((row) => row.cash),
  [-100, -40, 250],
  'amount ordering uses the cash effect, not the raw price',
);
assert.deepEqual(sortTransactions(ledgerRows, DEFAULT_TXN_SORT, cash) !== ledgerRows, true, 'sorting does not mutate its input');
assert.deepEqual(nextSort({ key: 'date', direction: 'desc' }, 'date'), { key: 'date', direction: 'asc' }, 'the same column flips direction');
assert.deepEqual(nextSort({ key: 'date', direction: 'asc' }, 'ticker'), { key: 'ticker', direction: 'desc' }, 'a new column starts descending');

const allTrades = readFileSync(new URL('../src/app/transactions-all.tsx', import.meta.url), 'utf8');
assert.match(allTrades, /sortLedgerRows\(filtered, sort\)/, 'the paginated page sorts the filtered set');
assert.match(allTrades, /ordered\.slice\(pageStart, pageEnd\)/, 'pagination slices the sorted set, not the raw one');
assert.match(allTrades, /FilterChip/, 'filters read as add-a-filter chips');
assert.match(allTrades, /aria-label=\{active \? `\$\{label\} 筛选，已选 \$\{count\} 项`/, 'a filter chip announces how many values are selected');

assert.match(txnList, /aria-sort=\{ariaSort\}/, 'sortable headers expose aria-sort');
assert.match(txnList, /role="region"[\s\S]*?aria-label="交易表格"/, 'the sideways-scrolling table is a focusable named region');
assert.match(txnList, /aria-label=\{`\$\{row\.ticker\} \$\{shortDate\(row\.trade_date\)\} 交易操作`\}/, 'each row menu names its row');
assert.match(txnList, /NumericCell/, 'numbers render as value-over-unit cells');
assert.match(txnList, /DEFAULT_HIDDEN/, 'the note column is opt-in');

const dropdown = readFileSync(new URL('../src/components/ui/dropdown-menu.tsx', import.meta.url), 'utf8');
assert.match(dropdown, /DropdownMenuPrimitive\.Portal/, 'menus render in a portal so table overflow cannot clip them');
assert.match(dropdown, /data-\[highlighted\]:bg-surface-elevated/, 'menu items show a keyboard highlight');

// --- Import takeover (UI alignment phase 3) ----------------------------------
// The import flow became a full-screen, stepped takeover. The staging must not
// weaken the contract: the file is still parsed locally, blocked rows keep
// their reasons, and destructive modes still need an explicit confirmation
// right before the write.
assert.match(portfolioImport, /type ImportStep = 'upload' \| 'mode' \| 'assets' \| 'review' \| 'commit'/, 'the import flow is staged');
assert.match(portfolioImport, /closeLabel="取消"/, 'the takeover names its close control');
assert.match(portfolioImport, /h-\[100dvh\][\s\S]*?max-w-none/, 'the import dialog fills the viewport instead of floating');
assert.match(portfolioImport, /ImportStepper/, 'the takeover shows a numbered stepper');
assert.match(portfolioImport, /aria-current=\{active \? 'step' : undefined\}/, 'the current step is exposed to assistive tech');
assert.match(portfolioImport, /aria-label="导入步骤"/, 'the stepper is a named list');
assert.match(portfolioImport, /steps: ImportStep\[\] = hasAssetRows/, 'the asset step only exists when the file carries symbols');
assert.match(portfolioImport, /ImportProblemBanner/, 'the review step leads with a problem banner');
assert.match(portfolioImport, /行需要处理/, 'the banner counts the rows that need attention');
assert.match(portfolioImport, /行中 \{importable\} 行可以导入/, 'the banner reports importable versus total rows');
assert.match(portfolioImport, /上一步/, 'the takeover footer can step back');
assert.match(portfolioImport, /下一步/, 'the takeover footer can step forward');
assert.match(portfolioImport, /step === 'commit'[\s\S]*?confirmScope/, 'the destructive-scope confirmation sits on the commit step');
assert.match(portfolioImport, /role="region"[\s\S]*?aria-label=\{`导入步骤：/, 'the scrolling takeover body is a focusable named region');
assert.match(portfolioImport, /aria-label="逐行结果，可滚动"/, 'the row list scroll container is reachable by keyboard');

// --- Overview composition (UI alignment phase 4) -----------------------------
// The reference overview leads with one hero figure over a full-bleed curve and
// a centered range selector; the change line reads over the selected range.
const overview = readFileSync(new URL('../src/app/dashboard/WorkbenchDashboard.tsx', import.meta.url), 'utf8');
assert.match(overview, /function HeroValue/, 'the overview leads with a hero figure');
assert.match(overview, /const \[whole, cents\] = text\.split\('\.'\)/, 'the hero mutes its cents');
assert.match(overview, /OVERVIEW_RANGES = \['1M', '3M', '6M', 'YTD', '1Y', 'ALL'\]/, 'the overview offers the shared range vocabulary');
assert.match(overview, /sliceByRange\(source, range\)/, 'the curve follows the selected range');
assert.match(overview, /rangeChange/, 'the change line is computed over the selected range');
assert.match(overview, /RANGE_LABELS\[range\]/, 'the change line names the range it covers');
assert.match(overview, /AreaChart/, 'the overview curve is a filled area, not a gridded line chart');
assert.doesNotMatch(overview, /CartesianGrid/, 'the overview curve drops the chart grid');
assert.match(overview, /组合摘要/, 'the secondary figures keep a place in the section stack');
assert.match(overview, /aria-labelledby="summary-title"/, 'the summary section is labelled');

console.log('UI behavior checks passed');
