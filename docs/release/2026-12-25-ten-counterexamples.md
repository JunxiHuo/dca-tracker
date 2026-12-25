# 2026-12-25 Ten counterexample fixes

Scope: the SPA, the quote Worker and Supabase migrations 0063-0066. No secret,
KV or email Worker change. The owner authorized the release on 2026-12-25.

## Change

| Migration or module | Behavior |
|---|---|
| 0063 | The public share values foreign holdings in USD and counts funding once, with fees and settled amounts, as the app ledger does |
| 0064 | Manual trade edits are checked by net shares per day, like imports. A same-day sell listed above its buy no longer blocks the ticker |
| 0065 | Symbol lists and first trade dates cover the caller's own rows only; coverage compares dates instead of row counts (`.ST` still compares counts) |
| 0066 | A failed performance refresh keeps and returns its error, and no longer aborts the batch |
| NYSE calendar and sessions | Early closes end at 13:00 ET, late trading at 17:00. After 2028, holidays follow the closure rules |
| ETF holdings | The unit of weights without a percent sign is decided from the whole file |
| Ledger | Rows dated after today in UTC+14 are left out of holdings, cash and performance |

The property suites `test:properties:market` and `test:properties:sql` are new
and run in CI. Function signatures and payload keys are unchanged, so the
migrations are safe before the new SPA and Worker are live. Apply 0063-0066 in
order, before merging.

## Rollback

Code: revert the release commit. Database: a forward migration that restores
the earlier definitions: `shared_portfolio` (0041), `_check_sell_shares`
(0018), `_current_price_universe`, `tracked_symbol_coverage`, `add_tracked_symbol` and the
`tracked_symbols` read policy, and the cache refresh functions. The migrations
change no table data.

## Production

- Migrations 0063-0066 were run in the Supabase SQL editor on 2026-12-25, in
  one transaction, before the code was pushed. Fingerprints of all 12 function
  definitions match a scratch database built from the repository. Leading
  spaces were stripped on entry, so stored bodies are unindented.
- `b72a33f` is on `origin/master` (pull request 3, CI green). Cloudflare Pages
  and Workers Builds both succeeded; the site serves `index-B_AzfIgi.js`.
- All eight routes return 200, `/login` renders, `/health` and the quote route
  answer, and an unauthenticated performance refresh returns 401.
- Signed in, the overview, performance, exposure and health pages show the same
  figures as the 2026-12-05 deployment. The report share matches the ledger's
  weights, cash and time-weighted return.
- Found, both older than this release and fixed afterwards (migration 0067 and
  `src/app/exposure.tsx`): the share's per-holding
  return averages every buy and ignores fees, so it differs slightly from the
  overview; the exposure page values holdings at cost, without saying so, until
  quotes load.
