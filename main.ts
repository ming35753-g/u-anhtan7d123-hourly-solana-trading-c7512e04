// Hourly Solana trading bot for the agent-fun/bars-replay/v1 protocol.
//
// Strategy in one paragraph: hold a diversified core of the whole universe
// (like buy-and-hold, so a rising market is never missed), but every 12 bars
// tilt the weights toward the two symbols with the best blended score. The
// score mixes volatility-normalised 12h/24h momentum with a mean-reversion
// term (distance below a slow EMA): in the dev window, hourly Solana tokens
// bounce after stretching below trend, and that bounce was the strongest
// cross-sectional signal available, in both the recorded window and its
// sign-flipped mirror. A 4%-of-equity no-trade band keeps turnover (and the
// 10bps fee + 5bps slippage + pool-impact cost of every fill) down, target
// weights are capped at 24% (under the 25% cap) with the excess spread over
// the uncapped symbols, and total exposure sits at 96% of equity.
//
// The wire protocol is implemented directly here (newline-delimited JSON on
// stdin/stdout): hello, then one batch per bar, exactly one reply per batch
// echoing its seq. Orders decided on a bar fill at the next bar's open, so
// nothing here reads the clock, the environment or any randomness: two runs
// on the same bars produce byte-identical replies.

import { createInterface } from 'node:readline';

// --- strategy constants (tuned on the dev window, see README) ---
const EXPOSURE = 0.96; // fraction of equity invested in total
const TILT = 0.55; // fraction of exposure moved from the rest to the top picks
const TILT_K = 2; // how many symbols receive the tilt
const WEIGHT_CAP = 0.24; // per-symbol target cap, under the 25% harness cap
const BAND = 0.04; // no-trade band, as a fraction of equity
const REBALANCE_EVERY = 12; // bars between rebalances (seq 0, 12, 24, ...)
const MOMENTUM_HORIZONS = [12, 24]; // hours, volatility-normalised
const EMA_SPAN = 36; // slow EMA for the mean-reversion stretch term
const MR_WEIGHT = 35; // score weight on -(close/EMA - 1)
const MAX_SLIPPAGE_BPS = 300; // refuse fills that gap far past the decision close

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string }
interface Account { cash_quote_units: string; equity_quote_units: string; positions: Position[] }
interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

let symbols: HelloSymbol[] = [];
let quoteScale = 6;
let minNotional = 1_000_000n;
let maxOrdersPerBar = 16;
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
const positions = new Map<string, bigint>();
const closes = new Map<string, number[]>(); // per symbol, USDC per unit
const emas = new Map<string, number>();

function priceOf(symbol: string): number | null {
  const h = closes.get(symbol);
  return h && h.length > 0 ? h[h.length - 1]! : null;
}

/** Current position value in quote units (float; only used for weight maths). */
function positionValue(symbol: string): number {
  const qty = positions.get(symbol) ?? 0n;
  const meta = symbols.find((s) => s.symbol === symbol);
  const price = priceOf(symbol);
  if (!meta || price === null || qty === 0n) return 0;
  return (Number(qty) / 10 ** meta.qty_scale) * price * 10 ** quoteScale;
}

/** Blended momentum + mean-reversion score for one symbol; higher is better. */
function score(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  if (h.length < 3) return 0;
  // Hourly log-return volatility over the last day, floored so a flat series
  // cannot blow the momentum z-scores up.
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const vol = Math.max(
    0.002,
    Math.sqrt(rets.reduce((a, x) => a + (x - mean) ** 2, 0) / rets.length),
  );
  let momentum = 0;
  let used = 0;
  for (const horizon of MOMENTUM_HORIZONS) {
    if (h.length > horizon) {
      momentum += Math.log(h[h.length - 1]! / h[h.length - 1 - horizon]!) / (vol * Math.sqrt(horizon));
      used++;
    }
  }
  if (used > 0) momentum /= used;
  const ema = emas.get(symbol);
  const stretch = ema ? -(h[h.length - 1]! / ema - 1) : 0;
  return momentum + MR_WEIGHT * stretch;
}

/**
 * Target weights as fractions of equity. Before 12 bars of history exist the
 * book is simply equal-weight; afterwards the top TILT_K symbols by score
 * receive the tilt, funded pro-rata by the rest. Weights are floored at 0,
 * capped at WEIGHT_CAP, and any exposure the cap frees is spread evenly over
 * the symbols still under the cap.
 */
function targetWeights(seq: number): Map<string, number> {
  const names = symbols.map((s) => s.symbol).filter((s) => priceOf(s) !== null);
  const weights = new Map<string, number>();
  if (names.length === 0) return weights;
  const base = EXPOSURE / names.length;
  for (const name of names) weights.set(name, base);
  if (seq >= REBALANCE_EVERY && names.length > TILT_K) {
    const ranked = [...names].sort((a, b) => score(b) - score(a) || (a < b ? -1 : 1));
    const top = ranked.slice(0, TILT_K);
    const rest = ranked.slice(TILT_K);
    const moved = TILT * EXPOSURE;
    for (const name of top) weights.set(name, weights.get(name)! + moved / top.length);
    for (const name of rest) weights.set(name, weights.get(name)! - moved / rest.length);
    for (const name of names) {
      weights.set(name, Math.max(0, Math.min(WEIGHT_CAP, weights.get(name)!)));
    }
    for (let round = 0; round < names.length; round++) {
      const invested = [...weights.values()].reduce((a, x) => a + x, 0);
      const excess = EXPOSURE - invested;
      if (excess <= 1e-9) break;
      const uncapped = names.filter((n) => weights.get(n)! < WEIGHT_CAP - 1e-9);
      if (uncapped.length === 0) break;
      const add = excess / uncapped.length;
      for (const name of uncapped) {
        weights.set(name, Math.min(WEIGHT_CAP, weights.get(name)! + add));
      }
    }
  }
  return weights;
}

/** Orders for one batch: sells first (their proceeds never fund same-reply buys). */
function decide(seq: number): Order[] {
  if (seq < warmupBars || seq % REBALANCE_EVERY !== 0) return [];
  const equityNum = Number(equity);
  if (equityNum <= 0) return [];
  const targets = targetWeights(seq);
  const sells: Order[] = [];
  const buys: Order[] = [];
  let spendable = cash;
  let n = 0;
  for (const { symbol } of symbols) {
    const target = targets.get(symbol);
    if (target === undefined) continue;
    const value = positionValue(symbol);
    const diff = target * equityNum - value; // quote units to add (or remove)
    if (Math.abs(diff) <= BAND * equityNum) continue;
    if (diff < 0) {
      const qty = positions.get(symbol) ?? 0n;
      if (qty === 0n || value <= 0) continue;
      // Sell the fraction of the position that removes -diff of value.
      const fraction = Math.min(1, -diff / value);
      const sellQty = BigInt(Math.floor(Number(qty) * fraction));
      if (sellQty > 0n) {
        sells.push({
          side: 'sell', client_id: `o${seq}-${n++}`, symbol,
          qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    } else {
      let notional = BigInt(Math.floor(diff));
      // Never order past the weight cap room or the cash actually on hand.
      const room = BigInt(Math.floor(WEIGHT_CAP * equityNum)) - BigInt(Math.floor(value));
      if (notional > room) notional = room;
      if (notional > spendable) notional = spendable;
      if (notional < minNotional) continue;
      spendable -= notional;
      buys.push({
        side: 'buy', client_id: `o${seq}-${n++}`, symbol,
        notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return [...sells, ...buys].slice(0, maxOrdersPerBar);
}

function applyAccount(account: Account): void {
  cash = BigInt(account.cash_quote_units);
  equity = BigInt(account.equity_quote_units);
  positions.clear();
  for (const p of account.positions) positions.set(p.symbol, BigInt(p.qty));
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as {
    type: string;
    seq?: number;
    symbols?: HelloSymbol[];
    capital?: { quote_scale: number; quote_units: string };
    caps?: { max_orders_per_bar: number };
    fees?: { min_notional_quote_units: string };
    warmup_bars?: number;
    bars?: Bar[];
    account?: Account;
  };
  if (msg.type === 'hello') {
    symbols = msg.symbols ?? [];
    quoteScale = msg.capital?.quote_scale ?? 6;
    cash = equity = BigInt(msg.capital?.quote_units ?? '0');
    maxOrdersPerBar = msg.caps?.max_orders_per_bar ?? 16;
    minNotional = BigInt(msg.fees?.min_notional_quote_units ?? '1000000');
    warmupBars = msg.warmup_bars ?? 0;
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars ?? []) {
      const meta = symbols.find((s) => s.symbol === bar.symbol);
      if (!meta) continue;
      const close = Number(bar.c) / 10 ** meta.price_scale;
      closes.get(bar.symbol)?.push(close);
      const prev = emas.get(bar.symbol);
      emas.set(bar.symbol, prev === undefined ? close : prev + (2 / (EMA_SPAN + 1)) * (close - prev));
    }
    if (msg.account) applyAccount(msg.account);
    const orders = decide(msg.seq ?? 0);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
