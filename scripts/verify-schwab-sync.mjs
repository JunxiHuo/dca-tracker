// The automatic Schwab sync, end to end against a fake Schwab and a fake
// Supabase. Every row here is synthetic.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fc from 'fast-check';

const root = path.resolve(import.meta.dirname, '..');
const outDir = await mkdtemp(path.join(tmpdir(), 'dca-schwab-sync-'));
const OWNER = '00000000-0000-0000-0000-00000000000a';
const NOW = new Date('2026-12-24T22:15:00Z');

const trade = (id, day, symbol, shares, price, extra = {}) => ({
  activityId: id, status: 'VALID', type: 'TRADE', time: `${day}T15:30:00+0000`, tradeDate: `${day}T15:30:00+0000`,
  netAmount: Number((-shares * price).toFixed(2)),
  transferItems: [
    { instrument: { assetType: 'CURRENCY', symbol: 'CURRENCY_USD' }, amount: 0, cost: 0, feeType: 'COMMISSION' },
    { instrument: { assetType: 'COLLECTIVE_INVESTMENT', symbol, description: `${symbol} ETF` }, amount: shares, cost: -shares * price, price },
  ],
  ...extra,
});
const cash = (id, day, type, netAmount, description, extra = {}) => ({
  activityId: id, status: 'VALID', type, time: `${day}T15:00:00+0000`, tradeDate: `${day}T00:00:00+0000`, netAmount, description, transferItems: [], ...extra,
});
const booked = (day, ticker, shares, price, extra = {}) => ({
  trade_date: day, side: shares > 0 ? 'buy' : 'sell', ticker, shares: Math.abs(shares), price, fees_usd: 0,
  settled_amount_usd: -shares * price, import_key: `csv|${day}|${ticker}|${shares}`, import_source: 'schwab', account_id: 'schwab-account', ...extra,
});

try {
  execFileSync(path.join(root, 'node_modules/.bin/tsc'), [
    '-p', path.join(root, 'workers/quote/tsconfig.json'), '--outDir', outDir, '--module', 'ES2022', '--noEmit', 'false',
    '--allowImportingTsExtensions', 'false', '--rewriteRelativeImportExtensions',
  ], { stdio: 'pipe' });
  await symlink(path.join(root, 'node_modules'), path.join(outDir, 'node_modules'));
  const sync = await import(path.join(outDir, 'workers/quote/src/schwabSync.js'));
  const { resetSchwabClientForTests } = await import(path.join(outDir, 'workers/quote/src/marketData.js'));
  const { matchSchwabRows } = await import(path.join(outDir, 'src/lib/schwabSync.js'));

  // --- Only the two read endpoints are reachable -----------------------------
  for (const blocked of [
    'https://api.schwabapi.com/trader/v1/accounts/ABC/orders', 'https://api.schwabapi.com/trader/v1/accounts/ABC/transactions/../orders',
    'https://api.schwabapi.com/trader/v1/accounts/ABC', 'https://api.schwabapi.com/trader/v1/orders', 'https://evil.test/trader/v1/accounts/accountNumbers',
  ]) assert.throws(() => sync.assertSchwabTraderUrl(new URL(blocked)), /blocked_schwab_endpoint/, blocked);

  // --- Conversion ------------------------------------------------------------
  const { items, issues } = sync.schwabTransactionsToLedger([
    trade(1, '2026-12-21', 'VOO', 2, 600.1234),
    trade(2, '2026-12-22', 'VOO', -1, 610, { netAmount: 609.97, transferItems: [
      { instrument: { assetType: 'CURRENCY' }, amount: 0.03, cost: -0.03, feeType: 'SEC_FEE' },
      { instrument: { assetType: 'EQUITY', symbol: 'VOO' }, amount: -1, cost: 610, price: 610 },
    ] }),
    // 01:30 UTC is still the previous evening in New York.
    trade(3, '2026-12-23', 'QQQM', 0.5, 250, { tradeDate: '2026-12-23T01:30:00+0000' }),
    cash(4, '2026-12-22', 'ACH_RECEIPT', 1000, 'FUNDS'),
    cash(5, '2026-12-22', 'ACH_DISBURSEMENT', -50, 'FUNDS'),
    cash(6, '2026-12-22', 'DIVIDEND_OR_INTEREST', 7, 'VANGUARD S&P 500'),
    cash(7, '2026-12-22', 'DIVIDEND_OR_INTEREST', -0.7, 'NRA WITHHOLDING'),
    cash(8, '2026-12-22', 'DIVIDEND_OR_INTEREST', 0.05, 'BANK INTEREST'),
    cash(9, '2026-12-22', 'JOURNAL', -3, 'JOURNAL TO ...01'),
    cash(10, '2026-12-22', 'MEMORANDUM', 0, 'NOTE'),
    trade(11, '2026-12-22', 'OPT', 1, 5, { transferItems: [{ instrument: { assetType: 'OPTION', symbol: 'VOO 261231C' }, amount: 1, price: 5 }] }),
    trade(12, '2026-12-22', 'VOO', 1, 600, { netAmount: -650 }),
    trade(13, '2026-12-22', 'VOO', 1, 600, { status: 'PENDING' }),
    cash(14, '2026-12-22', 'RECEIVE_AND_DELIVER', 0, 'SPLIT', { transferItems: [{ instrument: { assetType: 'EQUITY', symbol: 'VOO' }, amount: 5 }] }),
  ]);
  assert.deepEqual(items.map((item) => [item.effective_date, item.side ?? item.event_type, item.ticker ?? '', Number(item.shares ?? 0), Number(item.usd_amount)]).sort(), [
    ['2026-12-21', 'buy', 'VOO', 2, -1200.25], ['2026-12-22', 'sell', 'VOO', 1, 609.97], ['2026-12-22', 'buy', 'QQQM', 0.5, -125],
    ['2026-12-22', 'broker_deposit', '', 0, 1000], ['2026-12-22', 'broker_withdrawal', '', 0, -50], ['2026-12-22', 'dividend', '', 0, 7],
    ['2026-12-22', 'tax', '', 0, -0.7], ['2026-12-22', 'interest', '', 0, 0.05],
  ].sort());
  assert.deepEqual(issues.map((row) => row.id).sort(), ['11', '12', '14', '9'], 'what cannot be booked is listed, never guessed');

  // --- Whole runs ------------------------------------------------------------
  const realFetch = globalThis.fetch;
  async function run({ api, transactions = [], cashflows = [], numbers = [{ accountNumber: '11112222', hashValue: 'HASH' }], env = {}, kv = new Map(), traderStatus = 200 }) {
    const writes = [];
    const calls = [];
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(String(input));
      calls.push(url);
      if (url.pathname === '/v1/oauth/token') return json({ access_token: 'access', expires_in: 1800 });
      if (url.hostname === 'api.schwabapi.com') {
        assert.equal(init.method ?? 'GET', 'GET');
        if (traderStatus !== 200) return json({}, traderStatus);
        return json(url.pathname.endsWith('accountNumbers') ? numbers : api);
      }
      if (url.pathname === '/rest/v1/accounts') return json([{ id: 'schwab-account', broker: 'schwab' }, { id: 'ibkr-account', broker: 'ibkr' }]);
      if (url.pathname === '/rest/v1/transactions') return json(transactions);
      if (url.pathname === '/rest/v1/cashflows') return json(cashflows);
      if (url.pathname === '/rest/v1/rpc/sync_schwab_ledger') {
        const body = JSON.parse(init.body);
        writes.push(body);
        return json({ added: body.p_trades.length + body.p_cash_events.length });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    resetSchwabClientForTests();
    try {
      const status = await sync.runSchwabSync({
        SCHWAB_CLIENT_ID: 'id', SCHWAB_CLIENT_SECRET: 'secret', SCHWAB_REDIRECT_URI: 'https://worker.test/cb', SCHWAB_REFRESH_TOKEN: 'refresh',
        SCHWAB_TOKEN_STORE: { get: async (key, type) => (type === 'json' ? JSON.parse(kv.get(key) ?? 'null') : kv.get(key) ?? null), put: async (key, value) => kv.set(key, value) },
        SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'service', SCHWAB_OWNER_USER_ID: OWNER, ...env,
      }, NOW);
      return { status, writes, calls };
    } finally {
      globalThis.fetch = realFetch;
    }
  }
  const history = [booked('2026-12-21', 'VOO', 2, 600)];
  const known = trade(1, '2026-12-21', 'VOO', 2, 600);
  const next = trade(2, '2026-12-23', 'QQQM', 1, 250);
  const refused = async (label, input, message) => {
    const { status, writes } = await run(input);
    assert.equal(writes.length, 0, `${label}: nothing is written`);
    assert.notEqual(status.state, 'ok', label);
    assert.match(status.message, message, label);
  };

  const [clean, sameAgain, pendingRow] = [
    await run({ api: [known, next], transactions: history }),
    await run({ api: [known, next], transactions: [...history, booked('2026-12-23', 'QQQM', 1, 250)] }),
    await run({ api: [known, next, cash(9, '2026-12-22', 'JOURNAL', -3, 'JOURNAL')], transactions: history }),
  ];
  assert.equal(clean.status.state, 'ok');
  assert.equal(clean.writes.length, 1);
  assert.equal(clean.writes[0].p_user_id, OWNER);
  assert.deepEqual(clean.writes[0].p_trades.map((row) => row.ticker), ['QQQM'], 'only the new trade is written');
  assert.equal(clean.calls.find((url) => url.pathname.endsWith('/transactions') && url.hostname === 'api.schwabapi.com').searchParams.get('startDate'), '2026-11-21T00:00:00.000Z');
  assert.equal(sameAgain.writes.length, 0, 'a second run writes nothing');
  assert.equal(sameAgain.status.state, 'ok');
  assert.deepEqual([pendingRow.status.state, pendingRow.writes[0].p_trades.length, pendingRow.status.issues.map((row) => row.id)], ['ok', 1, ['9']]);

  await refused('empty ledger', { api: [next] }, /先导入一次嘉信 CSV/);
  await refused('old ledger', { api: [next], transactions: [booked('2025-11-01', 'VOO', 2, 600)] }, /超出接口/);
  await refused('another account or a changed format', { api: [next], transactions: history }, /一笔都对不上/);
  await refused('nearly equal trade', { api: [known, next], transactions: [...history, booked('2026-12-23', 'QQQM', 1, 250.4)] }, /相似但不一致/);
  await refused('manual entry a day off', { api: [known, next], transactions: [...history, booked('2026-12-22', 'QQQM', 1, 250, { import_source: null, account_id: null, import_key: null })] }, /相似但不一致/);
  await refused('two accounts', { api: [known, next], transactions: history, numbers: [{ accountNumber: '11112222', hashValue: 'A' }, { accountNumber: '11113333', hashValue: 'B' }] }, /SCHWAB_ACCOUNT_LAST4/);
  await refused('truncated answer', { api: Array(3000).fill(known), transactions: history }, /达到上限/);
  await refused('no trading product', { api: [], transactions: history, traderStatus: 403 }, /Accounts and Trading Production/);
  const chosen = await run({ api: [known, next], transactions: history, env: { SCHWAB_ACCOUNT_LAST4: '3333' }, numbers: [{ accountNumber: '11112222', hashValue: 'A' }, { accountNumber: '11113333', hashValue: 'B' }] });
  assert.ok(chosen.calls.some((url) => url.pathname === '/trader/v1/accounts/B/transactions'), 'the named account is read');
  const otherBroker = await run({ api: [known, next], transactions: [...history, booked('2026-12-23', 'QQQM', 1, 250.4, { import_source: 'ibkr', account_id: 'ibkr-account' })] });
  assert.equal(otherBroker.writes[0].p_trades.length, 1, 'another broker\'s similar trade does not interfere');
  const kv = new Map();
  await run({ api: [known, next], transactions: history, kv });
  const failed = await run({ api: [], transactions: history, traderStatus: 403, kv });
  assert.equal(failed.status.lastSuccessAt, NOW.toISOString(), 'a failure keeps the last success');
  assert.equal((await run({ api: [known], transactions: history, env: { SCHWAB_OWNER_USER_ID: undefined } })).calls.length, 0, 'no owner, no request');

  // --- Matching --------------------------------------------------------------
  const rowArb = fc.record({
    day: fc.integer({ min: 0, max: 12 }), kind: fc.constantFrom('buy', 'sell', 'dividend', 'broker_deposit'),
    ticker: fc.constantFrom('AAA', 'BBB'), shares: fc.integer({ min: 1, max: 4 }), cents: fc.integer({ min: 100, max: 9000 }),
  }).map(({ day, kind, ticker, shares, cents }) => {
    const isTrade = kind === 'buy' || kind === 'sell';
    return {
      key: null, date: new Date(Date.UTC(2026, 10, 2 + day)).toISOString().slice(0, 10), kind, ticker: isTrade ? ticker : '',
      shares: isTrade ? shares : 0, amount: (kind === 'buy' ? -1 : 1) * (isTrade ? shares : 1) * cents / 100,
    };
  });
  const rowsArb = fc.array(rowArb, { maxLength: 15 });
  fc.assert(fc.property(rowsArb, rowsArb, fc.infiniteStream(fc.nat()), (old, fresh, order) => {
    const shuffled = [...old, ...fresh].map((row) => [order.next().value, row]).sort((a, b) => a[0] - b[0]).map(([, row]) => row);
    const { present, conflicts } = matchSchwabRows(shuffled, old);
    // Every booked event is found again, and new rows are written or refused, never silently dropped.
    return present.size === old.length && conflicts.length <= fresh.length;
  }), { numRuns: 2000 });
  fc.assert(fc.property(rowArb.filter((row) => row.shares > 1), fc.nat({ max: 100 }), (row, cut) => {
    const part = Math.max(1, Math.min(row.shares - 1, cut % row.shares));
    const fills = [part, row.shares - part].map((shares) => ({ ...row, shares, amount: row.amount * shares / row.shares }));
    return matchSchwabRows(fills, [row]).present.size === 2 && matchSchwabRows([row], fills).present.size === 1;
  }), { numRuns: 500 });
  console.log('Schwab sync checks passed.');
} finally {
  await rm(outDir, { recursive: true, force: true });
}
