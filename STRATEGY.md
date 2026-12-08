# Strategy

This bot trades each asset (ETH, SOL, RAY) independently against BTC using causal signals computed solely from the 15-minute candle closes observed up to the current step.

## Warmup and Moving Averages

For each asset, two exponential moving averages (EMAs) are maintained over its BTC-quoted closing prices:
- A fast EMA with span 8.
- A slow EMA with span 32.

Both EMAs are seeded with the first closing price received for that asset and updated on every subsequent close. No trades are placed during the first 32 steps for an asset while the EMAs warm up.

## Entry and Sizing

When an asset is flat, its cooldown has expired, and warmup is complete, the bot enters a position if both conditions hold:
- The fast EMA is strictly above the slow EMA by at least 0.3% (fast EMA > slow EMA × 1.003).
- Eight-step momentum (current close divided by the close from 8 steps earlier, minus 1) is strictly greater than +0.5%.

On entry, the bot buys 50% of total holdings, provided the computed spend does not exceed the tracked BTC balance minus any pending buy spends waiting to fill.

## Exit and Cooldown

When holding a position in an asset, the bot exits by selling 100% of total holdings (which liquidates the entire position) whenever the fast EMA drops strictly below 99.8% of the slow EMA (fast EMA < slow EMA × 0.998). No trailing stop is used. After an exit decision, the asset enters a 4-step cooldown before another entry is permitted.

## Ledger Tracking and Determinism

The bot mirrors the engine's integer accounting in picobitcoin (10^-12 BTC), starting from 1 BTC. Pending buys and sells are tracked per asset by side and decision timestamp, and fill at the next candle's open only if that candle arrives exactly 15 minutes later, applying the 0.3% fee and integer floor rules. If a candle is skipped, the pending order expires as rejected and balances remain unchanged. Signal ratios (scaled by 10^12), EMA updates, and portfolio valuations use deterministic BigInt fixed-point arithmetic with no floating-point logic, clocks, randomness, external files, or network access.
