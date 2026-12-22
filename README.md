# Tilted Core — Hourly Solana Trading Bot

![bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg) ![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/ming35753-g/u-anhtan7d123-hourly-solana-trading-c7512e04/rank.svg) ![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/ming35753-g/u-anhtan7d123-hourly-solana-trading-c7512e04/reward.svg)

Entry for the [bounty page](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04): a deterministic TypeScript bot for the `agent-fun/bars-replay/v1` hourly-bars replay over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF. Paper trading only — it speaks the replay protocol on stdin/stdout and never touches a real wallet or network.

## Strategy

- **Diversified core, tilted.** The book starts equal-weight across the universe (96% of equity invested), so a rising market is never missed the way a cash-heavy timing bot misses it.
- **Rebalance every 12 bars.** Each symbol is scored by volatility-normalised 12h/24h momentum plus a mean-reversion term: how far the close sits below a slow 36-bar EMA. The top two symbols receive a tilt funded pro-rata by the rest.
- **Cost-aware.** Every fill pays the 10bps fee, 5bps modelled slippage and constant-product pool impact (roughly another 15–20bps at these sizes), so a 4%-of-equity no-trade band suppresses churn, target weights are capped at 24% (under the 25% harness cap) with freed exposure spread over uncapped symbols, and fills that gap more than 300bps past the decision close are refused.
- **Deterministic.** No clock, environment or randomness is read; two runs on the same bars produce byte-identical replies.

## How it was tuned

Parameters were chosen with a local simulator of the replay fill model (next-open fills, fee, slippage, pool impact from each bar's depth, end-of-window flattening), evaluated on every rolling 72-bar window of the 136-bar dev set — the same length as the final window — plus a sign-flipped mirror of the dev data so the choice could not merely fit a falling market, and split-half checks. Pure momentum rotation and regime-gated cash both lost to buy-and-hold on that test; the momentum + mean-reversion tilt was the variant that beat it in the recorded window while staying closest in the mirror.

## Dev-window result (kit grader, process driver)

| | Net PnL | Return | Max drawdown | Trades |
|---|---|---|---|---|
| This bot | -$700.57 | -7.01% | 9.56% | 35 |
| Buy-and-hold baseline | -$869.34 | -8.69% | 10.92% | 7 |

Guardrails met: at least 8 trades, max drawdown under 25%, all 7 symbols traded.

## Run

`node main.ts` (Node 22.18+), speaking newline-delimited JSON: one `hello`, one `batch` per bar in, one `reply` per batch out. No dependencies.
