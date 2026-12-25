/**
 * NYSE full-closure dates (ISO YYYY-MM-DD) for 2026 / 2027 / 2028.
 * Source: NYSE Group official press release Dec 2025.
 *
 * Later years follow the NYSE closure rules until their dates are published at
 * https://www.nyse.com/markets/hours-calendars and appended here.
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

const LAST_PUBLISHED_YEAR = Object.keys(NYSE_HOLIDAYS).sort().at(-1)!;
const ruleHolidaysByYear = new Map<string, string[]>();

export function isNyseHoliday(iso: string): boolean {
  const year = iso.slice(0, 4);
  if (year <= LAST_PUBLISHED_YEAR) return NYSE_HOLIDAYS[year]?.includes(iso) ?? false;
  let holidays = ruleHolidaysByYear.get(year);
  if (!holidays) {
    holidays = nyseHolidaysByRule(Number(year));
    ruleHolidaysByYear.set(year, holidays);
  }
  return holidays.includes(iso);
}

function weekdayOf(iso: string): number {
  return new Date(`${iso}T00:00:00Z`).getUTCDay();
}

/** The `n`th given weekday of a month (1-12). */
function nthWeekday(year: number, month: number, n: number, weekday: number): string {
  const first = new Date(Date.UTC(year, month - 1, 1)).toISOString().slice(0, 10);
  return addIsoDays(first, ((weekday - weekdayOf(first) + 7) % 7) + (n - 1) * 7);
}

/** A weekend holiday is observed on the nearest weekday. */
function observed(iso: string): string {
  const weekday = weekdayOf(iso);
  return addIsoDays(iso, weekday === 6 ? -1 : weekday === 0 ? 1 : 0);
}

/** Good Friday, from the Gregorian Easter algorithm (Meeus/Jones/Butcher). */
function goodFriday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  const easter = new Date(Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1)).toISOString().slice(0, 10);
  return addIsoDays(easter, -2);
}

/** Regular closures. One-off closures, such as national mourning, are not predictable. */
function nyseHolidaysByRule(year: number): string[] {
  const newYear = `${year}-01-01`;
  return [
    // A Saturday New Year's Day is not observed on the Friday before.
    ...(weekdayOf(newYear) === 6 ? [] : [observed(newYear)]),
    nthWeekday(year, 1, 3, 1),
    nthWeekday(year, 2, 3, 1),
    goodFriday(year),
    addIsoDays(nthWeekday(year, 6, 1, 1), -7),
    observed(`${year}-06-19`),
    observed(`${year}-07-04`),
    nthWeekday(year, 9, 1, 1),
    nthWeekday(year, 11, 4, 4),
    observed(`${year}-12-25`),
  ];
}

/**
 * NYSE closes at 13:00 ET, and its late session at 17:00, on trading days that
 * fall on July 3, December 24 or the day after Thanksgiving.
 */
export function isNyseEarlyClose(iso: string): boolean {
  if (!isNyseTradingDay(iso)) return false;
  const monthDay = iso.slice(5);
  return monthDay === '07-03' || monthDay === '12-24'
    || iso === addIsoDays(nthWeekday(Number(iso.slice(0, 4)), 11, 4, 4), 1);
}

/** Regular and after-hours closing times, in New York wall-clock minutes. */
export function nyseCloseMinutes(iso: string): { regular: number; late: number } {
  return isNyseEarlyClose(iso) ? { regular: 13 * 60, late: 17 * 60 } : { regular: 16 * 60, late: 20 * 60 };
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
