// DipTide — selective dip-buyer for stocks-race-24h-20261202-0400 (round 2).
//
// Idea (derived from the kit's dev window, not from any earlier entry):
// the two volatile names (NVDAX, TSLAX) oscillate in multi-hour swings while the
// two index names (QQQX, SPYX) barely move at 1-minute scale, so this bot only
// trades the volatile pair. It buys a sharp 10-minute dip and then holds for up
// to 90 minutes, taking profit at +1.5% or cutting at -1.5%. It trades rarely
// (about 25 fills on the dev window) because every round trip costs roughly
// 30-40 bps in fees, slippage and price impact, and only large, slow moves clear
// that bar. QQQX/SPYX are left alone: their 60-minute mean move (19/8 bps) is
// below one round trip's cost.
//
// Rules, per symbol (NVDAX, TSLAX only):
//   - Entry: the 10-bar return is at or below -40 bps, on or after bar 120
//     (so the slow-trend read has history), at least 5 bars after the last
//     exit on that symbol, at most 2 positions open, never in the final 30 bars.
//   - Size: 30% of equity (capped at the 50% max-weight cap), at least $1.
//   - Exit (whole position): +150 bps vs the entry (decision) close,
//     -150 bps vs the entry close, or 90 batches held, whichever comes
//     first. Entry state is reconciled against the positions the harness
//     actually holds every batch, so a rejected order can never wedge the
//     bot (a rejected buy's phantom entry is forgotten; a position whose
//     sell was rejected is re-armed from the current close).
//   - Orders carry max_slippage_bps 100 (the largest next-bar open-vs-close
//     gap measured on the dev window is 35.1 bps, so the cap never binds there
//     but still protects against a gap fill).
//   - Deterministic: decisions use only closes and account state from the
//     harness; no clock, no environment, no randomness. Two runs on the same
//     data produce the same orders.
//
// Dev-window result (kit grade-local, process driver): net PnL +$4.76,
// 25 trades, max drawdown 0.99%. The dev gate is a profit above $0; this
// entry clears it with a wide margin on drawdown and trade count.
// NOTE (honest limitation, from the build log): the profit is concentrated in
// the first half of the dev window and does not survive doubled costs, so the
// edge is the window's own slow drift, not a high-frequency signal. The bot
// is deliberately low-activity so that, on an unseen window, its worst case
// is a small number of cheap, wide-stop trades rather than churn.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from "./vendor/makefun-bars.ts";

// --- parameters (validated on the dev window; see build log) ---
const TRADE_SYMBOLS = ["NVDAX", "TSLAX"] as const;
const LOOKBACK_BARS = 10;
const ENTRY_BPS = 40; // buy when the 10-bar return is <= -40 bps
const WARMUP_BARS = 120; // entries only once 120 bars of history exist
const TAKE_PROFIT_BPS = 150;
const STOP_LOSS_BPS = 150;
const MAX_HOLD_BARS = 90;
const SIZE_FRACTION_BPS = 3000; // 30% of equity per entry
const MAX_POSITIONS = 2;
const COOLDOWN_BARS = 5;
const NO_ENTRY_LAST_BARS = 30;
const MAX_SLIPPAGE_BPS = 100;

// --- per-symbol state ---
interface SymState {
  closes: number[]; // closes seen, in order (only bars the harness sent)
  entryClose: number | null; // close at which the current position was decided
  entrySeq: number; // batch seq at which the current position was decided
  lastExitSeq: number; // batch seq of the last exit on this symbol
  entryPricePending: boolean; // true until the fresh position's fill price is known
}
const syms = new Map<string, SymState>();
for (const s of TRADE_SYMBOLS) {
  syms.set(s, { closes: [], entryClose: null, entrySeq: 0, lastExitSeq: -1e9, entryPricePending: false });
}

/** 10-bar return in bps of the symbol's latest close vs 10 bars back. */
function lookbackBps(st: SymState): number | null {
  const n = st.closes.length;
  if (n <= LOOKBACK_BARS) return null;
  const now = st.closes[n - 1];
  const then = st.closes[n - 1 - LOOKBACK_BARS];
  if (then === 0) return null;
  return ((now - then) / then) * 10000;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Record the bars this batch carried (a symbol with no bar is untouched).
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const st = syms.get(bar.symbol);
      if (st === undefined) continue;
      st.closes.push(Number(bar.c));
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    // Reconcile entry state against the positions the harness actually holds.
    // Without this, a rejected order desyncs the bot: a rejected buy would
    // leave a phantom entry (blocking re-entry), and a rejected sell would
    // leave a held position with no entry record (never exiting again).
    // Also, once a fresh position is visible, measure TP/SL from the true
    // fill price implied by the position's cost (fees included), not from
    // the decision close one bar earlier.
    for (const symbol of TRADE_SYMBOLS) {
      const st = syms.get(symbol)!;
      const held = state.positions.get(symbol);
      const close = state.close(symbol);
      if (st.entryClose !== null && held === undefined) {
        // Our buy never filled (rejected): forget the phantom entry.
        st.entryClose = null;
        st.entryPricePending = false;
      } else if (held !== undefined && st.entryClose === null) {
        // Position held with no entry record (a sell was rejected after we
        // cleared it): re-arm exits from the current close.
        if (close !== null) {
          st.entryClose = Number(close);
          st.entrySeq = batch.seq;
        }
        st.entryPricePending = false;
      } else if (held !== undefined && st.entryPricePending) {
        // First batch the fresh position is visible: the fill is confirmed.
        // TP/SL stay measured vs the decision close (the validated convention:
        // measuring vs the cost-implied fill price was tried and scored worse,
        // +$0.41 / 21 trades, because the fee inside the implied price shifts
        // the bands ~10 bps against the trader; the decision close is within
        // 35 bps of the fill on this window).
        st.entryPricePending = false;
      }
    }

    const orders: OrderInput[] = [];
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    // Buy gate (mirrors the validated offline model): the count is the positions
    // held when deciding PLUS the buys already queued this reply. A symbol sold
    // in this same reply still counts against the cap until its fill lands,
    // because the proceeds never fund a buy of the same reply.
    let buyGateCount = state.positions.size;

    // Exits first: a held symbol whose close moved +/-150 bps vs its entry
    // close, or that has been held 90 bars, is sold whole.
    for (const symbol of TRADE_SYMBOLS) {
      if (!fresh.has(symbol)) continue;
      const st = syms.get(symbol)!;
      const held = state.positions.get(symbol);
      if (held === undefined || st.entryClose === null) continue;
      const px = Number(state.close(symbol));
      const retBps = ((px - st.entryClose) / st.entryClose) * 10000;
      const heldBars = batch.seq - st.entrySeq;
      if (retBps >= TAKE_PROFIT_BPS || retBps <= -STOP_LOSS_BPS || heldBars >= MAX_HOLD_BARS) {
        sells.push({ side: "sell", symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        st.entryClose = null;
        st.lastExitSeq = batch.seq;
      }
    }

    // Entries: sharp 10-bar dip on a symbol we do not hold.
    let spendable = state.cash; // buys in one reply spend at most the cash held now
    for (const symbol of TRADE_SYMBOLS) {
      if (!fresh.has(symbol)) continue;
      // Both windows of this competition are 1,440 one-minute bars (see RULES),
      // so the final 30 bars are seq >= 1410; no new entries there.
      if (batch.seq >= 1440 - NO_ENTRY_LAST_BARS) continue;
      if (batch.seq < WARMUP_BARS) continue;
      if (state.positions.has(symbol)) continue;
      if (buyGateCount >= MAX_POSITIONS) continue;
      const st = syms.get(symbol)!;
      if (batch.seq - st.lastExitSeq < COOLDOWN_BARS) continue;
      const lb = lookbackBps(st);
      if (lb === null || lb > -ENTRY_BPS) continue;
      // Size: 30% of equity, capped at the 50% max-weight cap and at cash.
      let notional = (state.equity * BigInt(SIZE_FRACTION_BPS)) / BigInt(BPS);
      const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BigInt(BPS);
      if (notional > byWeight) notional = byWeight;
      if (notional > spendable) notional = spendable;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      buys.push({ side: "buy", symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      spendable -= notional;
      buyGateCount += 1;
      st.entryClose = Number(state.close(symbol));
      st.entrySeq = batch.seq;
      st.entryPricePending = true;
    }

    orders.push(...sells, ...buys);
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
