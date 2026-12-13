import { getUsMarketSession, type UsMarketSessionKey } from './marketClock.ts';
import {
  apiLimitConfigFromEnv,
  rateLimited,
  splitIntoBatches,
  type ApiEndpoint,
} from '@/lib/apiRateLimit';
import { normalizeSymbol, normalizeSymbols } from '@/lib/symbols';

export type QuoteSource = 'schwab' | 'yahoo';

export interface QuoteMeta {
  source: QuoteSource;
  price: number | null;
  currency?: string;
  asOf?: string;
  fetchedAt: string;
  realtime?: boolean;
  delayMinutes?: number;
  fallback?: boolean;
  providerLabel?: string;
}

export interface Quote extends QuoteMeta {
  ticker: string;
  displayPrice?: number | null;
  prevClose: number | null;
  change: number | null;
  changePct: number | null;
  regularPrice?: number | null;
  preMarketPrice?: number | null;
  preMarketChange?: number | null;
  preMarketChangePct?: number | null;
  postMarketPrice?: number | null;
  postMarketChange?: number | null;
  postMarketChangePct?: number | null;
  session?: UsMarketSessionKey | 'unknown';
  sessionLabel?: string;
  isExtended?: boolean;
  marketState: string | null;
  cachedAt?: string;
}

export type NormalizedQuote = Quote;

export interface HistorySeries {
  ticker: string;
  points: Array<{ date: string; close: number; adjustedClose?: number }>;
}

export interface HistoryProgress {
  total: number;
  completed: number;
  remaining: number;
  currentTicker: string | null;
  limit: number;
}

export interface HistoryResponse {
  series: HistorySeries[];
  progress?: HistoryProgress;
  hasMore?: boolean;
  nextCursor?: string | null;
}

export interface SymbolSearchResult {
  symbol: string;
  name: string;
  exchange?: string | null;
  type?: string | null;
}

export const WORKER_BASE = import.meta.env.VITE_QUOTE_WORKER_URL?.replace(/\/$/, '') ?? '';
export const API_LIMIT_CONFIG = apiLimitConfigFromEnv(import.meta.env);
const QUOTE_REQUEST_TIMEOUT_MS = 12_000;
const quoteInflight = new Map<string, Promise<Quote[]>>();

export { getUsMarketSession, type UsMarketSession, type UsMarketSessionKey } from './marketClock.ts';

export async function fetchQuotes(symbols: string[]): Promise<Quote[]> {
  if (!WORKER_BASE) {
    if (import.meta.env.DEV) console.warn('[quote] VITE_QUOTE_WORKER_URL missing — quotes unavailable');
    return [];
  }
  const normalized = normalizeSymbols(symbols);
  if (normalized.length === 0) return [];
  const key = normalized.join(',');
  const existing = quoteInflight.get(key);
  if (existing) return existing;

  const request = fetchQuoteBatches(normalized).finally(() => quoteInflight.delete(key));
  quoteInflight.set(key, request);
  return request;
}

async function fetchQuoteBatches(symbols: string[]): Promise<Quote[]> {
  const batches = splitIntoBatches(symbols, API_LIMIT_CONFIG.maxSymbolsPerQuoteRequest);
  const results: Quote[] = [];
  for (const batch of batches) {
    results.push(...await limitedFetchJson<{ quotes: Quote[] }>('quote', quoteUrl(batch)).then((data) => data.quotes ?? []));
  }
  return results;
}

function quoteUrl(symbols: string[]) {
  return `${WORKER_BASE}/api/market/quotes?symbols=${encodeURIComponent(symbols.join(','))}`;
}

async function limitedFetchJson<T>(endpoint: ApiEndpoint, url: string): Promise<T> {
  try {
    const r = await rateLimited(endpoint, () => fetch(url, { signal: AbortSignal.timeout(QUOTE_REQUEST_TIMEOUT_MS) }), API_LIMIT_CONFIG);
    if (!r.ok) throw new Error(`${endpoint} http ${r.status}`);
    return (await r.json()) as T;
  } catch (err) {
    if (import.meta.env.DEV) console.warn('[quote] fetch failed:', err);
    throw err;
  }
}

export async function fetchCurrentExchangeRate(): Promise<number | null> {
  const [quote] = await fetchQuotes(['USDCNY=X']);
  return quote?.price ?? quote?.displayPrice ?? quote?.regularPrice ?? null;
}

export async function fetchChart(symbol: string, range = '1y', interval = '1d') {
  if (!WORKER_BASE) return null;
  const includePrePost = range === '1d' || interval.endsWith('m');
  const url = `${WORKER_BASE}/api/chart?symbol=${encodeURIComponent(normalizeSymbol(symbol))}&range=${range}&interval=${interval}&prepost=${includePrePost ? '1' : '0'}`;
  const r = await rateLimited('chart', () => fetch(url), API_LIMIT_CONFIG);
  if (!r.ok) throw new Error(`chart http ${r.status}`);
  return r.json();
}

export async function searchSymbols(query: string): Promise<SymbolSearchResult[]> {
  if (!WORKER_BASE) return [];
  const q = query.trim();
  if (q.length < 1) return [];
  const r = await rateLimited('search', () => fetch(`${WORKER_BASE}/api/search?q=${encodeURIComponent(q)}`), API_LIMIT_CONFIG);
  if (!r.ok) throw new Error(`search http ${r.status}`);
  const data = (await r.json()) as { results?: SymbolSearchResult[] };
  return data.results ?? [];
}

interface HistoryOptions {
  persist?: 'sync';
  startDate?: string | null;
  endDate?: string | null;
  startDates?: Record<string, string | null | undefined>;
  endDates?: Record<string, string | null | undefined>;
  calendarSymbol?: string | null;
  cursor?: string | number | null;
  limit?: number;
}

export async function fetchHistory(
  symbols: string[],
  range = '10y',
  options?: HistoryOptions,
): Promise<HistorySeries[]> {
  const data = await fetchHistoryPage(symbols, range, options);
  return data.series;
}

export async function fetchHistoryPage(
  symbols: string[],
  range = '10y',
  options?: HistoryOptions,
): Promise<HistoryResponse> {
  if (!WORKER_BASE) return { series: [], hasMore: false, nextCursor: null };
  const normalized = normalizeSymbols(symbols);
  if (normalized.length === 0) return { series: [], hasMore: false, nextCursor: null };
  const params = new URLSearchParams({ symbols: normalized.join(','), range });
  if (options?.persist === 'sync') params.set('persist', 'sync');
  if (options?.startDate) params.set('startDate', options.startDate);
  if (options?.endDate) params.set('endDate', options.endDate);
  if (options?.calendarSymbol) params.set('calendarSymbol', normalizeSymbol(options.calendarSymbol));
  if (options?.cursor != null) params.set('cursor', String(options.cursor));
  if (options?.limit != null) params.set('limit', String(options.limit));
  const startDates = serializeDateMap(options?.startDates);
  const endDates = serializeDateMap(options?.endDates);
  if (startDates) params.set('startDates', startDates);
  if (endDates) params.set('endDates', endDates);
  const url = `${WORKER_BASE}/api/history?${params.toString()}`;
  const r = await rateLimited('history', () => fetch(url), API_LIMIT_CONFIG);
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    const msg = (body as { message?: string }).message ?? `http ${r.status}`;
    throw new Error(msg);
  }
  const data = (await r.json()) as HistoryResponse;
  return {
    ...data,
    series: data.series ?? [],
    hasMore: !!data.hasMore,
    nextCursor: data.nextCursor ?? null,
  };
}

function serializeDateMap(input?: Record<string, string | null | undefined>): string {
  if (!input) return '';
  return Object.entries(input)
    .flatMap(([symbol, date]) => {
      const normalized = normalizeSymbol(symbol);
      return normalized && date ? [`${normalized}:${date}`] : [];
    })
    .join(',');
}

/** Heuristic: is the US market currently open (regular hours)? Uses ET (NYC) wall-clock. */
export function isUsMarketOpen(now = new Date()): boolean {
  return getUsMarketSession(now).isRegular;
}

export function isUsMarketDataActive(now = new Date()): boolean {
  return getUsMarketSession(now).isTrading;
}
