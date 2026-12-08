type Action =
  | { action: "hold" }
  | { action: "buy"; pct: number }
  | { action: "sell"; pct: number };

interface CandleLine {
  asset: string;
  t: number;
  open: bigint;
  close: bigint;
}

interface PendingOrder {
  side: "buy" | "sell";
  decisionTime: number;
  spendPbtc: bigint;
  sellQty: bigint;
}

interface AssetState {
  stepsSeen: number;
  emaFast: bigint;
  emaSlow: bigint;
  closes: bigint[];
  qty: bigint;
  latestClose: bigint;
  cooldown: number;
  pending: PendingOrder | null;
}

const SCALE = 1_000_000_000_000n;
const INITIAL_BTC = 1_000_000_000_000n;
const STEP_MS = 15 * 60 * 1000;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

const WARMUP_STEPS = 32;
const FAST_SPAN = 8n;
const SLOW_SPAN = 32n;
const MOMENTUM_LOOKBACK = 8;
const COOLDOWN_STEPS = 4;
const BUY_PCT = 50n;
const SELL_PCT = 100n;

const ENTRY_TREND_RATIO = 1_003_000_000_000n;
const EXIT_TREND_RATIO = 998_000_000_000n;
const ENTRY_MOMENTUM_RATIO = 1_005_000_000_000n;

const ASSET_ORDER: Record<string, number> = {
  ETH: 0,
  SOL: 1,
  RAY: 2,
};

const HOLD: Action = { action: "hold" };

function parseBigIntDecimal(raw: unknown): bigint | null {
  if (typeof raw !== "string" || !/^(0|[1-9][0-9]*)$/.test(raw)) {
    return null;
  }
  return BigInt(raw);
}

function parseCandleLine(line: string): CandleLine | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.asset !== "string" || obj.asset.length === 0 || obj.asset === "BTC") {
    return null;
  }
  if (typeof obj.t !== "number" || !Number.isSafeInteger(obj.t) || obj.t < 0) {
    return null;
  }
  const open = parseBigIntDecimal(obj.open);
  const close = parseBigIntDecimal(obj.close);
  if (open === null || close === null || open <= 0n || close <= 0n) {
    return null;
  }
  return { asset: obj.asset, t: obj.t, open, close };
}

class LedgerBot {
  private btcBalance: bigint = INITIAL_BTC;
  private readonly assets: Map<string, AssetState> = new Map();

  private getOrCreateAsset(name: string): AssetState {
    let state = this.assets.get(name);
    if (!state) {
      state = {
        stepsSeen: 0,
        emaFast: 0n,
        emaSlow: 0n,
        closes: [],
        qty: 0n,
        latestClose: 0n,
        cooldown: 0,
        pending: null,
      };
      this.assets.set(name, state);
    }
    return state;
  }

  private expireMissedPendingOrders(currentAsset: string, t: number): void {
    const currentOrder = ASSET_ORDER[currentAsset];
    for (const [name, state] of this.assets.entries()) {
      if (name === currentAsset || state.pending === null) {
        continue;
      }
      const expectedFillTime = state.pending.decisionTime + STEP_MS;
      if (t > expectedFillTime) {
        state.pending = null;
        continue;
      }
      const otherOrder = ASSET_ORDER[name];
      if (
        t === expectedFillTime &&
        currentOrder !== undefined &&
        otherOrder !== undefined &&
        otherOrder < currentOrder
      ) {
        state.pending = null;
      }
    }
  }

  private settlePendingOrder(state: AssetState, candle: CandleLine): void {
    const pending = state.pending;
    if (pending === null) {
      return;
    }
    state.pending = null;
    if (candle.t !== pending.decisionTime + STEP_MS) {
      return;
    }
    if (pending.side === "buy") {
      if (pending.spendPbtc <= 0n || pending.spendPbtc > this.btcBalance) {
        return;
      }
      const netSpend = (pending.spendPbtc * FEE_NUM) / FEE_DEN;
      const qtyBought = (netSpend * SCALE) / candle.open;
      if (qtyBought <= 0n) {
        return;
      }
      this.btcBalance -= pending.spendPbtc;
      state.qty += qtyBought;
    } else {
      const sellQty = pending.sellQty < state.qty ? pending.sellQty : state.qty;
      if (sellQty <= 0n) {
        return;
      }
      const grossValue = (sellQty * candle.open) / SCALE;
      const proceeds = (grossValue * FEE_NUM) / FEE_DEN;
      state.qty -= sellQty;
      this.btcBalance += proceeds;
    }
  }

  private updateIndicators(state: AssetState, close: bigint): void {
    state.stepsSeen += 1;
    state.latestClose = close;
    state.closes.push(close);
    if (state.closes.length > MOMENTUM_LOOKBACK + 1) {
      state.closes.shift();
    }
    if (state.stepsSeen === 1) {
      state.emaFast = close * SCALE;
      state.emaSlow = close * SCALE;
    } else {
      state.emaFast =
        (2n * close * SCALE + (FAST_SPAN - 1n) * state.emaFast) / (FAST_SPAN + 1n);
      state.emaSlow =
        (2n * close * SCALE + (SLOW_SPAN - 1n) * state.emaSlow) / (SLOW_SPAN + 1n);
    }
    if (state.cooldown > 0) {
      state.cooldown -= 1;
    }
  }

  private computeTotalHoldings(): bigint {
    let total = this.btcBalance;
    for (const state of this.assets.values()) {
      if (state.qty > 0n && state.latestClose > 0n) {
        total += (state.qty * state.latestClose) / SCALE;
      }
    }
    return total;
  }

  private computePendingBuySpend(): bigint {
    let reserved = 0n;
    for (const state of this.assets.values()) {
      if (state.pending !== null && state.pending.side === "buy") {
        reserved += state.pending.spendPbtc;
      }
    }
    return reserved;
  }

  private evaluateExit(state: AssetState, candle: CandleLine, totalHoldings: bigint): Action {
    const trendRatio = (state.emaFast * SCALE) / state.emaSlow;
    if (trendRatio >= EXIT_TREND_RATIO) {
      return HOLD;
    }
    const targetSellValue = (totalHoldings * SELL_PCT) / 100n;
    const sellQtyCandidate = (targetSellValue * SCALE) / candle.close;
    const sellQty = sellQtyCandidate >= state.qty ? state.qty : sellQtyCandidate;
    if (sellQty <= 0n) {
      return HOLD;
    }
    state.pending = {
      side: "sell",
      decisionTime: candle.t,
      spendPbtc: 0n,
      sellQty,
    };
    state.cooldown = COOLDOWN_STEPS;
    return { action: "sell", pct: Number(SELL_PCT) };
  }

  public onCandle(line: string): Action {
    const candle = parseCandleLine(line);
    if (candle === null) {
      return HOLD;
    }

    this.expireMissedPendingOrders(candle.asset, candle.t);
    const state = this.getOrCreateAsset(candle.asset);
    this.settlePendingOrder(state, candle);
    this.updateIndicators(state, candle.close);

    if (state.stepsSeen <= WARMUP_STEPS) {
      return HOLD;
    }

    const totalHoldings = this.computeTotalHoldings();

    if (state.qty > 0n) {
      return this.evaluateExit(state, candle, totalHoldings);
    }

    if (state.cooldown > 0 || state.closes.length <= MOMENTUM_LOOKBACK) {
      return HOLD;
    }

    const close8Ago = state.closes[state.closes.length - 1 - MOMENTUM_LOOKBACK];
    const trendRatio = (state.emaFast * SCALE) / state.emaSlow;
    const momentumRatio = (candle.close * SCALE) / close8Ago;
    if (trendRatio <= ENTRY_TREND_RATIO || momentumRatio <= ENTRY_MOMENTUM_RATIO) {
      return HOLD;
    }

    const spendPbtc = (totalHoldings * BUY_PCT) / 100n;
    const availableBtc = this.btcBalance - this.computePendingBuySpend();
    if (spendPbtc <= 0n || spendPbtc > availableBtc) {
      return HOLD;
    }

    state.pending = {
      side: "buy",
      decisionTime: candle.t,
      spendPbtc,
      sellQty: 0n,
    };
    return { action: "buy", pct: Number(BUY_PCT) };
  }
}

async function writeDecision(decision: Action): Promise<void> {
  const payload = JSON.stringify(decision) + "\n";
  if (!process.stdout.write(payload)) {
    await new Promise<void>((resolve) => {
      process.stdout.once("drain", resolve);
    });
  }
}

async function main(): Promise<void> {
  process.stdin.setEncoding("utf8");
  const bot = new LedgerBot();
  let buffer = "";

  for await (const chunk of process.stdin) {
    buffer += chunk;
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      await writeDecision(bot.onCandle(line));
      newlineIndex = buffer.indexOf("\n");
    }
  }

  if (buffer.length > 0) {
    await writeDecision(bot.onCandle(buffer));
  }
}

main().catch(() => {
  process.exitCode = 1;
});
