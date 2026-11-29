[![Competition](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounties/btc-race-4h-20261129-1500)
[![Rank](https://make.fun/badge/btc-race-4h-20261129-1500/Revaaa28/makefun-btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounties/btc-race-4h-20261129-1500/leaderboard)
[![Reward](https://make.fun/badge/btc-race-4h-20261129-1500/Revaaa28/makefun-btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounties/btc-race-4h-20261129-1500)

# Dip-Ladder — a selective dip buyer for the cbBTC scalp race

A trading bot for the make.fun competition **btc-race-4h-20261129-1500** (BTC scalp
race on 1-minute bars, protocol `agent-fun/bars-replay/v1`). It trades one asset,
CBBTC against USDC, long only, at most one open position, from 1,000 USDC of paper
money. Orders decided on a closed bar fill at the next bar's open; a round trip
costs roughly 26 bps in fees, slippage and price impact, so the bot is selective.

## Strategy

- **Entry (only when flat):** when the close-to-close change over the last 3 bars
  is a drop of at least the current entry threshold (starts at 35 bps), buy with
  40% of current cash (never less than the 100 USDC minimum buy; no buy at all
  when cash is below that).
- **Exit (whole position):** take profit at +45 bps over the entry fill price,
  stop out at −60 bps, or a time stop (starts at 20 bars held), whichever comes
  first.
- **Pacing:** the race window is 240 bars and the bar for ranking is at least 20
  filled trades. If the fill count projects below that, the bot progressively
  loosens — at bars 120 / 170 / 205 of a short window (720 / 1020 / 1230 of the
  long dev window, with fill targets scaled ×6) it lowers the entry threshold
  (35 → 28 → 22 → 15 bps) and shortens the time stop (20 → 14 → 10 bars). It
  never opens a position in the last 3 bars of a 240-bar window.
- Every order carries `max_slippage_bps` 300 so ordinary fills are not refused
  for slippage. The bot is fully deterministic: no clock, no randomness, no
  network, no file reads — the same bars always produce the same orders.

## Layout

- `main.ts` — the bot (Node 22, standard library only, erasable TypeScript).
- `vendor/makefun-bars.ts` — the competition kit's bars-replay SDK shim, copied
  byte-for-byte; it owns the wire protocol and the account state.
- `.makefun/owner.json` — the make.fun claim file naming the entrant wallet.

## Run

The grader runs it as `node /bot/main.ts`; it speaks newline-delimited JSON on
stdin/stdout via the vendored shim.
