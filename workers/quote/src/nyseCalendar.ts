import { addIsoDays, isNyseTradingDay, nyseCloseMinutes } from '../../../src/lib/nyse-calendar.ts';
export { NYSE_HOLIDAYS, isNyseTradingDay } from '../../../src/lib/nyse-calendar.ts';

const NEW_YORK_CLOCK = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function isoDateInNewYork(d: Date): string {
  const parts = newYorkParts(d);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function previousNyseTradingDay(iso: string): string {
  for (let daysBack = 1; daysBack <= 14; daysBack++) {
    const candidate = addIsoDays(iso, -daysBack);
    if (isNyseTradingDay(candidate)) return candidate;
  }
  throw new Error(`could not find previous NYSE trading day within 14 days of ${iso}`);
}

/**
 * Return the most recent completed regular NYSE session using the New York
 * calendar. A quote may promote this date to a provisional daily close.
 */
export function lastCompletedNyseTradingDate(now = new Date()): string {
  const parts = newYorkParts(now);
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  if (isNyseTradingDay(today) && minutes >= nyseCloseMinutes(today).regular) return today;
  return previousNyseTradingDay(today);
}

export type UsMarketSession = 'pre_market' | 'regular' | 'after_hours' | 'overnight' | 'closed';

/** New York session windows; mirrors getUsMarketSession in src/lib/quote.ts. */
export function usMarketSessionAt(now = new Date()): UsMarketSession {
  const parts = newYorkParts(now);
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  const [y, m, d] = today.split('-').map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  if (weekday === 0) return minutes >= 20 * 60 ? 'overnight' : 'closed';
  if (weekday === 6 || !isNyseTradingDay(today)) return 'closed';
  if (minutes < 4 * 60) return 'overnight';
  if (minutes < 9 * 60 + 30) return 'pre_market';
  const close = nyseCloseMinutes(today);
  if (minutes < close.regular) return 'regular';
  if (minutes < close.late) return 'after_hours';
  if (minutes < 20 * 60) return 'closed';
  return weekday === 5 ? 'closed' : 'overnight';
}

const CLOSING_PRINT_GRACE_MS = 60_000;

/**
 * Session a price was traded in. Closing prints are stamped at the bell
 * (16:00:00 and 20:00:00 ET, earlier on short days), so they belong to the session that just ended.
 */
export function usMarketSessionForQuoteTime(at: Date): UsMarketSession {
  const earlier = usMarketSessionAt(new Date(at.getTime() - CLOSING_PRINT_GRACE_MS));
  return earlier === 'regular' || earlier === 'after_hours' ? earlier : usMarketSessionAt(at);
}

export function isQuoteEligibleForProvisionalClose(asOf: string | undefined, tradingDate: string): boolean {
  if (!asOf || !isNyseTradingDay(tradingDate)) return false;
  const timestamp = new Date(asOf);
  if (!Number.isFinite(timestamp.getTime())) return false;
  const parts = newYorkParts(timestamp);
  const quoteDate = `${parts.year}-${parts.month}-${parts.day}`;
  return quoteDate === tradingDate;
}

function newYorkParts(d: Date): Record<'year' | 'month' | 'day' | 'hour' | 'minute', string> {
  const parts = Object.fromEntries(
    NEW_YORK_CLOCK
      .formatToParts(d)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  );
  return parts as Record<'year' | 'month' | 'day' | 'hour' | 'minute', string>;
}
