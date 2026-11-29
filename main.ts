// Swing-Ladder: a dip-buying swing core with rung exits and a pacing
// ladder for the cbBTC race (btc-race-4h-20261129-1500, protocol
// agent-fun/bars-replay/v1).
//
// One asset (the hello's first symbol), long only, at most one open
// position, 1,000 USDC of paper money to start. Orders decided on a closed
// bar fill at the next bar's open, and every round trip pays fees,
// slippage and pool impact. The shape, from the dev tape's ex-post
// optimal schedule: the money is in a few patient swings held at size,
// not in scalp churn — so the core buys deep dips at 90% of cash and
// sells into strength in rungs, while a pacing ladder of small slice
// sales and rebuys keeps the fill count alive (a 240-bar race window
// needs at least 20 filled trades to rank).
//
//   - Entry: flat, the bot buys with 90% of current cash when the latest
//     close sits at least 35 bps under the close 3 bars earlier — unless
//     a regime brake is active (the 120-bar return under -100 bps, or
//     the 30-bar return under -60 bps: no catching a falling knife).
//   - Gain: the position's value at the latest close (the state's own
//     valuation of the held quantity) against the position's recorded
//     cost basis, in basis points — never hand-computed price x quantity
//     math.
//   - Disaster exit: at a gain of -160 bps or worse, or after 600 bars
//     held, the whole position is sold.
//   - Add-on: a position worth under 35% of equity is topped back up
//     with 90% of current cash when the entry signal fires brake-free.
//   - Small-tail exit: a position worth under 20% of equity is sold
//     whole once it is at least +25 bps up or 10 bars old.
//   - Rung exits: at gains of +80, +160, +240, ... bps one quarter of
//     the held quantity is sold (the whole position when that quarter
//     is worth less than the minimum notional).
//   - Pacing ladder: fills target 24 per 240 bars. Behind pace, one
//     sixth of the position is sold and remembered; the slice is bought
//     back when the close falls 8 bps under its sale price or 6 bars
//     pass. While a rebuy is pending the ladder takes no other action.
//
// Everything is integer (bigint) arithmetic on the amounts as sent, so
// the same bars always produce the same orders: no clock, no randomness,
// no network, no file reads. The vendored shim owns the wire and the
// account.

import { runBars, type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Slippage cap on every order: generous, so ordinary fills are not refused. */
const MAX_SLIPPAGE_BPS = 300;
/** Entry signal: the latest close at least this far under the close
 *  ENTRY_LOOKBACK bars earlier. */
const ENTRY_DIP_BPS = 35n;
const ENTRY_LOOKBACK = 3;
/** Share of current cash an entry or add-on buy spends: 90%. */
const BUY_CASH_NUM = 90n;
const BUY_CASH_DEN = 100n;
/** Regime brakes: no entries while the return over the long (short)
 *  lookback is below the long (short) floor. */
const BRAKE_LONG_BARS = 120;
const BRAKE_LONG_BPS = 100n;
const BRAKE_SHORT_BARS = 30;
const BRAKE_SHORT_BPS = 60n;
/** Disaster exit: sell everything at this gain or worse... */
const DISASTER_BPS = -160n;
/** ...or once the position has been held this many bars. */
const MAX_HOLD_BARS = 600;
/** Add-on: top up a position worth less than this share of equity. */
const ADDON_MAX_SHARE = 35n;
/** Small-tail exit: sell a position worth less than this share of
 *  equity once it is TAIL_GAIN_BPS up or TAIL_MIN_HOLD_BARS old. */
const TAIL_MAX_SHARE = 20n;
const TAIL_GAIN_BPS = 25n;
const TAIL_MIN_HOLD_BARS = 10;
/** Rung exits: one rung per RUNG_STEP_BPS of gain, selling one
 *  RUNG_DEN-th of the held quantity each. */
const RUNG_STEP_BPS = 80n;
const RUNG_DEN = 4n;
/** Pacing ladder: LADDER_FILLS filled trades per LADDER_WINDOW bars. */
const LADDER_FILLS = 24;
const LADDER_WINDOW = 240;
/** A ladder sell parts with one LADDER_SLICE_DEN-th of the position. */
const LADDER_SLICE_DEN = 6n;
/** Ladder rebuy: the close this far under the slice's sale price... */
const REBUY_DIP_BPS = 8n;
/** ...or this many bars after the sale, whichever comes first. */
const REBUY_WAIT_BARS = 6;

// ---- strategy state (reset per run; the harness runs the process fresh) ----

/** Every close seen for the traded symbol, oldest first. */
const closes: bigint[] = [];
/** Filled orders reported by the harness for the held symbol. */
let filledTrades = 0;
/** Bar index of the first buy fill of the current position episode,
 *  or null while flat. */
let entryBar: number | null = null;
/** Rung exits taken in the current position episode. */
let rungsTaken = 0;

/** A ladder slice that has been sold and not yet bought back. */
interface LadderOut {
  /** Quantity sold. */
  qty: bigint;
  /** The close on the bar the sale was decided (its sale price). */
  sellClose: bigint;
  /** Bar index the sale was decided on. */
  sellBar: number;
  /** True once the sale's fill has been seen; false while it is in
   *  flight. A rejected sale forgets the slice entirely. */
  settled: boolean;
}
let ladderOut: LadderOut | null = null;
/** The sell decided on the previous batch, whose fill has not been seen
 *  yet: 'rung' (count the rung when it lands), 'ladder' (settle the
 *  slice above) or 'full' (nothing to settle). */
let pendingSell: 'rung' | 'ladder' | 'full' | null = null;
/** A ladder rebuy was decided on the previous batch and its fill has
 *  not been seen yet: the slice stays out until the buy lands, so a
 *  rejected rebuy is simply decided again on a later bar. */
let rebuyPending = false;

/** The entry signal: the latest close at least ENTRY_DIP_BPS under the
 *  close ENTRY_LOOKBACK bars earlier. */
function entrySignal(): boolean {
  const n = closes.length;
  if (n <= ENTRY_LOOKBACK) return false;
  const now = closes[n - 1]!;
  const before = closes[n - 1 - ENTRY_LOOKBACK]!;
  return (before - now) * 10_000n >= ENTRY_DIP_BPS * before;
}

/** True while either regime brake is active: the return over the last
 *  BRAKE_LONG_BARS bars below -BRAKE_LONG_BPS, or over the last
 *  BRAKE_SHORT_BARS bars below -BRAKE_SHORT_BPS. A lookback with too
 *  little history cannot brake. */
function brakeActive(): boolean {
  const n = closes.length;
  const now = closes[n - 1];
  if (now === undefined) return false;
  if (n > BRAKE_LONG_BARS) {
    const before = closes[n - 1 - BRAKE_LONG_BARS]!;
    if ((before - now) * 10_000n > BRAKE_LONG_BPS * before) return true;
  }
  if (n > BRAKE_SHORT_BARS) {
    const before = closes[n - 1 - BRAKE_SHORT_BARS]!;
    if ((before - now) * 10_000n > BRAKE_SHORT_BPS * before) return true;
  }
  return false;
}

/** True when the filled count is behind the ladder's pace target at
 *  this bar: target (barIndex + 1) * LADDER_FILLS / LADDER_WINDOW + 1,
 *  compared in integers. */
function fillsBehind(barIndex: number): boolean {
  return filledTrades * LADDER_WINDOW < (barIndex + 1) * LADDER_FILLS + LADDER_WINDOW;
}

/** The gain of the open position in basis points: its value at the
 *  latest close (the state's valuation of the held quantity) over its
 *  recorded cost basis, truncated toward zero. Null when flat. */
function gainBps(state: BarsState, symbol: string): bigint | null {
  const held = state.positions.get(symbol);
  if (held === undefined || held.cost <= 0n) return null;
  const valueNow = state.value(symbol, held.qty);
  return ((valueNow - held.cost) * 10_000n) / held.cost;
}

/** Fold this batch's bars and fills into the strategy state: closes,
 *  the trade count, the episode clock, and the settlement of the orders
 *  decided on the previous batch. A filled rung sell counts its rung; a
 *  filled ladder sell settles its slice (a rejected one forgets it); a
 *  filled ladder rebuy retires its slice. */
function recordBatch(batch: Batch, symbol: string, barIndex: number): void {
  for (const bar of batch.bars) {
    if (bar.symbol === symbol) closes.push(BigInt(bar.c));
  }
  let sellFilled = false;
  let sellRejected = false;
  let rebuyFilled = false;
  for (const fill of batch.fills) {
    if (fill.symbol !== symbol) continue;
    if (fill.status === 'filled') {
      filledTrades += 1;
      if (fill.side === 'buy' && entryBar === null) entryBar = barIndex;
    }
    if (pendingSell !== null && fill.side === 'sell') {
      if (fill.status === 'filled') sellFilled = true;
      else sellRejected = true;
    }
    if (rebuyPending && fill.side === 'buy' && fill.status === 'filled') rebuyFilled = true;
  }
  if (pendingSell !== null) {
    if (pendingSell === 'rung' && sellFilled) rungsTaken += 1;
    if (pendingSell === 'ladder' && ladderOut !== null) {
      if (sellFilled) ladderOut.settled = true;
      else if (sellRejected) ladderOut = null;
    }
    pendingSell = null;
  }
  if (rebuyPending) {
    rebuyPending = false;
    if (rebuyFilled) ladderOut = null;
  }
}

/** A buy of 90% of current cash, clamped to the weight room; null when
 *  what could be spent is below the minimum notional (or the room is). */
function buyOrder(state: BarsState, symbol: string, minNotional: bigint): OrderInput | null {
  const room = state.weightRoom(symbol);
  if (room < minNotional) return null;
  let spend = (state.cash * BUY_CASH_NUM) / BUY_CASH_DEN;
  if (spend > room) spend = room;
  if (spend < minNotional) return null;
  return { side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const symbol = state.hello.symbols[0]?.symbol ?? 'CBBTC';
    // Bar index within the scored window: batches since the first
    // tradable one (warm-up batches, when a phase has them, only build
    // history).
    const barIndex = Math.max(0, state.seq - state.warmupBars);
    recordBatch(batch, symbol, barIndex);
    if (state.warmingUp) return [];
    const close = state.close(symbol);
    if (close === null) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(symbol);
    let order: OrderInput | null = null;

    if (held !== undefined && held.qty > 0n) {
      if (entryBar === null) entryBar = barIndex;
      const heldBars = barIndex - entryBar;
      const gain = gainBps(state, symbol);
      const positionValue = state.value(symbol, held.qty);
      const equity = state.equity;

      if ((gain !== null && gain <= DISASTER_BPS) || heldBars >= MAX_HOLD_BARS) {
        // 1. Disaster exit: out entirely, on loss or on age.
        pendingSell = 'full';
        order = { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      } else if (
        positionValue * 100n < ADDON_MAX_SHARE * equity &&
        entrySignal() &&
        !brakeActive()
      ) {
        // 2. Add-on: a small position and a fresh dip, brake-free.
        order = buyOrder(state, symbol, minNotional);
      } else if (
        positionValue * 100n < TAIL_MAX_SHARE * equity &&
        ((gain !== null && gain >= TAIL_GAIN_BPS) || heldBars >= TAIL_MIN_HOLD_BARS)
      ) {
        // 3. Small-tail exit: the rump of a position, up or old.
        pendingSell = 'full';
        order = { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      } else if (gain !== null && gain >= RUNG_STEP_BPS * BigInt(rungsTaken + 1)) {
        // 4. Rung exit: one quarter at each +80 bps step of gain; the
        // whole position when that quarter is below the minimum.
        const sliceQty = held.qty / RUNG_DEN;
        if (sliceQty > 0n && state.value(symbol, sliceQty, close) >= minNotional) {
          pendingSell = 'rung';
          order = { side: 'sell', symbol, qty: sliceQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        } else {
          pendingSell = 'full';
          order = { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        }
      } else if (ladderOut !== null) {
        // 5a. Pacing ladder, rebuy side: a slice is out — buy it back
        // on a dip under its sale price or after the wait, spending
        // what the slice was worth at that price. While the slice is
        // out (or its sale is still in flight) the ladder does nothing
        // else.
        if (ladderOut.settled && !rebuyPending) {
          const dipped = (ladderOut.sellClose - close) * 10_000n >= REBUY_DIP_BPS * ladderOut.sellClose;
          const waited = barIndex - ladderOut.sellBar >= REBUY_WAIT_BARS;
          if (dipped || waited) {
            let spend = state.value(symbol, ladderOut.qty, ladderOut.sellClose);
            const room = state.weightRoom(symbol);
            if (spend > room) spend = room;
            if (spend > state.cash) spend = state.cash;
            if (spend >= minNotional) {
              rebuyPending = true;
              order = { side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS };
            }
          }
        }
      } else if (fillsBehind(barIndex) && gain !== null && gain > DISASTER_BPS) {
        // 5b. Pacing ladder, sell side: behind pace, part with one
        // sixth of the position and remember it for the rebuy.
        const sliceQty = held.qty / LADDER_SLICE_DEN;
        if (sliceQty > 0n && state.value(symbol, sliceQty, close) >= minNotional) {
          ladderOut = { qty: sliceQty, sellClose: close, sellBar: barIndex, settled: false };
          pendingSell = 'ladder';
          order = { side: 'sell', symbol, qty: sliceQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        }
      }
    } else {
      // Flat: the episode bookkeeping belongs to a position that is
      // gone — reset it, then watch for the entry dip.
      entryBar = null;
      rungsTaken = 0;
      ladderOut = null;
      pendingSell = null;
      rebuyPending = false;
      if (entrySignal() && !brakeActive()) {
        order = buyOrder(state, symbol, minNotional);
      }
    }
    return order === null ? [] : [order];
  },
});
