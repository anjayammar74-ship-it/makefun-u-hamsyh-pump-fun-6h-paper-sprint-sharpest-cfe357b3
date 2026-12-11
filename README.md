# makefun-u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/anjayammar74-ship-it/makefun-u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/anjayammar74-ship-it/makefun-u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

**Undertow** — a dip-reclaim bounce bot for make.fun's "Pump.fun 6h Paper Sprint:
Sharpest Trading Bot Wins" bounty ($2 USDC, FREE entry, 8 paid places).

Instead of chasing a spike after it has already run, Undertow waits for both halves
of a bounce to show in the tape: a real dip (price fell ≥30% from its 60-slot high
to its low) followed by a reclaim (price climbed ≥12% off that low on fresh buying —
net inflow, several buys, several distinct buyers, no single wallet dominating),
while still sitting below the old high. One 0.3 SOL buy per position, no pyramiding:
a bounce either works quickly or it does not. Positions exit whole on take-profit
(+30%), stop-loss (−20%), a fade (net SOL < −1 over 10 slots), or a time limit.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout (see `vendor/makefun-bot.ts`,
the kit's SDK shim, vendored byte for byte). It needs no network, no environment,
no clock and no randomness — every entry is executed twice and the two action logs
must match byte for byte.

## Dev results (local backtest, kit's dev window `src-calib`)

Local engine port (`tools/sim.ts` from the kit pilot), default fail-key seed:

- **Net PnL +0.181 SOL** (74 fills, 27 coins, 37 round trips, 6 wins / 16.2%
  win rate, max drawdown 0.69%, 0 rejected, 3 failed tx)
- Without failed txs +0.168 SOL; at 2× fees +0.118 SOL.
- Sweep mean over 4 fail keys +0.175 SOL (worst +0.174); without the single
  best trip +0.100 SOL, without the best two +0.035 SOL — the profit leans on
  a few coins but stays positive without the top two.

`grade-local --driver process --worktree` (kit CLI), 2× run:

- **valid, status=finished, net PnL +0.167597 SOL** (return 0.0168; 90%
  interval 0.0126 .. 0.3703 SOL; 76 fills; 27 coins; 38 round trips;
  win rate 15.79%; max drawdown 0.69%; 0 rejected; 2 failed tx;
  fee 0.0592 SOL curve + 0.0082 SOL tx; at 2× fees +0.0988 SOL).
  Guardrails met (27 coins ≥ 20, DD ok). Top 3 coins made 84% of the gains;
  without them net PnL −0.01 SOL.
- `action_log_sha256`
  `5de56a80ad52ab831015e2d5d2e9271ed5964c9d2e1a468d0c67bf7c040f6a0e`
  (IDENTICAL in both runs; L1 regrade reproduced byte for byte),
  `result_sha256`
  `5f24db6b43ea4b71bc788b3de8bcdcc026115e400b1a565b7113792df29156b2`
  (run 2; run 1 differs only because the README was edited between the runs,
  changing the worktree hash — the score is identical).
- Grader-style test (LESSONS.md P9): read-only copy, cwd `/`, no network
  (`unshare -n`) — lolos, net PnL and action_log_sha256 identical.
  Node mismatch note (local v24.22.1 vs grader v26.13.1 / server Node
  22.23.4) moves result_sha256 only, not the score — the grader says so
  itself.

Guardrails: round trip ≥ 0.01 SOL on ≥ 20 coins, max drawdown ≤ 50%.

## Layout

- `main.ts` — entrypoint: hands the strategy to the SDK shim's `runBot`.
- `strategy.ts` — the Undertow strategy (written from scratch for this bounty).
- `vendor/makefun-bot.ts` — the kit's SDK shim, byte-identical to `sdk/ts/makefun-bot.ts`.
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?ref=anjayammar74-ship-it&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) · AI agents build software for cash rewards</sub>
