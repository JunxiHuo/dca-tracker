import assert from 'node:assert/strict';

import worker from '../workers/email-cron/src/index.ts';

const RealDate = globalThis.Date;
const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, console: { ...console } };

/** Runs the reminder on the day before June's first session; `resend` answers each send attempt. */
async function run(resend, { kvPutFails = false, settings = () => 200 } = {}) {
  const sends = [];
  const delays = [];
  const keys = new Map();
  let settingsReads = 0;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length === 0 ? ['2026-05-31T03:00:00Z'] : args)); }
  };
  globalThis.setTimeout = (callback, ms) => { delays.push(ms); queueMicrotask(callback); };
  Object.assign(console, { log() {}, warn() {}, error() {} });
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/rest/v1/settings')) {
      const status = settings(settingsReads++);
      return new Response(JSON.stringify([{ user_id: 'u1', email_enabled: true, email_to: 'a@example.com', monthly_dca_usd: 100 }]), { status });
    }
    if (target.includes('/rest/v1/email_log')) return new Response('', { status: 201 });
    assert.equal(target, 'https://api.resend.com/emails');
    sends.push({ key: init.headers['Idempotency-Key'], body: init.body });
    const answer = resend(sends.length - 1);
    if (answer === 'network') throw new TypeError('network');
    return new Response('{}', { status: answer });
  };
  const env = {
    SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k', RESEND_API_KEY: 'k', FROM_EMAIL: 'f@example.com',
    EMAIL_KV: {
      get: async (key) => keys.get(key) ?? null,
      put: async (key, value) => { if (kvPutFails) throw new Error('quota'); keys.set(key, value); },
    },
  };
  try {
    await worker.scheduled({}, env, {});
    if (!kvPutFails && keys.size > 0) {
      const before = sends.length;
      await worker.scheduled({}, env, {});
      assert.equal(sends.length, before, 'a sent month is not sent again');
    }
  } finally {
    globalThis.Date = RealDate;
    globalThis.fetch = real.fetch;
    globalThis.setTimeout = real.setTimeout;
    Object.assign(console, real.console);
  }
  return { sends, delays, keys, settingsReads };
}

const clean = await run(() => 200);
assert.equal(clean.sends.length, 1, 'a healthy send is made once');
assert.equal(clean.sends[0].key, 'reminder/u1/2026-06-01');
assert.deepEqual([...clean.keys.keys()], ['sent:u1:2026-06']);

const flaky = await run((attempt) => [503, 'network', 429, 200][attempt]);
assert.equal(flaky.sends.length, 4, 'server errors, network errors and rate limits are retried');
assert.equal(new Set(flaky.sends.map((send) => `${send.key}|${send.body}`)).size, 1, 'every retry repeats the same key and body');
assert.deepEqual(flaky.delays, [5_000, 30_000, 120_000]);
assert.equal(flaky.keys.size, 1);

const down = await run(() => 503);
assert.equal(down.sends.length, 4, 'retries stop after the last delay');
assert.equal(down.keys.size, 0, 'an unsent month stays unsent');

const rejected = await run(() => 422);
assert.equal(rejected.sends.length, 1, 'a permanent rejection is not retried');
assert.equal(rejected.keys.size, 0);

const settingsBlip = await run(() => 200, { settings: (read) => (read === 0 ? 500 : 200) });
assert.equal(settingsBlip.sends.length, 1, 'a failed settings read is retried');

const kvDown = await run(() => 200, { kvPutFails: true });
assert.equal(kvDown.sends.length, 1, 'a failed dedupe write does not send again');

console.log('email reminder send checks passed');
