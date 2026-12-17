// Polar Night SOL Sprint — a paper-trading bot for hourly Solana bars.
//
// The idea is simple enough to explain over coffee: be mostly invested from
// the start (sitting in cash while the market runs away is how you lose to
// plain buy-and-hold), keep a small reserve, and spend that reserve in
// bigger and bigger slices as prices dip. Sell a quarter of a position
// after a solid run-up, then wait for the next dip instead of chasing.
//
//   * Core: on the first tradable bar, buy 90% of an equal-weight target
//     (98% of equity split across the universe) in every priced symbol.
//     Next bar, top each position up by another 6% of target. That is two
//     tranches per symbol, so the minimum-trades guardrail is met even in
//     a dead-flat window, and roughly 94% of equity is working early.
//   * Dip ladder: measured from the highest close of the last 36 hours.
//     Down 1.5% spends 25% of a symbol's dip budget, down 3% spends up to
//     55%, down 5% spends the rest — the deepest slice is the largest,
//     which is the aggressive scaling part. The budget itself is 55% of
//     one target weight, so a hard dip can push a symbol well overweight
//     (still under a self-imposed 24% cap, below the harness 25% cap).
//     The deepest slice only fires on an up bar: catching a knife that is
//     still falling at full speed rarely ends well, and a one-hour bounce
//     is cheap confirmation. No dip buy fires on a bar down more than
//     2.5% either. Recovering to within 0.75% of the high resets the
//     ladder, so the next dip gets bought again.
//   * Momentum fill: a symbol back near its high and at least 1% above
//     its first close gets topped up toward 115% of target. This is what
//     stops the reserve from being dead weight in a straight rally.
//   * Trim: a position worth 5% more than its cost sells a quarter, at
//     most once every four bars per symbol, and that symbol is not
//     rebought for eight bars unless it dips more than 4% — otherwise
//     trim/rebuy churn just feeds the fee model. Trims recycle cash into
//     whichever symbol is dipping hardest (deepest drawdown buys first).
//   * Guardrails: buys keep a 3%-of-equity cash reserve, never push a
//     symbol past 24% of equity, and ignore orders under $20. If equity
//     ever falls 18% from its peak, a third of every position is sold
//     (at most once a day) to stay clear of the 25% drawdown limit.
//
// Everything is deterministic: no clock, no randomness, no network. Orders
// decided on one bar fill at the next bar's open, as the harness dictates.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SLIPPAGE_BPS = 500; // wide enough that a volatile open rarely refuses us
const TARGET_TOTAL = 0.98; // equal-weight target across the universe
const CORE_FRACTION = 0.9; // of target, bought on the first tradable bar
const TOPUP_FRACTION = 0.06; // of target, bought on the second bar
const DIP_BUDGET = 0.55; // of one target weight, spent across the ladder
const LADDER: ReadonlyArray<readonly [number, number]> = [
  [-0.015, 0.25],
  [-0.03, 0.55],
  [-0.05, 1.0],
];
const TRIM_GAIN = 0.05;
const TRIM_FRACTION = 0.25;
const MAX_WEIGHT = 0.24;
const CASH_RESERVE = 0.03;
const MIN_ORDER = 20_000_000n; // $20 in micro-USDC; below this fees dominate

interface Series {
  closes: number[];
  firstClose: number | null; // first close seen, the momentum reference
  dipSpent: number; // fraction of the dip budget already committed
  lastTrimSeq: number;
}

const series = new Map<string, Series>();
let peakEquity = 0n;
let lastDeriskSeq = -10_000;

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) series.set(symbol, (s = { closes: [], firstClose: null, dipSpent: 0, lastTrimSeq: -10_000 }));
  return s;
}

/** A fraction of a bigint amount, as a bigint (amounts here fit in a double). */
function sliceOf(amount: bigint, fraction: number): bigint {
  return BigInt(Math.floor(Number(amount) * fraction));
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const s = seriesFor(bar.symbol);
      if (s.firstClose === null) s.firstClose = Number(bar.c);
      s.closes.push(Number(bar.c));
      if (s.closes.length > 72) s.closes.shift();
    }
    if (state.warmingUp) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;

    const seq = state.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
    if (symbols.length === 0) return [];
    const targetWeight = TARGET_TOTAL / state.hello.symbols.length;
    const targetValue = sliceOf(state.equity, targetWeight);
    const minOrder = BigInt(state.hello.fees.min_notional_quote_units) > MIN_ORDER
      ? BigInt(state.hello.fees.min_notional_quote_units)
      : MIN_ORDER;
    const cap = state.hello.caps.max_orders_per_bar;

    const buy = (symbol: string, amount: bigint): BuyInput => ({
      side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS,
    });

    // First two tradable bars: build the core in two tranches.
    if (seq === 0 || seq === 1) {
      const fraction = seq === 0 ? CORE_FRACTION : TOPUP_FRACTION;
      let cash = state.cash;
      const orders: BuyInput[] = [];
      for (const symbol of symbols) {
        let amount = sliceOf(targetValue, fraction);
        const room = sliceOf(state.equity, MAX_WEIGHT) - state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
        if (amount > room) amount = room;
        if (amount > cash) amount = cash;
        if (amount < minOrder) continue;
        orders.push(buy(symbol, amount));
        cash -= amount;
      }
      return orders.slice(0, cap);
    }

    // Drawdown guardrail: shed a third of everything, at most once a day.
    if (peakEquity > 0n && state.equity * 100n <= peakEquity * 82n && seq - lastDeriskSeq >= 24) {
      lastDeriskSeq = seq;
      const sells: SellInput[] = [];
      for (const [symbol, held] of state.positions) {
        const qty = held.qty / 3n;
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      }
      if (sells.length > 0) return sells.slice(0, cap);
    }

    const sells: SellInput[] = [];
    const sold = new Set<string>();
    for (const symbol of symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n) continue;
      const s = seriesFor(symbol);
      const value = state.value(symbol, held.qty);
      const overweight = value > sliceOf(state.equity, 0.235);
      const ripe = held.cost > 0n && value * 100n >= held.cost * BigInt(Math.round((1 + TRIM_GAIN) * 100))
        && value > sliceOf(state.equity, 0.04) && seq - s.lastTrimSeq >= 4;
      if (!overweight && !ripe) continue;
      const qty = overweight && !ripe ? held.qty / 10n : sliceOf(held.qty, TRIM_FRACTION);
      if (qty === 0n) continue;
      sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      sold.add(symbol);
      s.lastTrimSeq = seq;
      s.dipSpent = Math.max(0, s.dipSpent - 0.35);
    }

    // Buy candidates: dip ladder first (deepest drawdown first), then
    // momentum fills. Cash from this bar's sells is not available yet.
    interface Candidate { symbol: string; want: bigint; priority: number; dipTo: number | null }
    const candidates: Candidate[] = [];
    for (const symbol of symbols) {
      if (sold.has(symbol)) continue;
      const s = seriesFor(symbol);
      const closes = s.closes;
      if (closes.length < 2) continue;
      const close = closes[closes.length - 1];
      const high = Math.max(...closes.slice(-36));
      const drawdown = close / high - 1;
      const lastReturn = close / closes[closes.length - 2] - 1;
      if (drawdown > -0.0075) s.dipSpent = 0;
      if (seq - s.lastTrimSeq < 8 && drawdown > -0.04) continue;

      const heldValue = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
      const room = sliceOf(state.equity, MAX_WEIGHT) - heldValue;
      if (room < minOrder) continue;

      let desired = 0;
      for (const [threshold, fraction] of LADDER) if (drawdown <= threshold) desired = fraction;
      if (desired === 1 && lastReturn <= 0) desired = 0.55; // deepest slice wants a bounce
      if (desired > s.dipSpent && lastReturn > -0.025) {
        const want = sliceOf(targetValue, (desired - s.dipSpent) * DIP_BUDGET);
        if (want >= minOrder) {
          candidates.push({ symbol, want: want < room ? want : room, priority: -drawdown, dipTo: desired });
          continue;
        }
      }
      const first = s.firstClose ?? closes[0];
      if (drawdown >= -0.005 && close / first - 1 >= 0.01) {
        const want = sliceOf(targetValue, 1.15) - heldValue;
        if (want >= minOrder) {
          candidates.push({
            symbol, want: want < room ? want : room,
            priority: 0.01 + (close / first - 1), dipTo: null,
          });
        }
      }
    }
    candidates.sort((a, b) => b.priority - a.priority);

    let available = state.cash - sliceOf(state.equity, CASH_RESERVE);
    const orders: OrderInput[] = sells.slice(0, cap);
    for (const candidate of candidates) {
      if (orders.length >= cap || available < minOrder) break;
      const amount = candidate.want < available ? candidate.want : available;
      if (amount < minOrder) continue;
      orders.push(buy(candidate.symbol, amount));
      available -= amount;
      if (candidate.dipTo !== null) seriesFor(candidate.symbol).dipSpent = candidate.dipTo;
    }
    return orders;
  },
});
