# 穿透式组合敞口

穿透从账本持仓的美元估值开始。ETF 未能匹配的成分和权重仍计入未穿透市值。组合权重以持仓净值为分母，股票敞口权重使用扣除现金类资产并计入杠杆融资的名义权益分母。杠杆 ETF 按倍数借用对应标的的成分，杠杆融资单列，持仓净值仍按实际市值计算。

- 指标与类型见 [`lookThrough.ts`](../src/lib/calc/lookThrough.ts)，监控线见 [`exposureConfig.ts`](../src/lib/calc/exposureConfig.ts)。
- 杠杆成分与刷新范围分别以 [`etf-holdings.json`](../src/data/etf-holdings.json) 和 [`0060_etf_universe_leveraged_underlying.sql`](../supabase/migrations/0060_etf_universe_leveraged_underlying.sql) 为准。
- ETF 成分覆盖和来源行为由 `npm run test:etf-holdings` 检查。

旧的券商账户同步提案和建表草稿见 `7fbc3b3:docs/LOOKTHROUGH_SPEC.md`。现行数据边界以 [导入与账本契约](architecture/import-and-ledger.md) 为准。
