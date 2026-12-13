/**
 * NYSE full-closure dates (ISO YYYY-MM-DD) for 2026 / 2027 / 2028.
 * Source: NYSE Group official press release Dec 2025.
 *
 * Update yearly. Each year-end, append next year's holidays from
 * https://www.nyse.com/markets/hours-calendars
 */
export const NYSE_HOLIDAYS: Record<string, string[]> = {
  '2026': [
    '2026-01-01', // New Year's Day
    '2026-01-19', // MLK Day
    '2026-02-16', // Washington's Birthday
    '2026-04-03', // Good Friday
    '2026-05-25', // Memorial Day
    '2026-06-19', // Juneteenth
    '2026-07-03', // Independence Day observed
    '2026-09-07', // Labor Day
    '2026-11-26', // Thanksgiving
    '2026-12-25', // Christmas
  ],
  '2027': [
    '2027-01-01',
    '2027-01-18',
    '2027-02-15',
    '2027-03-26',
    '2027-05-31',
    '2027-06-18',
    '2027-07-05',
    '2027-09-06',
    '2027-11-25',
    '2027-12-24',
  ],
  '2028': [
    '2028-01-17',
    '2028-02-21',
    '2028-04-14',
    '2028-05-29',
    '2028-06-19',
    '2028-07-04',
    '2028-09-04',
    '2028-11-23',
    '2028-12-25',
    // Note: New Year's Day 2028 falls on Saturday — no observed market closure
  ],
};

const nyDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function isoDateInNewYork(d: Date): string {
  return nyDate.format(d);
}

export function isNyseHoliday(iso: string): boolean {
  return NYSE_HOLIDAYS[iso.slice(0, 4)]?.includes(iso) ?? false;
}

export function isNyseTradingDay(iso: string): boolean {
  if (isNyseHoliday(iso)) return false;
  const [year, month, day] = iso.split('-').map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return weekday !== 0 && weekday !== 6;
}

/** Adds calendar days to an ISO date string. */
export function addIsoDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * 86_400_000).toISOString().slice(0, 10);
}
