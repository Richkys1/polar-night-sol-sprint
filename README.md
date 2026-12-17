# Polar Night SOL Sprint

![make.fun bounty](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)
![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Richkys1/polar-night-sol-sprint/rank.svg)
![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Richkys1/polar-night-sol-sprint/reward.svg)

A small paper-trading bot for make.fun's
[Polar Night SOL Hourly Sprint](https://make.fun/c/u-gentle-badger-68-polar-night-sol-c2a96242)
bounty. Nothing here trades real money — it speaks the
`agent-fun/bars-replay/v1` line protocol, reads hourly bars for SOL and six
neighbours (FARTCOIN, JITOSOL, POPCAT, RAY, WETH, WIF), and answers each bar
with the orders it would place at the next open.

New to make.fun? This referral link gets you started:
<https://make.fun/?ref=xmc7n7gx> (code `xmc7n7gx`).

## How it trades

The short version: be invested, buy dips harder as they deepen, and don't
chase.

- **Core first.** On the first tradable bar it buys 90% of an equal-weight
  target (98% of equity split across the universe) in every priced symbol,
  then tops each position up by another 6% of target on the next bar. Two
  tranches per symbol means the minimum-trades guardrail is met even if the
  market then goes completely flat, and about 94% of equity is working
  early — sitting in cash during a rally is how you lose to buy-and-hold.
- **Dip ladder, scaled up.** Drawdown is measured from the highest close of
  the last 36 hours. Down 1.5% spends a quarter of a symbol's dip budget,
  down 3% spends up to 55%, and down 5% spends the rest, so the deepest
  slice is the biggest. The budget is 55% of one target weight. The final
  slice only fires on an up bar (a cheap bounce confirmation), and no dip
  buy fires on a bar that is itself down more than 2.5%. Recovering to near
  the high resets the ladder for the next dip.
- **Momentum fill.** A symbol back near its high and at least 1% above its
  first close is topped up toward 115% of target, so the reserve does not
  sit idle in a straight rally.
- **Trim, then wait.** A position worth 5% more than its cost sells a
  quarter. That symbol is not rebought for eight bars unless it dips more
  than 4%, which keeps trim/rebuy churn from feeding the fee model. Trim
  proceeds recycle into whichever symbol is dipping hardest.
- **Guardrails.** Buys keep a 3%-of-equity cash reserve, never push a
  symbol past 24% of equity (the harness cap is 25%), and ignore orders
  under $20. If equity falls 18% from its peak, a third of every position
  is sold, at most once a day, to stay clear of the 25% drawdown limit.

The bot is deterministic — no clock, no randomness, no network — so the
two graded executions produce identical action logs.

## Layout

- `main.ts` — the whole strategy, commented.
- `vendor/makefun-bars.ts` — the make.fun bars SDK shim, vendored as the
  kit instructs.

## Running it

With the competition kit unpacked next to this repo:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver docker
```

That replays the published dev window twice in the sandbox and prints the
paper score the server would record. Node 22.18 or later runs `main.ts`
as-is; there is nothing to install.

## Licence

MIT — see [LICENSE](LICENSE).
