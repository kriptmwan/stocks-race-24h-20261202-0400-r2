# DipTide — stocks-race-24h-20261202-0400 (round 2)

A selective dip-buyer for the make.fun tokenized-stocks race (NVDAX / QQQX / SPYX / TSLAX, 1-minute bars, $1,000 paper, long-only).

## Idea

Only the two volatile names (NVDAX, TSLAX) move enough at 1-minute scale for a round trip (~30–40 bps in fees, slippage and price impact) to pay. QQQX/SPYX are left alone: their 60-minute mean move (19/8 bps) is below one round trip's cost.

The bot buys a sharp 10-minute dip (≤ −40 bps) on NVDAX or TSLAX and holds up to 90 minutes, exiting at +150 bps, −150 bps, or on time. It trades rarely (~25 fills on the dev window) with wide stops, so its worst case on an unseen window is a small number of cheap trades rather than churn.

## Rules

- Entry: 10-bar return ≤ −40 bps, on/after bar 120, ≥5 bars after the last exit on that symbol, ≤2 positions open, never in the final 30 bars. Size 30% of equity (max-weight cap 50%).
- Exit (whole position): +150 bps vs entry close, −150 bps vs entry close, or 90 bars held.
- `max_slippage_bps` 100 (largest next-bar open-vs-close gap measured on dev: 35.1 bps).
- Deterministic: decisions use only closes and account state; no clock, no environment, no randomness.

## Dev-window result (kit `grade-local`, process driver)

Net PnL **+$4.76**, 25 trades, max drawdown 0.99%. Clears the dev gate (profit > $0).

## Honest limitation

The profit is concentrated in the first half of the dev window and does not survive doubled costs — the edge is the window's own slow drift, not a high-frequency signal. See the build log for the full research (all standard active systems lose $30–65 on this window; the oracle ceiling is ~$70–90).

## Files

- `main.ts` — the bot (Node 22, standard library via the vendored SDK shim only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
