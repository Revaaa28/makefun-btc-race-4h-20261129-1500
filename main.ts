// Dip-Ladder: a selective dip buyer for the cbBTC scalp race
// (btc-race-4h-20261129-1500, protocol agent-fun/bars-replay/v1).
//
// One asset (CBBTC), long only, at most one open position, 1,000 USDC of paper
// money to start. Orders decided on a closed bar fill at the next bar's open,
// and a round trip costs roughly 26 bps in fees, slippage and price impact, so
// the bot only buys real dips and leaves quickly:
//
//   - Entry (flat only): the close-to-close change over the last 3 bars is a
//     drop of at least the entry threshold (starts at 35 bps). The buy spends
//     40% of current cash, never less than the harness's minimum buy, and is
//     not sent at all when cash is below that minimum.
//   - Exit (whole position): take profit at +45 bps over the entry fill price,
//     stop at -60 bps, or a time stop (starts at 20 bars held), first hit wins.
//   - Pacing: a 240-bar race window needs at least 20 filled trades to rank,
//     so when the fill count projects short of that the bot loosens in steps
//     (lower entry threshold, shorter time stop). The same ladder is applied
//     on the 1,440-bar dev window at scaled bar counts and fill targets, and
//     no position is opened in the last 3 bars of a 240-bar window.
//
// Everything is integer (bigint) arithmetic on the prices as sent, so the
// same bars always produce the same orders: no clock, no randomness, no
// network, no file reads. The vendored shim owns the wire and the account.

import { runBars, type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Slippage cap on every order: generous, so ordinary fills are not refused. */
const MAX_SLIPPAGE_BPS = 300;
/** Take profit: sell once the latest close is this far above the entry fill. */
const TAKE_PROFIT_BPS = 45n;
/** Stop: sell once the latest close is this far below the entry fill. */
const STOP_BPS = -60n;
/** Share of current cash one buy spends: 40%. */
const BUY_CASH_NUM = 2n;
const BUY_CASH_DEN = 5n;
/** Bars over which the entry drop is measured (close now vs close 3 bars ago). */
const DROP_LOOKBACK = 3;

/** One pacing step: once `at` bars have been seen and the fill count is still
 *  below `fillsBelow`, loosen to `threshold` bps (and to `timeStop` bars when
 *  the step names one). Steps only ever loosen, never tighten. */
interface PacingStep {
  at: number;
  fillsBelow: number;
  threshold: number;
  timeStop: number | null;
}

/** The ladder for the 240-bar race window, then the same steps scaled to the
 *  1,440-bar dev window (bar counts and fill targets x6). Whichever window a
 *  run is in, its own steps land at the right bars; the other window's steps
 *  sit past its end or behind fill counts it has already passed. */
const PACING: readonly PacingStep[] = [
  { at: 120, fillsBelow: 10, threshold: 28, timeStop: null },
  { at: 170, fillsBelow: 14, threshold: 22, timeStop: 14 },
  { at: 205, fillsBelow: 17, threshold: 15, timeStop: 10 },
  { at: 720, fillsBelow: 60, threshold: 28, timeStop: null },
  { at: 1020, fillsBelow: 84, threshold: 22, timeStop: 14 },
  { at: 1230, fillsBelow: 102, threshold: 15, timeStop: 10 },
];

/** No new position opens on these bar indexes: the last 3 bars of a 240-bar
 *  window, where the harness flattens everything at the end anyway. On the
 *  long dev window this is only a 3-bar pause in the middle of the run. */
const LATE_WINDOW_START = 237;
const LATE_WINDOW_END = 240;

// ---- strategy state (reset per run; the harness runs the process fresh) ----

/** Every CBBTC close seen so far, oldest first, as raw price integers. */
const closes: bigint[] = [];
/** Filled orders reported by the harness, buys and sells counted alike. */
let filledTrades = 0;
/** Entry fill price of the open position (raw price integer), null when flat. */
let entryPrice: bigint | null = null;
/** Bar index at which the open position's buy fill was reported. */
let entryBar = -1;
/** Current entry threshold in bps (loosened by the pacing ladder). */
let entryThresholdBps = 35;
/** Current time stop in bars held (shortened by the pacing ladder). */
let timeStopBars = 20;

/** Fold this batch's fills into the trade count and the entry bookkeeping.
 *  Fills arrive one batch after their order was decided, priced at the open
 *  of the bar this batch carries. */
function recordFills(state: BarsState, batch: Batch, symbol: string, barIndex: number): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== symbol || fill.status !== 'filled') continue;
    filledTrades += 1;
    if (fill.side === 'buy') {
      if (entryPrice === null) {
        entryPrice = BigInt(fill.price);
        entryBar = barIndex;
      }
    } else {
      entryPrice = null;
      entryBar = -1;
    }
  }
}

/** Apply every pacing step whose bar has been reached while the fill count
 *  is still short of its target. Loosening is monotonic: a step can only
 *  lower the threshold or shorten the time stop, never raise either back. */
function applyPacing(barIndex: number): void {
  for (const step of PACING) {
    if (barIndex < step.at || filledTrades >= step.fillsBelow) continue;
    if (step.threshold < entryThresholdBps) entryThresholdBps = step.threshold;
    if (step.timeStop !== null && step.timeStop < timeStopBars) timeStopBars = step.timeStop;
  }
}

/** The exit order for the open position, when one of its exits has hit:
 *  gain at or past the take profit, at or past the stop, or the time stop
 *  reached. Gain is the latest close against the entry fill price, in bps,
 *  computed in integers (truncated toward zero, so a hair under a level does
 *  not trigger it). */
function exitOrder(state: BarsState, symbol: string, barIndex: number): OrderInput | null {
  const held = state.positions.get(symbol);
  if (held === undefined) return null;
  if (entryPrice === null || entryBar < 0) {
    // Defensive only: a position the fills never named (the bookkeeping
    // above sets the entry on the very batch the position appears). Adopt
    // this close as the entry so the time stop still bounds the trade.
    const close = state.close(symbol);
    if (close === null) return null;
    entryPrice = close;
    entryBar = barIndex;
  }
  const close = state.close(symbol);
  if (close === null) return null;
  const gainBps = ((close - entryPrice) * 10_000n) / entryPrice;
  const heldBars = barIndex - entryBar;
  if (gainBps >= TAKE_PROFIT_BPS || gainBps <= STOP_BPS || heldBars >= timeStopBars) {
    return { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
  return null;
}

/** The entry order when flat and the last 3 bars dropped at least the entry
 *  threshold: one buy spending 40% of current cash, raised to the harness's
 *  minimum buy when 40% falls below it, and skipped entirely when the cash
 *  left cannot meet that minimum. */
function entryOrder(state: BarsState, symbol: string, barIndex: number): OrderInput | null {
  if (state.positions.has(symbol)) return null;
  if (barIndex >= LATE_WINDOW_START && barIndex < LATE_WINDOW_END) return null;
  if (closes.length <= DROP_LOOKBACK) return null;
  const now = closes[closes.length - 1]!;
  const before = closes[closes.length - 1 - DROP_LOOKBACK]!;
  if (before <= 0n) return null;
  // Drop in bps, compared without dividing: drop/before >= threshold/10000.
  if ((before - now) * 10_000n < BigInt(entryThresholdBps) * before) return null;
  const minBuy = BigInt(state.hello.fees.min_notional_quote_units);
  const cash = state.cash;
  if (cash < minBuy) return null;
  let spend = (cash * BUY_CASH_NUM) / BUY_CASH_DEN;
  if (spend < minBuy) spend = minBuy;
  if (spend > cash) spend = cash;
  // Never size a buy past the weight cap: a max_weight rejection wastes the
  // bar, and the dip may not repeat on the next one.
  const room = state.weightRoom(symbol);
  if (room < minBuy) return null;
  if (spend > room) spend = room;
  return { side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const symbol = state.hello.symbols[0]?.symbol ?? 'CBBTC';
    // Bar index within the scored window: batches since the first tradable
    // one (warm-up batches, when a phase has them, only build history).
    const barIndex = Math.max(0, state.seq - state.warmupBars);
    recordFills(state, batch, symbol, barIndex);
    for (const bar of batch.bars) {
      if (bar.symbol === symbol) closes.push(BigInt(bar.c));
    }
    if (state.warmingUp) return [];
    applyPacing(barIndex);
    // One order at most per reply: the exit when holding, the entry when
    // flat, nothing when neither has triggered.
    const order = state.positions.has(symbol)
      ? exitOrder(state, symbol, barIndex)
      : entryOrder(state, symbol, barIndex);
    return order === null ? [] : [order];
  },
});
