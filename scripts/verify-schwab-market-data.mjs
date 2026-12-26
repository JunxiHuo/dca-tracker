import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const outDir = await mkdtemp(path.join(tmpdir(), 'dca-schwab-tests-'));

try {
  execFileSync(
    path.join(root, 'node_modules/.bin/tsc'),
    [
      '-p',
      path.join(root, 'workers/quote/tsconfig.json'),
      '--outDir',
      outDir,
      '--module',
      'ES2022',
      '--noEmit',
      'false',
      '--allowImportingTsExtensions',
      'false',
      '--rewriteRelativeImportExtensions',
    ],
    { stdio: 'pipe' },
  );

  await symlink(path.join(root, 'node_modules'), path.join(outDir, 'node_modules'));
  const compiledDir = path.join(outDir, 'workers/quote/src');
  const mod = await import(path.join(compiledDir, 'marketData.js'));
  const calendarMod = await import(path.join(compiledDir, 'nyseCalendar.js'));
  const workerMod = await importCompiledWorker(compiledDir);
  const env = {
    SCHWAB_CLIENT_ID: 'client-id',
    SCHWAB_CLIENT_SECRET: 'client-secret',
    SCHWAB_REDIRECT_URI: 'http://localhost:8787/api/schwab/oauth/callback',
    SCHWAB_REFRESH_TOKEN: 'refresh-secret',
    MARKET_DATA_PROVIDER: 'schwab',
  };

  assert.deepEqual(mod.parseSymbolsParam(' voo, QQQM,voo,,smh '), ['VOO', 'QQQM', 'SMH'], 'symbols parse and de-dupe');
  assert.equal(mod.normalizeSymbol(' ibit '), 'IBIT', 'symbol normalization trims and uppercases');
  assert.equal(mod.isSchwabCompatibleSymbol('VOO'), true, 'plain US symbols use Schwab when configured');
  assert.equal(mod.isSchwabCompatibleSymbol('BHP.AX'), false, 'ASX symbols bypass Schwab market data');
  assert.equal(mod.isSchwabCompatibleSymbol('700.HK'), false, 'Hong Kong symbols bypass Schwab market data');
  assert.equal(mod.isSchwabCompatibleSymbol('USDCNY=X'), false, 'FX symbols bypass Schwab market data');
  assert.equal(mod.marketDataProviderFromEnv(env), 'schwab', 'provider env switch');
  assert.equal(workerMod.dailyPriceSourceFromEnv(env), 'schwab', 'Schwab daily_prices source');
  assert.equal(workerMod.dailyPriceSourceFromEnv({ ...env, MARKET_DATA_PROVIDER: 'yahoo' }), 'yahoo', 'Yahoo daily_prices source');
  assert.equal(
    calendarMod.lastCompletedNyseTradingDate(new Date('2026-05-29T19:59:00Z')),
    '2026-05-28',
    'before 16:00 ET uses the previous NYSE trading day',
  );
  assert.equal(
    calendarMod.lastCompletedNyseTradingDate(new Date('2026-05-29T20:00:00Z')),
    '2026-05-29',
    '16:00 ET completes the current NYSE trading day',
  );
  assert.equal(
    calendarMod.lastCompletedNyseTradingDate(new Date('2026-05-30T12:00:00Z')),
    '2026-05-29',
    'Saturday retry reconciles Friday',
  );
  assert.equal(
    calendarMod.lastCompletedNyseTradingDate(new Date('2026-05-25T22:15:00Z')),
    '2026-05-22',
    'NYSE holiday does not create a trading day',
  );
  const sessionCases = [
    ['2026-10-06T07:59:00Z', 'overnight', 'Tuesday 03:59 ET is overnight'],
    ['2026-10-06T08:00:00Z', 'pre_market', 'Tuesday 04:00 ET opens pre-market'],
    ['2026-10-06T13:30:00Z', 'regular', 'Tuesday 09:30 ET opens the regular session'],
    ['2026-10-06T20:00:00Z', 'after_hours', 'Tuesday 16:00 ET opens after-hours'],
    ['2026-10-07T00:00:00Z', 'overnight', 'Tuesday 20:00 ET opens overnight'],
    ['2026-10-10T00:30:00Z', 'closed', 'Friday 20:30 ET is closed'],
    ['2026-10-10T16:00:00Z', 'closed', 'Saturday is closed'],
    ['2026-10-12T00:30:00Z', 'overnight', 'Sunday 20:30 ET opens overnight'],
    ['2026-11-26T14:00:00Z', 'closed', 'Thanksgiving is closed'],
  ];
  for (const [at, expected, message] of sessionCases) {
    assert.equal(calendarMod.usMarketSessionAt(new Date(at)), expected, message);
  }

  const quoteSessionCases = [
    ['2026-10-06T20:00:00.120Z', 'regular', '16:00:00 ET closing print stays in the regular session'],
    ['2026-10-06T20:01:00Z', 'after_hours', '16:01 ET is after-hours'],
    ['2026-10-07T00:00:00.041Z', 'after_hours', '20:00:00 ET after-hours last print stays after-hours'],
    ['2026-10-10T00:00:00.041Z', 'after_hours', 'Friday 20:00:00 ET print stays after-hours'],
    ['2026-10-07T01:45:00Z', 'overnight', '21:45 ET trade is overnight'],
    ['2026-10-06T08:00:00.500Z', 'pre_market', '04:00 ET opening print is pre-market'],
    ['2026-10-06T13:30:00.500Z', 'regular', '09:30 ET opening print is regular'],
  ];
  for (const [at, expected, message] of quoteSessionCases) {
    assert.equal(calendarMod.usMarketSessionForQuoteTime(new Date(at)), expected, message);
  }

  const schwabRow = (tradeTime, quote = {}, regular = { regularMarketLastPrice: 712.32 }) => ({
    quote: {
      lastPrice: 714.71,
      closePrice: 712.32,
      netChange: 2.39,
      netPercentChange: 0.3355,
      quoteTime: Date.parse('2026-10-06T12:35:48Z'),
      tradeTime: Date.parse(tradeTime),
      securityStatus: 'Normal',
      ...quote,
    },
    regular,
    reference: { symbol: 'VOO' },
  });
  const preMarket = mod.normalizeSchwabQuote('VOO', schwabRow('2026-10-06T12:35:40Z'), new Date('2026-10-06T12:35:50Z'));
  assert.equal(preMarket.session, 'pre_market', 'trade at 08:35 ET is pre-market');
  assert.equal(preMarket.sessionLabel, '早盘', 'pre-market label matches the frontend');
  assert.equal(preMarket.marketState, 'PRE', 'Schwab marketState is stored Yahoo-style');
  assert.equal(preMarket.isExtended, true, 'pre-market is extended hours');
  assert.equal(preMarket.preMarketPrice, 714.71, 'Schwab lastPrice is the pre-market price');
  assert.equal(preMarket.preMarketChange, 2.39, 'pre-market change is measured from the previous close');
  assert.equal(preMarket.price, 714.71, 'pre-market quote keeps lastPrice as price');
  assert.equal(preMarket.postMarketPrice, null, 'pre-market quote has no post-market price');

  const noPreMarketTrade = mod.normalizeSchwabQuote('VOO', schwabRow('2026-10-05T23:58:00Z'), new Date('2026-10-06T12:35:50Z'));
  assert.equal(noPreMarketTrade.session, 'after_hours', 'a pre-market quote without a new trade keeps the after-hours session');
  assert.equal(noPreMarketTrade.preMarketPrice, null, 'no pre-market price before the first pre-market trade');

  const regular = mod.normalizeSchwabQuote('VOO', schwabRow('2026-10-06T15:00:00Z'), new Date('2026-10-06T15:00:05Z'));
  assert.equal(regular.session, 'regular', 'trade at 11:00 ET is regular');
  assert.equal(regular.sessionLabel, '盘中', 'regular label matches the frontend');
  assert.equal(regular.isExtended, false, 'regular session is not extended');
  assert.equal(regular.preMarketPrice, null, 'regular quote has no pre-market price');

  const afterHours = mod.normalizeSchwabQuote(
    'VOO',
    schwabRow('2026-10-07T00:00:00.041Z', { lastPrice: 716, netChange: 3.68 }, { regularMarketLastPrice: 715 }),
    new Date('2026-10-07T01:45:00Z'),
  );
  assert.equal(afterHours.session, 'after_hours', 'overnight fetch of the 20:00 ET last print reads as after-hours');
  assert.equal(afterHours.sessionLabel, '盘后', 'after-hours label matches the frontend');
  assert.equal(afterHours.marketState, 'POST', 'after-hours marketState is POST');
  assert.equal(afterHours.postMarketPrice, 716, 'Schwab lastPrice is the post-market price');
  assert.equal(afterHours.postMarketChange, 1, 'post-market change is measured from the regular close');
  assert.equal(afterHours.change, 1, 'after-hours change follows the Yahoo path');
  assert.equal(afterHours.regularPrice, 715, 'regular close stays in regularPrice');

  // Shape observed live on 2026-10-21 22:14 ET: quote stops at the 20:00 ET
  // after-hours last; overnight trades only arrive in `extended`.
  const overnightRow = {
    quote: {
      lastPrice: 707.292,
      closePrice: 706.8,
      netChange: 0.492,
      netPercentChange: 0.06960951,
      quoteTime: 1792627199001,
      tradeTime: 1792627199716,
      securityStatus: 'Normal',
    },
    extended: { lastPrice: 707.38, mark: 707.38, bidPrice: 707.36, askPrice: 707.38, quoteTime: 1792635248524, tradeTime: 1792635247000 },
    regular: { regularMarketLastPrice: 710.72 },
    reference: { symbol: 'VOO' },
  };
  const overnight = mod.normalizeSchwabQuote('VOO', overnightRow, new Date(1792635250000));
  assert.equal(overnight.price, 707.38, 'a newer extended trade is the overnight price');
  assert.equal(overnight.session, 'overnight', 'a 22:14 ET extended trade is overnight');
  assert.equal(overnight.sessionLabel, '夜盘', 'overnight label matches the frontend');
  assert.equal(overnight.marketState, 'OVERNIGHT', 'overnight marketState is stored Yahoo-style');
  assert.equal(overnight.isExtended, true, 'overnight is extended hours');
  assert.ok(Math.abs(overnight.change - -3.34) < 1e-9, 'overnight change is measured from the regular close');
  assert.equal(overnight.postMarketPrice, null, 'overnight quote has no post-market price');
  assert.equal(overnight.asOf, new Date(1792635248524).toISOString(), 'overnight asOf is the extended quote time');

  const staleExtended = mod.normalizeSchwabQuote(
    'VOO',
    { ...overnightRow, extended: { ...overnightRow.extended, tradeTime: 1792627000000 } },
    new Date(1792635250000),
  );
  assert.equal(staleExtended.price, 707.292, 'an older extended trade does not replace quote.lastPrice');
  assert.equal(staleExtended.session, 'after_hours', 'without a newer extended trade the 20:00 ET last stays after-hours');

  assert.deepEqual(
    workerMod.provisionalDailyPriceRows('2026-10-22', [
      { ticker: 'VOO', price: 707.38, source: 'schwab', session: 'overnight', asOf: '2026-10-22T04:30:00.000Z' },
    ]),
    [],
    'an overnight quote dated the next trading day never becomes its provisional close',
  );

  const snapshotRow = (marketState, source = 'schwab') => workerMod.snapshotRowToQuote({
    ticker: 'VOO',
    price: 716.84,
    prev_close: 712.32,
    market_state: marketState,
    source,
    as_of_timestamp: '2026-10-07T00:00:00.041Z',
    updated_at: '2026-10-07T01:46:00.000Z',
  })[0];
  assert.equal(snapshotRow('POST').sessionLabel, '盘后', 'stored POST snapshot maps back to after-hours');
  assert.equal(snapshotRow('POST').postMarketPrice, 716.84, 'after-hours snapshot exposes the post-market price');
  assert.equal(snapshotRow('Closed').session, 'after_hours', 'legacy Schwab securityStatus Closed uses the quote time');
  assert.equal(snapshotRow('Normal').session, 'after_hours', 'legacy Schwab securityStatus Normal uses the quote time');
  assert.equal(snapshotRow('CLOSED').session, 'closed', 'daily-close snapshots stay closed');
  assert.equal(snapshotRow('Normal', 'yahoo').session, 'unknown', 'Yahoo snapshots keep the marketState mapping');

  const quoteTimeOnly = mod.normalizeSchwabQuote('VOO', { quote: { lastPrice: 714.71, closePrice: 712.32, quoteTime: Date.parse('2026-10-06T15:00:00Z') } }, new Date('2026-10-07T01:45:00Z'));
  assert.equal(quoteTimeOnly.session, 'regular', 'quoteTime classifies the session when tradeTime is missing');
  const noTimes = mod.normalizeSchwabQuote('VOO', { quote: { lastPrice: 714.71, closePrice: 712.32 } }, new Date('2026-10-10T16:00:00Z'));
  assert.equal(noTimes.sessionLabel, '休市', 'without quote times the fetch clock decides, and closed matches the frontend');

  assert.equal(
    workerMod.historyCacheKey('schwab', ['VOO', 'QQQM'], '5y'),
    'history:schwab:VOO,QQQM:5y:VOO::|QQQM::',
    '/api/history cache key includes Schwab provider and date bounds',
  );
  assert.equal(
    workerMod.historyCacheKey('yahoo', ['VOO', 'QQQM'], '5y'),
    'history:yahoo:VOO,QQQM:5y:VOO::|QQQM::',
    '/api/history cache key includes Yahoo provider and date bounds',
  );
  assert.throws(
    () => mod.assertSchwabMarketDataUrl('https://api.schwabapi.com/trader/v1/accounts'),
    /blocked_schwab_endpoint/,
    'blocks accounts endpoint',
  );
  assert.throws(
    () => mod.assertSchwabMarketDataUrl('https://api.schwabapi.com/trader/v1/accounts/hash/orders'),
    /blocked_schwab_endpoint/,
    'blocks orders endpoint',
  );
  assert.equal(
    mod.assertSchwabMarketDataUrl('/quotes?symbols=VOO').toString(),
    'https://api.schwabapi.com/marketdata/v1/quotes?symbols=VOO',
    'allows marketdata quote endpoint',
  );
  assert.deepEqual(
    mod.schwabHistoryToSeries('SPY', {
      candles: [{ datetime: Date.parse('2026-05-30T00:30:00Z'), close: 755.76 }],
    }),
    {
      ticker: 'SPY',
      points: [{
        date: '2026-05-29',
        close: 755.76,
        adjustedClose: 755.76,
        asOfTimestamp: '2026-05-30T00:30:00.000Z',
      }],
    },
    'Schwab daily candle is labeled with its America/New_York trading date',
  );

  const SIGNED_IN = { headers: { Authorization: 'Bearer user-token' } };
  const signedInUser = () => jsonResponse({ id: '00000000-0000-4000-8000-000000000001' });

  const upsertBodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/rpc/upsert_daily_prices')) upsertBodies.push(JSON.parse(String(init.body)));
    return new Response('', { status: 200 });
  };
  try {
    await workerMod.upsertDailyPriceSeriesBulk(
      { ...env, SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service-role' },
      [{ ticker: 'VOO', points: [{ date: '2026-05-28', close: 500, adjustedClose: 499 }] }],
    );
    await workerMod.upsertDailyPriceSeriesBulk(
      { ...env, MARKET_DATA_PROVIDER: 'yahoo', SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service-role' },
      [{ ticker: 'VOO', points: [{ date: '2026-05-28', close: 500, adjustedClose: 499 }] }],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(upsertBodies[0].p_rows[0].source, 'schwab', 'Schwab provider upserts daily_prices.source=schwab');
  assert.equal(upsertBodies[1].p_rows[0].source, 'yahoo', 'Yahoo provider upserts daily_prices.source=yahoo');
  assert.equal(upsertBodies[0].p_rows[0].is_provisional, false, 'historical candles reconcile provisional rows');

  let mixedSchwabCalls = 0;
  let mixedYahooCalls = 0;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('/v1/oauth/token')) {
      mixedSchwabCalls += 1;
      return jsonResponse({ access_token: 'mixed-access', expires_in: 1800 });
    }
    if (target.includes('api.schwabapi.com/marketdata/v1/quotes')) {
      mixedSchwabCalls += 1;
      return jsonResponse({ VOO: { quote: {}, reference: { symbol: 'VOO' } } });
    }
    if (target.includes('query1.finance.yahoo.com/v7/finance/quote')) {
      mixedYahooCalls += 1;
      return jsonResponse({
        quoteResponse: {
          result: [{
            symbol: 'VOO',
            regularMarketPrice: 501,
            regularMarketPreviousClose: 500,
            regularMarketChange: 1,
            regularMarketChangePercent: 0.2,
            regularMarketTime: Math.floor(Date.parse('2026-06-05T20:00:00.000Z') / 1000),
            marketState: 'CLOSED',
          }],
        },
      });
    }
    throw new Error(`unexpected mixed provider fetch ${target}`);
  };
  try {
    mod.resetSchwabClientForTests();
    const response = await workerMod.default.fetch(
      new Request('https://worker.test/api/market/quotes?symbols=VOO'),
      { ...env, ALLOWED_ORIGINS: '*', QUOTE_CACHE: { get: async () => null, put: async () => {} } },
      { waitUntil: () => {} },
    );
    const body = await response.json();
    assert.equal(response.status, 200, 'empty Schwab quote falls back successfully');
    assert.equal(body.quotes[0].price, 501, 'valid Yahoo quote is not overwritten by empty Schwab quote');
    assert.equal(body.quotes[0].source, 'yahoo', 'fallback quote preserves Yahoo provenance');
    assert.equal(mixedSchwabCalls, 2, 'mixed fallback makes one token and one Schwab request');
    assert.equal(mixedYahooCalls, 1, 'mixed fallback makes one Yahoo request');
  } finally {
    globalThis.fetch = originalFetch;
  }

  let foreignSchwabCalls = 0;
  const foreignYahooCalls = [];
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('/v1/oauth/token')) {
      foreignSchwabCalls += 1;
      return jsonResponse({ access_token: 'foreign-access', expires_in: 1800 });
    }
    if (target.includes('api.schwabapi.com/marketdata/v1/quotes?symbols=VOO%2CSIVE')) {
      foreignSchwabCalls += 1;
      return new Response('unknown symbol SIVE', { status: 400 });
    }
    if (target.includes('api.schwabapi.com/marketdata/v1/quotes?symbols=VOO')) {
      foreignSchwabCalls += 1;
      return jsonResponse({
        VOO: { quote: { lastPrice: 502, closePrice: 500 }, reference: { symbol: 'VOO' } },
      });
    }
    if (target.includes('api.schwabapi.com/marketdata/v1/quotes?symbols=SIVE')) {
      foreignSchwabCalls += 1;
      return new Response('unknown symbol SIVE', { status: 400 });
    }
    if (target.includes('api.schwabapi.com/marketdata/v1/pricehistory')) {
      return jsonResponse({ symbol: 'SIVE', candles: [] });
    }
    if (target.includes('query1.finance.yahoo.com/v7/finance/quote')) {
      foreignYahooCalls.push(target);
      return jsonResponse({ quoteResponse: { result: [] } });
    }
    if (target.includes('query1.finance.yahoo.com/v8/finance/chart/SIVE?')) {
      foreignYahooCalls.push(target);
      return new Response('SIVE is not a Yahoo symbol', { status: 404 });
    }
    if (target.includes('query1.finance.yahoo.com/v1/finance/search?q=SIVE')) {
      foreignYahooCalls.push(target);
      return jsonResponse({
        quotes: [{ symbol: 'SIVE.ST', shortname: 'Sivers Semiconductors AB', exchange: 'STO', quoteType: 'EQUITY' }],
      });
    }
    if (target.includes('query1.finance.yahoo.com/v8/finance/chart/SIVE.ST?')) {
      foreignYahooCalls.push(target);
      if (target.includes('interval=1d')) {
        return jsonResponse({
          chart: {
            result: [{
              timestamp: [Math.floor(Date.parse('2026-06-05T20:00:00.000Z') / 1000)],
              indicators: {
                quote: [{ close: [27.26] }],
                adjclose: [{ adjclose: [27.26] }],
              },
            }],
          },
        });
      }
      return jsonResponse({
        chart: {
          result: [{
            meta: {
              currency: 'SEK',
              regularMarketPrice: 27.26,
              regularMarketTime: Math.floor(Date.parse('2026-06-05T20:00:00.000Z') / 1000),
              chartPreviousClose: 25.46,
              marketState: 'REGULAR',
            },
          }],
        },
      });
    }
    throw new Error('unexpected foreign provider fetch ' + target);
  };
  try {
    mod.resetSchwabClientForTests();
    const quoteResponse = await workerMod.default.fetch(
      new Request('https://worker.test/api/market/quotes?symbols=VOO,SIVE'),
      { ...env, ALLOWED_ORIGINS: '*', QUOTE_CACHE: { get: async () => null, put: async () => {} } },
      { waitUntil: () => {} },
    );
    const quoteBody = await quoteResponse.json();
    const quoteByTicker = Object.fromEntries(quoteBody.quotes.map((quote) => [quote.ticker, quote]));
    assert.equal(quoteResponse.status, 200, 'missing Schwab foreign quote falls back successfully');
    assert.equal(quoteByTicker.VOO.source, 'schwab', 'valid Schwab quote remains the primary result');
    assert.equal(quoteByTicker.VOO.price, 502, 'valid Schwab quote is not replaced by Yahoo');
    assert.equal(quoteByTicker.SIVE.ticker, 'SIVE', 'Yahoo alias keeps the application ticker');
    assert.equal(quoteByTicker.SIVE.price, 27.26, 'Yahoo exchange-qualified alias supplies the foreign price');
    assert.equal(quoteByTicker.SIVE.currency, 'SEK', 'Yahoo alias keeps the foreign currency');
    assert.equal(quoteByTicker.SIVE.source, 'yahoo', 'foreign alias reports Yahoo provenance');
    assert.equal(quoteByTicker.SIVE.fallback, true, 'foreign alias is marked as provider fallback');
    assert.equal(quoteByTicker.SIVE.providerLabel, 'yahoo-v8:SIVE.ST', 'foreign alias exposes the Yahoo listing in metadata');
    assert.equal(foreignSchwabCalls, 4, 'foreign fallback splits one rejected batch into two Schwab symbol requests');
    assert.equal(foreignYahooCalls.filter((target) => target.includes('VOO')).length, 0, 'Yahoo fallback is scoped to the missing foreign symbol');
    assert.ok(foreignYahooCalls.some((target) => target.includes('/v1/finance/search?q=SIVE')), 'foreign fallback resolves the Yahoo listing with search');

    const historyResponse = await workerMod.default.fetch(
      new Request('https://worker.test/api/history?symbols=SIVE&range=1y'),
      { ...env, ALLOWED_ORIGINS: '*', QUOTE_CACHE: { get: async () => null, put: async () => {} } },
      { waitUntil: () => {} },
    );
    const historyBody = await historyResponse.json();
    assert.equal(historyResponse.status, 200, 'missing Schwab foreign history falls back successfully');
    assert.equal(historyBody.series[0].ticker, 'SIVE', 'foreign history keeps the application ticker');
    assert.equal(historyBody.series[0].points.length, 1, 'Yahoo exchange-qualified alias supplies foreign history');
    assert.equal(historyBody.series[0].source, 'yahoo', 'foreign history reports Yahoo provenance');
    assert.equal(historyBody.series[0].fallback, true, 'foreign history is marked as provider fallback');
    assert.equal(historyBody.series[0].providerLabel, 'yahoo-v8:SIVE.ST', 'foreign history exposes the Yahoo listing in metadata');
  } finally {
    globalThis.fetch = originalFetch;
  }

  const storedTokens = new Map();
  const tokenStore = {
    get: async (key) => storedTokens.get(key) ?? null,
    put: async (key, value) => storedTokens.set(key, value),
  };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/v1/oauth/token')) {
      assert.ok(String(init.body).includes('grant_type=authorization_code'), 'OAuth callback exchanges authorization code');
      return jsonResponse({ access_token: 'callback-access', refresh_token: 'callback-refresh-token', expires_in: 1800 });
    }
    throw new Error(`unexpected callback fetch ${url}`);
  };
  try {
    mod.resetSchwabClientForTests();
    const callbackWith = (state) => workerMod.default.fetch(
      new Request(`https://worker.test/api/schwab/oauth/callback?code=auth-code&state=${state}`),
      { ...env, ALLOWED_ORIGINS: '*', SCHWAB_TOKEN_STORE: tokenStore, QUOTE_CACHE: { get: async () => null, put: async () => {} } },
      { waitUntil: () => {} },
    );
    const state = await mod.createSchwabOAuthState(env);
    const stale = await mod.createSchwabOAuthState(env, Date.now() - 11 * 60_000);
    const forged = await mod.createSchwabOAuthState({ ...env, SCHWAB_CLIENT_SECRET: 'someone-else' });
    for (const bad of ['', 'x', stale, forged, state.replace(/^\d/, '9')]) {
      assert.equal((await callbackWith(bad)).status, 403, 'OAuth callback refuses a login the owner did not start');
    }
    assert.equal(storedTokens.size, 0, 'a refused login stores no token');
    const callback = await callbackWith(state);
    const html = await callback.text();
    assert.equal(callback.status, 200, 'OAuth callback succeeds');
    assert.equal(storedTokens.get('schwab:refresh_token'), 'callback-refresh-token', 'OAuth callback stores refresh token in KV');
    assert.doesNotMatch(html, /callback-refresh-token/, 'OAuth callback does not expose refresh token in response body');
  } finally {
    globalThis.fetch = originalFetch;
  }

  storedTokens.set('schwab:refresh_token', 'stored-refresh-token');
  const refreshBodies = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/v1/oauth/token')) {
      refreshBodies.push(String(init.body));
      return jsonResponse({ access_token: 'stored-access', refresh_token: 'rotated-refresh-token', expires_in: 1800 });
    }
    throw new Error(`unexpected refresh fetch ${url}`);
  };
  try {
    mod.resetSchwabClientForTests();
    const refreshed = await mod.refreshSchwabAccessToken({ ...env, SCHWAB_TOKEN_STORE: tokenStore });
    assert.equal(refreshed.access_token, 'stored-access', 'refresh returns access token');
    assert.ok(refreshBodies[0].includes('refresh_token=stored-refresh-token'), 'refresh reads refresh token from KV first');
    assert.equal(storedTokens.get('schwab:refresh_token'), 'rotated-refresh-token', 'refresh stores rotated refresh token in KV');
  } finally {
    globalThis.fetch = originalFetch;
  }

  const fallbackUpsertBodies = [];
  const fallbackCacheWrites = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith('/v1/oauth/token')) return new Response('expired refresh token', { status: 400 });
    if (
      target.includes('query1.finance.yahoo.com/v8/finance/chart/VOO')
      || target.includes('query1.finance.yahoo.com/v8/finance/chart/SPY')
    ) {
      const isSpy = target.includes('/SPY?');
      return jsonResponse({
        chart: {
          result: [{
            timestamp: [Math.floor(Date.parse('2026-05-29T20:00:00.000Z') / 1000)],
            indicators: {
              quote: [{ close: [isSpy ? 600 : 501] }],
              adjclose: [{ adjclose: [isSpy ? 599.5 : 500.5] }],
            },
          }],
        },
      });
    }
    if (target.includes('/rest/v1/quote_snapshots') && init.method === 'POST') return new Response('', { status: 200 });
    if (target.includes('/rest/v1/rpc/upsert_daily_prices')) {
      fallbackUpsertBodies.push(JSON.parse(String(init.body)));
      return new Response('', { status: 200 });
    }
    if (target.includes('/auth/v1/user')) return signedInUser();
    if (target.includes('/rest/v1/tracked_symbols')) return new Response('', { status: 200 });
    throw new Error(`unexpected fallback fetch ${target}`);
  };
  try {
    mod.resetSchwabClientForTests();
    const response = await workerMod.default.fetch(
      new Request('https://worker.test/api/history?symbols=VOO,SPY&range=1y&persist=sync', SIGNED_IN),
      {
        ...env,
        ALLOWED_ORIGINS: '*',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role',
        QUOTE_CACHE: {
          get: async () => null,
          put: async (key, value) => fallbackCacheWrites.push({ key, value }),
        },
      },
      { waitUntil: () => {} },
    );
    assert.equal(response.status, 200, 'Schwab history failure still returns a successful history response');
    const body = await response.json();
    assert.equal(body.persisted, true, 'fallback history is persisted during sync backfill');
    assert.equal(body.progress.limit, 10, 'history default limit uses the configured fallback');
    assert.equal(body.progress.completed, 2, 'history default limit processes both requested tickers');
    assert.equal(body.hasMore, false, 'history default limit completes two requested tickers');
    assert.equal(body.series[0].source, 'yahoo', 'fallback history response reports actual Yahoo source');
    assert.equal(body.series[0].fallback, true, 'fallback history response marks provider fallback');
    assert.equal(fallbackUpsertBodies[0].p_rows[0].source, 'yahoo', 'fallback history upserts daily_prices.source=yahoo');
    assert.equal(fallbackUpsertBodies[0].p_rows[1].source, 'yahoo', 'fallback history upserts all fallback rows as Yahoo');
    assert.equal(fallbackUpsertBodies[0].p_rows[0].is_provisional, false, 'fallback history still reconciles final candles');
    assert.equal(fallbackCacheWrites.length, 1, 'fallback history response is cached under the Schwab request bucket');
  } finally {
    globalThis.fetch = originalFetch;
  }

  let dbProviderCalls = 0;
  let dbReadCalls = 0;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('/auth/v1/user')) return signedInUser();
    if (target.includes('/rest/v1/tracked_symbols')) return new Response('', { status: 200 });
    if (target.includes('/rest/v1/rpc/daily_price_readthrough')) {
      dbReadCalls += 1;
      return jsonResponse([
        { symbol: 'VOO', trade_date: '2026-06-01', close: 500, adjusted_close: 499.5, source: 'schwab', as_of_timestamp: '2026-06-01T20:00:00.000Z', is_provisional: false, updated_at: '2026-06-01T21:00:00.000Z' },
        { symbol: 'VOO', trade_date: '2026-06-02', close: 501, adjusted_close: 500.5, source: 'schwab', as_of_timestamp: '2026-06-02T20:00:00.000Z', is_provisional: false, updated_at: '2026-06-02T21:00:00.000Z' },
      ]);
    }
    if (target.includes('/rest/v1/rpc/daily_price_missing_ranges')) {
      return jsonResponse([]);
    }
    if (target.includes('query1.finance.yahoo.com') || target.includes('api.schwabapi.com/marketdata')) {
      dbProviderCalls += 1;
      return jsonResponse({});
    }
    throw new Error(`unexpected db hit fetch ${target}`);
  };
  try {
    const response = await workerMod.default.fetch(
      new Request('https://worker.test/api/history?symbols=VOO&startDate=2026-06-01&endDate=2026-06-02&persist=sync', SIGNED_IN),
      {
        MARKET_DATA_PROVIDER: 'yahoo',
        ALLOWED_ORIGINS: '*',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role',
        QUOTE_CACHE: { get: async () => null, put: async () => {} },
      },
      { waitUntil: () => {} },
    );
    assert.equal(response.status, 200, 'DB-backed history hit succeeds');
    const body = await response.json();
    assert.equal(body.cache, 'database', 'complete daily_prices coverage returns database cache marker');
    assert.equal(body.persisted, true, 'persist=sync is acknowledged for DB hits');
    assert.equal(body.series[0].points.length, 2, 'DB-backed history returns persisted points');
    assert.equal(dbProviderCalls, 0, 'complete daily_prices coverage does not call provider history');
    assert.equal(dbReadCalls, 1, 'complete daily_prices coverage reads DB once');
  } finally {
    globalThis.fetch = originalFetch;
  }

  let partialReadCalls = 0;
  const partialUpserts = [];
  const partialSnapshotUpserts = [];
  const partialProviderUrls = [];
  const PartialRealDate = globalThis.Date;
  globalThis.Date = class FixedPartialClosedDate extends PartialRealDate {
    constructor(...args) {
      super(...(args.length === 0 ? ['2026-06-07T12:00:00.000Z'] : args));
    }
    static now() {
      return new PartialRealDate('2026-06-07T12:00:00.000Z').getTime();
    }
  };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/auth/v1/user')) return signedInUser();
    if (target.includes('/rest/v1/tracked_symbols')) return new Response('', { status: 200 });
    if (target.includes('/rest/v1/rpc/daily_price_readthrough')) {
      partialReadCalls += 1;
      return partialReadCalls === 1
        ? jsonResponse([
          { symbol: 'VOO', trade_date: '2026-06-01', close: 500, adjusted_close: 499.5, source: 'yahoo', as_of_timestamp: '2026-06-01T20:00:00.000Z', is_provisional: false, updated_at: '2026-06-01T21:00:00.000Z' },
        ])
        : jsonResponse([
          { symbol: 'VOO', trade_date: '2026-06-01', close: 500, adjusted_close: 499.5, source: 'yahoo', as_of_timestamp: '2026-06-01T20:00:00.000Z', is_provisional: false, updated_at: '2026-06-01T21:00:00.000Z' },
          { symbol: 'VOO', trade_date: '2026-06-02', close: 501, adjusted_close: 500.5, source: 'yahoo', as_of_timestamp: '2026-06-02T20:00:00.000Z', is_provisional: false, updated_at: '2026-06-02T21:00:00.000Z' },
          { symbol: 'VOO', trade_date: '2026-06-03', close: 502, adjusted_close: 501.5, source: 'yahoo', as_of_timestamp: '2026-06-03T20:00:00.000Z', is_provisional: false, updated_at: '2026-06-03T21:00:00.000Z' },
        ]);
    }
    if (target.includes('/rest/v1/rpc/daily_price_missing_ranges')) {
      return jsonResponse([{ symbol: 'VOO', start_date: '2026-06-02', end_date: '2026-06-03' }]);
    }
    if (target.includes('/rest/v1/rpc/upsert_daily_prices')) {
      partialUpserts.push(JSON.parse(String(init.body)));
      return new Response('', { status: 200 });
    }
    if (target.includes('/rest/v1/quote_snapshots') && init.method === 'POST') {
      partialSnapshotUpserts.push(JSON.parse(String(init.body)));
      return new Response('', { status: 200 });
    }
    if (target.includes('query1.finance.yahoo.com/v8/finance/chart/VOO')) {
      partialProviderUrls.push(target);
      return jsonResponse({
        chart: {
          result: [{
            timestamp: [
              Math.floor(Date.parse('2026-06-02T20:00:00.000Z') / 1000),
              Math.floor(Date.parse('2026-06-03T20:00:00.000Z') / 1000),
            ],
            indicators: {
              quote: [{ close: [501, 502] }],
              adjclose: [{ adjclose: [500.5, 501.5] }],
            },
          }],
        },
      });
    }
    throw new Error(`unexpected partial fetch ${target}`);
  };
  try {
    const response = await workerMod.default.fetch(
      new Request('https://worker.test/api/history?symbols=VOO&startDate=2026-06-01&endDate=2026-06-03&persist=sync', SIGNED_IN),
      {
        MARKET_DATA_PROVIDER: 'yahoo',
        ALLOWED_ORIGINS: '*',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role',
        QUOTE_CACHE: { get: async () => null, put: async () => {} },
      },
      { waitUntil: () => {} },
    );
    assert.equal(response.status, 200, 'partial daily_prices coverage succeeds');
    const body = await response.json();
    assert.equal(body.cache, 'database-refresh', 'partial coverage fetches and returns refreshed DB data');
    assert.equal(body.series[0].points.length, 3, 'partial coverage returns merged DB series after upsert');
    assert.equal(partialProviderUrls.length, 1, 'partial coverage makes one bounded provider request');
    assert.match(partialProviderUrls[0], /period1=/, 'bounded provider request includes start bound');
    assert.match(partialProviderUrls[0], /period2=/, 'bounded provider request includes end bound');
    assert.equal(partialUpserts[0].p_rows.length, 2, 'only missing provider rows are upserted');
    assert.equal(partialSnapshotUpserts.length, 1, 'closed-market history refresh updates quote_snapshots');
    assert.equal(partialSnapshotUpserts[0][0].ticker, 'VOO', 'history snapshot keeps the symbol');
    assert.equal(partialSnapshotUpserts[0][0].price, 502, 'history snapshot uses the latest ordinary close');
    assert.equal(partialSnapshotUpserts[0][0].prev_close, 501, 'history snapshot carries previous close');
    assert.equal(partialSnapshotUpserts[0][0].source, 'yahoo', 'history snapshot preserves provider source');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Date = PartialRealDate;
  }

  assert.equal(
    calendarMod.lastCompletedNyseTradingDate(new Date('2026-06-07T12:00:00Z')),
    '2026-06-05',
    'Sunday 2026-06-07 does not require a 2026-06-06 NYSE daily price',
  );

  const RealDate = globalThis.Date;
  let quoteProviderCalls = 0;
  globalThis.Date = class FixedClosedDate extends RealDate {
    constructor(...args) {
      super(...(args.length === 0 ? ['2026-06-07T12:00:00.000Z'] : args));
    }
    static now() {
      return new RealDate('2026-06-07T12:00:00.000Z').getTime();
    }
  };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/rest/v1/tracked_symbols')) return new Response('', { status: 200 });
    if (target.includes('/rest/v1/quote_snapshots') && init.method !== 'POST') {
      return jsonResponse([{
        ticker: 'VOO',
        price: 501,
        prev_close: 500,
        change: 1,
        change_pct: 0.002,
        market_state: 'CLOSED',
        source: 'schwab',
        as_of_timestamp: '2026-06-05T21:00:00.000Z',
        updated_at: '2026-06-05T21:01:00.000Z',
      }]);
    }
    if (target.includes('query1.finance.yahoo.com') || target.includes('api.schwabapi.com/marketdata')) {
      quoteProviderCalls += 1;
      return jsonResponse({});
    }
    throw new Error(`unexpected closed quote fetch ${target}`);
  };
  try {
    const response = await workerMod.default.fetch(
      new Request('https://worker.test/api/market/quotes?symbols=VOO'),
      {
        MARKET_DATA_PROVIDER: 'yahoo',
        ALLOWED_ORIGINS: '*',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role',
        QUOTE_CACHE: { get: async () => null, put: async () => {} },
      },
      { waitUntil: () => {} },
    );
    const body = await response.json();
    assert.equal(response.status, 200, 'closed-market snapshot quote succeeds');
    assert.equal(body.cache, 'snapshot', 'closed-market fresh quote_snapshot is returned directly');
    assert.equal(body.quotes[0].providerLabel, 'schwab-snapshot', 'snapshot quote exposes snapshot provenance');
    assert.equal(quoteProviderCalls, 0, 'closed-market fresh quote_snapshot does not call provider quotes');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Date = RealDate;
  }

  let overnightProviderCalls = 0;
  globalThis.Date = class FixedOvernightDate extends RealDate {
    constructor(...args) {
      super(...(args.length === 0 ? ['2026-06-09T01:30:00.000Z'] : args));
    }
    static now() {
      return new RealDate('2026-06-09T01:30:00.000Z').getTime();
    }
  };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/rest/v1/tracked_symbols')) return new Response('', { status: 200 });
    if (target.includes('/rest/v1/quote_snapshots') && init.method === 'POST') return new Response('', { status: 200 });
    if (target.includes('/rest/v1/rpc/upsert_daily_prices')) return new Response('', { status: 200 });
    if (target.includes('/rest/v1/rpc/refresh_due_performance_caches')) return jsonResponse({ ok: true });
    if (target.includes('/rest/v1/quote_snapshots')) {
      return jsonResponse([{
        ticker: 'VOO',
        price: 501,
        prev_close: 500,
        change: 1,
        change_pct: 0.002,
        market_state: 'POST',
        source: 'yahoo',
        as_of_timestamp: '2026-06-08T22:15:00.000Z',
        updated_at: '2026-06-08T22:15:00.000Z',
      }]);
    }
    if (target.includes('query1.finance.yahoo.com/v7/finance/quote')) {
      overnightProviderCalls += 1;
      return jsonResponse({
        quoteResponse: {
          result: [{
            symbol: 'VOO',
            regularMarketPrice: 503,
            regularMarketPreviousClose: 500,
            regularMarketChange: 3,
            regularMarketChangePercent: 0.6,
            regularMarketTime: Math.floor(Date.parse('2026-06-09T01:30:00.000Z') / 1000),
            marketState: 'OVERNIGHT',
          }],
        },
      });
    }
    throw new Error(`unexpected overnight quote fetch ${target}`);
  };
  try {
    const response = await workerMod.default.fetch(
      new Request('https://worker.test/api/market/quotes?symbols=VOO'),
      {
        MARKET_DATA_PROVIDER: 'yahoo',
        ALLOWED_ORIGINS: '*',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role',
        QUOTE_CACHE: { get: async () => null, put: async () => {} },
      },
      { waitUntil: () => {} },
    );
    const body = await response.json();
    assert.equal(response.status, 200, 'overnight quote succeeds');
    assert.equal(body.cache, 'miss', 'overnight stale quote_snapshot refreshes through provider');
    assert.equal(body.quotes[0].price, 503, 'overnight refresh returns provider quote');
    assert.equal(overnightProviderCalls, 1, 'overnight stale quote_snapshot calls provider once');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Date = RealDate;
  }

  let activeProviderCalls = 0;
  globalThis.Date = class FixedActiveDate extends RealDate {
    constructor(...args) {
      super(...(args.length === 0 ? ['2026-06-05T14:00:00.000Z'] : args));
    }
    static now() {
      return new RealDate('2026-06-05T14:00:00.000Z').getTime();
    }
  };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/rest/v1/tracked_symbols')) return new Response('', { status: 200 });
    if (target.includes('/rest/v1/quote_snapshots') && init.method === 'POST') return new Response('', { status: 200 });
    if (target.includes('/rest/v1/rpc/upsert_daily_prices')) return new Response('', { status: 200 });
    if (target.includes('/rest/v1/rpc/refresh_due_performance_caches')) return jsonResponse({ ok: true });
    if (target.includes('/rest/v1/quote_snapshots')) {
      return jsonResponse([{
        ticker: 'VOO',
        price: 500,
        prev_close: 499,
        change: 1,
        change_pct: 0.002,
        market_state: 'REGULAR',
        source: 'yahoo',
        as_of_timestamp: '2026-06-05T13:30:00.000Z',
        updated_at: '2026-06-05T13:30:00.000Z',
      }]);
    }
    if (target.includes('query1.finance.yahoo.com/v7/finance/quote')) {
      activeProviderCalls += 1;
      return jsonResponse({
        quoteResponse: {
          result: [{
            symbol: 'VOO',
            regularMarketPrice: 502,
            regularMarketPreviousClose: 500,
            regularMarketChange: 2,
            regularMarketChangePercent: 0.4,
            regularMarketTime: Math.floor(Date.parse('2026-06-05T14:00:00.000Z') / 1000),
            marketState: 'REGULAR',
          }],
        },
      });
    }
    throw new Error(`unexpected active quote fetch ${target}`);
  };
  try {
    const response = await workerMod.default.fetch(
      new Request('https://worker.test/api/market/quotes?symbols=VOO'),
      {
        MARKET_DATA_PROVIDER: 'yahoo',
        ALLOWED_ORIGINS: '*',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role',
        QUOTE_CACHE: { get: async () => null, put: async () => {} },
      },
      { waitUntil: () => {} },
    );
    const body = await response.json();
    assert.equal(response.status, 200, 'active-market stale snapshot quote succeeds');
    assert.equal(body.cache, 'miss', 'active-market stale quote_snapshot refreshes through provider');
    assert.equal(body.quotes[0].price, 502, 'active refresh returns provider quote');
    assert.equal(activeProviderCalls, 1, 'active-market stale quote_snapshot calls provider once');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Date = RealDate;
  }

  // The Workers Free plan allows 50 external subrequests per invocation.
  const cronCalls = [];
  const cronTickers = Array.from({ length: 20 }, (_, index) => `T${index}`);
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    cronCalls.push({ target, method: init.method ?? 'GET', body: init.body });
    if (target.includes('/rpc/active_monitor_universe')) return jsonResponse(cronTickers.map((symbol) => ({ symbol })));
    if (target.includes('/rest/v1/tracked_symbols')) return new Response('down', { status: 500 });
    if (target.includes('/v8/finance/chart/T0?') && target.includes('range=5d')) return new Response('', { status: 500 });
    if (target.includes('/v8/finance/chart/')) {
      return jsonResponse({ chart: { result: [{ timestamp: [1780344000], indicators: { quote: [{ close: [10] }] } }] } });
    }
    if (target.includes('/v7/finance/quote')) {
      return jsonResponse({ quoteResponse: { result: cronTickers.map((symbol) => ({ symbol, regularMarketPrice: 10 })) } });
    }
    return jsonResponse([]);
  };
  const quietConsole = { log: console.log, warn: console.warn, error: console.error };
  try {
    Object.assign(console, { log() {}, warn() {}, error() {} });
    const pending = [];
    await workerMod.default.scheduled(
      { cron: '10 4 * * *' },
      {
        MARKET_DATA_PROVIDER: 'yahoo',
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role',
        QUOTE_CACHE: { get: async () => null, put: async () => {} },
      },
      { waitUntil: (promise) => pending.push(promise) },
    );
    await Promise.all(pending);
  } finally {
    Object.assign(console, quietConsole);
    globalThis.fetch = originalFetch;
  }
  const cronPriceWrites = cronCalls.filter((call) => call.target.includes('/rpc/upsert_daily_prices'));
  assert.equal(cronPriceWrites.length, 1, 'cron writes every close in one request');
  assert.equal(JSON.parse(cronPriceWrites[0].body).p_rows.length, 19, 'one failed ticker does not drop the others');
  const cronStatuses = cronCalls.filter((call) => call.method === 'PATCH').map((call) => JSON.parse(call.body).backfill_status);
  assert.deepEqual(cronStatuses.sort(), ['failed', 'ok'], 'cron records one status request per outcome');
  assert.ok(cronCalls.some((call) => call.target.includes('/rpc/refresh_due_performance_caches')), 'a failed status write does not stop the cache refresh');
  assert.ok(cronCalls.some((call) => call.target.includes('/rpc/ledger_performance_refresh_universe')), 'the ledger refresh still runs');
  assert.ok(cronCalls.length <= cronTickers.length + 10, `cron makes about one request per ticker, got ${cronCalls.length}`);

  const quoteWith = async (cache) => {
    let requests = 0;
    globalThis.fetch = async (url) => {
      requests += 1;
      return String(url).includes('/v7/finance/quote')
        ? jsonResponse({ quoteResponse: { result: [{ symbol: 'VOO', regularMarketPrice: 502 }] } })
        : jsonResponse([]);
    };
    try {
      const response = await workerMod.default.fetch(
        new Request('https://worker.test/api/market/quotes?symbols=VOO'),
        {
          MARKET_DATA_PROVIDER: 'yahoo',
          ALLOWED_ORIGINS: '*',
          SUPABASE_URL: 'https://example.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'service-role',
          QUOTE_CACHE: cache,
        },
        { waitUntil: () => {} },
      );
      return { status: response.status, body: await response.json(), requests };
    } finally {
      globalThis.fetch = originalFetch;
    }
  };
  const cachedQuote = await quoteWith({ get: async () => [{ ticker: 'VOO', price: 501 }], put: async () => {} });
  assert.equal(cachedQuote.body.cache, 'hit', 'a cached quote is served from KV');
  assert.equal(cachedQuote.requests, 0, 'a cached quote reads and writes nothing in the database');
  const quotaQuote = await quoteWith({ get: async () => null, put: async () => { throw new Error('KV put() limit exceeded for the day.'); } });
  assert.equal(quotaQuote.status, 200, 'a failed cache write does not fail the quote');
  assert.equal(quotaQuote.body.quotes[0].price, 502, 'the fetched quote is still returned');

  // The end date is inclusive, but never reaches a day without a final close.
  const schwabEnd = (endDate, now) => Number(mod.schwabHistoryParams('SPY', new URLSearchParams({ startDate: '2026-06-01', endDate }), new Date(now)).get('endDate'));
  assert.equal(schwabEnd('2026-06-02', '2026-06-04T12:00:00Z'), Date.parse('2026-06-03T00:00:00Z'), 'the last requested day is included');
  assert.equal(schwabEnd('2026-06-04', '2026-06-04T15:00:00Z'), Date.parse('2026-06-04T00:00:00Z'), 'a day still trading is left out');
  assert.equal(schwabEnd('2026-06-04', '2026-06-04T21:00:00Z'), Date.parse('2026-06-04T21:00:00Z'), 'after the close today is included, without asking for the future');
  assert.equal(schwabEnd('2026-06-07', '2026-06-07T12:00:00Z'), Date.parse('2026-06-06T00:00:00Z'), 'a weekend end date stops after Friday');

  // Schwab closes take the dividend adjustment from Yahoo.
  const day = (iso) => Date.parse(`${iso}T06:00:00Z`);
  const schwabDays = ['2026-05-26', '2026-05-27', '2026-05-28', '2026-05-29', '2026-06-01', '2026-06-02', '2026-06-03'];
  const syncWithYahoo = async (yahooHistory, run) => {
    const writes = [];
    const inserts = [];
    let yahooUrl = null;
    globalThis.fetch = async (url, init = {}) => {
      const target = String(url);
      if (target.endsWith('/v1/oauth/token')) return jsonResponse({ access_token: 'adjusted-access', expires_in: 1800 });
      if (target.includes('/rpc/active_monitor_universe')) return jsonResponse([{ symbol: 'SPY' }]);
      if (target.includes('/marketdata/v1/pricehistory')) {
        return jsonResponse({ symbol: 'SPY', candles: schwabDays.map((iso, index) => ({ close: 200 + index, datetime: day(iso) })) });
      }
      if (target.includes('/v8/finance/chart/SPY') && target.includes('interval=1d')) {
        yahooUrl = new URL(target);
        return yahooHistory();
      }
      if (target.includes('/auth/v1/user')) return signedInUser();
      if (target.includes('/rpc/daily_price_missing_ranges')) {
        return jsonResponse([
          { symbol: 'SPY', start_date: schwabDays[0], end_date: schwabDays[0] },
          { symbol: 'SPY', start_date: schwabDays.at(-1), end_date: schwabDays.at(-1) },
        ]);
      }
      if (target.includes('/rest/v1/daily_prices?on_conflict=')) {
        assert.match(init.headers.Prefer, /resolution=ignore-duplicates/, 'older rows never replace stored ones');
        inserts.push(...JSON.parse(init.body));
      }
      if (target.includes('/rpc/upsert_daily_prices')) writes.push(...JSON.parse(init.body).p_rows.filter((row) => !row.is_provisional));
      return jsonResponse([]);
    };
    try {
      mod.resetSchwabClientForTests();
      const pending = [];
      const workerEnv = { ...env, SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service-role', QUOTE_CACHE: { get: async () => null, put: async () => {} } };
      const ctx = { waitUntil: (promise) => pending.push(promise) };
      if (run === 'history') {
        const response = await workerMod.default.fetch(new Request(`https://worker.test/api/history?symbols=SPY&startDate=${schwabDays[0]}&endDate=${schwabDays.at(-1)}&persist=sync`, SIGNED_IN), workerEnv, ctx);
        assert.equal(response.status, 200, 'history succeeds without Yahoo');
      } else {
        await workerMod.default.scheduled({ cron: '10 4 * * *' }, workerEnv, ctx);
      }
      await Promise.all(pending);
    } finally {
      globalThis.fetch = originalFetch;
    }
    return { writes, inserts, yahooUrl };
  };
  // A dividend goes ex on 06-02: earlier closes are scaled by 0.99. Yahoo lacks 05-28.
  const yahooDays = schwabDays.filter((iso) => iso !== '2026-05-28');
  const adjusted = await syncWithYahoo(() => jsonResponse({ chart: { result: [{
    timestamp: yahooDays.map((iso) => Date.parse(`${iso}T13:30:00Z`) / 1000),
    indicators: {
      quote: [{ close: yahooDays.map(() => 100) }],
      adjclose: [{ adjclose: yahooDays.map((iso) => (iso < '2026-06-02' ? 99 : 100)) }],
    },
  }] } }));
  assert.deepEqual(adjusted.writes.map((row) => row.close), [200, 201, 202, 203, 204, 205, 206], 'closes stay the ones Schwab reported');
  assert.deepEqual(
    adjusted.writes.map((row) => row.adjusted_close),
    [200 * 0.99, 201 * 0.99, 202 * 0.99, 203 * 0.99, 204 * 0.99, 205, 206],
    'closes before a dividend are adjusted, also on a date Yahoo lacks',
  );
  assert.equal(Number(adjusted.yahooUrl.searchParams.get('period1')), Date.parse('2026-05-26T00:00:00Z') / 1000, 'the adjustment covers the whole Schwab range');
  for (const failure of [() => new Response('Too Many Requests', { status: 429 }), () => jsonResponse({ chart: { result: [] } })]) {
    const AdjustedRealDate = globalThis.Date;
    globalThis.Date = class extends AdjustedRealDate {
      constructor(...args) {
        super(...(args.length === 0 ? ['2026-06-04T04:10:00.000Z'] : args));
      }
      static now() {
        return AdjustedRealDate.parse('2026-06-04T04:10:00.000Z');
      }
    };
    try {
      for (const run of ['cron', 'history']) {
        const { writes, inserts } = await syncWithYahoo(failure, run);
        assert.deepEqual(writes.map((row) => row.trade_date), schwabDays.slice(2), `${run}: without Yahoo only the last week is updated`);
        assert.deepEqual(inserts.map((row) => row.trade_date), schwabDays.slice(0, 2), `${run}: older days are only filled in, so stored adjusted closes survive`);
      }
    } finally {
      globalThis.Date = AdjustedRealDate;
    }
  }

  const anonymousEnv = {
    MARKET_DATA_PROVIDER: 'yahoo',
    ALLOWED_ORIGINS: 'https://dca-tracker-git.pages.dev,https://*.dca-tracker-git.pages.dev',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role',
    QUOTE_CACHE: { get: async () => null, put: async () => {} },
  };
  const refusedCalls = [];
  globalThis.fetch = async (url) => {
    refusedCalls.push(String(url));
    return new Response('', { status: 401 });
  };
  try {
    for (const init of [undefined, SIGNED_IN]) {
      const response = await workerMod.default.fetch(
        new Request('https://worker.test/api/history?symbols=JUNK&persist=sync', init), anonymousEnv, { waitUntil: () => {} },
      );
      assert.equal(response.status, 401, 'history refuses a request without a valid session');
    }
    assert.deepEqual(refusedCalls.map((url) => new URL(url).pathname), ['/auth/v1/user'], 'a refused history request touches no table or provider');
    for (const pathname of ['/api/chart', '/api/market/price-history']) {
      const response = await workerMod.default.fetch(new Request(`https://worker.test${pathname}?symbol=VOO`), anonymousEnv, { waitUntil: () => {} });
      assert.equal(response.status, 404, `${pathname} is gone`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }

  const storedQuotes = [];
  const storedCloses = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/v7/finance/quote')) {
      return jsonResponse({ quoteResponse: { result: ['OLD', 'NEW', 'JUNK'].map((symbol) => ({
        symbol, regularMarketPrice: 10, regularMarketTime: Math.floor(Date.now() / 1000),
      })) } });
    }
    if (target.includes('/rest/v1/tracked_symbols')) {
      assert.equal(init.method ?? 'GET', 'GET', 'a public quote does not register symbols');
      return jsonResponse([{ symbol: 'NEW' }]);
    }
    if (target.includes('/rest/v1/quote_snapshots') && init.method === 'POST') {
      storedQuotes.push(...JSON.parse(init.body).map((row) => row.ticker));
      return new Response('', { status: 200 });
    }
    if (target.includes('/rest/v1/quote_snapshots')) {
      return jsonResponse([{ ticker: 'OLD', price: 9, source: 'yahoo', updated_at: '2026-01-02T21:00:00Z', as_of_timestamp: '2026-01-02T21:00:00Z' }]);
    }
    if (target.includes('/rpc/upsert_daily_prices')) {
      storedCloses.push(...JSON.parse(init.body).p_rows.map((row) => row.ticker));
      return new Response('', { status: 200 });
    }
    return jsonResponse([]);
  };
  try {
    const pending = [];
    const response = await workerMod.default.fetch(
      new Request('https://worker.test/api/quote?symbols=OLD,NEW,JUNK'), anonymousEnv, { waitUntil: (promise) => pending.push(promise) },
    );
    assert.deepEqual((await response.json()).quotes.map((quote) => quote.ticker), ['OLD', 'NEW', 'JUNK'], 'any symbol can be quoted');
    await Promise.all(pending);
    assert.deepEqual(storedQuotes, ['OLD', 'NEW'], 'only known or tracked symbols are stored');
    assert.ok(!storedCloses.includes('JUNK'), 'an untracked symbol gets no daily close');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Origins of the deployed Worker config.
  const wranglerConfig = await readFile(path.join(root, 'workers/quote/wrangler.toml'), 'utf8');
  const deployedOrigins = /^ALLOWED_ORIGINS = "(.*)"$/m.exec(wranglerConfig)[1];
  const allowedFor = async (origin) => (await workerMod.default.fetch(
    new Request('https://worker.test/health', { headers: { Origin: origin } }), { ...anonymousEnv, ALLOWED_ORIGINS: deployedOrigins }, { waitUntil: () => {} },
  )).headers.get('Access-Control-Allow-Origin') === origin;
  assert.equal(await allowedFor('https://dca-tracker-git.pages.dev'), true, 'the production site is allowed');
  assert.equal(await allowedFor('https://16cf94a6.dca-tracker-git.pages.dev'), true, 'preview deploys are allowed');
  assert.equal(await allowedFor('https://someone-else.pages.dev'), false, 'other Pages sites are not allowed');

  const provisionalRows = workerMod.provisionalDailyPriceRows(
    '2026-05-29',
    [
      { ticker: 'SPY', price: 755.76, source: 'schwab', asOf: '2026-05-29T20:00:00.000Z' },
      { ticker: 'VOO', price: 695.07, source: 'schwab', asOf: '2026-05-29T19:59:59.000Z' },
    ],
    '2026-05-30T02:54:21.600Z',
  );
  assert.deepEqual(
    provisionalRows,
    [{
      ticker: 'SPY',
      trade_date: '2026-05-29',
      close: 755.76,
      adjusted_close: 755.76,
      source: 'schwab-quote-provisional',
      as_of_timestamp: '2026-05-29T20:00:00.000Z',
      is_provisional: true,
      updated_at: '2026-05-30T02:54:21.600Z',
    }, {
      ticker: 'VOO',
      trade_date: '2026-05-29',
      close: 695.07,
      adjusted_close: 695.07,
      source: 'schwab-quote-provisional',
      as_of_timestamp: '2026-05-29T19:59:59.000Z',
      is_provisional: true,
      updated_at: '2026-05-30T02:54:21.600Z',
    }],
    'same-day New York quotes become provisional daily prices',
  );

  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.endsWith('/v1/oauth/token')) {
      return jsonResponse({ access_token: `access-${calls.length}`, expires_in: 1800 });
    }
    if (url.includes('/marketdata/v1/quotes')) {
      return jsonResponse({
        VOO: {
          quote: { lastPrice: 501, closePrice: 500, netChange: 1, netPercentChange: 0.2 },
          reference: { symbol: 'VOO' },
        },
        QQQM: {
          quote: { lastPrice: 210, closePrice: 200, netChange: 10, netPercentChange: 5 },
          reference: { symbol: 'QQQM' },
        },
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  mod.resetSchwabClientForTests();
  const client = new mod.SchwabMarketDataClient(env, fetcher, async () => {});
  const quotes = await client.getQuotes(['voo', 'qqqm', 'voo']);
  assert.equal(calls.filter((c) => c.url.includes('/marketdata/v1/quotes')).length, 1, 'batch quote request');
  assert.deepEqual(quotes.map((q) => q.ticker), ['VOO', 'QQQM'], 'normalized quote order');

  let quoteAttempts = 0;
  const refreshCalls = [];
  const retryFetcher = async (url, init = {}) => {
    refreshCalls.push({ url, init });
    if (url.endsWith('/v1/oauth/token')) {
      return jsonResponse({ access_token: `new-access-${refreshCalls.length}`, expires_in: 1800 });
    }
    if (++quoteAttempts === 1) return new Response('expired', { status: 401 });
    return jsonResponse({ VOO: { quote: { lastPrice: 501 }, reference: { symbol: 'VOO' } } });
  };
  mod.resetSchwabClientForTests();
  const retryClient = new mod.SchwabMarketDataClient(env, retryFetcher, async () => {});
  await retryClient.getQuotes(['VOO']);
  assert.equal(quoteAttempts, 2, '401 refresh and retry once');
  assert.ok(refreshCalls.some((c) => String(c.init.body).includes('grant_type=refresh_token')), 'uses refresh token');

  let sleeps = [];
  let limitedAttempts = 0;
  const limitedFetcher = async (url) => {
    if (url.endsWith('/v1/oauth/token')) return jsonResponse({ access_token: 'limited-access', expires_in: 1800 });
    limitedAttempts += 1;
    if (limitedAttempts === 1) return new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } });
    return jsonResponse({ VOO: { quote: { lastPrice: 501 }, reference: { symbol: 'VOO' } } });
  };
  mod.resetSchwabClientForTests();
  const limitedClient = new mod.SchwabMarketDataClient(env, limitedFetcher, async (ms) => sleeps.push(ms));
  await limitedClient.getQuotes(['VOO']);
  assert.equal(limitedAttempts, 2, '429 backs off and retries once');
  assert.ok(sleeps.some((ms) => ms >= 1000), '429 retry-after respected');

  const sanitized = JSON.stringify(mod.sanitizeForLog({
    client_secret: 'client-secret',
    access_token: 'access-secret',
    message: 'Authorization: Bearer access-secret&refresh_token=refresh-secret',
  }));
  assert.doesNotMatch(sanitized, /client-secret|access-secret|refresh-secret/, 'secrets redacted from logs');

  const perfSource = await readFile(path.join(root, 'src/app/performance.tsx'), 'utf8');
  assert.match(perfSource, /const benchmark = ledger\.benchmark;/, 'performance reads the selected benchmark from the ledger');
  assert.match(perfSource, /相对 \$\{benchmark\}/, 'benchmark summary uses the selected benchmark');
  assert.match(perfSource, /benchmarkLabel=\{benchmark\}/, 'benchmark labels use the selected benchmark');
  assert.doesNotMatch(perfSource, /交易业绩是否跑赢 SPY/, 'benchmark title does not hard-code SPY');

  const readme = await readFile(path.join(root, 'README.md'), 'utf8');
  const envExample = await readFile(path.join(root, '.env.example'), 'utf8');
  const docs = `${readme}\n${envExample}`;
  assert.match(docs, /SCHWAB_CLIENT_ID=your_schwab_app_key/, 'Schwab app key placeholder documented');
  assert.doesNotMatch(docs, /SCHWAB_CLIENT_ID=(?!your_schwab_app_key\s*$)\S+/m, 'real Schwab app key not documented');
  assert.doesNotMatch(docs, /SCHWAB_CLIENT_SECRET=\S+/, 'real Schwab client secret not documented');
  assert.doesNotMatch(docs, /SCHWAB_REFRESH_TOKEN=\S+/, 'real Schwab refresh token not documented');
  assert.doesNotMatch(docs, /access_token=\S+|Bearer\s+[A-Za-z0-9._~+/=-]+/, 'access and bearer tokens not documented');

  console.log('Schwab market data checks passed');
} finally {
  await rm(outDir, { recursive: true, force: true });
}

async function importCompiledWorker(outDir) {
  const indexPath = path.join(outDir, 'index.js');
  const importUrls = {
    marketData: pathToFileURL(path.join(outDir, 'marketData.js')).href,
    nyseCalendar: pathToFileURL(path.join(outDir, 'nyseCalendar.js')).href,
    etfHoldings: pathToFileURL(path.join(outDir, 'etfHoldings.js')).href,
    ledgerPerformance: pathToFileURL(path.join(outDir, 'ledgerPerformance.js')).href,
    schwabSync: pathToFileURL(path.join(outDir, 'schwabSync.js')).href,
  };
  const source = await readFile(indexPath, 'utf8');
  const loadableSource = source
    .replace(/from '\.\/marketData(?:\.js)?';/g, `from '${importUrls.marketData}';`)
    .replace(/from '\.\/nyseCalendar(?:\.js)?';/g, `from '${importUrls.nyseCalendar}';`)
    .replace(/from '\.\/etfHoldings(?:\.js)?';/g, `from '${importUrls.etfHoldings}';`)
    .replace(/from '\.\/ledgerPerformance(?:\.js)?';/g, `from '${importUrls.ledgerPerformance}';`)
    .replace(/from '\.\/schwabSync(?:\.js)?';/g, `from '${importUrls.schwabSync}';`);
  return import(`data:text/javascript;charset=utf-8,${encodeURIComponent(loadableSource)}`);
}

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    ...init,
  });
}
