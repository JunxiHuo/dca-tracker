import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { isMissingRpc } from '@/lib/rpcErrors';
import type { Database, PerformanceHistory, PortfolioHistory, SharedHistory } from '@/lib/database.types';
import { normalizeSymbol } from '@/lib/symbols';
import { LOCAL_MODE } from '@/lib/localMode';
import { summarizeCashflows } from '@/lib/calc/cashflows';
import { SHARE_TOKEN } from '@/lib/shareSession';
import { fetchSharedLedger } from '@/lib/sharedLedger';
import { fetchAllRows } from '@/lib/priceBackfill';
import { getLocalData } from '@/lib/localData';

type TxnRow = Database['public']['Tables']['transactions']['Row'];
type CashRow = Database['public']['Tables']['cashflows']['Row'];
type SettingsRow = Database['public']['Tables']['settings']['Row'];
type AccountRow = Database['public']['Tables']['accounts']['Row'];
const CORE_REQUEST_TIMEOUT_MS = 12_000;

/**
 * Broker accounts (migration 0058). Before that migration is applied the
 * table does not exist; the ledger then simply has no account dimension.
 */
export function useAccounts() {
  return useQuery<AccountRow[]>({
    queryKey: ['accounts'],
    queryFn: async () => {
      if (LOCAL_MODE) return [];
      if (SHARE_TOKEN) return (await fetchSharedLedger()).accounts;
      const { data, error } = await supabase.from('accounts').select('*').order('created_at');
      if (error) {
        if (error.code === '42P01' || error.code === 'PGRST205' || /accounts/.test(error.message ?? '')) return [];
        throw error;
      }
      return data ?? [];
    },
    staleTime: 5 * 60_000,
  });
}

export function useTransactions() {
  return useQuery<TxnRow[]>({
    queryKey: ['transactions'],
    queryFn: async () => {
      if (LOCAL_MODE) {
        return [...getLocalData().localTransactions].sort((a, b) => b.trade_date.localeCompare(a.trade_date) || b.created_at.localeCompare(a.created_at));
      }
      if (SHARE_TOKEN) return (await fetchSharedLedger()).transactions;
      return fetchAllRows<TxnRow>(async (from, to) => {
        const { data, error } = await supabase
          .from('transactions')
          .select('*')
          .order('trade_date', { ascending: false })
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to)
          .abortSignal(AbortSignal.timeout(CORE_REQUEST_TIMEOUT_MS));
        if (error) throw error;
        return data ?? [];
      });
    },
  });
}

export function useCashflows() {
  return useQuery<CashRow[]>({
    queryKey: ['cashflows'],
    queryFn: async () => {
      if (LOCAL_MODE) return [...getLocalData().localCashflows].sort((a, b) => b.cny_out_date.localeCompare(a.cny_out_date));
      if (SHARE_TOKEN) return (await fetchSharedLedger()).cashflows;
      return fetchAllRows<CashRow>(async (from, to) => {
        const { data, error } = await supabase
          .from('cashflows')
          .select('*')
          .order('cny_out_date', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to)
          .abortSignal(AbortSignal.timeout(CORE_REQUEST_TIMEOUT_MS));
        if (error) throw error;
        return data ?? [];
      });
    },
  });
}

export function useSettings() {
  return useQuery<SettingsRow | null>({
    queryKey: ['settings'],
    queryFn: async () => {
      if (LOCAL_MODE) return getLocalData().localSettings;
      if (SHARE_TOKEN) return (await fetchSharedLedger()).settings;
      const { data, error } = await supabase.from('settings').select('*').abortSignal(AbortSignal.timeout(CORE_REQUEST_TIMEOUT_MS)).maybeSingle();
      if (error) throw error;
      return data;
    },
  });
}

export function usePortfolioHistory(benchmark?: string) {
  const normalizedBenchmark = normalizeSymbol(benchmark ?? '') || undefined;
  return useQuery<PortfolioHistory | null>({
    queryKey: ['portfolio_history', normalizedBenchmark ?? 'default'],
    queryFn: async () => {
      if (LOCAL_MODE) return getLocalData().localPortfolioHistory;
      if (SHARE_TOKEN) {
        // A visitor has no session, so read the owner's cached share curve.
        const shared = await supabase.rpc('shared_performance_history', { p_token: SHARE_TOKEN });
        if (shared.error) throw shared.error;
        const history = shared.data as SharedHistory | { error: string } | null;
        return history && !('error' in history) ? normalizeHistory(history) : null;
      }
      const performance = await rpcPerformanceHistory(normalizedBenchmark);
      if (!performance.error && performance.data && !('error' in performance.data)) {
        return normalizeHistory(performance.data as PerformanceHistory);
      }

      const legacy = await supabase.rpc('portfolio_history');
      if (!legacy.error && legacy.data && !('error' in legacy.data)) {
        return normalizeHistory(legacy.data as PortfolioHistory);
      }

      const { data: links } = await supabase
        .from('share_links')
        .select('token')
        .eq('revoked', false)
        .order('created_at', { ascending: false })
        .limit(1);
      const token = links?.[0]?.token;
      if (!token) {
        if (performance.error && !isMissingRpc(performance.error)) throw performance.error;
        if (legacy.error && !isMissingRpc(legacy.error)) throw legacy.error;
        return null;
      }

      const sharedPerformance = await supabase.rpc('shared_performance_history', { p_token: token });
      if (!sharedPerformance.error && sharedPerformance.data && !('error' in sharedPerformance.data)) {
        return normalizeHistory(sharedPerformance.data as SharedHistory);
      }

      const sharedLegacy = await supabase.rpc('shared_history', { p_token: token });
      if (sharedLegacy.error && !isMissingRpc(sharedLegacy.error)) throw sharedLegacy.error;
      const shared = sharedLegacy.data as SharedHistory | { error: string } | null;
      if (!shared || 'error' in shared) return null;
      return normalizeHistory(shared);
    },
    staleTime: 5 * 60 * 1000,
    placeholderData: (previous) => previous,
    refetchOnWindowFocus: false,
  });
}

async function rpcPerformanceHistory(benchmark?: string) {
  if (benchmark) {
    const withBenchmark = await supabase.rpc('performance_history', { p_benchmark: benchmark });
    if (!withBenchmark.error || !isMissingRpc(withBenchmark.error)) return withBenchmark;
  }
  return supabase.rpc('performance_history');
}

function normalizeHistory(history: PerformanceHistory | PortfolioHistory | SharedHistory): PortfolioHistory {
  return {
    generated_at: history.generated_at,
    benchmark: history.benchmark,
    method: history.method,
    price_basis: history.price_basis,
    flow_basis: history.flow_basis,
    date_basis: history.date_basis,
    trading_calendar: history.trading_calendar,
    trading_date_timezone: history.trading_date_timezone,
    excluded_non_trading_days: history.excluded_non_trading_days,
    dirty: history.dirty,
    series: (history.series ?? []).map((p) => {
      const row = p as PortfolioHistory['series'][number];
      return {
        date: p.date,
        trading_date: row.trading_date ?? p.date,
        as_of_timestamp: row.as_of_timestamp ?? null,
        is_provisional: !!row.is_provisional,
        invested: Number(row.invested) || 0,
        cost_basis: Number(row.cost_basis) || 0,
        nav_user: Number(row.nav_user) || 0,
        nav_spy: Number(row.nav_spy) || 0,
        return_pct_user: Number(p.return_pct_user) || 0,
        return_pct_spy: Number(p.return_pct_spy) || 0,
        pnl_user: Number(row.pnl_user) || 0,
        pnl_spy: Number(row.pnl_spy) || 0,
        txns: Array.isArray(row.txns) ? row.txns : [],
      };
    }),
  };
}

export function useExchangeLoss() {
  const cashflows = useCashflows();
  const summary = summarizeCashflows(
    (cashflows.data ?? []).filter((row) => row.cashflow_kind !== 'stock_allocation'),
  );
  return {
    ...cashflows,
    ...summary,
  };
}
