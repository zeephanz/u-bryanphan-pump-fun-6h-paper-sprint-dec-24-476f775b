// Velocity crowd rider for pumpfun-replay (pumpfun-forward-6h).
//
// What the dev window taught, in order: buying mature dips and holding
// loses (median coin keeps falling for thousands of slots); the money is in
// short bursts of proven crowd flow. So this bot only buys a coin that
// already has real depth (18-90 SOL), sits within 20% of its peak, and just
// printed >=38 SOL of buys from >=22 distinct buyers in 300 slots with buys
// >=58% of flow. Entries use tight slippage (250 bps) so a fill that arrives
// after the spike has already run is refused instead of chased.
//
// Exits are a clock, not a hope: hard stop at -8%, everything sold by 850
// slots, a trailing stop once up 60%. The one place size grows is into
// strength: a position up >=25% with crowd flow still alive gets pyramided
// in tranches (the per-reply cap is 1% of real reserve, so size is built
// over batches anyway). A 0.03 SOL probe sleeve, paced by elapsed slots,
// keeps the 20-coin round-trip guardrail satisfied if the main sleeve is
// picky in a quiet final window.
//
// Deterministic: no clock, no randomness, no network, no environment.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const P = {
  depthMin: 18, depthMax: 90,
  dipMin: 0, dipMax: 0.20,
  crowdSlots: 300, buyersMin: 22, buyVolMin: 38, buyShareMin: 0.58,
  tranche: 0.85, maxCost: 2.6, maxTranches: 3, addUp: 0.25,
  bankAt: 9, bankFrac: 0.6,
  trailArm: 1.6, trailDrop: 0.72,
  stop: 0.92, maxHold: 850, staleSlots: 700,
  probeSize: 0.03, probeTarget: 22, buySlip: 250, sellSlip: 600, addGap: 90, addStep: 0, runnerHold: 1,
};

interface Trade { slot: number; buy: boolean; sol: number; user: string; creatorSell: boolean }
interface Coin {
  created: number | null; creator: string;
  price: number; peak: number; depth: number; lastSlot: number;
  trades: Trade[]; samples: { slot: number; price: number }[];
}
interface Pos {
  kind: 'main' | 'probe'; entrySlot: number; entryPrice: number;
  peak: number; tranches: number; banked: boolean; lastAdd: number; lastAddPrice: number;
}

const coins = new Map<string, Coin>();
const posMeta = new Map<string, Pos>();
const traded = new Set<string>();
const boughtBig = new Set<string>();
const roundTripped = new Set<string>();
let firstSlot = -1;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { created: null, creator: '', price: 0, peak: 0, depth: 0, lastSlot: 0, trades: [], samples: [] };
    coins.set(mint, c);
  }
  return c;
}

function flow(c: Coin, slot: number, window: number) {
  let buy = 0, sell = 0, creatorSell = 0;
  const buyers = new Set<string>();
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const t = c.trades[i];
    if (t.slot < slot - window) break;
    if (t.buy) { buy += t.sol; buyers.add(t.user); }
    else { sell += t.sol; if (t.creatorSell) creatorSell += t.sol; }
  }
  return { buy, sell, buyers: buyers.size, creatorSell };
}

function priceAgo(c: Coin, slot: number, ago: number): number {
  let p = 0;
  for (const s of c.samples) { if (s.slot <= slot - ago) p = s.price; else break; }
  return p;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const touched = new Set<string>();

    for (const e of batch.events) {
      const c = coin(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.created = e.slot; c.creator = e.creator;
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        if (vt > 0) { c.price = vq / vt; c.peak = Math.max(c.peak, c.price); }
        c.lastSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        if (vt > 0) c.price = vq / vt;
        c.peak = Math.max(c.peak, c.price);
        c.depth = Number(BigInt(e.real_quote_reserves)) / 1e9;
        c.lastSlot = e.slot;
        if (!c.creator) c.creator = e.creator;
        c.trades.push({
          slot: e.slot, buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / 1e9,
          user: e.user, creatorSell: !e.is_buy && e.user === c.creator,
        });
        const last = c.samples[c.samples.length - 1];
        if (!last || e.slot - last.slot >= 25) c.samples.push({ slot: e.slot, price: c.price });
        // prune old history occasionally
        if (c.trades.length > 4000) c.trades = c.trades.filter((t) => t.slot >= slot - 3000);
        if (c.samples.length > 400) c.samples = c.samples.filter((s) => s.slot >= slot - 3000);
      }
    }

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtBig.add(f.mint);
      if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
    }
    // drop meta for positions that are gone (completed / flattened / sold out)
    for (const mint of [...posMeta.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
        posMeta.delete(mint);
      }
    }

    const orders: OrderInput[] = [];
    const pendingMints = new Set([...state.pending.values()].map((p) => p.order.mint));
    let free = Number(state.freeCashLamports()) / 1e9;
    const tx = Number(state.txFeeLamports()) / 1e9;
    let committed = state.committedPositionCount();
    const maxOpen = state.hello.caps.max_open_positions;

    const buy = (mint: string, sol: number, kind: 'main' | 'probe') => {
      const cap = Number(state.maxBuyLamports(mint)) / 1e9;
      const amt = Math.min(sol, cap, free - tx - 0.01);
      if (amt < 0.02 || orders.length >= 14) return false;
      orders.push({
        side: 'buy', mint,
        quote_lamports: BigInt(Math.floor(amt * 1e9)),
        max_slippage_bps: P.buySlip,
      });
      free -= amt + tx;
      if (!posMeta.has(mint)) {
        const c = coin(mint);
        posMeta.set(mint, {
          kind, entrySlot: slot, entryPrice: c.price, peak: c.price,
          tranches: 1, banked: false, lastAdd: slot, lastAddPrice: c.price,
        });
        committed += 1;
      } else {
        const m = posMeta.get(mint)!;
        m.tranches += 1; m.lastAdd = slot; m.lastAddPrice = coin(mint).price;
      }
      traded.add(mint);
      pendingMints.add(mint);
      return true;
    };

    const sell = (mint: string, frac: number) => {
      const held = state.positions.get(mint);
      if (!held || pendingMints.has(mint) || orders.length >= 14) return false;
      const amt = frac >= 1 ? held.token_amount : (held.token_amount * BigInt(Math.round(frac * 100))) / 100n;
      if (amt <= 0n) return false;
      orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: P.sellSlip });
      pendingMints.add(mint);
      return true;
    };

    // ---- exits and pyramids on held positions
    for (const [mint, held] of state.positions) {
      const c = coins.get(mint);
      const m = posMeta.get(mint);
      if (!c || !m || c.price <= 0 || m.entryPrice <= 0) continue;
      m.peak = Math.max(m.peak, c.price);
      const ratio = c.price / m.entryPrice;
      const cost = Number(held.cost_lamports) / 1e9;
      const heldSlots = slot - m.entrySlot;

      if (m.kind === 'probe') {
        if (ratio >= 1.12 || ratio <= 0.88 || heldSlots > 1600 ||
            (slot - c.lastSlot > 1000 && heldSlots > 200)) sell(mint, 1);
        continue;
      }
      if (!m.banked && ratio >= P.bankAt) {
        if (sell(mint, P.bankFrac)) m.banked = true;
        continue;
      }
      if (m.peak >= m.entryPrice * P.trailArm && c.price <= m.peak * P.trailDrop) { sell(mint, 1); continue; }
      if (ratio <= P.stop) { sell(mint, 1); continue; }
      if (heldSlots > P.maxHold * (ratio >= 1.5 ? P.runnerHold : 1)) { sell(mint, 1); continue; }
      if (slot - c.lastSlot > P.staleSlots && ratio < 1.05 && heldSlots > 600) { sell(mint, 1); continue; }
      const f250 = flow(c, slot, 250);
      if (f250.sell > f250.buy * 3.2 && f250.sell > 6 && ratio < 1.0 && heldSlots > 300) { sell(mint, 1); continue; }

      // pyramid a winner that still has crowd flow
      if (!pendingMints.has(mint) && m.tranches < P.maxTranches && cost < P.maxCost &&
          ratio >= 1 + P.addUp && slot - m.lastAdd > P.addGap && c.price >= m.lastAddPrice * (1 + P.addStep) && c.depth >= P.depthMin && c.depth <= 96) {
        const f = flow(c, slot, P.crowdSlots);
        if (f.buyers >= 14 && f.buy >= f.sell) {
          buy(mint, Math.min(P.tranche, P.maxCost - cost), 'main');
        }
      }
    }

    // ---- fresh entries, best crowd-dip first
    interface Cand { mint: string; score: number }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (traded.has(mint) || posMeta.has(mint) || pendingMints.has(mint)) continue;
      const c = coins.get(mint)!;
      if (c.price <= 0 || c.peak <= 0) continue;
      if (c.depth < P.depthMin || c.depth > P.depthMax) continue;
      if (c.created !== null && slot - c.created < 120) continue;
      const dip = 1 - c.price / c.peak;
      if (dip < P.dipMin || dip > P.dipMax) continue;
      const f = flow(c, slot, P.crowdSlots);
      if (f.buyers < P.buyersMin || f.buy < P.buyVolMin) continue;
      if (f.buy / Math.max(0.001, f.buy + f.sell) < P.buyShareMin) continue;
      if (f.creatorSell > f.buy * 0.25) continue;
      const ago = priceAgo(c, slot, 150);
      if (ago > 0 && c.price < ago * 0.985) continue; // still falling knife
      const score = f.buyers * 2 + f.buy + dip * 60 + c.depth * 0.4;
      cands.push({ mint, score });
    }
    cands.sort((a, b) => b.score - a.score);
    const mainSlots = Math.max(1, maxOpen - 1); // keep one slot for probes
    let mainOpen = [...posMeta.values()].filter((m) => m.kind === 'main').length;
    for (const cand of cands) {
      if (mainOpen >= mainSlots || committed >= maxOpen) break;
      if (free < 0.25) break;
      if (buy(cand.mint, P.tranche, 'main')) mainOpen += 1;
    }

    // ---- guardrail probes, paced so 20 round trips land inside the window
    const doneOrOpen = roundTripped.size + committed;
    const paceNeed = Math.min(P.probeTarget, 3 + Math.floor(elapsed / 2200));
    if (doneOrOpen < paceNeed && committed < maxOpen && free > 0.2) {
      let best: Cand | null = null;
      for (const mint of touched) {
        if (traded.has(mint) || posMeta.has(mint) || pendingMints.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.price <= 0 || c.peak <= 0 || c.depth < 14 || c.depth > 94) continue;
        const dip = 1 - c.price / c.peak;
        if (dip < 0.04 || dip > 0.34) continue;
        const f = flow(c, slot, P.crowdSlots);
        if (f.buyers < 11 || f.buy < 7) continue;
        if (f.buy / Math.max(0.001, f.buy + f.sell) < 0.52) continue;
        const score = f.buyers + f.buy;
        if (!best || score > best.score) best = { mint, score };
      }
      if (best) buy(best.mint, P.probeSize, 'probe');
    }

    return orders;
  },
});
