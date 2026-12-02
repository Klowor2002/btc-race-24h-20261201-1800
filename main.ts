// DIP-CYCLE (24h) — a two-sleeve mean-reversion scalper for the 24-hour BTC race.
//
// The bot trades cbBTC/USDC on 1-minute bars over the
// agent-fun/bars-replay/v1 protocol: it reads a hello, then one batch per
// closed bar, and answers each batch with at most a handful of orders.
// Orders decided on one bar fill at the next bar's open, and a round trip
// at the slice sizes used here costs roughly 16 bps (4 bps fee + 2 bps
// modelled slippage per side, plus a few bps of price impact against a
// pool whose depth sits near a million USDC), so the bot only trades dips
// several times wider than that cost floor — and, the expensive lesson of
// the first graded draft of this design, it only buys once a dip has
// stopped making new lows, and it lets winners run to targets several
// times the round-trip cost instead of scalping out at the first bounce.
//
// Design, from the dev window's own statistics (1,440 bars: BTC +2.87%
// net, per-minute |move| median 3.0 bps / p90 10.4 bps, worst pullback
// from a rolling 60-bar high only -1.30%, 9% of bars perfectly flat):
//
//   * SHALLOW sleeve — when the close sits at least SHALLOW_DIP below the
//     rolling HIGH_LOOKBACK high AND the last two closes have both
//     stopped falling (a two-tick stabilisation: one flat bar inside a
//     slide is a pause, not a bottom, and the first draft's one-tick
//     rule bought exactly those pauses), buy one slice;
//     repeat on a slow cadence while the dip persists, up to a capped
//     stack. Each lot exits on its own: take-profit at +SHALLOW_TP, a
//     trailing exit once armed, a stop, or a time stop.
//   * DEEP sleeve — a dip of DEEP_DIP or more is rarer and mean-reverts
//     harder, so it buys bigger slices on a faster cadence with a wider
//     take-profit target.
//   * BRAKE — two independent brakes keep a down-trend day from draining
//     the bot: (1) no new buys once the close is DAY_BRAKE below the
//     highest close of the whole window so far; (2) an equity brake that
//     latches when equity draws down BRAKE_DD from its peak, and releases
//     after BRAKE_MAX_BARS bars with the peak rebased to current equity,
//     so one bad slide early in a 24-hour window can never lock the bot
//     out for the remaining twenty hours.
//
// Everything is deterministic: no wall clock, no network, no file reads,
// no randomness at all — the same hello and batches always produce the
// same orders, byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { Batch, BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const PRICE_SCALE = 100_000; // hello says price_scale 5 for CBBTC
const USD = 1_000_000n; // one USDC in quote units

// ---- tunables (graded variants differed only in these + the notes) ----
const HIGH_LOOKBACK = 60; // bars in the rolling high the dip is measured from
const SHALLOW_DIP = 0.0030; // 0.30% below the rolling high arms the shallow sleeve
const SHALLOW_SLICE_USD = 150n; // every buy is >= $100 by design
const SHALLOW_EVERY = 3; // bars between shallow slices inside one dip
const SHALLOW_MAX_LOTS = 4;
const SHALLOW_TP = 0.0140; // +1.40% take-profit per shallow lot
const DEEP_DIP = 0.0075; // 0.75% below the rolling high arms the deep sleeve
const DEEP_SLICE_USD = 250n;
const DEEP_EVERY = 2;
const DEEP_MAX_LOTS = 3;
const DEEP_TP = 0.0200; // +2.00% take-profit per deep lot
const TRAIL_ARM = 0.0090; // trailing exit arms at +0.90% over a lot's entry
const TRAIL_KEEP = 0.0040; // ...and fires when the close falls back to +0.40%
const STOP = 0.0100; // -1.00% stop per lot
const TIME_STOP = 600; // a lot still open after 600 bars is sold
const DAY_BRAKE = 0.020; // no buys when close is 2.0% under the window high
const BRAKE_DD = 0.015; // equity brake latches at 1.5% drawdown from peak
const BRAKE_MAX_BARS = 120; // ...and always releases 120 bars later, peak rebased
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 200;

// ---- lot bookkeeping ---------------------------------------------------
// The harness allows a single aggregate position, so the two sleeves are
// tracked as lots: every filled buy appends a lot (its sleeve is encoded
// in the order's client_id prefix), every exit decision names one lot,
// and the lot leaves the book when its sell fill is reported.
interface Lot {
  id: number;
  sleeve: 'sh' | 'dp';
  qty: bigint;
  entry: number; // fill price, USDC per cbBTC
  bornSeq: number;
  peakGain: number; // best (close/entry - 1) seen since the fill
  exitPending: boolean;
}

const closes: number[] = [];
const lots: Lot[] = [];
let nextLotId = 1;
let lastShallowBuySeq = -1_000;
let lastDeepBuySeq = -1_000;
let windowHigh = 0;
let peakEquity = 0;
let brakeLatchedSeq = -1; // seq at which the equity brake latched, -1 = free

function foldFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.status === 'rejected') {
      // A rejected exit leaves its lot in the book and free to retry.
      if (fill.client_id.startsWith('x')) {
        const lot = lots.find((l) => l.id === Number(fill.client_id.slice(1)));
        if (lot) lot.exitPending = false;
      }
      continue;
    }
    if (fill.side === 'buy') {
      lots.push({
        id: nextLotId++,
        sleeve: fill.client_id.startsWith('dp') ? 'dp' : 'sh',
        qty: BigInt(fill.qty),
        entry: Number(fill.price) / PRICE_SCALE,
        bornSeq: batch.seq,
        peakGain: 0,
        exitPending: false,
      });
    } else {
      // A filled sell closes the lot it named; absorb any residue FIFO so
      // the book can never drift from the real aggregate position.
      let remaining = BigInt(fill.qty);
      const named = lots.findIndex((l) => l.id === Number(fill.client_id.slice(1)));
      const order = named >= 0 ? [named, ...lots.keys()].filter((v, i, a) => a.indexOf(v) === i) : [...lots.keys()];
      for (const idx of order) {
        if (remaining <= 0n) break;
        const lot = lots[idx];
        if (!lot || lot.qty <= 0n) continue;
        const take = lot.qty < remaining ? lot.qty : remaining;
        lot.qty -= take;
        remaining -= take;
      }
      for (let i = lots.length - 1; i >= 0; i--) if (lots[i].qty <= 0n) lots.splice(i, 1);
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  foldFills(batch);
  const closeRaw = state.close(SYMBOL);
  if (closeRaw === null) return [];
  const close = Number(closeRaw) / PRICE_SCALE;
  closes.push(close);
  if (close > windowHigh) windowHigh = close;

  const equity = Number(state.equity) / 1e6;
  if (equity > peakEquity) peakEquity = equity;

  // Equity brake: latch on drawdown, release on a timer with a rebased
  // peak so the brake is a pause, never a life sentence.
  if (brakeLatchedSeq >= 0 && batch.seq - brakeLatchedSeq >= BRAKE_MAX_BARS) {
    brakeLatchedSeq = -1;
    peakEquity = equity;
  }
  if (brakeLatchedSeq < 0 && peakEquity > 0 && equity < peakEquity * (1 - BRAKE_DD)) {
    brakeLatchedSeq = batch.seq;
  }

  const orders: OrderInput[] = [];

  // ---- exits: every lot is judged on its own entry price ----
  for (const lot of lots) {
    if (lot.exitPending) continue;
    const gain = close / lot.entry - 1;
    if (gain > lot.peakGain) lot.peakGain = gain;
    const tp = lot.sleeve === 'dp' ? DEEP_TP : SHALLOW_TP;
    const exit =
      gain >= tp ||
      (lot.peakGain >= TRAIL_ARM && gain <= TRAIL_KEEP) ||
      gain <= -STOP ||
      batch.seq - lot.bornSeq >= TIME_STOP;
    if (exit) {
      lot.exitPending = true;
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: lot.qty,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
        client_id: `x${lot.id}`,
      });
    }
  }

  // ---- entries: dip sleeves, stabilisation tick, both brakes ----
  if (state.warmingUp) return orders;
  const lookback = closes.slice(-HIGH_LOOKBACK);
  const rollingHigh = Math.max(...lookback);
  const dip = close / rollingHigh - 1; // <= 0
  const dayDrop = windowHigh > 0 ? close / windowHigh - 1 : 0;
  const braked = brakeLatchedSeq >= 0 || dayDrop <= -DAY_BRAKE;
  const n = closes.length;
  const stabilised = n < 3 || (close >= closes[n - 2] && closes[n - 2] >= closes[n - 3]);
  let cash = state.cash;

  if (!braked && stabilised && dip <= -DEEP_DIP) {
    const deepOpen = lots.filter((l) => l.sleeve === 'dp' && !l.exitPending).length;
    if (deepOpen < DEEP_MAX_LOTS && batch.seq - lastDeepBuySeq >= DEEP_EVERY && cash >= DEEP_SLICE_USD * USD) {
      orders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: DEEP_SLICE_USD * USD,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: `dp${nextLotId}`,
      });
      lastDeepBuySeq = batch.seq;
      cash -= DEEP_SLICE_USD * USD;
    }
  } else if (!braked && stabilised && dip <= -SHALLOW_DIP) {
    const shallowOpen = lots.filter((l) => l.sleeve === 'sh' && !l.exitPending).length;
    if (shallowOpen < SHALLOW_MAX_LOTS && batch.seq - lastShallowBuySeq >= SHALLOW_EVERY && cash >= SHALLOW_SLICE_USD * USD) {
      orders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: SHALLOW_SLICE_USD * USD,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: `sh${nextLotId}`,
      });
      lastShallowBuySeq = batch.seq;
      cash -= SHALLOW_SLICE_USD * USD;
    }
  }

  return orders.slice(0, 16);
}

await runBars({ onBatch });
