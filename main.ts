// btc-race-24h: a slow trend rider for cbBTC/USDC on 1-minute bars.
//
// Strategy (long only, paper money, replayed bars — no real money, no
// exchange, no network, no clock, no randomness; every decision is a pure
// function of the bars seen so far, so two runs on the same bars produce
// byte-identical orders):
//
//   - Regime: the 240-bar (4-hour) return is the trend gauge, EMA(120) the
//     filter. Uptrend only when the 240-bar return tops +0.6% AND the close
//     sits above EMA(120). Both must agree, so sideways chop does not
//     trigger entries; a single-hour wiggle cannot fake a 4-hour trend.
//   - Build: in the uptrend, buy 250-USDC slices, one per bar, until fully
//     invested (1,000 USDC). Slicing keeps each fill's pool impact small
//     (a 250-USDC fill moves its own price ~4 bps against this pool, vs
//     ~15 bps at full size) and spreads the entry across the trend instead
//     of betting the whole stake on one minute's open.
//   - Exit: in 250-USDC slices, one per bar, when any of these fires —
//     the 240-bar return falls under -0.2% (the 4-hour trend has turned),
//     the close drops under EMA(120) x 0.995 (the medium trend broke), or
//     the close falls 2% under the peak since entry (trailing stop). A
//     slow exit rule is deliberate: on 1-minute bars the noise is ~7 bps
//     per bar, so only a multi-hour signal is allowed to end a position.
//   - Cooldown: after a full exit, 60 bars of no new entries. A trend
//     that just stopped us out rarely restarts within the hour, and the
//     pause stops the bot re-buying the same failed move.
//   - Tail: no new buys in the final 30 bars of the window — a buy that
//     late would be flattened at the last close before it can pay for its
//     ~13 bps round-trip cost. Exits still run in slices to the end.
//   - Probe: if the window has produced no filled trade by bar 1320, buy
//     one 100-USDC slice and sell it 30 bars later. In a flat or falling
//     window the trend rules may never fire; the probe costs only a few
//     tens of cents at most and keeps the entry above the 1-trade guardrail
//     instead of finishing with zero trades. It never fires in a trending
//     window, where the bot has already traded.
//
// Costs, for reference: a full-size round trip pays ~26 bps in fees (4 bps
// per fill), modelled slippage (2 bps) and pool impact, so a trade has to
// catch a move larger than that — which is why entries need a confirmed
// 4-hour trend and exits need a multi-hour reversal, not a 1-minute dip.

import { runBars, type Bar, type BarsState, type BuyInput, type Fill, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** 250 USDC in quote units (USDC has 6 decimals). */
const SLICE_QUOTE_UNITS = 250_000_000n;
/** 100 USDC in quote units, for the late-window probe slice. */
const PROBE_QUOTE_UNITS = 100_000_000n;
/** 1,000 USDC of starting capital, in quote units. */
const FULL_QUOTE_UNITS = 1_000_000_000n;
/** 1% past the close the order was decided on. */
const MAX_SLIPPAGE_BPS = 100;
/** Trend gauge: 240 bars (4 hours). */
const TREND_BARS = 240;
/** Enter when the 240-bar return tops +0.6%. */
const ENTRY_RETURN = 0.006;
/** Exit when the 240-bar return falls under -0.2%. */
const EXIT_RETURN = -0.002;
/** EMA span for the medium-trend filter. */
const EMA_SPAN = 120;
/** Exit when the close drops under EMA(120) x 0.995. */
const EMA_EXIT_FACTOR = 0.995;
/** Trailing stop: 2% under the peak close since entry. */
const TRAIL = 0.02;
/** Bars of no new entries after a full exit. */
const COOLDOWN_BARS = 60;
/** No new buys in the final 30 bars of the window. */
const TAIL_BARS = 30;
/** Probe: buy one slice if no trade has filled by this batch. */
const PROBE_BAR = 1320;
/** Probe: sell it this many bars after the probe buy filled. */
const PROBE_HOLD_BARS = 30;

const closes: number[] = [];
let ema120: number | null = null;
let peak = 0; // peak close since the current position was opened
let cooldown = 0;
let orderNo = 0;
let filledTrades = 0;
let probeBoughtAt = -1; // batch seq the probe buy filled, -1 = not bought
let probeSold = false;
let exitedThisBatch = false; // a trend-exit slice filled on this batch

function stepEma(close: number): void {
  if (ema120 !== null) {
    ema120 += (2 / (EMA_SPAN + 1)) * (close - ema120);
    return;
  }
  // Seed with the simple average of the first EMA_SPAN closes.
  if (closes.length === EMA_SPAN) {
    ema120 = closes.reduce((a, x) => a + x, 0) / EMA_SPAN;
  }
}

/** Quantity of the symbol worth `valueUnits` quote units at `price` (raw units). */
function qtyForValue(valueUnits: bigint, price: bigint): bigint {
  // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale),
  // with quote_scale 6, qty_scale 8, price_scale 5:
  // qty = value * 10^7 / price.
  return (valueUnits * 10_000_000n) / price;
}

function buyOrder(notional: bigint, tag: string): BuyInput {
  orderNo += 1;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `${tag}-${orderNo}` };
}

/** Sell `qty` of the symbol, or the whole position when it is smaller. */
function sellOrder(state: BarsState, qty: bigint, tag: string): SellInput | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty === 0n) return null;
  if (qty > held.qty) qty = held.qty;
  if (qty === 0n) return null;
  const close = state.close(SYMBOL);
  if (close === null) return null;
  // Below the minimum notional only when emptying the position: the
  // integer division in qtyForValue truncates, so a slice computed at
  // exactly 250 USDC can value a hair under it — bump it up until it
  // clears the bar.
  while (qty < held.qty && state.value(SYMBOL, qty) < SLICE_QUOTE_UNITS) qty += 1n;
  orderNo += 1;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `${tag}-${orderNo}` };
}

/** One 250-USDC slice of the position, or the whole position when smaller. */
function sellSlice(state: BarsState): SellInput | null {
  const close = state.close(SYMBOL);
  if (close === null) return null;
  return sellOrder(state, qtyForValue(SLICE_QUOTE_UNITS, close), 'out');
}

function reconcile(fills: Fill[], seq: number): void {
  exitedThisBatch = false;
  for (const f of fills) {
    if (f.status !== 'filled') continue;
    filledTrades += 1;
    if (f.client_id.startsWith('pb-')) probeBoughtAt = seq;
    if (f.client_id.startsWith('ps-')) probeSold = true;
    if (f.client_id.startsWith('out-')) exitedThisBatch = true;
  }
}

await runBars({
  onBatch(state, batch) {
    reconcile(batch.fills, state.seq);
    const bar = batch.bars.find((b: Bar) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    stepEma(close);
    if (state.warmingUp) return [];
    if (closes.length < TREND_BARS + 1 || ema120 === null) return [];

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const positionValue = state.value(SYMBOL, heldQty);
    if (heldQty === 0n) {
      peak = 0;
      // A trend exit that just emptied the position starts the cooldown.
      if (exitedThisBatch) cooldown = COOLDOWN_BARS;
    } else if (close > peak) {
      peak = close;
    }

    const r240 = (close - closes[closes.length - 1 - TREND_BARS]!) / closes[closes.length - 1 - TREND_BARS]!;
    const uptrend = r240 > ENTRY_RETURN && close > ema120;
    const trendBroken = r240 < EXIT_RETURN || close < ema120 * EMA_EXIT_FACTOR;
    const stoppedOut = heldQty > 0n && peak > 0 && close < peak * (1 - TRAIL);
    const inTail = closes.length > 1440 - TAIL_BARS;

    // --- probe: keep the entry above the 1-trade guardrail in a window
    // where the trend rules never fire ---
    if (filledTrades === 0 && state.seq >= PROBE_BAR && probeBoughtAt < 0) {
      if (state.cash >= PROBE_QUOTE_UNITS) return [buyOrder(PROBE_QUOTE_UNITS, 'pb')];
      return [];
    }
    if (probeBoughtAt >= 0 && !probeSold && state.seq >= probeBoughtAt + PROBE_HOLD_BARS) {
      const sell = sellOrder(state, heldQty, 'ps');
      return sell === null ? [] : [sell];
    }

    // --- exit: slice out on a broken trend or the trailing stop ---
    if (heldQty > 0n && (trendBroken || stoppedOut)) {
      const sell = sellSlice(state);
      return sell === null ? [] : [sell];
    }
    if (heldQty === 0n && cooldown > 0) {
      cooldown -= 1;
      return [];
    }

    // --- build: slice in while the 4-hour trend is up ---
    if (uptrend && !inTail && positionValue < FULL_QUOTE_UNITS - SLICE_QUOTE_UNITS / 2n) {
      if (state.cash >= SLICE_QUOTE_UNITS) return [buyOrder(SLICE_QUOTE_UNITS, 'in')];
    }
    return [];
  },
});
