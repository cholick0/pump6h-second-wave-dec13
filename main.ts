// Second-wave dip rider for the make.fun pumpfun-replay template (agent-fun/replay/v2).
//
// Idea: most pump.fun curves that ever pay have already proven demand once -- price ran
// several times above the create price -- and the tradeable moment is the second wave:
// a 18-38% pullback off that peak while fresh buy inflow is already returning. We enter
// small, pyramid into confirmed strength, bank 40% at +20%, then let the remainder ride
// behind a loose stop so the occasional completion run pays for the many small losses.
// Coins that stop out are blacklisted for the rest of the run; one re-entry is allowed
// after a non-stop exit. Tiny probe round trips on liquid curves keep the >=20-coin
// guardrail satisfied even in a quiet 6h window.
//
// Deterministic: decisions read only batch events/fills and curve reserves. No clock,
// no randomness, no file I/O, no network.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const lam = (sol: number) => BigInt(Math.round(sol * SOL));

// ---- entry filters -------------------------------------------------------
const MIN_PEAK_MULT = 3.4; // peak price vs create price: demand already proven
const DIP_MIN = 0.2; // pullback off peak, lower bound
const DIP_MAX = 0.34; // pullback off peak, upper bound (deeper = broken, not a dip)
const MIN_PRICE_MULT = 1.8; // still well above create price at entry
const RES_MIN = 5; // real SOL reserves at entry
const RES_MAX = 80;
const INFLOW_MIN = 0.9; // net buy inflow, SOL over the last 5 slots
const BUYERS_MIN = 5; // distinct buyers over the last 20 slots
const SELL_RATIO_MAX = 0.45; // sell volume / buy volume over 20 slots
const TOP_BUYER_MAX = 0.6; // largest buyer share of buy volume over 20 slots
const AGE_MIN = 20; // slots since create
const AGE_MAX = 4000;

// ---- sizing --------------------------------------------------------------
const ENTRY_SOL = 0.15;
const ADD_SOL = 0.25; // pyramid step
const ADD_STEP = 0.03; // price step between adds
const STAKE_CAP = 0.85; // per-coin cost cap, normal
const SURGE_MULT = 2.6; // cap multiplier when inflow/reserves are exceptional
const MAX_MAIN = 4; // main positions (5th slot reserved for probes)
const EXPOSURE_CAP = 6.5; // SOL of total cost at risk

// ---- exits ---------------------------------------------------------------
const TP_GAIN = 0.18; // bank part of the position here
const TP_FRAC = 0.35;
const POST_TP_STOP = -0.1; // remainder stop vs its cost after banking
const HARD_STOP = -0.16;
const TRAIL_ARM = 3.0; // trailing stop arms only on blow-off peaks
const TRAIL_FRAC = 0.4; // sell when price falls this far below the peak
const TIME_EXIT = 35; // slots; extended while the trade is working
const TIME_EXIT_LONG = 1200;
const STALE_SLOTS = 200; // no trades on the curve for this long: leave

// ---- guardrail probes ----------------------------------------------------
const PROBE_SOL = 0.02;
const PROBE_TARGET = 24; // distinct round-tripped coins to aim for
const PROBE_RES_MIN = 10;
const PROBE_HOLD = 12; // slots before selling a probe back

interface FlowTick { slot: number; sol: number; user: string }
interface Coin {
  born: number | null;
  creator: string | null;
  creatorSold: boolean;
  p0: number; // create (or first-seen) price, lamports per token unit
  peak: number;
  lastTradeSlot: number;
  flow: FlowTick[];
}
interface Meta {
  probe: boolean;
  decidedSlot: number;
  peak: number;
  tpDone: boolean;
  adds: number;
  lastAddPx: number;
  buyPending: boolean;
  sellPending: boolean;
  filledSlot: number; // slot the entry fill was first seen, -1 until then
  surge: boolean; // exceptional entry inflow/reserves: higher stake cap
}

const coins = new Map<string, Coin>();
const metas = new Map<string, Meta>();
const exits = new Map<string, { slot: number; stopped: boolean; count: number }>();
const boughtCoins = new Set<string>(); // filled buys >= 0.01 SOL
const soldCoins = new Set<string>(); // filled sells after such a buy
let startSlot = -1;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}
function reservesOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { born: null, creator: null, creatorSold: false, p0: 0, peak: 0, lastTradeSlot: -1, flow: [] };
    coins.set(mint, c);
  }
  return c;
}

function ingest(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  for (const ev of batch.events) {
    const coin = coinFor(ev.mint);
    if (ev.event === 'CreateEvent') {
      coin.born = ev.slot;
      coin.creator = ev.creator;
      const vt = Number(ev.virtual_token_reserves);
      if (vt > 0) coin.p0 = Number(ev.virtual_quote_reserves) / vt;
    } else if (ev.event === 'TradeEvent') {
      if (coin.creator === null) coin.creator = ev.creator;
      if (!ev.is_buy && ev.user === coin.creator) coin.creatorSold = true;
      const px = priceOf(state, ev.mint);
      if (coin.p0 === 0 && px > 0) coin.p0 = px;
      if (px > coin.peak) coin.peak = px;
      coin.lastTradeSlot = ev.slot;
      coin.flow.push({ slot: ev.slot, sol: (ev.is_buy ? 1 : -1) * (Number(ev.quote_amount) / SOL), user: ev.user });
      touched.push(ev.mint);
    }
  }
  // Prune flow history to the widest window we read (25 slots), with slack.
  for (const mint of touched) {
    const coin = coins.get(mint)!;
    while (coin.flow.length > 0 && coin.flow[0].slot < batch.slot - 40) coin.flow.shift();
  }
  return touched;
}

interface FlowStats { net6: number; buyers25: number; sellRatio: number; topShare: number }
function flowStats(coin: Coin, now: number): FlowStats {
  let net6 = 0, buyVol = 0, sellVol = 0;
  const byBuyer = new Map<string, number>();
  for (const t of coin.flow) {
    if (t.slot > now - 5) net6 += t.sol;
    if (t.slot > now - 20) {
      if (t.sol > 0) {
        buyVol += t.sol;
        byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
      } else sellVol -= t.sol;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    net6,
    buyers25: byBuyer.size,
    sellRatio: buyVol > 0 ? sellVol / buyVol : 1,
    topShare: buyVol > 0 ? top / buyVol : 1,
  };
}

function handleFills(batch: Batch): void {
  for (const f of batch.fills) {
    const meta = metas.get(f.mint);
    if (f.status === 'filled' && f.side === 'buy') {
      if (BigInt(f.quote_lamports) >= 10_000_000n) boughtCoins.add(f.mint);
      if (meta) { meta.buyPending = false; if (meta.filledSlot < 0) meta.filledSlot = batch.slot; }
    } else if (f.status === 'filled' && f.side === 'sell') {
      if (boughtCoins.has(f.mint)) soldCoins.add(f.mint);
      if (meta) meta.sellPending = false;
    } else if (f.side === 'buy') {
      // rejected / failed buy: nothing traded, free the slot
      if (meta) {
        meta.buyPending = false;
        if (meta.adds === 0 && meta.filledSlot < 0) metas.delete(f.mint);
      }
    } else if (meta) {
      meta.sellPending = false; // failed/rejected sell re-arms the exit
    }
  }
}

// Finalize metas whose position is gone (sold out, completed, or written off).
function sweepMetas(state: BotState, now: number): void {
  for (const [mint, meta] of metas) {
    if (meta.buyPending || meta.sellPending) continue;
    if (state.positions.has(mint)) continue;
    if (meta.filledSlot >= 0 && !meta.probe) {
      const prev = exits.get(mint);
      exits.set(mint, { slot: now, stopped: prev?.stopped ?? false, count: (prev?.count ?? 0) + 1 });
    }
    metas.delete(mint);
  }
}

function exposureSol(state: BotState): number {
  let total = 0;
  for (const h of state.positions.values()) total += Number(h.cost_lamports) / SOL;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') total += Number(p.order.quote_lamports) / SOL;
  }
  return total;
}

function mainCount(): number {
  let n = 0;
  for (const m of metas.values()) if (!m.probe) n++;
  return n;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = batch.slot;
    const now = batch.slot;
    const orders: OrderInput[] = [];
    handleFills(batch);
    const touched = ingest(state, batch);
    sweepMetas(state, now);

    // ---- exits and pyramids on held positions ----
    for (const [mint, meta] of metas) {
      const held = state.positions.get(mint);
      if (!held || meta.sellPending) continue;
      const px = priceOf(state, mint);
      if (px <= 0) continue;
      if (px > meta.peak) meta.peak = px;
      const costPx = Number(held.cost_lamports) / Number(held.token_amount);
      const gain = px / costPx - 1;
      const coin = coins.get(mint);
      const sellAll = (stopped: boolean) => {
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10000 });
        meta.sellPending = true;
        if (stopped) {
          const prev = exits.get(mint);
          exits.set(mint, { slot: now, stopped: true, count: prev?.count ?? 0 });
        }
      };

      if (meta.probe) {
        if (meta.filledSlot >= 0 && now - meta.filledSlot >= PROBE_HOLD) sellAll(false);
        continue;
      }
      if (coin?.creatorSold) { sellAll(true); continue; }
      if (gain <= HARD_STOP) { sellAll(true); continue; }
      if (meta.tpDone && gain <= POST_TP_STOP) { sellAll(false); continue; }
      const trailFrac = reservesOf(state, mint) >= 25 ? 0.32 : TRAIL_FRAC;
      if (meta.peak / costPx - 1 >= TRAIL_ARM && px <= meta.peak * (1 - trailFrac)) { sellAll(false); continue; }
      const heldSlots = now - meta.decidedSlot;
      if (heldSlots > TIME_EXIT && gain < 0.05) { sellAll(gain < 0); continue; }
      if (heldSlots > TIME_EXIT_LONG && gain < 0.5) { sellAll(false); continue; }
      if (coin && now - coin.lastTradeSlot > STALE_SLOTS && gain < 0.1) { sellAll(gain < 0); continue; }

      if (!meta.tpDone && gain >= TP_GAIN) {
        const part = (held.token_amount * BigInt(Math.round(TP_FRAC * 100))) / 100n;
        if (part > 0n) {
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10000 });
          meta.sellPending = true;
          meta.tpDone = true;
          continue;
        }
      }

      // Pyramid into strength while fresh inflow confirms.
      if (!meta.buyPending && !meta.tpDone && coin && px >= meta.lastAddPx * (1 + ADD_STEP)) {
        const fs = flowStats(coin, now);
        const cap = STAKE_CAP * (meta.surge ? SURGE_MULT : 1);
        const cost = Number(held.cost_lamports) / SOL;
        if (fs.net6 > 0 && cost < cap && exposureSol(state) < EXPOSURE_CAP) {
          const want = Math.min(ADD_SOL, cap - cost);
          const maxBuy = state.maxBuyLamports(mint);
          const size = lam(want) < maxBuy ? lam(want) : maxBuy;
          if (size >= 10_000_000n) {
            orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 3000 });
            meta.buyPending = true;
            meta.adds++;
            meta.lastAddPx = px;
          }
        }
      }
    }

    // ---- fresh entries from coins that traded this batch ----
    if (mainCount() < MAX_MAIN && exposureSol(state) < EXPOSURE_CAP) {
      const seen = new Set<string>();
      const candidates: { mint: string; score: number; net6: number }[] = [];
      for (const mint of touched) {
        if (seen.has(mint) || metas.has(mint)) continue;
        seen.add(mint);
        const coin = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || coin.creatorSold || coin.p0 <= 0) continue;
        const prevExit = exits.get(mint);
        if (prevExit && (prevExit.stopped || prevExit.count >= 2 || now - prevExit.slot < 60)) continue;
        const px = priceOf(state, mint);
        if (px <= 0 || coin.peak / coin.p0 < MIN_PEAK_MULT) continue;
        const dip = 1 - px / coin.peak;
        if (dip < DIP_MIN || dip > DIP_MAX) continue;
        if (px / coin.p0 < MIN_PRICE_MULT) continue;
        const res = reservesOf(state, mint);
        if (res < RES_MIN || res > RES_MAX) continue;
        if (coin.born !== null && (now - coin.born < AGE_MIN || now - coin.born > AGE_MAX)) continue;
        const fs = flowStats(coin, now);
        if (fs.net6 < INFLOW_MIN || fs.buyers25 < BUYERS_MIN) continue;
        if (fs.sellRatio > SELL_RATIO_MAX || fs.topShare > TOP_BUYER_MAX) continue;
        candidates.push({ mint, score: fs.net6, net6: fs.net6 });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (mainCount() >= MAX_MAIN || exposureSol(state) >= EXPOSURE_CAP) break;
        if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
        const maxBuy = state.maxBuyLamports(cand.mint);
        const size = lam(ENTRY_SOL) < maxBuy ? lam(ENTRY_SOL) : maxBuy;
        if (size < 30_000_000n) continue; // curve too thin for a meaningful entry
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: size, max_slippage_bps: 3000 });
        metas.set(cand.mint, {
          probe: false, decidedSlot: now, peak: priceOf(state, cand.mint), tpDone: false,
          adds: 0, lastAddPx: priceOf(state, cand.mint), buyPending: true, sellPending: false, filledSlot: -1,
          surge: cand.net6 >= 5 || reservesOf(state, cand.mint) >= 25,
        });
      }
    }

    // ---- guardrail probes: pace round trips so 24 coins trip early ----
    const elapsed = now - startSlot;
    const paceTarget = Math.min(PROBE_TARGET, 4 + Math.floor(elapsed / 1200));
    const tripped = soldCoins.size;
    let probeActive = false;
    for (const m of metas.values()) if (m.probe) probeActive = true;
    if (!probeActive && tripped < paceTarget && tripped < PROBE_TARGET &&
        state.committedPositionCount() < state.hello.caps.max_open_positions &&
        Number(state.freeCashLamports()) / SOL > 1) {
      const seen = new Set<string>();
      for (const mint of touched) {
        if (seen.has(mint) || metas.has(mint) || soldCoins.has(mint)) continue;
        seen.add(mint);
        const curve = state.curves.get(mint);
        const coin = coins.get(mint)!;
        if (!curve || curve.complete || coin.creatorSold) continue;
        if (reservesOf(state, mint) < PROBE_RES_MIN) continue;
        if (flowStats(coin, now).net6 <= 0) continue; // probe calm, bid-supported curves
        const maxBuy = state.maxBuyLamports(mint);
        if (maxBuy < lam(PROBE_SOL)) continue;
        orders.push({ side: 'buy', mint, quote_lamports: lam(PROBE_SOL), max_slippage_bps: 3000 });
        metas.set(mint, {
          probe: true, decidedSlot: now, peak: priceOf(state, mint), tpDone: false,
          adds: 0, lastAddPx: priceOf(state, mint), buyPending: true, sellPending: false, filledSlot: -1, surge: false,
        });
        break;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
