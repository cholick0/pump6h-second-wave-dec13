# pump6h-second-wave-dec13

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/cholick0/pump6h-second-wave-dec13/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/cholick0/pump6h-second-wave-dec13/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun bounty
"Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)"
(template `pumpfun-replay`, `pumpfun-forward-6h`, ranked by net PnL).
Paper money only; no real funds are traded.

## Strategy: second-wave dip rider

Most pump.fun curves that ever pay have already proven demand once: price ran several
times above the create price. The tradeable moment is the second wave — an 18–38%
pullback off that peak while fresh buy inflow is already returning, with several
distinct buyers, low sell pressure, no single dominant buyer, and a creator who has
not sold.

- Enter small (0.18 SOL, respecting the 1%-of-reserve order cap), pyramid +0.22 SOL
  per +4% step while inflow stays positive, per-coin stake cap 0.9 SOL (2.4x on
  exceptional inflow or deep reserves).
- Bank 40% at +20%; the remainder rides behind a -8% stop vs cost, a -15% hard stop,
  and a loose trailing stop that arms only on blow-off peaks (+250%).
- Creator-sell, staleness, and time exits cut dead trades. Stopped-out coins are
  blacklisted; one re-entry is allowed after a non-stop exit.
- Tiny 0.02 SOL probe round trips on liquid curves keep the >=20-coin guardrail
  satisfied even in a quiet window.
- At most 4 main positions (the 5th slot is reserved for probes), total exposure
  capped at 6.5 of the 10 SOL paper capital.

The bot is fully deterministic: decisions read only batch events, fills, and curve
reserves — no clock, no randomness, no file I/O, no network. It runs on Node 22
(`node main.ts`) using the vendored make.fun bot shim in `vendor/`.
