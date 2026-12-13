import { memo, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, PlusCircle, Search, X } from '@/components/icons';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { DEFAULT_TXN_SORT, sortLedgerRows, TxnList, TxnListSkeleton, type TxnSort } from '@/components/TxnList';
import { useCashflows, useTransactions } from '@/hooks/usePortfolio';
import { Card } from '@/components/ui/card';
import { StatusBadge } from '@/components/StatusBadge';
import type { CashflowRow } from '@/lib/database.types';
import { cashEventChip } from '@/lib/ledgerEvents';
import { changeColor, shortDate, signedUsd } from '@/lib/format';
import { transactionCashAmount } from '@/lib/calc/transactionAmounts';
import { cn } from '@/lib/utils';

const PAGE_SIZE = 50;

const SIDES = [
  { value: 'buy', label: '买入' },
  { value: 'sell', label: '卖出' },
] as const;

/** Cash event filters; imported FX legs and daily FX P&L share one entry. */
const CASH_TYPES = [
  { value: 'broker_deposit', label: '入金', kinds: ['broker_deposit'] },
  { value: 'broker_withdrawal', label: '出金', kinds: ['broker_withdrawal'] },
  { value: 'dividend', label: '股息', kinds: ['dividend'] },
  { value: 'interest', label: '利息', kinds: ['interest'] },
  { value: 'tax_fee', label: '税款 / 费用', kinds: ['tax', 'fee'] },
  { value: 'fx', label: '换汇', kinds: ['fx_conversion', 'fx_transfer'] },
  { value: 'stock_allocation', label: '个股划转', kinds: ['stock_allocation'] },
] as const;
type CashType = (typeof CASH_TYPES)[number]['value'];

const KINDS = [
  { value: 'dca', label: '定投' },
  { value: 'lumpsum', label: '建仓' },
] as const;

type Side = (typeof SIDES)[number]['value'];
type Kind = (typeof KINDS)[number]['value'];

export function TransactionsAllPage() {
  const { data: txns = [], isPending: loadingTrades } = useTransactions();
  const { data: cashRows = [], isPending: loadingCash } = useCashflows();
  const [q, setQ] = useState('');
  const [sides, setSides] = useState<ReadonlySet<Side>>(() => new Set());
  const [cashTypes, setCashTypes] = useState<ReadonlySet<CashType>>(() => new Set());
  const [kinds, setKinds] = useState<ReadonlySet<Kind>>(() => new Set());
  const [tickers, setTickers] = useState<ReadonlySet<string>>(() => new Set());
  const [notesOnly, setNotesOnly] = useState(false);
  const [sort, setSort] = useState<TxnSort>(DEFAULT_TXN_SORT);
  const [page, setPage] = useState(1);

  const activeCount = sides.size + cashTypes.size + kinds.size + tickers.size + (notesOnly ? 1 : 0);
  // A type filter that names only cash kinds hides trades, and vice versa.
  const showTrades = cashTypes.size === 0 || sides.size > 0;
  const showCash = (sides.size === 0 || cashTypes.size > 0) && kinds.size === 0;

  const needle = q.trim().toLowerCase();
  const allTickers = useMemo(() => [...new Set(txns.map((t) => t.ticker))].sort(), [txns]);
  const cash = useMemo(() => [...cashRows].sort((a, b) =>
    (b.effective_date ?? b.cny_out_date).localeCompare(a.effective_date ?? a.cny_out_date)), [cashRows]);

  // Format amounts and normalize text once per data change, not on each keystroke.
  const cashText = useMemo(() => cash.map((row) => [
    row.effective_date ?? row.cny_out_date, row.ticker, row.note, row.source_description,
    cashEventChip(row.cashflow_kind).label, Number(row.usd_amount ?? 0).toFixed(2),
  ].join(' ').toLowerCase()), [cash]);
  const tradeText = useMemo(() => txns.map((t) => [
    t.ticker, t.trade_date, t.note, transactionCashAmount(t).toFixed(2),
    Number(t.price).toFixed(2), Number(t.shares).toFixed(4),
  ].join(' ').toLowerCase()), [txns]);

  const filteredCash = useMemo(() => {
    if (!showCash) return [];
    const allowed = new Set<string>(CASH_TYPES.filter((type) => cashTypes.has(type.value)).flatMap((type) => type.kinds));
    return cash.filter((row, i) =>
      (!allowed.size || allowed.has(row.cashflow_kind))
      && (!tickers.size || (row.ticker && tickers.has(row.ticker)))
      && (!notesOnly || row.note?.trim())
      && (!needle || cashText[i].includes(needle)));
  }, [cash, cashText, showCash, cashTypes, tickers, notesOnly, needle]);

  const filtered = useMemo(() => {
    if (!showTrades) return [];
    return txns.filter((t, i) =>
      (!sides.size || sides.has(t.side)) && (!kinds.size || kinds.has(t.kind))
      && (!tickers.size || tickers.has(t.ticker)) && (!notesOnly || t.note?.trim())
      && (!needle || tradeText[i].includes(needle)));
  }, [txns, tradeText, needle, sides, kinds, tickers, notesOnly, showTrades]);

  // Sort the whole filtered set, then paginate: a header must not reorder
  // only the rows that happen to be on screen.
  const ordered = useMemo(() => sortLedgerRows(filtered, sort), [filtered, sort]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount);
  const pageStart = filtered.length === 0 ? 0 : (safePage - 1) * PAGE_SIZE;
  const pageEnd = Math.min(pageStart + PAGE_SIZE, filtered.length);
  const pageRows = useMemo(() => ordered.slice(pageStart, pageEnd), [ordered, pageStart, pageEnd]);

  function choice<T extends string>(value: T, label: string, selected: ReadonlySet<T>, update: (set: Set<T>) => void) {
    return (
      <DropdownMenuCheckboxItem
        key={value}
        checked={selected.has(value)}
        onSelect={(event) => event.preventDefault()}
        onCheckedChange={(checked) => {
          const next = new Set(selected);
          if (checked) next.add(value);
          else next.delete(value);
          update(next);
          setPage(1);
        }}
      >
        {label}
      </DropdownMenuCheckboxItem>
    );
  }

  const pager = <PaginationControls page={safePage} pageCount={pageCount} onChange={setPage} />;
  return (
    <div className="workbench-page max-w-5xl space-y-3">
      <header className="workbench-intro">
        <p className="workbench-lede">搜索、筛选并核对每一笔已入账的交易与现金事件。</p>
      </header>

      {/* Toolbar row: search on the left, add-a-filter chips beside it. */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative min-w-0 flex-1 sm:max-w-[320px]">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            aria-label="搜索交易与现金事件"
            value={q}
            onChange={(e) => { setQ(e.target.value); setPage(1); }}
            placeholder="搜索：股票 / 日期 / 金额 / 备注"
            className="h-9 pl-9"
          />
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <FilterChip label="类型" count={sides.size + cashTypes.size}>
            <DropdownMenuLabel>交易</DropdownMenuLabel>
            {SIDES.map(({ value, label }) => choice(value, label, sides, setSides))}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>现金事件</DropdownMenuLabel>
            {CASH_TYPES.map(({ value, label }) => choice(value, label, cashTypes, setCashTypes))}
          </FilterChip>

          <FilterChip label="策略" count={kinds.size + (notesOnly ? 1 : 0)}>
            <DropdownMenuLabel>建仓方式</DropdownMenuLabel>
            {KINDS.map(({ value, label }) => choice(value, label, kinds, setKinds))}
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem
              checked={notesOnly}
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={() => { setNotesOnly((value) => !value); setPage(1); }}
            >
              仅带备注
            </DropdownMenuCheckboxItem>
          </FilterChip>

          <FilterChip label="标的" count={tickers.size}>
            <DropdownMenuLabel>标的</DropdownMenuLabel>
            <div className="max-h-64 overflow-y-auto">
              {allTickers.map((ticker) => choice(ticker, ticker, tickers, setTickers))}
            </div>
          </FilterChip>

          {activeCount > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 gap-1 px-2 text-xs text-muted-foreground"
              onClick={() => {
                setSides(new Set());
                setCashTypes(new Set());
                setKinds(new Set());
                setTickers(new Set());
                setNotesOnly(false);
                setPage(1);
              }}
            >
              <X className="h-3.5 w-3.5" />
              清除筛选
            </Button>
          )}
        </div>
      </div>

      {showTrades && loadingTrades && <div className="min-h-screen"><TxnListSkeleton /></div>}
      {showTrades && !loadingTrades && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <p className="tnum" aria-live="polite">
              {filtered.length === 0 ? '0' : `${pageStart + 1}-${pageEnd}`} / {filtered.length} 条
              {filtered.length !== txns.length && <span> · 全部 {txns.length} 条</span>}
            </p>
            {pager}
          </div>
          <TxnList rows={pageRows} emptyText="没有匹配的交易" sort={sort} onSortChange={setSort} />
          {pageCount > 1 && <div className="flex justify-end">{pager}</div>}
        </>
      )}

      {showCash && !loadingCash && (
        <section aria-labelledby="cash-events-title" className="space-y-2 pt-2">
          <h2 id="cash-events-title" className="text-sm font-semibold">
            现金事件 <span className="font-normal text-muted-foreground tnum">{filteredCash.length} 条</span>
          </h2>
          {filteredCash.length === 0 ? (
            <p className="text-xs text-muted-foreground">没有匹配的现金事件。</p>
          ) : (
            <Card className="divide-y divide-border overflow-hidden p-0">
              {filteredCash.map((row) => <CashEvent key={row.id} row={row} />)}
            </Card>
          )}
          <p className="text-[11px] text-muted-foreground">在「资金流水」中新增、编辑或删除现金事件。</p>
        </section>
      )}
    </div>
  );
}

const CashEvent = memo(function CashEvent({ row }: { row: CashflowRow }) {
  const chip = cashEventChip(row.cashflow_kind);
  const amount = Number(row.usd_amount ?? 0);
  const date = row.effective_date ?? row.usd_in_date ?? row.cny_out_date;
  return (
    <div className="flex items-center gap-3 px-4 py-2.5 text-sm [content-visibility:auto] [contain-intrinsic-block-size:auto_42px]">
      <span className="w-12 shrink-0 text-xs text-muted-foreground tnum">{shortDate(date)}</span>
      <StatusBadge tone={chip.tone} dot className="shrink-0 text-[10px]">{chip.label}</StatusBadge>
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
        {[row.ticker, row.source_description ?? row.note, row.import_source ? row.import_source.toUpperCase() : '手工'].filter(Boolean).join(' · ')}
      </span>
      <span className={cn('shrink-0 font-medium tnum', changeColor(amount))}>{signedUsd(amount)}</span>
    </div>
  );
});

/**
 * Reference affordance: filters read as "add a filter" chips rather than
 * labelled dropdowns, and carry their active count once set.
 */
function FilterChip({
  label,
  count,
  children,
}: {
  label: string;
  count: number;
  children: React.ReactNode;
}) {
  const active = count > 0;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={active ? `${label} 筛选，已选 ${count} 项` : `按${label}筛选`}
          className={cn(
            'inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors',
            active
              ? 'border-foreground/25 bg-surface-elevated text-foreground'
              : 'border-border bg-surface text-muted-foreground hover:text-foreground',
          )}
        >
          <PlusCircle className="h-3.5 w-3.5" />
          {label}
          {active && <span className="font-num tnum">{count}</span>}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

function PaginationControls({ page, pageCount, onChange }: {
  page: number;
  pageCount: number;
  onChange: (page: number) => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="tnum">第 {page} / {pageCount} 页 · 每页 {PAGE_SIZE} 条</span>
      <div className="flex items-center gap-1">
        <Button type="button" variant="outline" size="sm" className="h-8 px-2" disabled={page <= 1} onClick={() => onChange(page - 1)}>
          <ChevronLeft className="h-3.5 w-3.5" />
          上一页
        </Button>
        <Button type="button" variant="outline" size="sm" className="h-8 px-2" disabled={page >= pageCount} onClick={() => onChange(page + 1)}>
          下一页
          <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}
