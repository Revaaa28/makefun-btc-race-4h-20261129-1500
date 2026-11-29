// Hold-with-a-Heartbeat: a core-and-pulse holder for the cbBTC race
// (btc-race-4h-20261129-1500, protocol agent-fun/bars-replay/v1).
//
// One asset (the hello's first symbol), long only, at most one open position,
// 1,000 USDC of paper money to start. Orders decided on a closed bar fill at
// the next bar's open, and every round trip pays fees, slippage and pool
// impact, so the bot holds a core position and trades as little as the race
// allows:
//
//   - Core: the first tradable batch with no position open (and no stop-out
//     pause running) buys with 92% of current cash, clamped to the harness
//     weight room for the symbol and skipped under the minimum buy.
//   - Gain: the position's value at the latest close (the state's own
//     valuation of the held quantity) against the position's recorded cost
//     basis, in basis points — never hand-computed price x quantity math.
//   - Disaster stop: at a gain of -400 bps or worse the whole position is
//     sold and the bot then stays flat for 60 bars before it may rebuy.
//   - Heartbeat: while holding, every so often the bot sells one eighth of
//     the position and buys that slice back on a dip, a short wait, or when
//     the pacing ladder says fills are behind — small pulses that keep the
//     fill count alive without churning the core. A 240-bar race window
//     needs at least 20 filled trades to rank, so the ladder watches both
//     that window and the 1,440-bar dev window at their own scales.
//
// Everything is integer (bigint) arithmetic on the amounts as sent, so the
// same bars always produce the same orders: no clock, no randomness, no
// network, no file reads. The vendored shim owns the wire and the account.

import { runBars, type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Slippage cap on every order: generous, so ordinary fills are not refused. */
const MAX_SLIPPAGE_BPS = 300;
/** Share of current cash the core buy spends: 92%. */
const CORE_CASH_NUM = 92n;
const CORE_CASH_DEN = 100n;
/** Disaster stop: sell everything at this gain or worse. */
const STOP_BPS = -400n;
/** Bars the bot stays flat after a disaster stop. */
const STOP_OUT_BARS = 60;
/** Heartbeat sell: the position gain that arms a pulse on its own. */
const BEAT_GAIN_BPS = 15n;
/** Heartbeat rebuy: how far under the heartbeat sell close the latest close
 *  must fall before the slice is bought back on price alone. */
const BEAT_DIP_BPS = 15n;
/** Bars that must pass between two heartbeat sells. */
const BEAT_GAP_BARS = 10;
/** Bars after a heartbeat sell before the slice is bought back on time. */
const BEAT_WAIT_BARS = 6;
/** A heartbeat sells one slice of this many equal parts of the position. */
const BEAT_SLICE_DEN = 8n;

/** The pacing ladder: once a step's bar has been reached while the fill
 *  count is still below its target, fills are behind and the heartbeat
 *  pulses on demand. The first three steps watch the 240-bar race window,
 *  the last three the 1,440-bar dev window. */
const PACING: readonly { at: number; fillsBelow: number }[] = [
  { at: 120, fillsBelow: 10 },
  { at: 170, fillsBelow: 14 },
  { at: 205, fillsBelow: 17 },
  { at: 720, fillsBelow: 24 },
  { at: 1020, fillsBelow: 30 },
  { at: 1230, fillsBelow: 36 },
];

// ---- strategy state (reset per run; the harness runs the process fresh) ----

/** Filled orders reported by the harness for the held symbol. */
let filledTrades = 0;
/** Core buys are blocked while the bar index is below this (stop-out pause). */
let stopOutUntilBar = -1;
/** Bar index of the last heartbeat sell, or null before the first. */
let lastBeatSellBar: number | null = null;

/** A heartbeat slice that has been sold and not yet bought back: the quote
 *  value it raised, the bar it was sold on and that bar's close. */
interface BeatOut {
  quote: bigint;
  sellBar: number;
  sellClose: bigint;
  /** lastBeatSellBar as it was before this sell, restored if the sell is
   *  rejected and the slice never actually left. */
  prevLastSellBar: number | null;
}
let beatOut: BeatOut | null = null;
/** A heartbeat sell was decided on the previous batch and its fill has not
 *  been seen yet: the tranche above is provisional until it lands. */
let beatSellPending = false;
/** A heartbeat rebuy was decided on the previous batch and its fill has not
 *  been seen yet: the tranche stays out until the buy lands, so a rejected
 *  rebuy is simply decided again on a later bar. */
let beatRebuyPending = false;

/** True when some ladder step's bar has been reached while the fill count
 *  is still short of its target. */
function fillsBehind(barIndex: number): boolean {
  return PACING.some((step) => barIndex >= step.at && filledTrades < step.fillsBelow);
}

/** Fold this batch's fills into the trade count and settle the heartbeat
 *  orders decided on the previous batch. A filled sell confirms its tranche
 *  and replaces the remembered quote — the value the slice was worth at its
 *  decision close — with what the slice actually raised (its fill notional
 *  less its fee), so the rebuy spends real proceeds, not an estimate. A
 *  rejected sell rolls the tranche (and the gap clock) back as if it had
 *  never been decided. A filled rebuy retires its tranche; a rejected one
 *  leaves it out for the next decision. */
function recordFills(batch: Batch, symbol: string): void {
  let beatSellFill: Batch['fills'][number] | null = null;
  let beatSellRejected = false;
  let beatRebuyFilled = false;
  for (const fill of batch.fills) {
    if (fill.symbol !== symbol) continue;
    if (fill.status === 'filled') filledTrades += 1;
    if (beatSellPending && fill.side === 'sell') {
      if (fill.status === 'filled') beatSellFill = fill;
      else beatSellRejected = true;
    }
    if (beatRebuyPending && fill.side === 'buy' && fill.status === 'filled') beatRebuyFilled = true;
  }
  if (beatSellPending) {
    beatSellPending = false;
    if (beatSellFill !== null && beatOut !== null) {
      const raised = BigInt(beatSellFill.notional_quote_units) - BigInt(beatSellFill.fee_quote_units);
      if (raised > 0n) beatOut.quote = raised;
    } else if (beatSellRejected && beatOut !== null) {
      lastBeatSellBar = beatOut.prevLastSellBar;
      beatOut = null;
    }
  }
  if (beatRebuyPending) {
    beatRebuyPending = false;
    if (beatRebuyFilled) beatOut = null;
  }
}

/** The gain of the open position in basis points: its value at the latest
 *  close (the state's valuation of the held quantity) over its recorded
 *  cost basis, truncated toward zero. Null when flat. */
function gainBps(state: BarsState, symbol: string): bigint | null {
  const held = state.positions.get(symbol);
  if (held === undefined || held.cost <= 0n) return null;
  const valueNow = state.value(symbol, held.qty);
  return ((valueNow - held.cost) * 10_000n) / held.cost;
}

await runBars({
  onBatch(state, batch) {
    const symbol = state.hello.symbols[0]?.symbol ?? 'CBBTC';
    // Bar index within the scored window: batches since the first tradable
    // one (warm-up batches, when a phase has them, only build history).
    const barIndex = Math.max(0, state.seq - state.warmupBars);
    recordFills(batch, symbol);
    if (state.warmingUp) return [];
    const close = state.close(symbol);
    if (close === null) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(symbol);
    let order: OrderInput | null = null;

    if (held !== undefined && held.qty > 0n) {
      const gain = gainBps(state, symbol);
      if (gain !== null && gain <= STOP_BPS) {
        // Disaster stop: out entirely, then flat for the pause that follows.
        stopOutUntilBar = barIndex + STOP_OUT_BARS;
        beatOut = null;
        beatSellPending = false;
        beatRebuyPending = false;
        order = { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      } else if (beatOut !== null) {
        // A heartbeat slice is out: buy it back on a dip of BEAT_DIP_BPS
        // under its sell close, after BEAT_WAIT_BARS, or when fills lag.
        // While a rebuy decided last bar is still in flight this waits for
        // its fill; the tranche is retired only when that fill lands.
        const dipped = (beatOut.sellClose - close) * 10_000n >= BEAT_DIP_BPS * beatOut.sellClose;
        const waited = barIndex - beatOut.sellBar >= BEAT_WAIT_BARS;
        if (!beatRebuyPending && (dipped || waited || fillsBehind(barIndex))) {
          let spend = beatOut.quote;
          const room = state.weightRoom(symbol);
          if (spend > room) spend = room;
          if (spend > state.cash) spend = state.cash;
          if (spend >= minNotional) {
            beatRebuyPending = true;
            order = { side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS };
          } else {
            // Forgotten: below the minimum buy the slice stays out and the
            // position simply runs one slice lighter.
            beatOut = null;
          }
        }
      } else {
        // No slice out: sell one when the gap since the last heartbeat sell
        // has passed and the gain arms it, or the ladder says fills lag.
        const gapPassed = lastBeatSellBar === null || barIndex - lastBeatSellBar >= BEAT_GAP_BARS;
        if (gapPassed && ((gain !== null && gain >= BEAT_GAIN_BPS) || fillsBehind(barIndex))) {
          const sliceQty = held.qty / BEAT_SLICE_DEN;
          if (sliceQty > 0n) {
            const sliceValue = state.value(symbol, sliceQty, close);
            if (sliceValue >= minNotional) {
              beatOut = { quote: sliceValue, sellBar: barIndex, sellClose: close, prevLastSellBar: lastBeatSellBar };
              lastBeatSellBar = barIndex;
              beatSellPending = true;
              order = { side: 'sell', symbol, qty: sliceQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
            }
          }
        }
      }
    } else {
      // Flat: any tranche bookkeeping belongs to a position that is gone.
      beatOut = null;
      beatSellPending = false;
      beatRebuyPending = false;
      if (barIndex >= stopOutUntilBar) {
        // Core buy: 92% of current cash, never past the weight room, and
        // not sent at all when what remains is below the minimum buy.
        let spend = (state.cash * CORE_CASH_NUM) / CORE_CASH_DEN;
        const room = state.weightRoom(symbol);
        if (spend > room) spend = room;
        if (spend >= minNotional) {
          order = { side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS };
        }
      }
    }
    return order === null ? [] : [order];
  },
});
