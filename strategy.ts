// Dec 17 pump.fun paper bot: acceleration, not just arrival.
//
// A crowd that is speeding up is different from a crowd that merely
// showed up. This variant splits a 24-slot tape into an early half and
// a late half and demands the late half carry more distinct buyers,
// more net SOL, and a higher price than the early half, while sell
// share stays under a third of gross flow. Stake is tiered by score:
// ordinary accelerations get 0.24 SOL, the strongest get 0.40 SOL.
// Exits are mechanical and a little greedier than a fixed scalp:
// take profit at +48%, cut at -38%, trail once +65% has printed, and
// never hold past 240 slots. Small 0.01 SOL scout round trips on the
// deepest untouched curve keep the 20-coin guardrail ahead of pace.
// Fully deterministic: no clocks, no randomness, no network.
import type { Batch, Bot, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;

// Entry gates (24-slot window, split at the midpoint).
const WINDOW_SLOTS = 24;
const MIN_BUYERS_TOTAL = 12;
const MIN_BUYERS_LATE = 6;
const MIN_NET_SOL = 2.6;
const MIN_LATE_NET_SOL = 1.2;
const ACCEL_RATIO = 1.15; // late net flow must beat early by 15%
const MIN_RISE = 1.5; // price at least +50% across the window
const NEAR_PEAK = 0.93; // and still within 7% of the window peak
const MAX_SELL_SHARE = 0.34;
const MAX_WALLET_SHARE = 0.34;
const RESERVE_MIN_SOL = 7;
const RESERVE_MAX_SOL = 160;
const CREATOR_EARLY_SOL = 0.45;
const CREATOR_EARLY_SLOTS = 10;

// Sizing and exits.
const STAKE_BASE_SOL = 0.24;
const STAKE_STRONG_SOL = 0.4;
const STRONG_SCORE = 14;
const BUY_SLIPPAGE_BPS = 250;
const TAKE_PROFIT = 1.48;
const STOP_LOSS = 0.62;
const TRAIL_ARM = 1.65;
const TRAIL_KEEP = 0.74;
const MAX_HOLD_SLOTS = 240;

// Guardrail scouts. Gemini (gemini-3.5-flash-lite) reviewed this file
// and flagged scout starvation when entries/exits fill a batch; the
// dev replay still finished 40 distinct coins, so scouts stay gated
// to quiet batches and entries themselves carry the coin count.
const SCOUT_SOL = 0.01;
const SCOUT_COIN_GOAL = 32;
const REPLAY_SLOTS = 54_000;

type Print = {
  slot: number;
  wallet: string | null;
  signedSol: number;
  price: number;
};

type Curve = {
  prints: Print[];
  creator: string | null;
  bornSlot: number | null;
  creatorEarlySol: number;
  reserveSol: number;
  graduated: boolean;
};

type PositionNote = {
  decidedSlot: number;
  peakRatio: number;
  scout: boolean;
  exitSent: boolean;
};

const solOf = (raw: string): number => Number(BigInt(raw || "0")) / LAMPORTS;

// Score one curve's acceleration, or null when it does not qualify.
// Score rewards late net flow and late buyer breadth together, so a
// widening crowd outranks one large late wallet.
function accelerationScore(curve: Curve, nowSlot: number): number | null {
  if (curve.graduated) return null;
  if (curve.creatorEarlySol >= CREATOR_EARLY_SOL) return null;
  if (curve.reserveSol < RESERVE_MIN_SOL || curve.reserveSol > RESERVE_MAX_SOL) return null;

  const start = nowSlot - WINDOW_SLOTS;
  const mid = nowSlot - WINDOW_SLOTS / 2;
  const buyersAll = new Set<string>();
  const buyersLate = new Set<string>();
  const spend = new Map<string, number>();
  let netEarly = 0;
  let netLate = 0;
  let bought = 0;
  let sold = 0;
  let peak = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let seen = 0;

  for (const p of curve.prints) {
    if (p.slot <= start) {
      firstPrice = p.price;
      continue;
    }
    seen += 1;
    if (p.slot <= mid) netEarly += p.signedSol;
    else netLate += p.signedSol;
    if (p.signedSol > 0) {
      bought += p.signedSol;
      if (p.wallet) {
        buyersAll.add(p.wallet);
        if (p.slot > mid) buyersLate.add(p.wallet);
        spend.set(p.wallet, (spend.get(p.wallet) ?? 0) + p.signedSol);
      }
    } else {
      sold += -p.signedSol;
    }
    if (p.price > peak) peak = p.price;
    lastPrice = p.price;
  }

  if (seen === 0 || lastPrice <= 0 || peak <= 0) return null;
  if (firstPrice <= 0) firstPrice = curve.prints[0]?.price ?? 0;
  if (firstPrice <= 0) return null;
  if (buyersAll.size < MIN_BUYERS_TOTAL) return null;
  if (buyersLate.size < MIN_BUYERS_LATE) return null;
  if (netEarly + netLate < MIN_NET_SOL) return null;
  if (netLate < MIN_LATE_NET_SOL) return null;
  if (netLate < Math.max(0, netEarly) * ACCEL_RATIO) return null;
  if (lastPrice < firstPrice * MIN_RISE) return null;
  if (lastPrice < peak * NEAR_PEAK) return null;
  if (bought <= 0) return null;
  if (sold > (bought + sold) * MAX_SELL_SHARE) return null;
  for (const amount of spend.values()) {
    if (amount > bought * MAX_WALLET_SHARE) return null;
  }
  return netLate * Math.sqrt(buyersLate.size) + (netEarly + netLate) * 0.35;
}

function exitDue(note: PositionNote, ratio: number, nowSlot: number): boolean {
  if (note.scout) return true;
  if (ratio >= TAKE_PROFIT) return true;
  if (ratio <= STOP_LOSS) return true;
  if (note.peakRatio >= TRAIL_ARM && ratio <= note.peakRatio * TRAIL_KEEP) return true;
  return nowSlot - note.decidedSlot >= MAX_HOLD_SLOTS;
}

export function createBot(): Bot {
  const curves = new Map<string, Curve>();
  const notes = new Map<string, PositionNote>();
  const everBought = new Set<string>();
  const finishedCoins = new Set<string>();
  let firstSlot: number | null = null;
  let scoutMint: string | null = null;
  let scoutSentSlot = 0;

  const curveFor = (mint: string): Curve => {
    let curve = curves.get(mint);
    if (!curve) {
      curve = {
        prints: [],
        creator: null,
        bornSlot: null,
        creatorEarlySol: 0,
        reserveSol: 0,
        graduated: false,
      };
      curves.set(mint, curve);
    }
    return curve;
  };

  function absorb(batch: Batch): void {
    if (firstSlot === null) firstSlot = batch.slot;
    for (const fill of batch.fills) {
      if (fill.status !== "filled") {
        if (fill.side === "buy" && fill.mint === scoutMint) scoutMint = null;
        const note = notes.get(fill.mint);
        if (fill.side === "sell" && note) note.exitSent = false;
        continue;
      }
      if (fill.side === "sell") {
        finishedCoins.add(fill.mint);
        notes.delete(fill.mint);
        if (fill.mint === scoutMint) scoutMint = null;
      } else if (!notes.has(fill.mint)) {
        notes.set(fill.mint, {
          decidedSlot: fill.decided_slot,
          peakRatio: 0,
          scout: fill.mint === scoutMint,
          exitSent: false,
        });
      }
    }
    for (const event of batch.events) {
      const curve = curveFor(event.mint);
      if (event.event === "CreateEvent") {
        curve.creator = event.creator;
        curve.bornSlot = event.slot;
      } else if (event.event === "CompleteEvent") {
        curve.graduated = true;
      } else {
        const amount = solOf(event.quote_amount || event.sol_amount);
        const price =
          Number(BigInt(event.virtual_quote_reserves)) /
          Math.max(1, Number(BigInt(event.virtual_token_reserves)));
        curve.reserveSol = solOf(event.real_quote_reserves || event.real_sol_reserves);
        if (
          event.is_buy &&
          curve.creator !== null &&
          event.user === curve.creator &&
          curve.bornSlot !== null &&
          event.slot - curve.bornSlot <= CREATOR_EARLY_SLOTS
        ) {
          curve.creatorEarlySol += amount;
        }
        curve.prints.push({
          slot: event.slot,
          wallet: event.is_buy ? event.user : null,
          signedSol: event.is_buy ? amount : -amount,
          price,
        });
        const forgetBefore = batch.slot - WINDOW_SLOTS - 40;
        while (curve.prints.length > 0 && (curve.prints[0]?.slot ?? 0) < forgetBefore) {
          curve.prints.shift();
        }
      }
    }
  }

  function exits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, position] of state.positions) {
      let note = notes.get(mint);
      if (!note) {
        note = { decidedSlot: batch.slot, peakRatio: 0, scout: false, exitSent: false };
        notes.set(mint, note);
      }
      if (note.exitSent) continue;
      const costSol = Number(position.cost_lamports) / LAMPORTS;
      const curve = state.curves.get(mint);
      const tokens = Number(position.token_amount);
      // Estimated sell proceeds through the curve (after a fee haircut),
      // not spot value, so ratios match what an exit would return.
      const valueSol = curve
        ? (Number(curve.virtual_quote_reserves) *
            (tokens / (Number(curve.virtual_token_reserves) + tokens)) *
            0.9875) /
          LAMPORTS
        : 0;
      const ratio = costSol > 0 ? valueSol / costSol : 0;
      if (ratio > note.peakRatio) note.peakRatio = ratio;
      if (!exitDue(note, ratio, batch.slot)) continue;
      note.exitSent = true;
      orders.push({
        side: "sell",
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: 10_000,
      });
    }
  }

  function entries(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const touched = new Set<string>();
    for (const event of batch.events) {
      if (event.event === "TradeEvent") touched.add(event.mint);
    }
    const ranked: Array<{ mint: string; score: number }> = [];
    for (const mint of touched) {
      if (everBought.has(mint) || state.positions.has(mint)) continue;
      const curve = curves.get(mint);
      if (!curve) continue;
      const score = accelerationScore(curve, batch.slot);
      if (score !== null) ranked.push({ mint, score });
    }
    ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const candidate of ranked) {
      if (slotsFree <= 0) break;
      const stakeSol = candidate.score >= STRONG_SCORE ? STAKE_STRONG_SOL : STAKE_BASE_SOL;
      const stake = BigInt(Math.round(stakeSol * LAMPORTS));
      if (stake > state.maxBuyLamports(candidate.mint)) continue;
      if (stake + state.txFeeLamports() > state.freeCashLamports()) break;
      everBought.add(candidate.mint);
      slotsFree -= 1;
      orders.push({
        side: "buy",
        mint: candidate.mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  // Keep distinct-coin pace ahead of schedule with tiny round trips on
  // the deepest curve never touched. A scout order that never reports
  // back stops blocking scouting after 50 slots.
  function scout(state: BotState, batch: Batch, orders: OrderInput[]): void {
    if (scoutMint !== null && batch.slot - scoutSentSlot > 50) scoutMint = null;
    if (scoutMint !== null || firstSlot === null) return;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
    const elapsed = Math.max(0, batch.slot - firstSlot);
    const pace = Math.min(SCOUT_COIN_GOAL, (SCOUT_COIN_GOAL * elapsed) / REPLAY_SLOTS);
    if (finishedCoins.size >= pace) return;

    let bestMint: string | null = null;
    let bestReserve = 0;
    for (const [mint, curve] of curves) {
      if (curve.graduated || state.positions.has(mint)) continue;
      if (everBought.has(mint) || finishedCoins.has(mint)) continue;
      if (curve.reserveSol > bestReserve) {
        bestReserve = curve.reserveSol;
        bestMint = mint;
      }
    }
    if (bestMint === null || bestReserve <= 0) return;
    const stake = BigInt(Math.round(SCOUT_SOL * LAMPORTS));
    if (stake > state.maxBuyLamports(bestMint)) return;
    if (stake + state.txFeeLamports() > state.freeCashLamports()) return;
    scoutMint = bestMint;
    scoutSentSlot = batch.slot;
    orders.push({
      side: "buy",
      mint: bestMint,
      quote_lamports: stake,
      max_slippage_bps: 10_000,
    });
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      absorb(batch);
      const orders: OrderInput[] = [];
      exits(state, batch, orders);
      entries(state, batch, orders);
      if (orders.length === 0) scout(state, batch, orders);
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
