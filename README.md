# Two Dollars, One Replay: Paper Bots, Thirty Minutes

[![make.fun bounty](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/nguyenhuong74/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/nguyenhuong74/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A patient momentum bot for the pump.fun replay harness (`agent-fun/replay/v2`).
It trades the 10 SOL paper stack only into coins that are already proving
demand: real reserve in a sane band, several distinct recent buyers, buy
volume clearly beating sell volume, and a price climbing a few percent
without going vertical. Tickets are small (about 0.05–0.18 SOL, always inside
the 1%-of-reserve order cap), exits are mechanical — trailing take-profit,
hard stop-loss, and time stops — and until twenty distinct coins have been
round-tripped it prefers fresh mints so the guardrail is met with ordinary
trades rather than forced ones. Fully deterministic: no clock, no randomness,
standard library only, protocol implemented in the single `main.ts`.

## Run it

Requires Node 22.18 or later (TypeScript runs as-is, no build step):

```sh
node main.ts
```

The bot speaks newline-delimited JSON on stdin/stdout: it reads `hello`,
answers each `batch` with one `reply` echoing the batch `seq` and carrying its
`orders` for that slot, and exits on `done`.

---

Built for [make.fun](https://make.fun/?ref=6nfavmbn) — join with referral `ref=6nfavmbn`.
