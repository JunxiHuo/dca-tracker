// Shared by the quote Worker (automatic Schwab sync) and the browser (CSV
// import, sync status): deciding which Schwab rows the ledger already has.
//
// The API and the CSV export word the same event differently (deposit text,
// price decimals, one row per fill), so import keys alone cannot tell.

export interface SchwabMatchRow {
  key: string | null;
  date: string;
  /** 'buy' / 'sell', or the cash event kind. */
  kind: string;
  ticker: string;
  shares: number;
  /** Signed settlement cash in USD. */
  amount: number;
}

export interface SchwabMatchResult {
  /** Indexes of incoming rows the ledger already has. */
  present: Set<number>;
  /** Incoming rows that look like a ledger row but do not equal it. */
  conflicts: Array<{ incoming: SchwabMatchRow; ledger: SchwabMatchRow }>;
}

export interface SchwabSyncIssue {
  id: string;
  date: string;
  type: string;
  description: string;
  reason: string;
}

export interface SchwabSyncStatus {
  /** 'stopped': the rows need a look and nothing was written. */
  state: 'ok' | 'stopped' | 'error';
  ranAt: string;
  lastSuccessAt: string | null;
  message: string;
  added: number;
  /** Transactions that were not booked automatically. */
  issues: SchwabSyncIssue[];
}

const SHARES_TOLERANCE = 1e-6;
const CASH_TOLERANCE_USD = 0.02 + 1e-9;
const CONFLICT_DAYS = 3;
const CONFLICT_RATIO = 0.01;

const isTrade = (row: SchwabMatchRow) => row.kind === 'buy' || row.kind === 'sell';
const near = (left: number, right: number, tolerance: number) => Math.abs(left - right) <= tolerance;

function sameEvent(left: SchwabMatchRow, right: SchwabMatchRow): boolean {
  return left.date === right.date
    && left.kind === right.kind
    && near(left.amount, right.amount, CASH_TOLERANCE_USD)
    && (!isTrade(left) || (left.ticker === right.ticker && near(left.shares, right.shares, SHARES_TOLERANCE)));
}

/** The same trade day booked as a different number of fills. */
function sameDayTotal(left: SchwabMatchRow[], right: SchwabMatchRow[]): boolean {
  const sum = (rows: SchwabMatchRow[], field: 'shares' | 'amount') => rows.reduce((total, row) => total + row[field], 0);
  return near(sum(left, 'shares'), sum(right, 'shares'), SHARES_TOLERANCE)
    && near(sum(left, 'amount'), sum(right, 'amount'), CASH_TOLERANCE_USD * Math.max(left.length, right.length));
}

function looksAlike(incoming: SchwabMatchRow, ledger: SchwabMatchRow): boolean {
  const days = Math.abs(Date.parse(incoming.date) - Date.parse(ledger.date)) / 86_400_000;
  if (days > CONFLICT_DAYS) return false;
  // An older import could book an excluded stock purchase as an allocation.
  if (isTrade(incoming) && ledger.kind === 'stock_allocation') return days === 0;
  if (isTrade(incoming) !== isTrade(ledger)) return false;
  if (isTrade(incoming) && (incoming.kind !== ledger.kind || incoming.ticker !== ledger.ticker)) return false;
  if (isTrade(incoming) && days === 0) return true;
  return near(incoming.amount, ledger.amount, Math.abs(ledger.amount) * CONFLICT_RATIO + CASH_TOLERANCE_USD);
}

export function matchSchwabRows(incoming: SchwabMatchRow[], ledger: SchwabMatchRow[]): SchwabMatchResult {
  const present = new Set<number>();
  const unused = new Set(ledger);
  const pair = (same: (left: SchwabMatchRow, right: SchwabMatchRow) => boolean) => {
    incoming.forEach((row, index) => {
      if (present.has(index)) return;
      for (const candidate of unused) {
        if (!same(row, candidate)) continue;
        present.add(index);
        unused.delete(candidate);
        return;
      }
    });
  };
  pair((left, right) => left.key !== null && left.key === right.key);
  pair(sameEvent);
  pair((left, right) => isTrade(left) && right.kind === 'stock_allocation' && left.date === right.date
    && near(left.amount, right.amount, CASH_TOLERANCE_USD));

  const days = new Map<string, number[]>();
  incoming.forEach((row, index) => {
    if (present.has(index) || !isTrade(row)) return;
    const day = [row.date, row.kind, row.ticker].join('|');
    days.set(day, [...(days.get(day) ?? []), index]);
  });
  for (const [day, indexes] of days) {
    const booked = [...unused].filter((row) => [row.date, row.kind, row.ticker].join('|') === day);
    if (booked.length === 0 || !sameDayTotal(indexes.map((index) => incoming[index]), booked)) continue;
    indexes.forEach((index) => present.add(index));
    booked.forEach((row) => unused.delete(row));
  }

  const conflicts: SchwabMatchResult['conflicts'] = [];
  incoming.forEach((row, index) => {
    if (present.has(index)) return;
    const similar = [...unused].find((candidate) => looksAlike(row, candidate));
    if (similar) conflicts.push({ incoming: row, ledger: similar });
  });
  return { present, conflicts };
}

export function schwabItemRow(item: {
  import_key: string;
  effective_date: string;
  usd_amount: string;
  side?: string;
  event_type?: string;
  ticker?: string;
  shares?: string;
}): SchwabMatchRow {
  return {
    key: item.import_key,
    date: item.effective_date,
    kind: item.side ?? item.event_type ?? '',
    ticker: item.ticker ?? '',
    shares: Number(item.shares ?? 0),
    amount: Number(item.usd_amount),
  };
}

export interface SchwabLedgerTransaction {
  trade_date: string;
  side: string;
  ticker: string;
  shares: number | string;
  price: number | string;
  fees_usd?: number | string | null;
  settled_amount_usd?: number | string | null;
  import_key?: string | null;
}

export interface SchwabLedgerCashflow {
  effective_date?: string | null;
  usd_in_date?: string | null;
  cashflow_kind: string;
  ticker?: string | null;
  usd_amount?: number | string | null;
  import_key?: string | null;
}

export function schwabLedgerRows(transactions: SchwabLedgerTransaction[], cashflows: SchwabLedgerCashflow[]): SchwabMatchRow[] {
  return [
    ...transactions.map((row) => {
      const gross = Number(row.shares) * Number(row.price);
      const fees = Number(row.fees_usd ?? 0);
      return {
        key: row.import_key ?? null,
        date: row.trade_date,
        kind: row.side,
        ticker: row.ticker.toUpperCase(),
        shares: Number(row.shares),
        amount: row.settled_amount_usd != null
          ? Number(row.settled_amount_usd)
          : row.side === 'buy' ? -(gross + fees) : gross - fees,
      };
    }),
    ...cashflows.map((row) => ({
      key: row.import_key ?? null,
      date: row.effective_date ?? row.usd_in_date ?? '',
      kind: row.cashflow_kind,
      ticker: (row.ticker ?? '').toUpperCase(),
      shares: 0,
      amount: Number(row.usd_amount ?? 0),
    })),
  ];
}
