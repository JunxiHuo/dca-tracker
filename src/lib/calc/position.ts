import type { Database } from '../database.types';
import { normalizeSymbol } from '../symbols.ts';
import { transactionCashAmount } from './transactionAmounts.ts';

export type TxnRow = Database['public']['Tables']['transactions']['Row'];

export interface Position {
  ticker: string;
  shares: number;
  /** Average-cost basis (USD per share) over remaining shares after subtracting sells proportionally. */
  avgCost: number;
  /** FIFO cost basis (USD per share) — the cost basis of remaining shares assuming oldest-first sells. */
  fifoCost: number;
  /** Total realized P/L (USD) — for sells that closed FIFO lots. Same regardless of basis chosen. */
  realizedUsd: number;
  /** Sum of buy notional (USD) over the lifetime — useful for "total invested in this ticker". */
  totalBoughtUsd: number;
  /** Number of buy transactions (display-only). */
  buyCount: number;
}

/**
 * Aggregate transactions into per-ticker positions.
 * Computes both average-cost AND FIFO bases so the UI can toggle.
 *
 * - avg cost: classical weighted average of buys, scaled down proportionally on sells
 *   (i.e. sells don't change the avg per-share basis)
 * - fifo cost: maintain a queue of lots, sells consume oldest-first
 */
export function aggregatePositions(transactions: TxnRow[]): Position[] {
  const byTicker = new Map<string, TxnRow[]>();
  for (const t of transactions) {
    const tk = normalizeSymbol(t.ticker);
    const list = byTicker.get(tk) ?? [];
    list.push(t);
    byTicker.set(tk, list);
  }

  const out: Position[] = [];
  for (const [ticker, txns] of byTicker) {
    // Within one trade date, buys are applied before sells. Broker exports
    // are often newest-first (Schwab lists a same-day Sell above its Buy), so
    // insertion order cannot be trusted; applying the sell first would find
    // no lot, drop it, and leave a phantom holding.
    txns.sort((a, b) =>
      a.trade_date.localeCompare(b.trade_date)
      || (a.side === b.side ? 0 : a.side === 'buy' ? -1 : 1)
      || a.created_at.localeCompare(b.created_at)
      || (a.id ?? '').localeCompare(b.id ?? ''));

    // Average-cost tracking
    let avgShares = 0;
    let avgCostTotal = 0; // sum of (shares × price) for current avg-cost basis

    // FIFO tracking
    const fifoQueue: Array<{ shares: number; unitCost: number }> = [];

    let firstOpen = 0;
    let realizedUsd = 0;
    let totalBoughtUsd = 0;
    let buyCount = 0;

    for (const tx of txns) {
      const sh = Number(tx.shares);
      const px = Number(tx.price);

      if (tx.side === 'buy') {
        const buyCost = transactionCashAmount(tx);
        // avg
        avgCostTotal += buyCost;
        avgShares += sh;
        // fifo
        fifoQueue.push({ shares: sh, unitCost: buyCost / sh });
        totalBoughtUsd += buyCost;
        buyCount += 1;
      } else {
        // sell — drain fifo queue, accumulate realized P/L.
        // Oversells are rejected at the DB layer (trigger), so by the time we
        // reach this code the sell is always covered by available shares.
        let remaining = sh;
        const netSellPrice = sh > 0 ? transactionCashAmount(tx) / sh : px;
        while (remaining > 1e-9 && firstOpen < fifoQueue.length) {
          const lot = fifoQueue[firstOpen];
          const take = Math.min(remaining, lot.shares);
          realizedUsd += take * (netSellPrice - lot.unitCost);
          lot.shares -= take;
          remaining -= take;
          if (lot.shares <= 1e-9) firstOpen += 1;
        }
        // avg-cost: keep per-share basis, subtract proportional cost
        if (avgShares > 1e-9) {
          const avgBasis = avgCostTotal / avgShares;
          avgCostTotal -= avgBasis * sh;
          avgShares -= sh;
          if (avgShares < 1e-9) {
            avgShares = 0;
            avgCostTotal = 0;
          }
        }
      }
    }

    // Keep closed positions for realized P/L, but count only open lots.
    let shares = 0;
    let fifoCostTotal = 0;
    for (let i = firstOpen; i < fifoQueue.length; i++) {
      const lot = fifoQueue[i];
      shares += lot.shares;
      fifoCostTotal += lot.shares * lot.unitCost;
    }

    out.push({
      ticker,
      shares,
      avgCost: avgShares > 1e-9 ? avgCostTotal / avgShares : 0,
      fifoCost: shares > 1e-9 ? fifoCostTotal / shares : 0,
      realizedUsd,
      totalBoughtUsd,
      buyCount,
    });
  }

  const estValue = (p: Position) => p.shares * Math.max(p.avgCost, 1);
  return out.sort((a, b) => estValue(b) - estValue(a));
}

export function unrealizedPL(pos: Position, currentPrice: number | null, basis: 'avg' | 'fifo'): {
  marketValue: number;
  costBasis: number;
  unrealizedUsd: number;
  unrealizedPct: number;
} {
  const cost = basis === 'avg' ? pos.avgCost : pos.fifoCost;
  const price = currentPrice ?? cost;
  const marketValue = pos.shares * price;
  const costBasis = pos.shares * cost;
  const unrealizedUsd = marketValue - costBasis;
  const unrealizedPct = costBasis > 0 ? unrealizedUsd / costBasis : 0;
  return { marketValue, costBasis, unrealizedUsd, unrealizedPct };
}
