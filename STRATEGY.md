# Strategy — Surge Rider

Deterministic paper-trading bot for the Pump.fun 6H Paper Sprint
(`pumpfun-replay/v2`, template `pumpfun-forward-6h`, ranked by net PnL).
10 SOL paper capital, max 5 open positions, no shorts, no leverage.

## Thesis

Most pump.fun curves spike within their first minute and then bleed out.
Chasing every launch loses to fees; holding everything loses to the bleed.
This bot only buys launches that are *already proving themselves* and then
rides them with wide exits, so the rare 2–5x runner pays for the many small
stop-outs. It is deliberately higher-variance than a hedge/diversified
bot: a concentrated bet on early momentum with disciplined exits.

## Entry (first buy, one round trip per coin max)

A coin is watched from its `CreateEvent`. It may be bought while its age is
0–150 slots (~first ~30 s) and only if **all** of these hold:

- **Run-up:** price is +3% to +150% over its create price — it is moving,
  but not already vertical.
- **Near its high:** price is within 10% of the highest price since
  creation — still rising, not fading from a top.
- **Fresh flow:** net SOL inflow over the last 60 slots is at least
  0.05 SOL, with at least 3 buys in that window — real money still coming in.
- **Breadth:** at least 4 distinct non-creator buyers — not one wallet
  painting the tape.
- **Clean launch:** the creator has not sold, and bought at most 1 SOL
  themselves.
- **Sizeable curve:** real SOL reserve between 0.2 and 50 SOL.

Stake is 0.2 SOL per coin (capped at 1% of the real SOL reserve per reply,
per the harness cap), minimum buy 0.01 SOL, buy slippage 1500 bps.

## Pyramiding (adds)

While a held coin keeps running, the bot adds up to 2 times (0.15 SOL each,
at least 10 slots after the previous buy, only when the price is at least
5% above the last buy's decision price and the recent net flow is still
non-negative). Winners get bigger; losers never get averaged down.

## Exits (full position, sell slippage wide open so exits land)

- **Take-profit:** none fixed — the trailing stop governs exits so a
  runner is never capped at an arbitrary level.
- **Trailing stop:** once the value is +30% over cost, exit on a 25% fall
  from the best value seen.
- **Stop-loss:** value ≤ cost − 15%.
- **Time stop:** after 1800 slots held (~6–7 min).
- **Creator-sell exit:** the creator sells while the bot holds.
- **Stale exit:** no trade on the coin for 150 slots.
- Curve completion closes the position via the harness.

Value is the constant-product sell proceeds net of the 95 + 30 bps curve
fees; cost is the SOL spent on the tokens still held, fees included.

## Guardrails

- Round trips are ≥ 0.01 SOL by construction (`minBuyLamports`), and the
  fast turnover (≤ 900-slot holds, max 5 concurrent) cycles through far
  more than the required 20 distinct coins.
- Max drawdown is bounded by the 10% stop-loss per position and the 5
  concurrent positions: a full wipe of all open positions costs at most
  ~5 × 0.2 SOL plus fees, well under the 50% limit.
- Determinism: a pure function of the batches fed in — no clock, no
  randomness, no I/O, no environment reads. All decisions use bigint
  arithmetic; price ratios are compared by cross-multiplication.

## Key parameters (`strategy.ts`, `DEFAULT_PARAMS`)

| Parameter | Value | Meaning |
| --- | --- | --- |
| `maxAge` | 150 slots | buy only in the first ~30 s |
| `stakeLamports` | 0.2 SOL | first buy per coin |
| `addLamports` / `maxAdds` | 0.15 SOL / 2 | pyramid into runners |
| `minRunupBps` / `maxRunupBps` | +3% / +150% | run-up window |
| `minFlowLamports` | 0.05 SOL / 60 slots | fresh inflow required |
| `minBuyers` | 6 | distinct non-creator buyers (guardrail: every 6h quarter of dev produced ≥25 trips) |
| `tpBps` | +1000% (off) | no fixed take-profit; trailing stop governs |
| `slBps` | −15% | stop-loss |
| `trailArmBps` / `trailBps` | +30% / −25% | trailing stop |
| `maxHold` | 1800 slots | time stop |
| `staleSlots` | 150 slots | fade exit |
| `buySlippageBps` | 1500 | buys reject runaway prices |

## Files

- `main.ts` — entry point, runs the strategy through the SDK shim.
- `strategy.ts` — the strategy (this document describes it).
- `vendor/makefun-bot.ts` — the kit SDK shim, byte-identical copy.
