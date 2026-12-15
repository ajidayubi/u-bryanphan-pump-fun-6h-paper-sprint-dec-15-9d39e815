/**
 * Proven-curve flow rider for the pump.fun 6-hour paper replay.
 *
 * Written fresh from a prose description of a strategy that already scored
 * in an earlier sprint, with a few deliberate parameter improvements:
 *
 *  - Entry quality over entry count. The main leg only buys curves that
 *    have already proven themselves: real SOL reserve in a mid band (deep
 *    enough to exit, young enough to still move; local dev-window grades
 *    favoured tightening the prose 8-60 SOL band to 8-30 SOL and raising
 *    the trade-count bar), at least 60 trades from
 *    at least 25 distinct buyers, and a recent tape dominated by buys
 *    (>=9 of the last 12) with positive net inflow. The price must have
 *    climbed 3%-32% versus ~12 trades ago: enough to confirm momentum,
 *    not so much that we are chasing an exhausted vertical move. (The
 *    prose original allowed up to +40%; trimming the top end avoids
 *    buying the blow-off.)
 *  - Anti-whale tape check: the last 12 trades must come from at least 6
 *    distinct buyers, so one wallet painting the tape cannot trigger us.
 *  - Sizing respects the harness cap: 95% of the 1%-of-real-reserve order
 *    cap, at most 0.45 SOL on the main leg, at most 4 concurrent
 *    positions. Every buy is at least 0.012 SOL so it clears the
 *    0.01 SOL round-trip guardrail minimum after fees.
 *  - Exits are fee-aware. Round-trip curve fees are roughly 2.5%, so the
 *    take-profit sits at +20% with a give-back lock that sells when a
 *    peak of >=+10% retraces 6 points (letting the few real runners pay
 *    for the many small losses; dev grades preferred this to a quicker
 *    +15% scalp), the hard stop is -12%, and a flow-flip exit (6+ sells in
 *    the last 8 trades, net outflow, position below +8%) cuts positions
 *    whose tape has turned. Time stops: out after 900 slots unless up
 *    at least +3%, out unconditionally after 2400 slots, and out if the
 *    curve has seen no trade for 1200 slots while below +5% (dead
 *    liquidity only gets worse). Everything is flattened near slot
 *    52k of the ~54k-slot window; no new entries after ~48k.
 *  - Guardrail legs. A pace leg with relaxed filters (<=0.18 SOL) only
 *    fires when completed-plus-committed round trips fall behind the
 *    linear pace to 24 round trips, and a rescue leg (<=0.08 SOL) fires
 *    after 36k slots if round trips plus committed positions are still
 *    below the 20-coin minimum. Both keep the 20-coin guardrail safe
 *    without diluting the main leg when it is finding enough trades.
 *  - Discipline: at most 2 filled entries per mint, a 1500-slot cooldown
 *    after a filled sell, and rejected or failed buys never burn the
 *    per-mint entry budget (only a short retry cooldown). If marked
 *    equity falls below 8.5 SOL sizes halve; below 7.5 SOL only the
 *    small guardrail legs may open, protecting the drawdown limit.
 *
 * Deterministic: no clock, no randomness, no environment reads. All
 * decisions derive from the event stream; candidate ordering is sorted
 * by score then mint address, so two runs produce identical replies.
 */
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Window geometry (relative slots from the first batch seen).
const NO_ENTRY_AFTER = 48000;
const FLATTEN_AFTER = 52000;
const RESCUE_AFTER = 36000;
const PACE_TARGET_ROUND_TRIPS = 24;

// Main-leg entry filters.
const MAIN_RESERVE_MIN = 8 * SOL;
const MAIN_RESERVE_MAX = 30 * SOL;
const MAIN_MIN_TRADES = 60;
const MAIN_MIN_BUYERS = 25;
const MAIN_MIN_BUYS_LAST12 = 9;
const MAIN_MIN_TAPE_BUYERS = 6;
const MAIN_CLIMB_MIN = 1.03;
const MAIN_CLIMB_MAX = 1.32;
const MAIN_SIZE_CAP = 0.45 * SOL;
const MAX_CONCURRENT = 4;

// Pace-leg (relaxed) entry filters.
const PACE_RESERVE_MIN = 5 * SOL;
const PACE_RESERVE_MAX = 80 * SOL;
const PACE_MIN_TRADES = 25;
const PACE_MIN_BUYERS = 15;
const PACE_MIN_BUYS_LAST12 = 8;
const PACE_CLIMB_MIN = 1.01;
const PACE_CLIMB_MAX = 1.45;
const PACE_SIZE_CAP = 0.18 * SOL;

// Rescue-leg entry filters (guardrail insurance late in the window).
const RESCUE_RESERVE_MIN = 3 * SOL;
const RESCUE_RESERVE_MAX = 100 * SOL;
const RESCUE_MIN_TRADES = 15;
const RESCUE_MIN_BUYS_LAST8 = 5;
const RESCUE_CLIMB_MIN = 0.98;
const RESCUE_CLIMB_MAX = 1.5;
const RESCUE_SIZE_CAP = 0.08 * SOL;

// Shared sizing / discipline.
const MIN_BUY_LAMPORTS = 12_000_000; // > 0.01 SOL round-trip minimum
const MAX_ENTRIES_PER_MINT = 2;
const SELL_COOLDOWN_SLOTS = 1500;
const RETRY_COOLDOWN_SLOTS = 300;
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 1000;

// Exit rules.
const TAKE_PROFIT = 0.2;
const GIVEBACK_PEAK = 0.1;
const GIVEBACK_DROP = 0.06;
const STOP_LOSS = -0.12;
const FLOW_FLIP_MIN_SELLS_LAST8 = 6;
const FLOW_FLIP_MAX_PNL = 0.08;
const SOFT_TIME_STOP_SLOTS = 900;
const SOFT_TIME_STOP_MIN_PNL = 0.03;
const HARD_TIME_STOP_SLOTS = 2400;
const STALE_SLOTS = 1200;
const STALE_MAX_PNL = 0.05;
const FEE_HAIRCUT = 0.0125; // one-side curve fee estimate for marking

interface TapeTrade {
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface MintTrack {
  trades: number;
  buyers: Set<string>;
  tape: TapeTrade[]; // last 16 trades, oldest first
  lastPrice: number;
  lastTradeSlot: number;
  filledEntries: number;
  cooldownUntil: number;
  pendingBuy: boolean;
  pendingSell: boolean;
}

interface PositionMeta {
  entrySlot: number;
  costLamports: number;
  tokenAmount: bigint;
  peakPnl: number;
}

const tracks = new Map<string, MintTrack>();
const positions = new Map<string, PositionMeta>();
const roundTripMints = new Set<string>();
let firstSlot = -1;
let roundTrips = 0;

function trackFor(mint: string): MintTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      trades: 0,
      buyers: new Set<string>(),
      tape: [],
      lastPrice: 0,
      lastTradeSlot: -1,
      filledEntries: 0,
      cooldownUntil: -1,
      pendingBuy: false,
      pendingSell: false,
    };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Fold this batch's fills and trade events into the local trackers. */
function observe(batch: Batch): string[] {
  const traded: string[] = [];
  const seen = new Set<string>();
  for (const fill of batch.fills) {
    const t = trackFor(fill.mint);
    if (fill.side === 'buy') {
      t.pendingBuy = false;
      if (fill.status === 'filled') {
        t.filledEntries += 1;
        positions.set(fill.mint, {
          entrySlot: fill.slot,
          costLamports: Number(BigInt(fill.quote_lamports)),
          tokenAmount: BigInt(fill.token_amount),
          peakPnl: 0,
        });
      } else {
        // Rejected/failed buys do not burn the entry budget.
        t.cooldownUntil = Math.max(
          t.cooldownUntil,
          batch.slot + RETRY_COOLDOWN_SLOTS,
        );
      }
    } else {
      t.pendingSell = false;
      if (fill.status === 'filled') {
        const meta = positions.get(fill.mint);
        if (meta !== undefined && meta.costLamports >= 10_000_000) {
          roundTrips += 1;
          roundTripMints.add(fill.mint);
        }
        positions.delete(fill.mint);
        if (!fill.client_id.startsWith('_')) {
          t.cooldownUntil = Math.max(
            t.cooldownUntil,
            batch.slot + SELL_COOLDOWN_SLOTS,
          );
        }
      }
    }
  }
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    const t = trackFor(event.mint);
    const price = priceOf(
      BigInt(event.virtual_quote_reserves),
      BigInt(event.virtual_token_reserves),
    );
    t.trades += 1;
    if (event.is_buy) t.buyers.add(event.user);
    t.tape.push({
      isBuy: event.is_buy,
      sol: Number(BigInt(event.quote_amount)),
      user: event.user,
      price,
    });
    if (t.tape.length > 16) t.tape.shift();
    if (price > 0) t.lastPrice = price;
    t.lastTradeSlot = event.slot;
    if (!seen.has(event.mint)) {
      seen.add(event.mint);
      traded.push(event.mint);
    }
  }
  return traded;
}

/** Estimated net PnL ratio of a held position at the latest mark. */
function markPnl(state: BotState, mint: string, meta: PositionMeta): number {
  const curve = state.curves.get(mint);
  const t = tracks.get(mint);
  let price = 0;
  if (curve !== undefined) {
    price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }
  if (price <= 0 && t !== undefined) price = t.lastPrice;
  if (price <= 0 || meta.costLamports <= 0) return 0;
  const gross = Number(meta.tokenAmount) * price;
  const net = gross * (1 - FEE_HAIRCUT) - Number(state.txFeeLamports());
  return net / meta.costLamports - 1;
}

function tapeStats(t: MintTrack, window: number) {
  const slice = t.tape.slice(-window);
  let buys = 0;
  let sells = 0;
  let netFlow = 0;
  const buyers = new Set<string>();
  for (const trade of slice) {
    if (trade.isBuy) {
      buys += 1;
      netFlow += trade.sol;
      buyers.add(trade.user);
    } else {
      sells += 1;
      netFlow -= trade.sol;
    }
  }
  return { buys, sells, netFlow, distinctBuyers: buyers.size, count: slice.length };
}

/** Price now versus ~12 trades ago; 0 when there is not enough tape. */
function climbRatio(t: MintTrack): number {
  if (t.tape.length < 12 || t.lastPrice <= 0) return 0;
  const then = t.tape[t.tape.length - 12].price;
  if (then <= 0) return 0;
  return t.lastPrice / then;
}

interface Candidate {
  mint: string;
  sizeCap: number;
  score: number;
  rescue: boolean;
}

function evaluateEntries(
  state: BotState,
  traded: string[],
  elapsed: number,
  committed: number,
  equityScale: number,
): Candidate[] {
  const committedTotal = roundTrips + committed;
  const paceExpected = (PACE_TARGET_ROUND_TRIPS * elapsed) / NO_ENTRY_AFTER;
  const behindPace = elapsed > 6000 && committedTotal < paceExpected - 1;
  const rescueNeeded =
    elapsed > RESCUE_AFTER && roundTripMints.size + committed < 20;
  const out: Candidate[] = [];

  for (const mint of traded) {
    const t = tracks.get(mint);
    const curve = state.curves.get(mint);
    if (t === undefined || curve === undefined || curve.complete) continue;
    if (positions.has(mint) || t.pendingBuy || t.pendingSell) continue;
    if (t.filledEntries >= MAX_ENTRIES_PER_MINT) continue;
    if (state.slot < t.cooldownUntil) continue;
    // A mint already counted toward the guardrail is fine to re-enter on
    // the main leg, but guardrail legs should prefer fresh coins.
    const reserve = Number(curve.real_quote_reserves);
    const last12 = tapeStats(t, 12);
    const climb = climbRatio(t);
    if (climb <= 0) continue;

    const mainOk =
      equityScale > 0 &&
      reserve >= MAIN_RESERVE_MIN &&
      reserve <= MAIN_RESERVE_MAX &&
      t.trades >= MAIN_MIN_TRADES &&
      t.buyers.size >= MAIN_MIN_BUYERS &&
      last12.buys >= MAIN_MIN_BUYS_LAST12 &&
      last12.distinctBuyers >= MAIN_MIN_TAPE_BUYERS &&
      last12.netFlow > 0 &&
      climb >= MAIN_CLIMB_MIN &&
      climb <= MAIN_CLIMB_MAX;
    if (mainOk) {
      out.push({
        mint,
        sizeCap: MAIN_SIZE_CAP,
        score: last12.buys * 10 + Math.min(climb, 1.32) * 5 + t.buyers.size / 100,
        rescue: false,
      });
      continue;
    }

    const paceOk =
      behindPace &&
      !roundTripMints.has(mint) &&
      reserve >= PACE_RESERVE_MIN &&
      reserve <= PACE_RESERVE_MAX &&
      t.trades >= PACE_MIN_TRADES &&
      t.buyers.size >= PACE_MIN_BUYERS &&
      last12.buys >= PACE_MIN_BUYS_LAST12 &&
      last12.netFlow > 0 &&
      climb >= PACE_CLIMB_MIN &&
      climb <= PACE_CLIMB_MAX;
    if (paceOk) {
      out.push({ mint, sizeCap: PACE_SIZE_CAP, score: 50 + last12.buys, rescue: false });
      continue;
    }

    const last8 = tapeStats(t, 8);
    const rescueOk =
      rescueNeeded &&
      !roundTripMints.has(mint) &&
      reserve >= RESCUE_RESERVE_MIN &&
      reserve <= RESCUE_RESERVE_MAX &&
      t.trades >= RESCUE_MIN_TRADES &&
      last8.buys >= RESCUE_MIN_BUYS_LAST8 &&
      last8.netFlow > 0 &&
      climb >= RESCUE_CLIMB_MIN &&
      climb <= RESCUE_CLIMB_MAX;
    if (rescueOk) {
      out.push({ mint, sizeCap: RESCUE_SIZE_CAP, score: 10 + last8.buys, rescue: true });
    }
  }

  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const elapsed = batch.slot - firstSlot;
  const traded = observe(batch);
  const orders: OrderInput[] = [];

  // Reconcile local position metadata with the authoritative account:
  // drop metas the account no longer holds (e.g. harness closes whose
  // fill we somehow missed), and never sell what we do not hold.
  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint)) positions.delete(mint);
  }

  // ---- exits -------------------------------------------------------------
  let equity = Number(state.cash);
  for (const [mint, meta] of positions) {
    const holding = state.positions.get(mint);
    if (holding !== undefined) {
      meta.tokenAmount = holding.token_amount;
      meta.costLamports = Number(holding.cost_lamports);
    }
    const pnl = markPnl(state, mint, meta);
    if (pnl > meta.peakPnl) meta.peakPnl = pnl;
    equity += meta.costLamports * (1 + pnl);

    const t = tracks.get(mint);
    if (t === undefined || t.pendingSell) continue;
    const age = batch.slot - meta.entrySlot;
    const last8 = tapeStats(t, 8);
    const flowFlip =
      last8.sells >= FLOW_FLIP_MIN_SELLS_LAST8 &&
      last8.netFlow < 0 &&
      pnl < FLOW_FLIP_MAX_PNL;
    const giveBack =
      meta.peakPnl >= GIVEBACK_PEAK && pnl <= meta.peakPnl - GIVEBACK_DROP;
    const stale =
      t.lastTradeSlot > 0 &&
      batch.slot - t.lastTradeSlot > STALE_SLOTS &&
      pnl < STALE_MAX_PNL;
    const shouldSell =
      elapsed >= FLATTEN_AFTER ||
      pnl >= TAKE_PROFIT ||
      pnl <= STOP_LOSS ||
      giveBack ||
      flowFlip ||
      stale ||
      age >= HARD_TIME_STOP_SLOTS ||
      (age >= SOFT_TIME_STOP_SLOTS && pnl < SOFT_TIME_STOP_MIN_PNL);
    if (shouldSell && meta.tokenAmount > 0n) {
      t.pendingSell = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: meta.tokenAmount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  // ---- entries -----------------------------------------------------------
  if (elapsed < NO_ENTRY_AFTER && orders.length < 16) {
    const committed = state.committedPositionCount();
    const equityScale = equity < 7.5 * SOL ? 0 : equity < 8.5 * SOL ? 0.5 : 1;
    const candidates = evaluateEntries(state, traded, elapsed, committed, equityScale);
    let slotsUsed = committed;
    let freeCash = Number(state.freeCashLamports());
    for (const cand of candidates) {
      const limit = cand.rescue ? MAX_CONCURRENT + 1 : MAX_CONCURRENT;
      if (slotsUsed >= limit) continue;
      if (orders.length >= 16) break;
      const cap = Number(state.maxBuyLamports(cand.mint));
      if (cap <= 0) continue;
      let size = Math.min(cap * 0.95, cand.sizeCap);
      if (!cand.rescue) size *= equityScale === 0 ? 1 : equityScale;
      size = Math.min(size, freeCash * 0.6);
      size = Math.floor(size);
      if (size < MIN_BUY_LAMPORTS) continue;
      const t = trackFor(cand.mint);
      t.pendingBuy = true;
      slotsUsed += 1;
      freeCash -= size + Number(state.txFeeLamports());
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(size),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  return orders;
}

await runBot({ onBatch });
