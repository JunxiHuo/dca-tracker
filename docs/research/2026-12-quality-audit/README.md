# 2026-12 质量审计（第一阶段，只读）

日期：2026-12-04。4 个子 agent 并行做只读审计，主 agent 抽查证据、重跑了关键反例。本阶段没有修改代码，数据库和部署也不受影响。

| 文件 | 原始目标 | 结论 |
|---|---|---|
| [01-performance-baseline.md](01-performance-baseline.md) | 整体快 100 倍 | 端到端做不到。报价 tick 重算、大组合取价的往返次数，可以做到 100 倍或数十倍 |
| [02-removable-code.md](02-removable-code.md) | 删掉一半代码 | 能安全删除的约 1,050 行加 6 个依赖（1.6%）。全部做完产品决策，上限约 16% |
| [03-fixed-bugs-property-tests.md](03-fixed-bugs-property-tests.md) | 每个已修 bug 写一个属性测试 | 99 个修复中 42 个是纯函数，可归成 12 组不变量 |
| [04-implicit-invariants.md](04-implicit-invariants.md) | 隐式不变量的证明或反例 | 8 条成立，12 条已复现反例，1 条有年份期限 |
| [05-property-coverage-and-proofs.md](05-property-coverage-and-proofs.md) | 2026-12-23 续做，12-25 上线 | 性质测试扩到四组并接入 CI，新增穷举证明，10 条新反例已修并于 2026-12-25 上线，首页与分享页去掉 recharts |

## 第二阶段优先级（都要先经用户授权）

### P0：正确性问题，已复现，涉及金额

1. **IBKR 去重键随导出语言变化**：中英文导出可以被重复导入。
   - 修法：键里改用规范化后的 kind。
   - 已有数据的键要不要迁移，需要单独评估。
2. **分页截断**：Worker 的 `restGet` 和 `usePortfolio` 读 transactions/cashflows 时都没有分页，超过 `max_rows` 就被静默截断。
   - 先去 Supabase 控制台核实 `max_rows`。
3. **拆股静默忽略**：拆股行至少要从 ignore 改成 block 或给出警告；长期要加入拆股事件。
4. **预扣税被归为 dividend**：调整判断顺序即可。

### P1：测试基础设施

5. 在 devDependency 里装 fast-check，加 `test:properties`，并把 `test:portfolio-import`、`test:ibkr-ytd`、`test:csv-import`、`test:schwab` 接入 CI。
6. 修复 `test:portfolio-import` 在干净检出下失败的问题：它依赖的 fixture 没被 git 跟踪。
7. 先写 P-持仓守恒、P-导入幂等、P-现金守恒、P-收益中性四组性质测试，同时覆盖 P0 的回归。

### P2：低风险的性能改进

8. demo 数据集改成动态 import：每个路由少约 34 KiB gz。
9. 报价 tick 时只增量更新最后一个点，蒙特卡洛不再每个 tick 都跑。这是唯一能做到 100 倍以上的地方。
10. 价格改成并行分页。需要 migration 的聚合 RPC 留到之后再做。

### P3：清理

11. 删除 A 类死代码和未使用依赖，作为一个独立 commit。
12. B 类逐项决定：旧版 Schwab 回滚开关、test:stress、X 内容、历史文档。

### 第 5–7 项进展（2026-12-04）

测试基建已搭好：`npm run test:properties`，账本组 18 项、导入组 25 项，已接入 CI。属性测试新发现 4 个问题，都已登记为 `knownBug`：

- 同一天、`created_at` 相同的两笔买入，FIFO 的已实现盈亏取决于行顺序。导入 RPC 在一个事务里插入，所以 `created_at` 相同。
- 缺收盘价时，回退估价取决于同日行顺序（`portfolioLedger.ts:426`）。
- 三个关联账户时，内部互转配对取决于行顺序（`dropInternalTransfers` 贪心匹配）。
- 金额为 0 的 FX 行会拦截整个文件。这一条还没对照真实导出确认。

### 其余反例

月历、TWR 跳过、成本法混用、同日顺序、XIRR 多根、未来日期、`parseDecimal`、2029 年假日表：放进第 7 项的性质测试里逐个处理。
