import { hasIbkrHeader, ibkrImportAdapter } from './ibkr.ts';
import { schwabLedgerImportAdapter } from './schwabLedger.ts';
import { tradingViewImportAdapter } from './tradingview.ts';
import type { ImportInput, PortfolioImportAdapter } from './types.ts';

export * from './types.ts';
export { buildReconciliation, newLedgerItemsForAppend } from './common.ts';
export {
  countLedgerEventKinds,
  retainedRowReasons,
  summarizeImportReceipt,
  type ImportReceiptSummary,
  type LedgerEventKindCount,
  type LedgerImportReceiptCounts,
} from './receipt.ts';
export {
  IMPORT_ROW_FIELD_LABELS,
  applyRowFix,
  isRowFixable,
  rebuildPreviewAfterRowFix,
  rowFieldEdits,
  type RowFieldEdit,
  type RowFixResult,
} from './rowFix.ts';
export { ibkrImportAdapter } from './ibkr.ts';
export {
  STATEMENT_ANCHOR_ACTION,
  STATEMENT_ANCHOR_MAX_USD,
  accountLedgerEntries,
  withStatementAnchor,
} from './statementAnchor.ts';
export { schwabLedgerImportAdapter as schwabImportAdapter } from './schwabLedger.ts';
export { tradingViewImportAdapter } from './tradingview.ts';

export const portfolioImportAdapters: ReadonlyArray<PortfolioImportAdapter> = [
  // Keep six-column TradingView ahead of Schwab's legacy compatibility fallback.
  tradingViewImportAdapter,
  ibkrImportAdapter,
  schwabLedgerImportAdapter,
];

/**
 * Only broker files write the ledger. A TradingView portfolio is typed by
 * hand and duplicates both brokers, so it is detected (to keep the Schwab
 * fallback from claiming it) but never imported; it is an export target.
 */
export const IMPORTABLE_SOURCES: ReadonlySet<string> = new Set(['schwab', 'ibkr']);

export function isImportableSource(source: string): boolean {
  return IMPORTABLE_SOURCES.has(source);
}

export function detectPortfolioImportAdapter(input: ImportInput): PortfolioImportAdapter | null {
  return portfolioImportAdapters.find((adapter) =>
    adapter === ibkrImportAdapter ? hasIbkrHeader(input) : adapter.detect(input).supported) ?? null;
}
