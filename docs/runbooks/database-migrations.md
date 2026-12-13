# Database Migration Runbook

## Rules

CI compares migration blobs and ordering against the base commit. Add schema
changes in a new file following the existing migration sequence.

- Prefer idempotent statements where they are compatible with the intended
  change.
- Review security-definer functions and grants explicitly.
- Do not run a production migration without explicit authorization.

## Development Flow

1. Read the current migration tail and all callers affected by the change.
2. Add a new migration under `supabase/migrations/`.
3. Run `test:migration-numbering` and `test:migration-overloads` locally.
4. Apply to a development project or fresh local database.
5. Verify RLS, function grants, and expected rows.
6. For performance changes, run:

```bash
npm run test:finance
```

7. Run `supabase/performance_cache_verify.sql` against the development project
   when the performance cache contract changes.
8. Run typecheck and build for changed client/RPC contracts.

## Performance Cache Backfill

Price backfill must synchronously persist `daily_prices` before refreshing the
performance cache. After refresh, refetch price coverage, performance status,
and portfolio history.

## Share Privacy Review

Run `test:share-privacy` for the report and owner-opted-in full scopes. Review
combinations of fields and verify actual permissions on an isolated database.
See [the share boundary](../architecture/performance-and-privacy.md).
