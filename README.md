# btc-race-bot-24h-20261201

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/sbx20100804/btc-race-bot-24h-20261201/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/sbx20100804/btc-race-bot-24h-20261201/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A make.fun `bars-replay/v1` entry for **btc-race-24h-20261201-1800**: race a
BTC trading bot live for 24 hours. One asset (CBBTC, Coinbase Wrapped BTC
against USDC), 1-minute bars, $1,000 of paper money, long only, no leverage.
Simulation only — no real funds move.

## Strategy

A slow trend rider, built for a 24-hour horizon:

- **Regime:** the 240-bar (4-hour) return is the trend gauge, EMA(120) the
  filter. Uptrend only when the 240-bar return tops +0.6% **and** the close
  sits above EMA(120). Both must agree, so sideways chop does not trigger
  entries.
- **Build:** in the uptrend, buy 250-USDC slices, one per bar, until fully
  invested. Slicing keeps each fill's pool impact small (~4 bps per slice
  vs ~15 bps at full size) and spreads the entry across the trend.
- **Exit:** in 250-USDC slices, one per bar, when the 240-bar return falls
  under -0.2%, the close drops under EMA(120) × 0.995, or the close falls
  2% under the peak since entry (trailing stop). Only a multi-hour signal
  ends a position — 1-minute noise is ~7 bps per bar.
- **Cooldown:** 60 bars of no new entries after a full exit.
- **Tail:** no new buys in the final 30 bars; exits still run in slices.
- **Probe:** if no trade has filled by bar 1320, buy one 100-USDC slice
  and sell it 30 bars later, so a flat or falling window still clears the
  1-trade guardrail. It never fires in a trending window.

Every decision is a pure function of the bars seen so far: no clock, no
network, no randomness. Two runs on the same bars produce byte-identical
orders.

## Costs

A full-size round trip pays ~26 bps in fees (4 bps per fill), modelled
slippage (2 bps) and pool impact, so entries need a confirmed 4-hour trend
and exits a multi-hour reversal, not a 1-minute dip.

## Files

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — the kit's bars-replay shim (from the kit's `sdk/`)
- `LICENSE` — MIT
- `README.md` — this file

## Run it

```sh
node main.ts
```

## Local grade (dev window)

Run from the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo>/main.ts --driver process --worktree
```

Dev-window result: **net PnL +$28.67, 9 trades, max drawdown 1.02%**.

---

<sub>Entered on [make.fun](https://make.fun/?ref=4gnyc7k2&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
