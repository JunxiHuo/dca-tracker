// Automatic Schwab transaction sync.
//
// Reads the owner's Schwab transactions, turns them into the rows of a Schwab
// CSV export, and books them through the same parser and the same database
// import as an uploaded file. Only two GET endpoints of the Trader API are
// reachable from here; nothing can place or change an order.
//
// Nothing is written unless the API and the ledger agree on the period they
// share: at least one known row must match, and no row may look like a known
// one without equalling it.
import { schwabLedgerImportAdapter } from '../../../src/lib/import/schwabLedger.ts';
import type { LedgerItem } from '../../../src/lib/import/types.ts';
import {
  matchSchwabRows,
  schwabItemRow,
  schwabLedgerRows,
  type SchwabLedgerCashflow,
  type SchwabLedgerTransaction,
  type SchwabSyncIssue,
  type SchwabSyncStatus,
} from '../../../src/lib/schwabSync.ts';
import { fetchAllRows } from '../../../src/lib/priceBackfill.ts';
import { sanitizeForLog, SchwabMarketDataClient, type SchwabEnv } from './marketData.js';
import { isoDateInNewYork } from './nyseCalendar.js';

export interface SchwabSyncEnv extends SchwabEnv {
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  /** The one app user the Schwab login belongs to. Unset: no sync, no login. */
  SCHWAB_OWNER_USER_ID?: string;
  /** Needed only when the Schwab login covers several accounts. */
  SCHWAB_ACCOUNT_LAST4?: string;
}

export interface SchwabTransaction {
  activityId?: number | string;
  time?: string;
  tradeDate?: string;
  type?: string;
  status?: string;
  description?: string;
  netAmount?: number;
  transferItems?: Array<{
    instrument?: { assetType?: string; symbol?: string; description?: string };
    amount?: number;
    cost?: number;
    price?: number;
    feeType?: string;
  }>;
}

type LedgerTransaction = SchwabLedgerTransaction & { import_source: string | null; account_id: string | null };
type LedgerCashflow = SchwabLedgerCashflow & { import_source: string | null; account_id: string | null };

export const SCHWAB_SYNC_STATUS_KEY = 'schwab:sync_status';
const TRADER_ORIGIN = 'https://api.schwabapi.com';
const TRADER_PATHS = /^\/trader\/v1\/accounts\/(?:accountNumbers|[A-Za-z0-9]+\/transactions)$/;
const TRANSACTION_TYPES = [
  'TRADE', 'RECEIVE_AND_DELIVER', 'DIVIDEND_OR_INTEREST', 'ACH_RECEIPT', 'ACH_DISBURSEMENT', 'CASH_RECEIPT',
  'CASH_DISBURSEMENT', 'ELECTRONIC_FUND', 'WIRE_OUT', 'WIRE_IN', 'JOURNAL', 'MEMORANDUM', 'MARGIN_CALL',
  'MONEY_MARKET', 'SMA_ADJUSTMENT',
];
const SECURITY_TYPES = new Set(['EQUITY', 'ETF', 'COLLECTIVE_INVESTMENT', 'MUTUAL_FUND']);
const MAX_RESULTS = 3000; // Schwab truncates a longer answer.
const MAX_WINDOW_DAYS = 360; // Schwab refuses more than a year.
const OVERLAP_DAYS = 30;
const ISSUE_KEEP_DAYS = 90;
const DAY_MS = 86_400_000;

/** The ledger or the answer needs a person; nothing was written. */
class SyncStopped extends Error {}

export function assertSchwabTraderUrl(url: URL): URL {
  if (url.origin !== TRADER_ORIGIN || !TRADER_PATHS.test(url.pathname)) {
    throw new Error('blocked_schwab_endpoint: only the account list and transactions can be read');
  }
  return url;
}

export class SchwabTraderClient extends SchwabMarketDataClient {
  accountNumbers(): Promise<Array<{ accountNumber: string; hashValue: string }>> {
    return this.requestWithAuth(assertSchwabTraderUrl(new URL('/trader/v1/accounts/accountNumbers', TRADER_ORIGIN)), true);
  }

  transactions(accountHash: string, start: Date, end: Date): Promise<SchwabTransaction[]> {
    const url = new URL(`/trader/v1/accounts/${accountHash}/transactions`, TRADER_ORIGIN);
    url.search = new URLSearchParams({
      startDate: start.toISOString(), endDate: end.toISOString(), types: TRANSACTION_TYPES.join(','),
    }).toString();
    return this.requestWithAuth(assertSchwabTraderUrl(url), true);
  }
}

/** Midnight UTC is a bare date; any other time is an instant. */
function transactionDate(row: SchwabTransaction): string {
  const value = row.tradeDate ?? row.time ?? '';
  if (/T00:00:00(?:\.0+)?(?:Z|\+00:?00)$/.test(value)) return value.slice(0, 10);
  const instant = new Date(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(instant.getTime()) ? '' : isoDateInNewYork(instant);
}

function decimal(value: number): string {
  return value.toFixed(10).replace(/\.?0+$/, '');
}

function cashAction(row: SchwabTransaction, amount: number): string | null {
  const description = row.description ?? '';
  switch (row.type) {
    case 'DIVIDEND_OR_INTEREST':
      if (amount > 0) return /interest/i.test(description) ? 'Bank Interest' : 'Cash Dividend';
      return /\btax\b|withh|\bnra\b/i.test(description) ? 'NRA Tax Adj' : null;
    case 'ACH_RECEIPT':
    case 'CASH_RECEIPT':
      return amount > 0 ? 'MoneyLink Transfer' : null;
    case 'ACH_DISBURSEMENT':
    case 'CASH_DISBURSEMENT':
      return amount < 0 ? 'MoneyLink Transfer' : null;
    case 'ELECTRONIC_FUND':
      return 'MoneyLink Transfer';
    case 'WIRE_IN':
      return amount > 0 ? 'Wire Received' : null;
    case 'WIRE_OUT':
      return amount < 0 ? 'Wire Sent' : null;
    default:
      return null;
  }
}

/** The CSV cells of one transaction, null when it moves nothing, or why it cannot be booked. */
function csvCells(row: SchwabTransaction): string[] | null | string {
  const amount = row.netAmount ?? 0;
  const items = row.transferItems ?? [];
  const securities = items.filter((item) => !item.feeType && item.instrument?.assetType !== 'CURRENCY' && (item.amount ?? 0) !== 0);
  const [year, month, day] = transactionDate(row).split('-');
  const date = `${month}/${day}/${year}`;
  if (row.type === 'TRADE') {
    const [item] = securities;
    if (securities.length !== 1 || !SECURITY_TYPES.has(item.instrument?.assetType ?? '')) return '不是单只股票或基金的买卖';
    const fees = items.filter((entry) => entry.feeType)
      .reduce((sum, entry) => sum + Math.max(Math.abs(entry.cost ?? 0), Math.abs(entry.amount ?? 0)), 0);
    return [
      date, item.amount! > 0 ? 'Buy' : 'Sell', item.instrument?.symbol ?? '', item.instrument?.description ?? row.description ?? '',
      decimal(Math.abs(item.amount!)), item.price === undefined ? '' : decimal(item.price), decimal(fees), decimal(amount),
    ];
  }
  if (amount === 0) return securities.length === 0 ? null : '证券转入、转出或拆股';
  const action = cashAction(row, amount);
  if (!action) return '无法判断资金类型';
  const symbol = items.find((item) => item.instrument?.assetType !== 'CURRENCY')?.instrument?.symbol ?? '';
  return [date, action, symbol, row.description ?? '', '', '', '', decimal(amount)];
}

/** Settled transactions as ledger rows, through the CSV importer's own rules. */
export function schwabTransactionsToLedger(transactions: SchwabTransaction[]): { items: LedgerItem[]; issues: SchwabSyncIssue[] } {
  const issues: SchwabSyncIssue[] = [];
  const booked: SchwabTransaction[] = [];
  const lines = [['Date', 'Action', 'Symbol', 'Description', 'Quantity', 'Price', 'Fees & Comm', 'Amount']];
  const issue = (row: SchwabTransaction, reason: string) => issues.push({
    id: String(row.activityId ?? `${row.tradeDate}|${row.type}|${row.netAmount}`),
    date: transactionDate(row), type: row.type ?? '', description: row.description ?? '', reason,
  });
  const settled = transactions.filter((row) => row.status === undefined || row.status === 'VALID')
    .sort((left, right) => (left.time ?? left.tradeDate ?? '').localeCompare(right.time ?? right.tradeDate ?? ''));
  for (const row of settled) {
    const cells = csvCells(row);
    if (cells === null) continue;
    if (typeof cells === 'string') {
      issue(row, cells);
      continue;
    }
    lines.push(cells.map((cell) => cell.replace(/["\s]+/g, ' ').trim()));
    booked.push(row);
  }
  if (booked.length === 0) return { items: [], issues };
  const parsed = schwabLedgerImportAdapter.parse({ text: lines.map((cells) => cells.join('\t')).join('\n') });
  const items: LedgerItem[] = [];
  for (const row of parsed.rows) {
    if (row.item) items.push(row.item);
    else issue(booked[row.source_index - 2], row.reason ?? '无法识别');
  }
  return { items, issues };
}

function serviceHeaders(env: SchwabSyncEnv): Record<string, string> {
  return {
    'content-type': 'application/json',
    apikey: env.SUPABASE_SERVICE_ROLE_KEY!,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY!}`,
  };
}

function restGet<T>(env: SchwabSyncEnv, path: string): Promise<T[]> {
  return fetchAllRows<T>(async (from, to) => {
    const response = await fetch(`${env.SUPABASE_URL!}/rest/v1/${path}&limit=${to - from + 1}&offset=${from}`, { headers: serviceHeaders(env) });
    if (!response.ok) throw new Error(`读取账本失败（${response.status}）`);
    return (await response.json()) as T[];
  });
}

async function syncOwnerLedger(env: SchwabSyncEnv, now: Date): Promise<{ added: number; issues: SchwabSyncIssue[] }> {
  const owner = env.SCHWAB_OWNER_USER_ID!;
  const [accounts, transactions, cashflows] = await Promise.all([
    restGet<{ id: string; broker: string }>(env, `accounts?select=id,broker&user_id=eq.${owner}&order=id.asc`),
    restGet<LedgerTransaction>(env, `transactions?select=trade_date,side,ticker,shares,price,fees_usd,settled_amount_usd,import_key,import_source,account_id&user_id=eq.${owner}&order=trade_date.asc,id.asc`),
    restGet<LedgerCashflow>(env, `cashflows?select=effective_date,usd_in_date,cashflow_kind,ticker,usd_amount,import_key,import_source,account_id&user_id=eq.${owner}&order=effective_date.asc,id.asc`),
  ]);
  // Manual rows count unless they belong to another broker's account.
  const otherAccounts = new Set(accounts.filter((account) => account.broker !== 'schwab').map((account) => account.id));
  const isSchwab = (row: { import_source: string | null; account_id: string | null }) =>
    row.import_source === 'schwab' || (row.import_source === null && !otherAccounts.has(row.account_id ?? ''));
  const imported = schwabLedgerRows(
    transactions.filter((row) => row.import_source === 'schwab'),
    cashflows.filter((row) => row.import_source === 'schwab'),
  );
  const lastDate = imported.reduce((latest, row) => (row.date > latest ? row.date : latest), '');
  if (!lastDate) throw new SyncStopped('账本里还没有嘉信记录。请先导入一次嘉信 CSV，之后由自动同步接上。');

  const start = new Date(Date.parse(lastDate) - OVERLAP_DAYS * DAY_MS);
  if (now.getTime() - start.getTime() > MAX_WINDOW_DAYS * DAY_MS) {
    throw new SyncStopped(`账本里最近的嘉信记录是 ${lastDate}，超出接口一次能查的范围。请先导入较新的嘉信 CSV。`);
  }

  const client = new SchwabTraderClient(env);
  const numbers = await client.accountNumbers();
  const last4 = env.SCHWAB_ACCOUNT_LAST4?.trim();
  const selected = last4 ? numbers.filter((account) => account.accountNumber.endsWith(last4)) : numbers;
  if (selected.length !== 1) {
    throw new SyncStopped(`嘉信登录下匹配到 ${selected.length} 个账户，需要用 SCHWAB_ACCOUNT_LAST4 指定一个。`);
  }
  const answer = await client.transactions(selected[0].hashValue, start, now);
  if (answer.length >= MAX_RESULTS) throw new SyncStopped('嘉信返回的记录达到上限，可能不完整。请先导入较新的嘉信 CSV。');

  const { items, issues } = schwabTransactionsToLedger(answer);
  const rows = items.map(schwabItemRow);
  const known = matchSchwabRows(rows, imported);
  if (known.present.size === 0) {
    throw new SyncStopped('嘉信返回的记录和账本里已有的嘉信记录一笔都对不上，可能是账户不同或格式有变。');
  }
  const { present, conflicts } = matchSchwabRows(rows, schwabLedgerRows(
    transactions.filter(isSchwab),
    // A manual CNY transfer is replaced by, not equal to, a broker deposit.
    cashflows.filter((row) => isSchwab(row) && row.cashflow_kind !== 'fx_transfer'),
  ));
  if (conflicts.length > 0) {
    const [{ incoming, ledger }] = conflicts;
    throw new SyncStopped(`有 ${conflicts.length} 笔和账本相似但不一致，例如嘉信 ${incoming.date} ${incoming.ticker || incoming.kind} ${incoming.amount}，账本 ${ledger.date} ${ledger.ticker || ledger.kind} ${ledger.amount}。`);
  }

  // Older unbookable rows were already seen when the CSV was imported.
  const newIssues = issues.filter((row) => row.date >= lastDate);
  const fresh = items.filter((_, index) => !present.has(index));
  if (fresh.length === 0) return { added: 0, issues: newIssues };
  const response = await fetch(`${env.SUPABASE_URL!}/rest/v1/rpc/sync_schwab_ledger`, {
    method: 'POST',
    headers: serviceHeaders(env),
    body: JSON.stringify({
      p_user_id: owner,
      p_trades: fresh.filter((item) => 'side' in item),
      p_cash_events: fresh.filter((item) => 'event_type' in item),
    }),
  });
  if (!response.ok) throw new Error(`写入账本失败（${response.status}）：${await response.text()}`);
  return { added: ((await response.json()) as { added: number }).added, issues: newIssues };
}

export async function readSchwabSyncStatus(env: SchwabSyncEnv): Promise<SchwabSyncStatus | null> {
  return (await env.SCHWAB_TOKEN_STORE?.get(SCHWAB_SYNC_STATUS_KEY, 'json') as SchwabSyncStatus | null | undefined) ?? null;
}

function failureMessage(error: unknown): string {
  const message = String(sanitizeForLog(error instanceof Error ? error.message : String(error)));
  if (/^schwab_forbidden/.test(message)) return '嘉信拒绝了账户接口。请确认应用已开通 Accounts and Trading Production，并重新授权。';
  if (/^schwab_token_error 40[01]|invalid_grant|expired|revoked|unsupported_token_type|refresh_token_missing/i.test(message)) return '嘉信授权已过期，请重新授权。漏掉的记录会自动补上。';
  return message;
}

/** Runs one sync and records its outcome; it never throws, so the price sync after it still runs. */
export async function runSchwabSync(env: SchwabSyncEnv, now = new Date()): Promise<SchwabSyncStatus | null> {
  if (!env.SCHWAB_OWNER_USER_ID || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY || !env.SCHWAB_TOKEN_STORE) return null;
  const previous = await readSchwabSyncStatus(env).catch(() => null);
  const ranAt = now.toISOString();
  let status: SchwabSyncStatus;
  try {
    const { added, issues } = await syncOwnerLedger(env, now);
    // Unbooked rows stay listed after they leave the sync window.
    const oldest = new Date(now.getTime() - ISSUE_KEEP_DAYS * DAY_MS).toISOString().slice(0, 10);
    const kept = new Map([...(previous?.issues ?? []), ...issues].filter((row) => row.date >= oldest).map((row) => [row.id, row]));
    status = { state: 'ok', ranAt, lastSuccessAt: ranAt, message: added > 0 ? `写入 ${added} 笔` : '没有新记录', added, issues: [...kept.values()] };
  } catch (error) {
    status = {
      state: error instanceof SyncStopped ? 'stopped' : 'error',
      ranAt,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
      message: failureMessage(error),
      added: 0,
      issues: previous?.issues ?? [],
    };
  }
  await env.SCHWAB_TOKEN_STORE.put(SCHWAB_SYNC_STATUS_KEY, JSON.stringify(status))
    .catch((error) => console.error('[schwab-sync] status not stored', error));
  return status;
}
