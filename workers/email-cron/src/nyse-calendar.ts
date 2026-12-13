import { addIsoDays, isNyseTradingDay } from '../../../src/lib/nyse-calendar.ts';
export { NYSE_HOLIDAYS, addIsoDays, isoDateInNewYork, isNyseTradingDay } from '../../../src/lib/nyse-calendar.ts';

/** Returns ISO date string in the requested time zone for a given Date. */
export function isoDateInTimeZone(d: Date, timeZone: string): string {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return fmt.format(d); // en-CA gives YYYY-MM-DD
}

/** Returns ISO date of the next NYSE trading day strictly after `iso`. */
export function nextNyseTradingDay(iso: string): string {
  for (let i = 1; i <= 14; i++) {
    const nextIso = addIsoDays(iso, i);
    if (isNyseTradingDay(nextIso)) return nextIso;
  }
  throw new Error(`could not find next trading day within 14 days of ${iso}`);
}

/** Returns ISO date of the first NYSE trading day of (year, month). */
export function firstNyseTradingDayOfMonth(year: number, month: number): string {
  for (let d = 1; d <= 7; d++) {
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (isNyseTradingDay(iso)) return iso;
  }
  throw new Error(`no trading day in first week of ${year}-${month}`);
}

/** Returns the local tomorrow candidate and whether it is the month's first NYSE trading day. */
export function monthlyReminderCandidate(now: Date, timeZone: string) {
  const todayLocal = isoDateInTimeZone(now, timeZone);
  const candidate = addIsoDays(todayLocal, 1);
  const [year, month] = candidate.split('-').map(Number);
  const firstOfMonth = firstNyseTradingDayOfMonth(year, month);
  return {
    todayLocal,
    candidate,
    firstOfMonth,
    shouldSend: isNyseTradingDay(candidate) && candidate === firstOfMonth,
  };
}
