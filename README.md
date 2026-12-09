# Pump.fun 6H Paper Sprint — Surge Rider

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/zetsuryu/pumpfun6h-1632-e1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/zetsuryu/pumpfun6h-1632-e1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
bounty on make.fun. It trades 10 SOL of paper money on a live 6-hour replay
of pump.fun bonding-curve events (`pumpfun-replay/v2`, template
`pumpfun-forward-6h`), scored by net PnL.

## Strategy in one paragraph

Most pump.fun curves spike in their first minute and then bleed, so the bot
only buys launches that are already proving themselves — price running up
from creation, fresh SOL flowing in from several distinct buyers, creator
not selling — and then rides them with a wide trailing stop (arms at +30%,
exits on a 25% pullback from the best) and no fixed take-profit, so the
rare 2–5x runner pays for the many small stop-outs.
Positions are 0.2 SOL per coin with up to two pyramid adds into runners;
exits are fast and total (stop-loss −15%, 1800-slot time stop, creator-sell
and fade exits). See [STRATEGY.md](STRATEGY.md) for the full rules and
parameters.

## Files

- `main.ts` — entry point, runs the strategy through the SDK shim.
- `strategy.ts` — the strategy.
- `vendor/makefun-bot.ts` — the kit SDK shim, byte-identical copy.
- `STRATEGY.md` — strategy description and key parameters.
