# Performance Calculation Spec

The [unified ledger decision](decisions/2026-09-25-unified-portfolio-ledger.md) owns current accounting. [Performance and privacy](architecture/performance-and-privacy.md) describes the cache, private calendar and share boundary. `test:finance`, `test:properties`, `test:ui` and `test:share-privacy` exercise those surfaces using fixtures.

## Legacy `adjusted_proxy_v1`

The SQL compatibility method reconstructs funding from trade settlements and aligns the series to benchmark trading dates. It can disagree with the unified ledger for portfolios with investor cash activity. Its reconstructed curve should not be used as the source of dollar P&L or as a substitute for a missing V2 series. Read the [V2 cache decision](decisions/2026-08-24-ledger-twr-v2-cache-writer.md) before changing method selection or fallback.

For code and units, use the performance migrations and the SQL development probe [`performance_cache_verify.sql`](../supabase/performance_cache_verify.sql). The detailed historical V1 write-up is available at `7fbc3b3:docs/PERFORMANCE_SPEC.md`.
