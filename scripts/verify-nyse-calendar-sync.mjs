import assert from 'node:assert/strict';
import * as app from '../src/lib/nyse-calendar.ts';
import * as quotes from '../workers/quote/src/nyseCalendar.ts';
import * as reminders from '../workers/email-cron/src/nyse-calendar.ts';

// Exercise the same exports as the three callers, including the Worker re-exports.
for (const worker of [quotes, reminders]) {
  assert.deepEqual(worker.NYSE_HOLIDAYS, app.NYSE_HOLIDAYS);
  assert.equal(worker.isNyseTradingDay, app.isNyseTradingDay);
}
const years = Object.keys(app.NYSE_HOLIDAYS);
assert.ok(years.length > 0);
for (const year of years) {
  const dates = app.NYSE_HOLIDAYS[year];
  assert.match(year, /^\d{4}$/);
  assert.ok(Array.isArray(dates) && dates.length > 0);
  assert.equal(new Set(dates).size, dates.length, `duplicate holiday in ${year}`);
  for (const date of dates) {
    assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(date.slice(0, 4), year);
    assert.equal(app.addIsoDays(date, 0), date);
    assert.equal(app.isNyseTradingDay(date), false);
  }
}
assert.equal(quotes.previousNyseTradingDay('2026-07-06'), '2026-07-02');
assert.equal(reminders.nextNyseTradingDay('2026-07-02'), '2026-07-06');
console.log('NYSE 假日日历一致性校验通过');
