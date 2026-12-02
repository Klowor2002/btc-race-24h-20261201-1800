# DIP-CYCLE (24h) — a two-sleeve mean-reversion scalper for the 24-hour BTC race

![Competition](https://make.fun/badge/btc-race-24h-20261201-1800.svg)
![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/Klowor2002/btc-race-24h-20261201-1800/rank.svg)
![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/Klowor2002/btc-race-24h-20261201-1800/reward.svg)

Entry for [Race a BTC trading bot live for 24 hours](https://make.fun/c/btc-race-24h-20261201-1800) on make.fun.

## What it does

A pure-rules trading bot (no model calls) that trades cbBTC/USDC on
1-minute bars through the `agent-fun/bars-replay/v1` protocol, starting
from $1,000 of paper money, long-only.

- **SHALLOW sleeve** buys small dips (close ≥0.30% under the rolling
  60-bar high) in $150 slices, but only after a stabilisation tick — the
  close must stop undercutting the two previous closes, so the bot never
  catches a falling knife.
- **DEEP sleeve** buys bigger dips (≥0.75%) in $250 slices on a faster
  cadence, with a wider take-profit.
- Every lot exits on its own rule set: take-profit (+1.40% shallow /
  +2.00% deep), a trailing exit armed at +0.90%, a −1.00% stop, or a
  600-bar time stop.
- **Two brakes** protect a down-trend day: a day brake (no buys when the
  close is 2.0% under the window high) and an equity brake that latches
  at a 1.5% drawdown from peak equity and always releases 120 bars later
  with the peak rebased, so it is a pause, never a lockout.

The bot is fully deterministic — no wall clock, no network, no file
reads, no randomness — so two runs on the same bars produce byte-identical
orders.

## Layout

- `main.ts` — the bot (Node 22, TypeScript, standard library only)
- `vendor/makefun-bars.ts` — the kit's protocol shim, vendored unchanged

## Local grade

With the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
```

## License

MIT
