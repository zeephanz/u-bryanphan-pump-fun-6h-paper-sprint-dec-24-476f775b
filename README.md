# Organic Ember Ladder: No-Dev-Buy Proven Coins, 5-Slot Pyramid, 950-Slot Clock

Deterministic pump.fun paper-trading bot for the make.fun `pumpfun-replay` template
(10 SOL paper capital, max 5 open positions, buys capped at 1% of a mint's real SOL
reserve per reply, ranked by net PnL; bar: round trips >= 0.01 SOL on >= 20 coins,
max drawdown <= 50%).

## Idea

Forward-return analysis of the dev window showed the creator's own opening buy is the
sharpest separator: coins whose creator bought <= 0.1 SOL in the first slots and still
reached material reserve completed 11-16% of the time, versus ~0% for creator-bundled
launches. Momentum-chasing flow spikes bought local tops; pyramiding every slot bought
the bot's own price impact.

## Strategy

- **Core entry**: real reserve 15-32 SOL, creator buy <= 0.1 SOL, creator not sold,
  >= 8 distinct buyers, cumulative sells <= 25% of buys, price within 35% of peak,
  positive net flow over the last 120 slots. Ranked by reserve velocity x depth x buyers.
- **Pyramid**: add at the per-reply cap every 5 slots while the coin still qualifies,
  cumulative cost capped at 8% of current reserve (exit impact stays survivable).
- **Exit whole**: -50% stop, trailing stop (arm +100%, trail 40%), or a 950-slot clock
  regardless of gain — holding past the clock returned the gains in every sweep.
- **Probes**: idle slots rotate tiny (0.04 SOL) organic entries until 26 round-trip
  coins are secured for the >=20-coin bar; a probe reaching core reserve/flow is
  promoted to a core position and pyramided.
- Deterministic: score sorts by value then mint; no randomness, no clock, no I/O.

## Dev-window result (kit sim port, faithful to grade-local)

Net **+8.04 SOL**, 168 fills, 55 coins, max drawdown **0.239** on the full dev window;
6-hour quarter slices: -0.84 / -0.40 / +2.43 / +4.25 SOL (median +1.01), >= 26 coins
and drawdown <= 0.25 in every quarter. Official `grade-local` (process driver): net **+7.638 SOL**, 167 fills, 55 coins,
max drawdown 0.235, guardrails met, two executions reproduced byte for byte.
Prior entry on this campaign: +0.396 SOL (rank 223/919).

Run: `node main.ts` (grader entrypoint; strategy in `strategy.ts`, SDK vendored in
`vendor/makefun-bot.ts`).
