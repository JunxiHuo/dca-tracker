import { addIsoDays } from './nyse-calendar.ts';

export type PriceMap = Map<string, Map<string, number>>;
export type PriceBounds = ReadonlyMap<string, { startDate: string; endDate: string }>;

export function symbolsNeedingBackfill(
  map: PriceMap,
  symbols: string[],
  earliestDate: string,
  todayIso: string,
  bounds?: PriceBounds,
): string[] {
  return symbols.filter((symbol) => {
    const startDate = bounds?.get(symbol)?.startDate ?? earliestDate;
    const endDate = bounds?.get(symbol)?.endDate ?? todayIso;
    const latestStart = addIsoDays(startDate, 7);
    const prices = map.get(symbol);
    if (!prices || prices.size === 0) return true;
    // Worker backfill can append an older date to the stored map. Find both
    // endpoints in one pass without assuming insertion order or sorting.
    let first: string | undefined;
    let last: string | undefined;
    for (const date of prices.keys()) {
      if (first === undefined || date < first) first = date;
      if (last === undefined || date > last) last = date;
    }
    if (first === undefined || last === undefined) return true;
    // A window of any length needs a stored price at or near its start; a series that
    // ends before the window would be carried forward at a stale close.
    return first > latestStart
      || last < addIsoDays(startDate, -4)
      || (latestStart < endDate && (prices.size < 2 || last < addIsoDays(endDate, -10)));
  });
}

export async function fetchHistoryPages<T>(
  symbols: string[],
  range: string,
  request: (params: URLSearchParams) => Promise<T>,
): Promise<T[]> {
  const pages: T[] = [];
  // Separate symbol batches also work when the Worker serves a KV hit without cursor metadata.
  for (let offset = 0; offset < symbols.length; offset += 10) {
    const params = new URLSearchParams({ symbols: symbols.slice(offset, offset + 10).join(','), range });
    pages.push(await request(params));
  }
  return pages;
}

export const SUPABASE_PAGE_SIZE = 1000;

/** Reads a range-limited query. Daily prices opt into batching after page one. */
export async function fetchAllRows<T>(
  fetchPage: (from: number, to: number) => Promise<T[]>,
  pageSize = SUPABASE_PAGE_SIZE,
  parallelPages = 1,
): Promise<T[]> {
  const read = async (from: number) => fetchPage(from, from + pageSize - 1);
  const rows = [...await read(0)];
  if (rows.length < pageSize) return rows;

  for (let from = pageSize; ; from += parallelPages * pageSize) {
    const batch = await Promise.allSettled(
      Array.from({ length: parallelPages }, (_, index) => read(from + index * pageSize)),
    );
    // Consume in offset order. Results and errors beyond the first short page
    // are speculative; the serial reader would never have reached them.
    for (const page of batch) {
      if (page.status === 'rejected') throw page.reason;
      rows.push(...page.value);
      if (page.value.length < pageSize) return rows;
    }
  }
}
