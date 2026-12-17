# Seasoned Flow

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Oksidasi13/pump-paper-sprint-dec17-02/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Oksidasi13/pump-paper-sprint-dec17-02/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for the Pump.fun 6H Paper Sprint on make.fun.
Paper money only; no real funds are traded.

## Strategy

Buying fresh bonding curves on momentum mostly incinerates fees: most coins die
within minutes of creation. This bot instead waits for **seasoned** coins — still
alive and actively bought at least 20 minutes after creation — showing broad,
persistent flow:

- at least 5 distinct buyers in the last 90 seconds, buy volume at least 65% of
  total volume, net inflow at least 0.8 SOL;
- price dipping or rising gently (not parabolic, not collapsing);
- real SOL reserve at least 2 SOL and well below completion;
- no single wallet or the creator dominating the buying, no recent creator sell
  or whale dump.

It stakes 0.08 SOL (capped by the harness size limit) into the best-scoring
candidates across 5 position slots. Exits are rule-based: take-profit at +32%,
stop-loss at −13%, a trailing stop once up 18%, flow-reversal and creator-sell
exits, plus stale/time stops so slots keep rotating into fresh coins. A
small-stake quota lane opens only if distinct round trips lag the pace needed to
clear the 20-coin guardrail in a 6-hour window.

The bot is fully deterministic: no clock, no randomness, no environment reads —
time comes from event timestamps, and all state derives from delivered batches.
It runs on Node's standard library only, using the vendored make.fun bot shim in
`vendor/makefun-bot.ts`.

## License

MIT — see [LICENSE](LICENSE).
