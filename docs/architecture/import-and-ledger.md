# Import and Portfolio Ledger Contract

## 2026-12-24 changes — automatic Schwab sync

- The quote Worker reads the owner's Schwab transactions, writes them as rows
  of a Schwab CSV, and books them through `schwabLedgerImportAdapter` and
  `sync_schwab_ledger` (0068), a service-role wrapper around
  `import_portfolio_ledger` in append mode. Operation: `workers/quote/README.md`.
- API and CSV rows can carry different import keys for one event, so
  `matchSchwabRows` (`src/lib/schwabSync.ts`) compares date, kind, ticker,
  shares and cash. The CSV import uses it too and marks synced rows as
  duplicates.

## 2026-09-29 changes — statement-anchored append

- IBKR's "FX Translations P&L" is a period aggregate booked on the export's
  period end, not a transaction. Two exports whose periods overlap both
  contain the overlap's revaluation, and the lumps do not deduplicate.
- The IBKR adapter now also reads 期初现金 / Starting Cash and the period
  start (`detection.context`). In append mode, with the broker account's
  current rows (`AuditOptions.account_ledger`, built by
  `accountLedgerEntries` from the same ledger engine the health page uses),
  `withStatementAnchor` adds `fx_conversion` rows shown as 对账单校准:
  - calibration on the day before the period: opening cash − ledger cash
    before the period;
  - reversal of every stored FX row from the source dated inside the period
    whose import key the new file does not carry, on its own date.
  Ledger cash then equals the statement at both ends. Re-importing the same
  file generates nothing. A calibration above `STATEMENT_ANCHOR_MAX_USD`
  ($1) blocks the append: that is missing rows, not revaluation. Stored
  non-FX rows in the period missing from the file only warn.
- Replace modes never calibrate; they warn when the file's opening cash is
  not zero (a partial history would be written as the whole source).
- The preview's negative-cash warning starts from the statement opening cash.

## 2026-10-28 changes

- **IBKR linked-account transfers**: a multi-account export (the summary cash
  covers every listed account) shows a transfer as 取款 in one account and a
  same-day 存款 of the same amount in another. `dropInternalTransfers` in
  `src/lib/import/ibkr.ts` pairs them by the 账户/Account column and ignores
  both rows; they are not external cash flows of the combined ledger. An
  unpaired 取款 is a normal `broker_withdrawal`.

## 2026-09-25 changes

- **Write sources are broker files only** (`IMPORTABLE_SOURCES`: Schwab, IBKR).
  A TradingView portfolio is hand-typed and duplicates both brokers; it is
  still detected (so the Schwab six-column fallback cannot claim it) but the
  importer refuses it. TradingView is an export target instead.
- **IBKR FX legs** ("外汇交易组成部分", "Forex trade component") and the
  "FX Translations P&L" adjustment become one internal `fx_conversion` event
  per day (migration 0058). The other legs stay visible in the preview as
  merged. Including the translation row is what makes ledger cash equal the
  statement's ending cash (verified to the cent on a real export).
- **Statement cash**: the IBKR summary's 期末现金 / Ending Cash and the period
  end are carried in `detection.context`; after a successful import they are
  stored on the IBKR account (`accounts.statement_cash_usd/_as_of`) and the
  health page reconciles that account's ledger cash against it.
- **Accounts** (migration 0058): imported rows are assigned to their broker
  account by a trigger; manual rows stay unassigned until chosen.
- **Schwab "X as of Y"** dates use the as-of date.
- **Exports** (`src/lib/export/`): the full ledger CSV (every stored field,
  including CNY transfers) and the TradingView six-column CSV (exchange
  prefixes, native price and commission for foreign listings, `$CASH` rows,
  deposits before trades within a day). Covered by
  `scripts/verify-ledger-export.mjs`.

Status: parser and preview contracts implemented locally; database write release pending.
Updated: 2026-09-04

## Boundary

`src/lib/import/` is a browser-safe, database-free boundary. An adapter detects
one source format, parses it, normalizes it into ledger objects, and audits each
source row. It never calls Supabase or mutates account state.

The unified `PortfolioImportTools` is the default when
`VITE_LEDGER_IMPORT_V2` is not explicitly set to `0`, and is always visible in
local mode. The legacy Schwab-specific path remains available only as an
explicit compatibility rollback; native multi-currency writes require the
append-only migration `0054_portfolio_multi_currency.sql` to be applied first.

## Standard Interface

The adapter and row outcome types are in [`src/lib/import/types.ts`](../../src/lib/import/types.ts).

`LedgerTrade` and `LedgerCashEvent` keep decimal values as strings until an
explicit persistence/calculation boundary. `usd_amount` is signed settlement
cash. A source-provided settlement amount is authoritative; quantity times
price is only the fallback for formats that do not provide it.

`ImportPreview.reconciliation` recomputes ending shares, signed cash by event
kind, investor inflows/outflows, and ending cash from the final retained ledger.
The displayed totals therefore match the payload that would be sent to the RPC,
not raw rows before ignored or blocked source actions. Asset classification is
descriptive only in the unified portfolio importer: individual stocks, ETFs,
foreign-market symbols, and unknown tickers are retained when their row fields
are valid.

## Current Adapters

- Schwab: the unified adapter parses the native tab-delimited/eight-column
  export, including deposits, withdrawals, dividends, DRIP/reinvested shares,
  interest, taxes, and fees; it preserves source identity and settled amount.
  A six-column legacy fallback remains for backward compatibility.
- IBKR: accepts English and Chinese header/action aliases, including official
  `Date/Time`, `Type`, `T. Price`, `Proceeds`, `Net Amount`, `Currency`,
  `Exchange`, and `Total Comm/Tax` fields; maps transaction-history Header/Data
  sections, preserves native price/amount/currency/FX fields, and normalizes
  to USD when a source row provides either an FX rate or an explicit USD
  settlement value. A non-USD row without enough conversion evidence is
  blocked with its reason visible in the preview.
- TradingView: accepts the six-column Portfolio Analyzer shape, including
  Buy, Sell, Dividend, Deposit, Withdrawal, Interest, Tax, and Taxes and fees;
  its normalized ledger also exports back to the same six-column shape.

The adapter regression fixture is synthetic and lives under
`docs/research/competitive/2026-08/fixtures/`. It is not a real broker export.
The multi-currency contract is additive and keeps the existing USD calculation surface.

## Persistence Release Gate

The local append-only migrations `0050_portfolio_ledger_import.sql` and `0054_portfolio_multi_currency.sql` provide:

- `cashflows.effective_date`, optional `ticker`, `source_currency`, source
  amount, and FX audit fields;
- allows the fixed cash event kinds while preserving signed `usd_amount`;
- authenticated `import_portfolio_ledger(source, trades, cash_events,
  mode)` with `append`, `replace_source`, and `reset_all`;
- one-user advisory transaction locking;
- the old Schwab RPC as a compatibility wrapper;
- unchanged percentage-only public share RPCs.
- transaction-native price/amount/currency and FX columns while keeping
  canonical `price`, `fees_usd`, and `settled_amount_usd` in USD;
- an authenticated multi-currency wrapper around the already validated ledger
  write primitive.

Before enabling the flag for a cloud deployment, run the migration against an
isolated authorized database and prove append idempotency, source replacement,
reset rollback, RLS ownership, and the public-share privacy snapshot.

The migration also restores the missing `cashflows_invalidate_history_cache`
AFTER trigger using the existing internal cache-dirty helper. This is required
because the live production schema currently has the helper but no cashflow
trigger attached to it.
