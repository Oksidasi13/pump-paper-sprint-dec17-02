// SPDX-License-Identifier: MIT
// Seasoned Flow — a risk-managed paper bot for pump.fun bonding curves.
//
// What the dev data says: buying fresh curves on momentum is a fee incinerator —
// most die within minutes. The survivable edge is in coins that are still alive
// and actively bought a quarter-hour after creation, with broad buying (several
// distinct buyers, buy volume dominating, price dipping or rising gently rather
// than going parabolic, real SOL reserve already meaningful). We stake into that
// flow and let rules decide the exit: take-profit, stop-loss, trailing stop,
// flow-reversal, stale and time stops. A small-stake "quota" lane keeps the
// distinct-coins guardrail (20 round trips) safely cleared in a 6-hour window
// without letting filler trades dominate the PnL.
//
// Deterministic: no clock, no randomness, no environment reads. Time comes from
// event timestamps the harness delivers; all state derives from the batches.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables -------------------------------------------------------------
const STAKE = 80_000_000n; // 0.08 SOL target stake for main entries 
const FILLER_STAKE = 15_000_000n; // small stake for guardrail-quota entries
const MIN_BUY = 12_000_000n; // 0.012 SOL floor (round-trip guardrail is 0.01)
const FLOW_WINDOW = 90; // seconds of flow history
const MIN_AGE = 1200; // main entries: coin at least 20 min old
const FILLER_MIN_AGE = 300;
const MIN_RESERVE = 2_000_000_000n; // real SOL reserve >= 2 SOL
const MAX_RESERVE = 70_000_000_000n; // skip near-complete curves
const MIN_BUYERS = 5;
const MIN_BUY_TRADES = 3;
const MIN_BUY_SHARE = 0.65; // buy volume / total volume in window
const MIN_NET_FLOW = 0.8; // net SOL inflow in window
const MIN_PRICE_RISE = -0.25; // dip or gentle rise, not a collapse
const MAX_PRICE_RISE = 0.3; // not already parabolic
const MAX_SINGLE_BUYER = 0.65; // one wallet dominating flow = wash/rug risk
const MAX_CREATOR_SHARE = 0.45; // creator doing most buying = bad
const TAKE_PROFIT = 0.32;
const STOP_LOSS = -0.13;
const TRAIL_ARM = 0.18; // trailing stop arms once up 18%
const TRAIL_GIVEBACK = 0.12; // exit if 12% below peak after arming
const TIME_STOP = 900; // seconds held: exit if not working
const HARD_HOLD = 3600; // seconds absolute cap
const STALE = 600; // no trades this long while held = exit
const COOLDOWN = 1800; // per-mint re-entry cooldown after an exit
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 2500;

interface FlowTrade {
  t: number;
  buy: boolean;
  sol: number;
  user: string;
  creator: boolean;
  price: number;
}

interface MintState {
  flow: FlowTrade[];
  createdAt: number; // event timestamp of CreateEvent, -1 if unseen
  firstSeenAt: number;
  lastTradeAt: number;
  creatorSoldAt: number;
  bigSellAt: number;
  enteredAt: number;
  peakPnl: number;
  cooldownUntil: number;
  pendingExit: boolean;
}

const mints = new Map<string, MintState>();
const roundTripMints = new Set<string>();
let startAt = -1;
let now = 0;

function ms(mint: string): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      flow: [],
      createdAt: -1,
      firstSeenAt: now,
      lastTradeAt: -1,
      creatorSoldAt: -1_000_000,
      bigSellAt: -1_000_000,
      enteredAt: -1,
      peakPnl: 0,
      cooldownUntil: -1,
      pendingExit: false,
    };
    mints.set(mint, s);
  }
  return s;
}

/** Estimated SOL proceeds of selling `tokens` into the curve, after curve fees. */
function sellProceeds(vq: bigint, vt: bigint, tokens: bigint): number {
  if (vq <= 0n || vt <= 0n || tokens <= 0n) return 0;
  const gross = (Number(vq) * Number(tokens)) / (Number(vt) + Number(tokens));
  return gross * 0.9875; // protocol + creator fees ~1.25%
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Clock: latest event timestamp in this batch (deterministic, from data).
    for (const e of batch.events) {
      const t = Number(BigInt(e.timestamp));
      if (t > now) now = t;
    }
    if (startAt < 0 && now > 0) startAt = now;
    const elapsed = startAt >= 0 ? now - startAt : 0;

    for (const f of batch.fills) {
      const s = ms(f.mint);
      if (f.status === 'filled' && f.side === 'buy') {
        s.enteredAt = now;
        s.peakPnl = 0;
      }
      if (f.side === 'sell') {
        s.pendingExit = false;
        if (f.status === 'filled') {
          s.cooldownUntil = now + COOLDOWN;
          s.enteredAt = -1;
          roundTripMints.add(f.mint);
        }
      }
    }

    for (const e of batch.events) {
      const s = ms(e.mint);
      if (e.event === 'CreateEvent') {
        s.createdAt = Number(BigInt(e.timestamp));
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const t = Number(BigInt(e.timestamp));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      s.flow.push({
        t,
        buy: e.is_buy,
        sol,
        user: e.user,
        creator: e.user === e.creator,
        price: vt > 0 ? vq / vt : 0,
      });
      s.lastTradeAt = t;
      if (!e.is_buy && e.user === e.creator) s.creatorSoldAt = t;
      if (!e.is_buy && sol >= 1.0) s.bigSellAt = t;
      touched.add(e.mint);
      while (s.flow.length > 0 && s.flow[0].t < now - FLOW_WINDOW) s.flow.shift();
    }

    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- exits first -------------------------------------------------------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const s = ms(mint);
      if (s.pendingExit || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const cost = Number(holding.cost_lamports);
      if (cost <= 0) continue;
      const value = sellProceeds(curve.virtual_quote_reserves, curve.virtual_token_reserves, holding.token_amount);
      const pnl = value / cost - 1;
      if (pnl > s.peakPnl) s.peakPnl = pnl;
      const held = s.enteredAt >= 0 ? now - s.enteredAt : 0;

      let buyVol = 0;
      let sellVol = 0;
      for (const t of s.flow) {
        if (t.buy) buyVol += t.sol;
        else sellVol += t.sol;
      }

      let exit = false;
      if (pnl >= TAKE_PROFIT) exit = true;
      else if (pnl <= STOP_LOSS) exit = true;
      else if (s.peakPnl >= TRAIL_ARM && pnl <= s.peakPnl - TRAIL_GIVEBACK) exit = true;
      else if (s.creatorSoldAt > now - 120 && pnl < 0.05) exit = true;
      else if (s.bigSellAt > now - 60 && pnl < 0.02) exit = true;
      else if (sellVol > 0.6 && sellVol > buyVol * 1.8 && pnl < 0.08) exit = true;
      else if (held > TIME_STOP && pnl < 0.04) exit = true;
      else if (held > HARD_HOLD) exit = true;
      else if (s.lastTradeAt > 0 && now - s.lastTradeAt > STALE && held > 180) exit = true;

      if (exit && free >= tx) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        s.pendingExit = true;
        free -= tx;
      }
    }

    // ---- entries -----------------------------------------------------------
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0) {
      // Quota lane opens only if distinct round trips lag the pace a 6h final
      // window needs (30 by 6h, linear), so filler never crowds out main flow.
      const committed = roundTripMints.size + state.committedPositionCount();
      const paceNeeded = Math.min(30, (elapsed / 21600) * 30);
      const quotaLane = elapsed > 1200 && committed < paceNeeded;

      interface Cand { mint: string; score: number; amount: bigint }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const s = ms(mint);
        if (now < s.cooldownUntil) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserve = curve.real_quote_reserves;
        if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) continue;
        if (s.creatorSoldAt > now - 600) continue;
        if (s.bigSellAt > now - 150) continue;
        const age = now - (s.createdAt >= 0 ? s.createdAt : s.firstSeenAt);
        const isMain = age >= MIN_AGE;
        if (!isMain && !(quotaLane && age >= FILLER_MIN_AGE && !roundTripMints.has(mint))) continue;

        let buyVol = 0;
        let sellVol = 0;
        let buyTrades = 0;
        const buyers = new Map<string, number>();
        let creatorBuy = 0;
        for (const t of s.flow) {
          if (t.buy) {
            buyVol += t.sol;
            buyTrades += 1;
            buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
            if (t.creator) creatorBuy += t.sol;
          } else {
            sellVol += t.sol;
          }
        }
        const total = buyVol + sellVol;
        if (buyTrades < MIN_BUY_TRADES || buyers.size < MIN_BUYERS) continue;
        if (total <= 0 || buyVol / total < MIN_BUY_SHARE) continue;
        const net = buyVol - sellVol;
        if (net < MIN_NET_FLOW) continue;
        let topBuyer = 0;
        for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
        if (buyVol > 0 && topBuyer / buyVol > MAX_SINGLE_BUYER) continue;
        if (buyVol > 0 && creatorBuy / buyVol > MAX_CREATOR_SHARE) continue;

        const first = s.flow[0];
        const last = s.flow[s.flow.length - 1];
        if (!first || !last || first.price <= 0) continue;
        const rise = last.price / first.price - 1;
        if (rise < MIN_PRICE_RISE || rise > MAX_PRICE_RISE) continue;

        const cap = state.maxBuyLamports(mint);
        const target = isMain ? STAKE : FILLER_STAKE;
        const amount = cap < target ? cap : target;
        if (amount < MIN_BUY) continue;

        let score = net * 2 + buyers.size * 0.35 + buyTrades * 0.12 - Math.abs(rise - 0.05) * 3;
        if (isMain) score += 5; // main lane always outranks filler
        if (!roundTripMints.has(mint)) score += 0.5;
        cands.push({ mint, score, amount });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of cands) {
        if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (free < c.amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= c.amount + tx;
        slotsFree -= 1;
      }
    }

    return orders;
  },
});
