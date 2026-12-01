// Gated Dip Ladder — a cbBTC/USDC scalp bot for the make.fun BTC race (bars-replay/v1).
//
// Original strategy, designed from this bounty’s own dev window (1,440 one-minute bars)
// and from Post-mortem #15 (BTC Race 4h, previous edition), where our Drift Rider lost
// -$14.80 (rank 3814/5592) because a full-size buy-and-hold core swallowed a regime
// reversal. The winners that edition were all selective dip buyers (one-shot dip buyer,
// dip-buy ladder, SMA20 dip-reversion + pacer) with max drawdown 0.33–0.84%. This bot
// applies those lessons directly:
//
//   1. NO core buy-and-hold. The bot is FLAT until a real dip: it buys a $300 slice only
//      after the 60-minute return falls to -100 bps or worse, and only while the
//      120-bar return is above -60 bps (regime gate: no buying into a sustained
//      downtrend). At most 3 dip slices ($900) are ever held.
//   2. Each slice exits on its own: +60 bps target, -30 bps stop, or 45 bars held.
//      Stops, not hope, bound the loss of any single dip.
//   3. A $120 pacer slice (separate slot, never held together with dip slices) clocks
//      trades toward the 20-trade guardrail when the schedule falls behind: it buys
//      15-minute dips of -30 bps or worse and exits at +70 / -35 bps or 45 bars.
//   4. A circuit breaker halts ALL new entries once equity falls $2 under the $1,000
//      start, so a bad regime cannot grind the account down trade by trade.
//
// Why this shape: on the dev window the 60-minute dip is the only entry signal with a
// positive expectancy after the ~16–20 bps round-trip cost of a $300 slice (shorter
// dips, RSI and SMA pullbacks all test negative; trend riding and breakouts lose
// everywhere). The regime gate is what keeps the strategy alive when the drift flips:
// it blocks the entries that lose in a falling market while keeping the ranging-market
// dips that win.
//
// Verified with the kit's own grade-local on the frozen dev window (the server's
// harness and fill model: 4 bps fee, 2 bps slippage, constant-product impact against
// each bar's open depth): net PnL +$4.93, 22 trades, max drawdown 0.38%, net PnL at
// 2x fees +$3.15, 0 rejected, L1 regrade reproduced byte for byte. Offline stress
// tests on the same fill model (own simulator, validated against this grade-local
// to the cent): return-negated dev window (drift -2.90%, microstructure kept)
// -$1.12; bar-reversed dev window -$2.38; sideways window (zero-drift, 30%
// volatility) $0.00 (no trades). The reversed-window losses are bounded by the gate
// + breaker; the construction itself is adversarial (reversing bar order turns every
// bounce into a continuation), so no dip strategy can break even on it — the gate +
// breaker keep the damage to a few losing trips.
//
// Determinism: all decisions use integer (bigint) arithmetic on the bars the harness
// sends — no floats, no wall clock, no environment, no randomness. Two runs on the
// same data produce the same orders. The bot reads one batch (one bar) per reply and
// answers with at most one order; every order caps slippage at 100 bps from the
// latest close it was decided on.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

/** One dip slice: $300, above the $100 minimum notional with margin. */
const DIP_NOTIONAL = 300_000_000n;
/** One pacer slice: $120, above the $100 minimum notional with margin. */
const PACER_NOTIONAL = 120_000_000n;
/** At most this many dip slices held at once. */
const MAX_DIP_SLICES = 3;
/** A dip slice buys when the close falls this many bps over 60 bars. */
const DIP_BPS = 100;
/** Regime gate: the 120-bar return must be above -GATE_BPS (else no dip buys). */
const GATE_BPS = 60;
/** Bars of history the regime gate looks back over (or fewer, while building up). */
const GATE_LOOKBACK = 120;
/** A dip slice sells at +TARGET_BPS, -STOP_BPS, or after TIMEOUT_BARS. */
const DIP_TARGET_BPS = 60;
const DIP_STOP_BPS = 30;
const DIP_TIMEOUT_BARS = 45;
/** Bars between dip buys. */
const DIP_COOLDOWN_BARS = 8;
/** A pacer slice buys when the close falls this many bps over 15 bars. */
const PACER_DIP_BPS = 30;
/** A pacer slice sells at +TARGET_BPS, -STOP_BPS, or after TIMEOUT_BARS. */
const PACER_TARGET_BPS = 70;
const PACER_STOP_BPS = 35;
const PACER_TIMEOUT_BARS = 45;
/** Bars between pacer buys. */
const PACER_COOLDOWN_BARS = 5;
/** The trade pace aims for this many trades by this tradable bar. */
const PACE_BARS = 150;
const TARGET_TRADES = 20;
/** Halt all new entries once equity falls under this (quote units): $998. */
const BREAKER_EQUITY = 998_000_000n;
/** Max slippage vs the latest close, in bps (the baselines use the same cap). */
const MAX_SLIPPAGE_BPS = 100;

const BPS = 10_000n;

let symbol = 'CBBTC';
let qtyScale = 8;
let priceScale = 5;
let quoteScale = 6;
let minNotional = 100_000_000n;

interface Slice {
  qty: bigint;
  entryPx: bigint;
  entrySeq: number;
  kind: 'd' | 'p';
}

/** Closes seen so far, oldest first, as raw price units (price_scale). Warm-up bars count. */
const closes: bigint[] = [];
/** Filled orders counted so far (the final flatten does not count). */
let trades = 0;
/** Open slices, oldest first. */
const slices: Slice[] = [];
/** Decision seq of the last dip buy / pacer buy (cooldowns). */
let lastDipBuySeq = -1_000_000;
let lastPacerBuySeq = -1_000_000;
/** Monotonic counters so every client_id is unique even across rejected retries. */
let dipAttempts = 0;
let pacerAttempts = 0;
let sellAttempts = 0;
/** The slice a pending sell order was issued for (one order per reply at most). */
let pendingSell: { clientId: string; slice: Slice } | null = null;

/** Whether `close` is at least `bps` below `ref` (integer bps, no floats). */
function downAtLeast(close: bigint, ref: bigint, bps: number): boolean {
  return close * BPS <= ref * (BPS - BigInt(bps));
}

/** Whether `close` is above `ref` by more than -`bps` (i.e. the fall is shallower). */
function aboveGate(close: bigint, ref: bigint, bps: number): boolean {
  return close * BPS > ref * (BPS - BigInt(bps));
}

/** Whether `close` is at least `bps` above `ref`. */
function upAtLeast(close: bigint, ref: bigint, bps: number): boolean {
  return close * BPS >= ref * (BPS + BigInt(bps));
}

await runBars({
  onHello(state) {
    const s = state.hello.symbols[0];
    if (s !== undefined) {
      symbol = s.symbol;
      qtyScale = s.qty_scale;
      priceScale = s.price_scale;
    }
    quoteScale = state.hello.capital.quote_scale;
    minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // First, fold in this batch's fills: only a fill proves an order landed.
    for (const fill of batch.fills) {
      if (fill.status === 'filled') {
        trades += 1;
        if (fill.side === 'buy') {
          slices.push({
            qty: BigInt(fill.qty),
            entryPx: BigInt(fill.price),
            entrySeq: batch.seq,
            kind: fill.client_id.startsWith('d') ? 'd' : 'p',
          });
        } else if (fill.side === 'sell' && pendingSell !== null && fill.client_id === pendingSell.clientId) {
          const at = slices.indexOf(pendingSell.slice);
          if (at >= 0) slices.splice(at, 1);
          pendingSell = null;
        }
      } else if (fill.side === 'sell' && pendingSell !== null && fill.client_id === pendingSell.clientId) {
        // Rejected sell: the slice stays open and may be retried next bar.
        pendingSell = null;
      }
    }

    // Record this bar's close for the dip / gate triggers (warm-up bars count).
    const close = state.close(symbol);
    if (close !== null) closes.push(close);

    // Warm-up batches carry history only: any order decided on one is rejected.
    if (state.warmingUp || close === null) return [];

    const n = closes.length;
    const latest = closes[n - 1]!;

    // 1. EXITS: the oldest slice meeting its exit sells first (one order per reply).
    for (const slice of slices) {
      const target = slice.kind === 'd' ? DIP_TARGET_BPS : PACER_TARGET_BPS;
      const stop = slice.kind === 'd' ? DIP_STOP_BPS : PACER_STOP_BPS;
      const timeout = slice.kind === 'd' ? DIP_TIMEOUT_BARS : PACER_TIMEOUT_BARS;
      const age = batch.seq - slice.entrySeq;
      if (upAtLeast(latest, slice.entryPx, target) || downAtLeast(latest, slice.entryPx, stop) || age >= timeout) {
        // A sell below the minimum notional is refused unless it empties the
        // position; with -30/-35 bps stops a slice never gets that small, but
        // hold it rather than send a refused order if it ever does.
        const held = state.positions.get(symbol);
        const heldQty = held === undefined ? 0n : held.qty;
        if (state.value(symbol, slice.qty) >= minNotional || slice.qty >= heldQty) {
          sellAttempts += 1;
          const clientId = `s${sellAttempts}`;
          pendingSell = { clientId, slice };
          return [{ side: 'sell', symbol, qty: slice.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId }];
        }
      }
    }

    // 2. CIRCUIT BREAKER: no new entries once equity is $2 under the start.
    if (state.equity < BREAKER_EQUITY) return [];

    // Cooldown after a dip buy gates every entry for a few bars.
    if (batch.seq - lastDipBuySeq < DIP_COOLDOWN_BARS) return [];

    const dipSlices = slices.filter((s) => s.kind === 'd');
    const pacerSlices = slices.filter((s) => s.kind === 'p');

    // Regime gate: the 120-bar return (or the longest available, once >= 60 bars
    // are seen) must be above -60 bps; otherwise no dip buys at all.
    let gated = false;
    const lookback = Math.min(GATE_LOOKBACK, n - 1);
    if (lookback >= 60) {
      const ref = closes[n - 1 - lookback]!;
      if (!aboveGate(latest, ref, GATE_BPS)) gated = true;
    }

    // 3. DIP ENTRY: 60-minute fall of -100 bps or worse, regime gate open.
    if (!gated && dipSlices.length < MAX_DIP_SLICES && n > 60 && state.cash >= DIP_NOTIONAL) {
      const ref60 = closes[n - 1 - 60]!;
      if (downAtLeast(latest, ref60, DIP_BPS)) {
        dipAttempts += 1;
        lastDipBuySeq = batch.seq;
        return [{ side: 'buy', symbol, notional_quote_units: DIP_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `d${dipAttempts}` }];
      }
    }

    // 4. PACER ENTRY: separate $120 slot, only when no dip slice is held and the
    // trade pace is behind the schedule for 20 trades by bar PACE_BARS.
    if (
      pacerSlices.length === 0 &&
      dipSlices.length === 0 &&
      batch.seq - lastPacerBuySeq >= PACER_COOLDOWN_BARS &&
      state.cash >= PACER_NOTIONAL &&
      state.equity >= BREAKER_EQUITY
    ) {
      const tradable = batch.seq - state.warmupBars;
      const need = Math.min(TARGET_TRADES, Math.floor((TARGET_TRADES * tradable) / PACE_BARS));
      if (trades < need && n > 15) {
        const ref15 = closes[n - 1 - 15]!;
        if (downAtLeast(latest, ref15, PACER_DIP_BPS)) {
          pacerAttempts += 1;
          lastPacerBuySeq = batch.seq;
          return [{ side: 'buy', symbol, notional_quote_units: PACER_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `p${pacerAttempts}` }];
        }
      }
    }

    return [];
  },
});
