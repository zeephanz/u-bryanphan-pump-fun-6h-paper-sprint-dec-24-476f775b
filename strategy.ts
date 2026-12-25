// Organic Ember Ladder, rebuilt fresh: proven-coin concentration with max-cap pyramiding.
//
// Caps shape everything: at most 5 open positions, and buys on one mint in one reply may
// spend at most 1% of that mint's real SOL reserve. A coin that keeps attracting external
// flow therefore lets a bot add roughly 1% of a growing reserve every slot, so the winning
// shape is not one big ticket but hundreds of small adds into the few coins whose reserve,
// net inflow and price keep proving themselves, recycling the slot the moment flow breaks.
//
// A mint is "proven" when its real reserve is already material, recent net quote flow is
// strongly positive with buys dominating, price is up over the lookback, it is not far off
// its peak, and many distinct wallets traded it. Positions pyramid at the reply cap while
// that stays true (bounded per-mint and in total), trim into very large gains only to free
// cash, and exit whole on a hard stop, a trailing stop after a real run, a flow reversal,
// or staleness. One rotating probe slot keeps the >=20-coin round-trip bar comfortably met
// early without diluting the concentrated core. Deterministic: scores sort by value then
// mint, no randomness, no wall clock.

import type { Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  rMin: number; // min real reserve (SOL) to enter
  rMax: number; // max real reserve to start a new position
  flowWin: number; // slots for the fast net-flow window
  flowMin: number; // min net SOL inflow over flowWin
  flowWin2: number; // slower window
  flowMin2: number;
  buyShareMin: number; // buy quote / total quote over flowWin
  momWin: number; // momentum lookback slots
  momMin: number; // min price gain over momWin (fraction)
  ddPeakMax: number; // max drawdown from peak price at entry
  tradesMin: number;
  buyersMin: number;
  ageMin: number; // slots since create
  capFrac: number; // fraction of the per-reply buy cap to use per add
  addEvery: number; // min slots between adds on one mint
  maxCostPerMint: number; // SOL cost cap per mint (core)
  maxDeployed: number; // SOL total cost cap
  cashKeep: number; // SOL cash always kept back
  stopLoss: number; // exit if price <= avg entry * (1-stopLoss)
  trailArm: number; // trailing stop arms after peak gain >= this
  trail: number; // exit if price <= peak * (1-trail) once armed
  flowExit: number; // exit if fast net flow <= -flowExit and off peak
  staleSlots: number; // exit a flat position after this many slots
  staleGain: number;
  trim1Gain: number; trim1Frac: number;
  trim2Gain: number; trim2Frac: number;
  cooldown: number; // slots before re-entering an exited mint
  probeCost: number; // SOL cost cap for probe positions
  probeTarget: number; // distinct round-trip coins to secure via probes
  ddHalt: number; // stop new entries when equity <= capital*(1-ddHalt) approx
  ageMax: number; // only enter young coins (slots since create)
  initTranche: number; // SOL cost allowed before the add-to-winners gate
  addGainMin: number; // beyond initTranche, add only if price >= avg*(1+this)
  singleMaxShare: number; // reject if one trade > this share of fast-window volume
  buySlip: number; // max_slippage_bps on buys; tight = fill only on dips during latency
  organic: number; // 1 = organic-proven entry mode (creator did not bundle-buy)
  devBuyMax: number; // max creator buy (SOL) in first slots for organic mode
  sellRatioMax: number; // max cumulative sell/buy quote ratio at entry
  devSellExit: number; // 1 = exit whole position if creator sells while held
  maxCostReserveFrac: number; // cumulative cost cap as fraction of current real reserve
  probe2Cost: number; // idle-slot probe stake cap (0 disables)
  probe2RMin: number;
  probeTp: number; probeSl: number; probeH: number;
  ladderStart: number; ladderEvery: number; ladderFrac: number; // time-ladder partial exits (0 frac disables)
}

export const DEFAULT_PARAMS: Params = {
  // Organic-proven core: creator did not bundle-buy (devBuy <= 0.1 SOL), reserve already
  // 15-32 SOL with >=8 distinct buyers and sells still a small share of buys. Forward
  // analysis of the dev window: that pocket completes 11-16% of the time vs ~0% for
  // creator-bundled launches, and reserve-crossing-30 entries carry the fat right tail.
  rMin: 15, rMax: 32,
  flowWin: 120, flowMin: 0.3,
  flowWin2: 700, flowMin2: 1.2,
  buyShareMin: 0.62,
  momWin: 350, momMin: 0.18,
  ddPeakMax: 0.35,
  tradesMin: 5, buyersMin: 8, ageMin: 0,
  // Pyramid at the per-reply cap every 5 slots (every slot over-buys own impact;
  // single-buy leaves the tail unowned), cumulative cost <= 8% of current reserve.
  capFrac: 1.0, addEvery: 5,
  maxCostPerMint: 3.5, maxDeployed: 9.4, cashKeep: 0.05,
  // Exit whole: -50% stop, trailing after +100% run, or the 950-slot clock regardless
  // of gain (holding winners past the clock gave the gains back in every sweep).
  stopLoss: 0.5, trailArm: 1.0, trail: 0.4,
  flowExit: 999, staleSlots: 950, staleGain: 10,
  trim1Gain: 99, trim1Frac: 0.35,
  trim2Gain: 99, trim2Frac: 0.4,
  cooldown: 100000,
  probeCost: 0.22, probeTarget: 26,
  ddHalt: 0.99,
  ageMax: 2400, initTranche: 3.5, addGainMin: 0.05, singleMaxShare: 0.75, buySlip: 2000,
  organic: 1, devBuyMax: 0.1, sellRatioMax: 0.25, devSellExit: 0, maxCostReserveFrac: 0.08,
  // Idle-slot probes: tiny organic entries rotating fast until 26 round-trip coins are
  // secured (the >=20-coin bar in a 6h final); a probe that reaches core reserve with
  // core flow is promoted and pyramided like a core position.
  probe2Cost: 0.04, probe2RMin: 1.5, probeTp: 1.0, probeSl: 0.4, probeH: 500,
  ladderStart: 400, ladderEvery: 200, ladderFrac: 0,
};

const SOL = 1e9;

interface FlowPt { slot: number; net: number; buy: number; tot: number }
interface Snap { slot: number; price: number }

interface MintInfo {
  created: number;
  trades: number;
  buyers: Set<string>;
  peakPrice: number;
  lastSlot: number;
  flow: FlowPt[]; flowHead: number;
  snaps: Snap[];
  // position bookkeeping
  entrySlot: number;
  peakSinceEntry: number;
  lastAddSlot: number;
  trimStage: number;
  probe: boolean;
  boughtSol: number; // cumulative filled buy SOL this holding
  exitCooldownUntil: number;
  roundTripped: boolean;
  everBought: number; // cumulative filled buy SOL ever
  creator: string;
  devBuy: number;
  devSold: boolean;
  cumBuy: number;
  cumSell: number;
  lastLadderSlot: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const infos = new Map<string, MintInfo>();
  const watch = new Set<string>();
  let roundTrips = 0;
  let startSlot = -1;

  const info = (mint: string, slot: number): MintInfo => {
    let m = infos.get(mint);
    if (!m) {
      m = {
        created: slot, trades: 0, buyers: new Set(), peakPrice: 0, lastSlot: slot,
        flow: [], flowHead: 0, snaps: [], entrySlot: -1, peakSinceEntry: 0,
        lastAddSlot: -1e9, trimStage: 0, probe: false, boughtSol: 0,
        exitCooldownUntil: -1, roundTripped: false, everBought: 0, creator: '', devBuy: 0, devSold: false, cumBuy: 0, cumSell: 0, lastLadderSlot: -1,
      };
      infos.set(mint, m);
    }
    return m;
  };

  const priceOf = (state: BotState, mint: string): number => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };
  const reserveOf = (state: BotState, mint: string): number => {
    const c = state.curves.get(mint);
    return c ? Number(c.real_quote_reserves) / SOL : 0;
  };

  function windowFlow(m: MintInfo, slot: number, win: number): { net: number; buy: number; tot: number; maxSingle: number } {
    let net = 0, buy = 0, tot = 0, maxSingle = 0;
    for (let i = m.flow.length - 1; i >= m.flowHead; i--) {
      const f = m.flow[i]!;
      if (f.slot <= slot - win) break;
      net += f.net; buy += f.buy; tot += f.tot; if (f.tot > maxSingle) maxSingle = f.tot;
    }
    return { net, buy, tot, maxSingle };
  }
  function priceAgo(m: MintInfo, slot: number, win: number): number {
    // earliest snapshot at or before slot-win; fall back to oldest snapshot
    let best = 0;
    for (let i = m.snaps.length - 1; i >= 0; i--) {
      const s = m.snaps[i]!;
      if (s.slot <= slot - win) { best = s.price; break; }
      best = s.price;
    }
    return best;
  }

  interface Cand { mint: string; score: number; reserve: number; flow: number; mom: number }

  function evaluate(state: BotState, mint: string, slot: number, relaxed: boolean): Cand | null {
    const c = state.curves.get(mint);
    const m = infos.get(mint);
    if (!c || !m || c.complete) return null;
    const reserve = reserveOf(state, mint);
    const price = priceOf(state, mint);
    if (price <= 0) return null;
    const f1 = windowFlow(m, slot, p.flowWin);
    const f2 = windowFlow(m, slot, p.flowWin2);
    const ago = priceAgo(m, slot, p.momWin);
    const mom = ago > 0 ? price / ago - 1 : 0;
    const ddPeak = m.peakPrice > 0 ? 1 - price / m.peakPrice : 0;
    const buyShare = f1.tot > 0 ? f1.buy / f1.tot : 0;
    if (p.organic === 1 && !relaxed) {
      if (reserve < p.rMin || reserve > p.rMax) return null;
      if (m.devBuy > p.devBuyMax || m.devSold) return null;
      if (slot - m.created > p.ageMax) return null;
      if (m.buyers.size < p.buyersMin) return null;
      if (m.trades < p.tradesMin) return null;
      if (m.cumBuy > 0 && m.cumSell / m.cumBuy > p.sellRatioMax) return null;
      if (ddPeak > p.ddPeakMax) return null;
      if (f1.net < p.flowMin) return null;
      if (slot < m.exitCooldownUntil) return null;
      const velocity = reserve / Math.max(slot - m.created, 8);
      const score = velocity * 100 * Math.sqrt(Math.min(reserve, 50)) * (1 + Math.min(m.buyers.size, 60) / 30) * (1 + Math.max(f1.net, 0));
      return { mint, score, reserve, flow: f1.net, mom };
    }
    const k = relaxed ? 0.55 : 1;
    if (reserve < p.rMin * k || reserve > p.rMax) return null;
    if (f1.net < p.flowMin * k) return null;
    if (f2.net < p.flowMin2 * k) return null;
    if (buyShare < p.buyShareMin - (relaxed ? 0.07 : 0)) return null;
    if (mom < p.momMin * k) return null;
    if (ddPeak > p.ddPeakMax) return null;
    if (m.trades < p.tradesMin * k) return null;
    if (m.buyers.size < p.buyersMin * k) return null;
    if (slot - m.created < p.ageMin * k) return null;
    if (slot - m.created > p.ageMax) return null;
    if (f1.tot > 0 && f1.maxSingle / f1.tot > p.singleMaxShare) return null;
    if (slot < m.exitCooldownUntil) return null;
    // Score: inflow velocity scaled by momentum and reserve depth; deeper + faster wins.
    const score = f1.net * (1 + Math.min(mom, 3)) * Math.sqrt(Math.min(reserve, 60)) * (0.5 + buyShare);
    return { mint, score, reserve, flow: f1.net, mom };
  }

  return {
    onBatch(state, batch) {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;
      const orders: OrderInput[] = [];
      const touched = new Set<string>();

      for (const e of batch.events) {
        touched.add(e.mint);
        const m = info(e.mint, slot);
        m.lastSlot = slot;
        if (e.event === 'CreateEvent') { m.created = slot; m.creator = e.creator; continue; }
        if (e.event === 'TradeEvent') {
          m.trades++;
          if (m.buyers.size < 400) m.buyers.add(e.user);
          const q = Number(BigInt(e.quote_amount)) / SOL;
          if (e.is_buy) m.cumBuy += q; else m.cumSell += q;
          if (m.creator && e.user === m.creator) {
            if (e.is_buy && slot - m.created <= 2) m.devBuy += q;
            if (!e.is_buy) m.devSold = true;
          }
          m.flow.push({ slot, net: e.is_buy ? q : -q, buy: e.is_buy ? q : 0, tot: q });
          if (m.flow.length - m.flowHead > 4000) { m.flow.splice(0, m.flowHead + 2000); m.flowHead = 0; }
          while (m.flowHead < m.flow.length && m.flow[m.flowHead]!.slot <= slot - Math.max(p.flowWin2, p.momWin) - 50) m.flowHead++;
          const price = priceOf(state, e.mint);
          if (price > m.peakPrice) m.peakPrice = price;
          const lastSnap = m.snaps[m.snaps.length - 1];
          if (!lastSnap || slot - lastSnap.slot >= 40) {
            m.snaps.push({ slot, price });
            while (m.snaps.length > 2 && m.snaps[0]!.slot <= slot - p.momWin - 400) m.snaps.shift();
          }
          const reserve = reserveOf(state, e.mint);
          if (reserve >= p.rMin * 0.5 && reserve <= p.rMax + 10) watch.add(e.mint);
        }
        if (e.event === 'CompleteEvent') watch.delete(e.mint);
      }
      for (const f of batch.fills) {
        const m = info(f.mint, slot);
        if (f.status !== 'filled') continue;
        const q = Number(BigInt(f.quote_lamports)) / SOL;
        if (f.side === 'buy') { m.boughtSol += q; m.everBought += q; if (m.entrySlot < 0) m.entrySlot = slot; }
        if (f.side === 'sell' && m.everBought >= 0.01 && !m.roundTripped) { m.roundTripped = true; roundTrips++; }
      }

      const cash = Number(state.freeCashLamports()) / SOL;
      const held = [...state.positions.entries()].filter(([, h]) => h.token_amount > 0n);
      const heldSet = new Set(held.map(([mint]) => mint));
      // pending buys count toward slots/cost approximately via committed count
      const committed = state.committedPositionCount();
      let deployed = 0;
      for (const [, h] of held) deployed += Number(h.cost_lamports) / SOL;

      // equity estimate for the drawdown halt
      let equity = Number(state.cash) / SOL;
      for (const [mint, h] of held) {
        const c = state.curves.get(mint);
        if (!c) continue;
        const t = Number(h.token_amount);
        const vq = Number(c.virtual_quote_reserves), vt = Number(c.virtual_token_reserves);
        equity += (t * vq) / (vt + t) / SOL * 0.987;
      }
      const capital = Number(BigInt(state.hello.capital.lamports)) / SOL;
      const halted = equity < capital * (1 - p.ddHalt);

      const maxOrders = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / SOL;
      let spendable = cash - p.cashKeep;
      const selling = new Set<string>();

      // ---- exits / trims first, freeing slots and cash
      for (const [mint, h] of held) {
        if (orders.length >= maxOrders) break;
        const m = info(mint, slot);
        const c = state.curves.get(mint);
        if (!c || c.complete) continue;
        const price = priceOf(state, mint);
        if (price > m.peakSinceEntry) m.peakSinceEntry = price;
        const cost = Number(h.cost_lamports) / SOL;
        const tokens = Number(h.token_amount);
        // average entry price in quote/token terms (cost includes fees)
        const avg = tokens > 0 ? (cost * SOL) / tokens : 0;
        const gain = avg > 0 ? price / avg - 1 : 0;
        const peakGain = avg > 0 ? m.peakSinceEntry / avg - 1 : 0;
        const f1 = windowFlow(m, slot, p.flowWin);
        const offPeak = m.peakSinceEntry > 0 ? 1 - price / m.peakSinceEntry : 0;
        const reserve = reserveOf(state, mint);
        const nearComplete = reserve > 68;

        let sellFrac = 0;
        if (p.devSellExit === 1 && m.devSold && gain < 0.8) sellFrac = 1;
        else if (!nearComplete) {
          if (gain <= -p.stopLoss) sellFrac = 1;
          else if (peakGain >= p.trailArm && offPeak >= p.trail) sellFrac = 1;
          else if (f1.net <= -p.flowExit && offPeak >= 0.14 && gain < 1.2) sellFrac = 1;
          else if (slot - m.entrySlot >= p.staleSlots && gain < p.staleGain && f1.net < p.flowMin * 0.5) sellFrac = 1;
          else if (m.probe && (gain >= p.probeTp || gain <= -p.probeSl || slot - m.entrySlot >= p.probeH)) sellFrac = 1;
          else if (!m.probe && p.ladderFrac > 0 && slot - m.entrySlot >= p.ladderStart && slot - m.lastLadderSlot >= p.ladderEvery) { sellFrac = p.ladderFrac; m.lastLadderSlot = slot; }
          else if (m.trimStage === 0 && gain >= p.trim1Gain) { sellFrac = p.trim1Frac; m.trimStage = 1; }
          else if (m.trimStage === 1 && gain >= p.trim2Gain) { sellFrac = p.trim2Frac; m.trimStage = 2; }
        }
        if (sellFrac > 0) {
          const amt = sellFrac >= 1 ? h.token_amount : BigInt(Math.floor(tokens * sellFrac));
          if (amt > 0n) {
            orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 10000 });
            selling.add(mint);
            if (sellFrac >= 1) {
              m.exitCooldownUntil = slot + p.cooldown;
              m.entrySlot = -1; m.peakSinceEntry = 0; m.trimStage = 0; m.probe = false; m.boughtSol = 0;
            }
          }
        }
      }

      // ---- candidate ranking
      const cands: Cand[] = [];
      const seen = new Set<string>();
      const consider = (mint: string) => {
        if (seen.has(mint) || selling.has(mint)) return;
        seen.add(mint);
        const cand = evaluate(state, mint, slot, false);
        if (cand) cands.push(cand);
      };
      for (const mint of touched) consider(mint);
      for (const mint of watch) {
        const m = infos.get(mint);
        if (!m || slot - m.lastSlot > 900) { if (!heldSet.has(mint)) watch.delete(mint); continue; }
        consider(mint);
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      const candByMint = new Map(cands.map((c) => [c.mint, c]));

      // ---- adds to held core positions that still prove themselves
      const addOrder = (mint: string, costCap: number): boolean => {
        if (orders.length >= maxOrders) return false;
        const m = info(mint, slot);
        if (slot - m.lastAddSlot < p.addEvery) return false;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        if (cap < 0.008) return false;
        const h = state.positions.get(mint);
        const cost = h ? Number(h.cost_lamports) / SOL : 0;
        if (h && cost >= p.initTranche) {
          const tokens = Number(h.token_amount);
          const avg = tokens > 0 ? (cost * SOL) / tokens : 0;
          const price = priceOf(state, mint);
          if (avg > 0 && price < avg * (1 + p.addGainMin)) return false;
        }
        const reserveCap = reserveOf(state, mint) * p.maxCostReserveFrac;
        let amt = Math.min(cap * p.capFrac, costCap - cost, reserveCap - cost, spendable - tx, p.maxDeployed - deployed);
        if (amt < 0.008) return false;
        // keep buys meaningful vs tx fee
        if (amt < tx * 25 && cost > 0) return false;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(amt * SOL)),
          max_slippage_bps: p.buySlip,
        });
        spendable -= amt + tx;
        deployed += amt;
        m.lastAddSlot = slot;
        if (m.entrySlot < 0) { m.entrySlot = slot; m.peakSinceEntry = priceOf(state, mint); }
        return true;
      };

      for (const cand of cands) {
        if (!heldSet.has(cand.mint)) continue;
        const m = info(cand.mint, slot);
        if (m.probe && cand.reserve >= p.rMin) m.probe = false; // promoted to core
        addOrder(cand.mint, m.probe ? p.probeCost : p.maxCostPerMint);
      }

      // ---- new entries: fill free slots with the best proven coins
      let freeSlots = state.hello.caps.max_open_positions - committed;
      // positions being fully sold still occupy a slot this batch; committed already counts them
      if (!halted) {
        for (const cand of cands) {
          if (freeSlots <= 0 || orders.length >= maxOrders) break;
          if (heldSet.has(cand.mint) || selling.has(cand.mint)) continue;
          // leave the last slot for a probe until the round-trip bar is secured,
          // unless this candidate is exceptionally strong
          const needProbe = roundTrips < p.probeTarget;
          const m = info(cand.mint, slot);
          const isProbeSlot = needProbe && freeSlots === 1 && cand.score < 14;
          if (addOrder(cand.mint, isProbeSlot ? p.probeCost : p.maxCostPerMint)) {
            m.probe = isProbeSlot;
            m.trimStage = 0; m.peakSinceEntry = priceOf(state, cand.mint); m.entrySlot = slot;
            freeSlots--;
          }
        }
        // relaxed probes if a slot sits idle and the bar is not yet secured
        if (freeSlots > 0 && roundTrips < p.probeTarget && orders.length < maxOrders) {
          const probes: Cand[] = [];
          for (const mint of watch) {
            if (heldSet.has(mint) || selling.has(mint) || candByMint.has(mint)) continue;
            const cand = evaluate(state, mint, slot, true);
            if (cand) probes.push(cand);
          }
          probes.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
          for (const cand of probes) {
            if (freeSlots <= 0 || orders.length >= maxOrders) break;
            const m = info(cand.mint, slot);
            if (addOrder(cand.mint, p.probeCost)) {
              m.probe = true; m.trimStage = 0;
              m.peakSinceEntry = priceOf(state, cand.mint); m.entrySlot = slot;
              freeSlots--;
            }
          }
        }
        // idle-slot organic probes: small, fast rotation; keep core slots free
        if (p.probe2Cost > 0 && roundTrips < p.probeTarget && freeSlots > 2 && orders.length < maxOrders) {
          const probes: Cand[] = [];
          for (const mint of watch) {
            if (heldSet.has(mint) || selling.has(mint) || candByMint.has(mint)) continue;
            const m = infos.get(mint); const c = state.curves.get(mint);
            if (!m || !c || c.complete) continue;
            const reserve = reserveOf(state, mint);
            if (reserve < p.probe2RMin || reserve > p.rMax) continue;
            if (m.devBuy > p.devBuyMax || m.devSold) continue;
            if (slot - m.created > 900 || m.buyers.size < 4 || m.trades < 6) continue;
            if (m.cumBuy > 0 && m.cumSell / m.cumBuy > 0.3) continue;
            if (slot < m.exitCooldownUntil) continue;
            const price = priceOf(state, mint);
            if (m.peakPrice > 0 && 1 - price / m.peakPrice > 0.4) continue;
            const f1 = windowFlow(m, slot, 120);
            if (f1.net <= 0) continue;
            const velocity = reserve / Math.max(slot - m.created, 8);
            probes.push({ mint, score: velocity * Math.sqrt(reserve), reserve, flow: f1.net, mom: 0 });
          }
          probes.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
          for (const cand of probes) {
            if (freeSlots <= 2 || orders.length >= maxOrders) break;
            const m = info(cand.mint, slot);
            if (addOrder(cand.mint, p.probe2Cost)) {
              m.probe = true; m.trimStage = 0;
              m.peakSinceEntry = priceOf(state, cand.mint); m.entrySlot = slot;
              freeSlots--;
            }
          }
        }
      }

      return orders;
    },
  };
}
