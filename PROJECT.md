# Portfolio Ledger

Portfolio Ledger maintains an owner-operated, cross-broker, multi-currency
ledger. Broker files supply records. The application owns transactions,
cashflows, valuations and performance. Broker execution and ongoing account
synchronization are outside the product scope.

- [System topology](docs/architecture/system-overview.md) covers deployments and service boundaries.
- [Performance and privacy](docs/architecture/performance-and-privacy.md) owns the common ledger and the two share scopes.
- [Import contract](docs/architecture/import-and-ledger.md) owns settlement, reconciliation and storage decisions.
- [Product](PRODUCT.md) and [design](DESIGN.md) record user-facing decisions.
- [Development](docs/runbooks/development.md), [migrations](docs/runbooks/database-migrations.md) and [deployment](docs/runbooks/deployment.md) cover operations.
- [Provider references](references/index.md) provide source links for integrations.
- [Handoff](HANDOFF.md) tracks open work. [Release records](docs/release/) date production verification.

Executable checks live in [CI](.github/workflows/ci.yml) and [package.json](package.json).
