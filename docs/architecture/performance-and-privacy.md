# Performance and Privacy Architecture

[The unified ledger](../decisions/2026-09-25-unified-portfolio-ledger.md) distinguishes investor flows from internal income and expenses. The browser uses the ledger for private figures. The quote Worker imports the same engine to write the `ledger_twr_v2` share series. Ordinary closes value positions. Adjusted benchmark closes serve as the total-return proxy. The engine and cache both represent return fields as fractions.

Method selection is owner configuration. The share read is cache-only. Its sanitized output stays independent of the writer's ability to enforce the key allowlist. Missing V2 data is reported as such so it cannot be mistaken for the legacy V1 series. [Cache writer decision](../decisions/2026-08-24-ledger-twr-v2-cache-writer.md).

Persist backfilled closes before refreshing performance. Trades, cash events and price writes invalidate affected data. The authenticated calendar may display USD profit and loss, calculated from the NAV change after removing the period's external flow. It keeps the first date without a baseline blank. Dollar P&L stays on the private surface.

Owner intent defines share scope. `report` is the default and serves sanitized dates, weights and percentage performance. `full` is an explicit per-link opt-in to read-only amounts and ledger rows through `shared_full_ledger`. Consider combinations of new fields that could reveal private data when reviewing either scope. SQL grants and both allowlists are exercised by `test:share-privacy`. That script analyzes migration text. Review dynamic SQL and run changes against an isolated database when they affect runtime policy. [Full-scope decision](../decisions/2026-10-09-full-read-only-share-scope.md).
