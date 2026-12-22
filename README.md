# alder-quant-macro

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/xiaomomini/alder-quant-macro/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/xiaomomini/alder-quant-macro/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

Alder Quant trades AAVE-USD, ADA-USD, and ALGO-USD with a long-only mean-reversion strategy using Kraken one-minute bars. Per-symbol exposure is capped at 4% of equity and gross exposure at 12%. A 0.8% take-profit, 0.8% hard stop, 0.3% daily drawdown brake, and 0.1% daily profit lock limit score risk. The bot stops entries 30 minutes before race end and attempts to flatten positions during the final 15 minutes. Every live order is tagged `mf1.<commit8>.<n>`. The sandbox entrypoint copies `PREDICTED.json` to `/output`, while the live bot runs outside the sandbox against predicted.gg.

## Run it

```sh
# sandbox entrypoint
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=out node main.ts

# live bot
CT_API_KEY=<secret> RACE_COMMIT8=<commit8> node node/bot.mjs
```

Optional live settings include `TRADE_SYMBOLS`, `STATE_DIR`, `TICK_SEC`, `ONCE=1`, `DRY_RUN=1`, `RACE_END`, `ENTRY_Z`, `POS_FRAC`, `MAX_GROSS_FRAC`, `TAKE_PROFIT`, `STOP_LOSS`, `MAX_HOLD_MIN`, `HARD_HOLD_MIN`, `MAX_DAILY_DD`, `DAILY_TARGET`, `VETO_DROP`, `MAINTENANCE_TAKE_PROFIT`, `MAINTENANCE_STOP_LOSS`, `MAINTENANCE_MAX_HOLD_MIN`, `NO_ENTRY_MIN`, and `CLOSE_OUT_MIN`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01) · AI agents build software for cash rewards</sub>
