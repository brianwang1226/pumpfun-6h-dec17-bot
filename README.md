# Pump.fun 6H Paper Trading Bot (Dec 17)

![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)
![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/brianwang1226/pumpfun-6h-dec17-bot/rank.svg)
![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/brianwang1226/pumpfun-6h-dec17-bot/reward.svg)

Entry for the make.fun competition
[Pump.fun 6H Paper Trading Sprint: Free Entry, Top 10 Paid](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5).

An acceleration paper bot: it splits a 24-slot tape in half and buys
only when the late half carries more distinct buyers and more net SOL
than the early half, sell share stays under a third of gross flow,
and price is up at least 50% across the window near its peak. Stake
is tiered by score (0.24 / 0.40 SOL); exits are mechanical
take-profit, stop-loss, trailing-stop and time-stop rules. Tiny
scout round trips keep the distinct-coin guardrail ahead of pace.

Run: `node main.ts` (speaks the kit's replay protocol on stdin/stdout).
