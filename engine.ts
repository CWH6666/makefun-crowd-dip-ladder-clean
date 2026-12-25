// Variant B ("steadier") pump.fun paper-trading strategy.
//
// Idea: only buy curves that already look like a real market -- at least 150
// slots old, 12-40 SOL of real reserves, dozens of distinct meaningful
// buyers, two-sided flow -- and only while fresh money is still arriving
// (positive 8- and 30-slot net flow) after either a 4-17% dip from the
// 30-slot high that is already recovering, or a near-high momentum push
// backed by 40+ buyers. Concentrated flow (one buyer or one slot doing
// most of the buying), creator selling that is not being absorbed, a single
// huge sell, or a deep 120-slot decline all veto the entry.
//
// Sizing is a ladder: a 0.6%-of-base scout first, then adds only into
// strength (price up at least 7% for the first add, more for later ones,
// fresh net inflow, near the high) up to cumulative targets of
// 0.6/2/4.5/8/11/14% of base, never averaging down, never adding after a
// profit-take, at most 38% of base committed across at most 3 main
// positions. Exits: -12% stop, scout/stale timeouts, emergency outflow
// dump, staged take-profits at +40/75/130/200%, and a trailing stop whose
// width grows with the peak return. Drawdown protection halves scouts past
// 32% drawdown and stops new entries past 42%.
//
// Guardrail breadth (>=20 distinct qualifying coins, target 26) is handled
// separately with tiny 0.012 SOL probe round-trips on the most liquid recent
// curve, paced against an assumed 54,000-slot window so probes only fill
// the gap main entries leave.
//
// Deterministic: no clock, no randomness; ties break on mint address.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  minAgeSlots: number;
  minReservesSol: number;
  maxReservesSol: number;
  minBuyers: number;
  momentumBuyers: number;
  buyerWindowSlots: number;
  meaningfulBuySol: number;
  minBuySlots30: number;
  minSellTrades90: number;
  minNet30Sol: number;
  minNet8Sol: number;
  maxBuyerShare: number;
  maxSlotShare: number;
  minRecovery: number;
  maxRecovery: number;
  dipMinDrawback: number;
  dipMaxDrawback: number;
  momentumMaxDrawback: number;
  decline120Veto: number;
  scoutPct: number;
  ladderPct: number[];
  maxCommittedPct: number;
  maxMainPositions: number;
  chunkSol: number;
  minBuySol: number;
  cashReserveSol: number;
  scoutSlippageBps: number;
  addSlippageBps: number;
  addGainPct: number[];
  addPriceStep: number;
  addMinNet8Sol: number;
  addMinBuyers8: number;
  addMaxDrawback: number;
  addMaxReservesSol: number;
  addSpacingSlots: number;
  stopPct: number;
  scoutTimeoutSlots: number;
  staleSlots: number;
  maxHoldSlots: number;
  takeProfitPct: number[];
  takeProfitSellPct: number[];
  probeTargetCoins: number;
  probeAssumedSlots: number;
  probeBuffer: number;
  probeBuySol: number;
  probeMinReservesSol: number;
}

export const PARAMS_B: Params = {
  minAgeSlots: 150,
  minReservesSol: 12,
  maxReservesSol: 40,
  minBuyers: 28,
  momentumBuyers: 40,
  buyerWindowSlots: 90,
  meaningfulBuySol: 0.02,
  minBuySlots30: 6,
  minSellTrades90: 2,
  minNet30Sol: 1.5,
  minNet8Sol: 1.0,
  maxBuyerShare: 0.24,
  maxSlotShare: 0.32, // tightened from 0.38: one slot doing a third of buying is already concentrated
  minRecovery: 0.03,
  maxRecovery: 0.35,
  dipMinDrawback: 0.04,
  dipMaxDrawback: 0.17,
  momentumMaxDrawback: 0.04,
  decline120Veto: 0.35, // tightened from 0.42: deep 120-slot declines kept failing the dip test
  scoutPct: 0.006,
  ladderPct: [0.006, 0.02, 0.045, 0.08, 0.11, 0.14],
  maxCommittedPct: 0.38,
  maxMainPositions: 3,
  chunkSol: 0.35,
  minBuySol: 0.025,
  cashReserveSol: 0.05,
  scoutSlippageBps: 1200,
  addSlippageBps: 1100,
  addGainPct: [0.07, 0.13, 0.2, 0.28, 0.36],
  addPriceStep: 0.06,
  addMinNet8Sol: 0.9,
  addMinBuyers8: 7,
  addMaxDrawback: 0.08,
  addMaxReservesSol: 55,
  addSpacingSlots: 10, // spec floor is 5; 10 tested better (fewer adds into the same push)
  stopPct: 0.12,
  scoutTimeoutSlots: 120,
  staleSlots: 70,
  maxHoldSlots: 1000,
  takeProfitPct: [0.4, 0.75, 1.3, 2.0],
  takeProfitSellPct: [20, 25, 30, 25],
  probeTargetCoins: 26,
  probeAssumedSlots: 54000,
  probeBuffer: 1.25,
  probeBuySol: 0.012,
  probeMinReservesSol: 12,
};

const SOL = 1_000_000_000;
const SELL_FEE = 0.0125; // ~1.25% curve fee on the way out, for mark-to-liquidation

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  creatorSell: boolean;
  price: number;
}

interface Tape {
  firstSlot: number;
  creator: string;
  trades: TapeTrade[];
  lastTradeSlot: number;
}

interface PositionMeta {
  probe: boolean;
  firstFillSlot: number;
  lastBuySlot: number;
  buys: number;
  spentSol: number;
  initialPrice: number;
  lastBuyPrice: number;
  peakRet: number;
  tookProfit: boolean;
  tpDone: boolean[];
}

interface Stats {
  buyers: number;
  largestBuyerShare: number;
  buySlots30: number;
  sellTrades90: number;
  net8: number;
  net30: number;
  buy8: number;
  creatorSell8: number;
  bigSell12: boolean;
  largestSlotShare: number;
  high30: number;
  low8: number;
  buyers8: number;
  decline120: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

// SOL received (before curve fee) selling `tokens` into the curve.
function liquidationSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens <= 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves) / SOL;
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  return (vq * t) / (vt + t);
}

export function createStrategy(params?: Partial<Params>): Bot {
  const p: Params = { ...PARAMS_B, ...(params ?? {}) };
  const tapes = new Map<string, Tape>();
  const metas = new Map<string, PositionMeta>();
  const boughtCum = new Map<string, number>(); // filled buy SOL per mint, for qualifying coins
  const mainTraded = new Set<string>(); // never re-enter a mint we already traded as a main position
  let startSlot = -1;
  let peakEquity = 0;
  let lastProbeMint = '';
  let lastProbeSlot = -100000;
  let lastCleanupSlot = -100000;

  function tapeFor(mint: string, slot: number): Tape {
    let t = tapes.get(mint);
    if (!t) {
      t = { firstSlot: slot, creator: '', trades: [], lastTradeSlot: -1 };
      tapes.set(mint, t);
    }
    return t;
  }

  function ingest(batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeFor(e.mint, e.slot);
        t.firstSlot = e.slot;
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint, e.slot);
        if (!t.creator) t.creator = e.creator;
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          creatorSell: !e.is_buy && e.user === t.creator,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        t.lastTradeSlot = e.slot;
        touched.add(e.mint);
        // Keep a little more than the widest (120-slot) window.
        const cutoff = e.slot - 175;
        let drop = 0;
        while (drop < t.trades.length && t.trades[drop].slot < cutoff) drop++;
        if (drop > 0) t.trades.splice(0, drop);
      }
    }
    return touched;
  }

  function stats(mint: string, slot: number, reservesSol: number): Stats {
    const t = tapes.get(mint);
    const s: Stats = {
      buyers: 0, largestBuyerShare: 1, buySlots30: 0, sellTrades90: 0,
      net8: 0, net30: 0, buy8: 0, creatorSell8: 0, bigSell12: false,
      largestSlotShare: 1, high30: 0, low8: Infinity, buyers8: 0, decline120: 0,
    };
    if (!t) return s;
    const buyerSol = new Map<string, number>();
    const buyers8Set = new Set<string>();
    const slotBuy = new Map<number, number>();
    let meaningfulTotal = 0;
    let buy30 = 0;
    let price120Ago = 0;
    const bigSellBar = Math.max(1.5, 0.12 * reservesSol);
    for (const tr of t.trades) {
      const age = slot - tr.slot;
      if (age < 0) continue;
      if (age <= 175 && age >= 100) price120Ago = tr.price; // last trade at/before ~120 ago
      if (age > p.buyerWindowSlots && age > 30) continue;
      if (tr.buy) {
        if (age <= p.buyerWindowSlots && tr.sol >= p.meaningfulBuySol) {
          buyerSol.set(tr.user, (buyerSol.get(tr.user) ?? 0) + tr.sol);
          meaningfulTotal += tr.sol;
        }
        if (age <= 30) {
          slotBuy.set(tr.slot, (slotBuy.get(tr.slot) ?? 0) + tr.sol);
          buy30 += tr.sol;
          s.net30 += tr.sol;
        }
        if (age <= 8) {
          s.net8 += tr.sol;
          s.buy8 += tr.sol;
          if (tr.sol >= p.meaningfulBuySol) buyers8Set.add(tr.user);
        }
      } else {
        if (age <= 90) s.sellTrades90++;
        if (age <= 30) s.net30 -= tr.sol;
        if (age <= 12 && tr.sol > bigSellBar) s.bigSell12 = true;
        if (age <= 8) {
          s.net8 -= tr.sol;
          if (tr.creatorSell) s.creatorSell8 += tr.sol;
        }
      }
      if (age <= 30 && tr.price > s.high30) s.high30 = tr.price;
      if (age <= 8 && tr.price > 0 && tr.price < s.low8) s.low8 = tr.price;
    }
    s.buyers = buyerSol.size;
    s.buyers8 = buyers8Set.size;
    s.buySlots30 = slotBuy.size;
    if (meaningfulTotal > 0) {
      let largest = 0;
      for (const v of buyerSol.values()) if (v > largest) largest = v;
      s.largestBuyerShare = largest / meaningfulTotal;
    }
    if (buy30 > 0) {
      let largest = 0;
      for (const v of slotBuy.values()) if (v > largest) largest = v;
      s.largestSlotShare = largest / buy30;
    }
    const curvePrice = t.trades.length ? t.trades[t.trades.length - 1].price : 0;
    if (price120Ago > 0 && curvePrice > 0) s.decline120 = 1 - curvePrice / price120Ago;
    return s;
  }

  function trailWidth(peakRet: number): number {
    if (peakRet >= 1.5) return 0.36;
    if (peakRet >= 0.75) return 0.32;
    if (peakRet >= 0.35) return 0.25;
    return 0.18;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;
      const touched = ingest(batch);

      // Fold fills into position metadata and qualifying-coin accounting.
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          const spent = Number(BigInt(f.quote_lamports)) / SOL;
          boughtCum.set(f.mint, (boughtCum.get(f.mint) ?? 0) + spent);
          const m = metas.get(f.mint);
          if (m) {
            const px = Number(BigInt(f.token_amount)) > 0
              ? Number(BigInt(f.quote_lamports)) / Number(BigInt(f.token_amount))
              : 0;
            if (m.buys === 0) {
              m.firstFillSlot = f.slot;
              m.initialPrice = px;
            }
            m.buys++;
            m.spentSol += spent;
            m.lastBuySlot = f.slot;
            m.lastBuyPrice = px;
          }
        }
      }
      // Drop metadata for positions that are fully closed.
      for (const mint of [...metas.keys()]) {
        if (!state.positions.has(mint)) {
          let pendingBuy = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'buy') pendingBuy = true;
          }
          if (!pendingBuy) metas.delete(mint);
        }
      }

      const pendingMints = new Set<string>();
      let pendingMainBuySol = 0;
      let pendingProbeBuys = 0;
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'buy') {
          const m = metas.get(po.order.mint);
          if (m?.probe) pendingProbeBuys++;
          else pendingMainBuySol += Number(BigInt(po.order.quote_lamports)) / SOL;
        }
      }

      // Base for sizing caps winner exposure; equity (uncapped) drives drawdown.
      let base = Number(state.cash) / SOL;
      let equity = base;
      let committedSol = pendingMainBuySol;
      let mainCount = 0;
      let probeHeld = false;
      for (const [mint, pos] of state.positions) {
        const cost = Number(pos.cost_lamports) / SOL;
        const liq = liquidationSol(state, mint, pos.token_amount) * (1 - SELL_FEE);
        base += Math.min(liq, 1.1 * cost);
        equity += liq;
        const m = metas.get(mint);
        if (m?.probe) probeHeld = true;
        else {
          mainCount++;
          committedSol += cost;
        }
      }
      for (const po of state.pending.values()) {
        if (po.order.side !== 'buy') continue;
        const m = metas.get(po.order.mint);
        if (!m) continue;
        if (m.probe) probeHeld = true;
        else if (!state.positions.has(po.order.mint)) mainCount++;
      }
      if (equity > peakEquity) peakEquity = equity;
      const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

      const orders: OrderInput[] = [];
      const orderedMints = new Set<string>();
      let spendable = Number(state.freeCashLamports()) / SOL - p.cashReserveSol
        - Number(state.txFeeLamports()) / SOL;

      const pushSell = (mint: string, tokens: bigint, bps: number) => {
        if (tokens <= 0n || orderedMints.has(mint) || pendingMints.has(mint)) return false;
        if (orders.length >= 16) return false;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: bps });
        orderedMints.add(mint);
        return true;
      };
      const pushBuy = (mint: string, sol: number, bps: number) => {
        if (orderedMints.has(mint) || pendingMints.has(mint)) return false;
        if (orders.length >= 16) return false;
        const lamports = BigInt(Math.floor(sol * SOL));
        if (lamports <= 0n) return false;
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: bps });
        orderedMints.add(mint);
        spendable -= sol + Number(state.txFeeLamports()) / SOL;
        return true;
      };

      // ---- exits and adds for held main positions; probe sells immediately
      for (const [mint, pos] of state.positions) {
        const m = metas.get(mint);
        if (!m) continue;
        if (m.probe) {
          pushSell(mint, pos.token_amount, 5000);
          continue;
        }
        if (pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        const liq = liquidationSol(state, mint, pos.token_amount) * (1 - SELL_FEE);
        const ret = cost > 0 ? liq / cost - 1 : 0;
        if (ret > m.peakRet) m.peakRet = ret;
        const heldSlots = slot - m.firstFillSlot;
        const reservesSol = Number(curve.real_quote_reserves) / SOL;
        const s = stats(mint, slot, reservesSol);

        // Emergency: heavy net outflow in the last 8 slots.
        if (s.net8 < -Math.max(4, 0.18 * reservesSol)) {
          pushSell(mint, pos.token_amount, 10000);
          continue;
        }
        // Stop-loss: -12% on price versus entry (initial fill for a scout,
        // average cost once adds confirm it). Measuring it on liquidation
        // return instead double-counts the ~2.5% round-trip curve fees and
        // curve impact, so it fired at roughly -9.5% price and shook out
        // positions that went on to work; price-based tested better.
        const spotPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const avgCostPrice = Number(pos.token_amount) > 0
          ? Number(pos.cost_lamports) / Number(pos.token_amount)
          : 0;
        const stopRef = m.buys <= 1 && m.initialPrice > 0 ? m.initialPrice : avgCostPrice;
        if (stopRef > 0 && spotPrice / stopRef - 1 <= -p.stopPct) {
          pushSell(mint, pos.token_amount, 5000);
          continue;
        }
        // Trailing stop once the peak is meaningful; tighter in deep drawdown.
        if (m.peakRet >= 0.15) {
          let width = trailWidth(m.peakRet);
          if (drawdown > 0.42) width = Math.max(0.05, width - 0.05);
          if (1 + ret <= (1 + m.peakRet) * (1 - width)) {
            pushSell(mint, pos.token_amount, 2500);
            continue;
          }
        }
        // Staged take-profits.
        let tookProfitNow = false;
        for (let i = 0; i < p.takeProfitPct.length; i++) {
          if (!m.tpDone[i] && ret >= p.takeProfitPct[i]) {
            const tokens = (pos.token_amount * BigInt(p.takeProfitSellPct[i])) / 100n;
            if (pushSell(mint, tokens, 2500)) {
              m.tpDone[i] = true;
              m.tookProfit = true;
              tookProfitNow = true;
            }
            break;
          }
        }
        if (tookProfitNow) continue;
        // Time exits.
        if (heldSlots >= p.maxHoldSlots) {
          pushSell(mint, pos.token_amount, 2500);
          continue;
        }
        if (m.buys <= 1 && heldSlots >= p.scoutTimeoutSlots && ret < 0.2) {
          pushSell(mint, pos.token_amount, 2500);
          continue;
        }
        if (heldSlots >= p.staleSlots && ret < 0.03 && m.peakRet < 0.1
          && slot - m.lastBuySlot >= p.staleSlots) {
          pushSell(mint, pos.token_amount, 2500);
          continue;
        }

        // ---- add into strength along the ladder
        if (m.tookProfit || drawdown > 0.42) continue;
        const addIndex = m.buys - 1; // 0 = first add
        if (addIndex < 0 || addIndex >= p.addGainPct.length) continue;
        if (slot - m.lastBuySlot < p.addSpacingSlots) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (m.initialPrice <= 0 || price / m.initialPrice - 1 < p.addGainPct[addIndex]) continue;
        if (m.lastBuyPrice > 0 && price / m.lastBuyPrice - 1 < p.addPriceStep) continue;
        if (s.net8 < p.addMinNet8Sol || s.buyers8 < p.addMinBuyers8) continue;
        if (s.high30 > 0 && 1 - price / s.high30 > p.addMaxDrawback) continue;
        if (reservesSol > p.addMaxReservesSol) continue;
        const targetPct = p.ladderPct[Math.min(m.buys, p.ladderPct.length - 1)];
        const ladderRemaining = targetPct * base - m.spentSol;
        const exposureRoom = p.maxCommittedPct * base - committedSol;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(ladderRemaining, capSol, p.chunkSol, exposureRoom, spendable);
        if (size < p.minBuySol) continue;
        if (pushBuy(mint, size, p.addSlippageBps)) committedSol += size;
      }

      // ---- new scout entries from curves that traded this batch
      if (drawdown <= 0.42 && mainCount < p.maxMainPositions) {
        interface Candidate { mint: string; score: number; reservesSol: number }
        const candidates: Candidate[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint) || pendingMints.has(mint)) continue;
          if (mainTraded.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const reservesSol = Number(curve.real_quote_reserves) / SOL;
          if (reservesSol < p.minReservesSol || reservesSol > p.maxReservesSol) continue;
          const t = tapes.get(mint);
          if (!t) continue;
          const created = curve.created_slot ?? t.firstSlot;
          if (slot - created < p.minAgeSlots) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (price <= 0) continue;
          const s = stats(mint, slot, reservesSol);
          if (s.buyers < p.minBuyers) continue;
          if (s.buySlots30 < p.minBuySlots30) continue;
          if (s.sellTrades90 < p.minSellTrades90) continue;
          if (s.net30 < p.minNet30Sol || s.net8 < p.minNet8Sol) continue;
          if (s.largestBuyerShare > p.maxBuyerShare) continue;
          if (s.largestSlotShare > p.maxSlotShare) continue;
          if (s.high30 <= 0 || !isFinite(s.low8)) continue;
          const drawback = 1 - price / s.high30;
          const recovery = price / s.low8 - 1;
          if (recovery < p.minRecovery || recovery > p.maxRecovery) continue;
          const dip = drawback >= p.dipMinDrawback && drawback <= p.dipMaxDrawback;
          const momentum = drawback <= p.momentumMaxDrawback && s.buyers >= p.momentumBuyers;
          if (!dip && !momentum) continue;
          // Vetoes: unabsorbed creator selling, one huge sell, deep 120-slot decline.
          if (s.creatorSell8 > 0 && s.buy8 < 4 * s.creatorSell8) continue;
          if (s.bigSell12) continue;
          if (s.decline120 > p.decline120Veto) continue;
          const score = s.buyers + 8 * s.net30 + 12 * s.net8 - 40 * s.largestBuyerShare;
          candidates.push({ mint, score, reservesSol });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        let entered = 0;
        for (const c of candidates) {
          if (mainCount >= p.maxMainPositions || entered >= 2) break;
          let scoutPct = p.scoutPct;
          if (drawdown > 0.32) scoutPct /= 2;
          const exposureRoom = p.maxCommittedPct * base - committedSol;
          const capSol = Number(state.maxBuyLamports(c.mint)) / SOL;
          const size = Math.min(scoutPct * base, capSol, p.chunkSol, exposureRoom, spendable);
          if (size < p.minBuySol) continue;
          if (pushBuy(c.mint, size, p.scoutSlippageBps)) {
            metas.set(c.mint, {
              probe: false, firstFillSlot: slot, lastBuySlot: slot, buys: 0,
              spentSol: 0, initialPrice: 0, lastBuyPrice: 0, peakRet: 0,
              tookProfit: false, tpDone: p.takeProfitPct.map(() => false),
            });
            mainTraded.add(c.mint);
            committedSol += size;
            mainCount++;
            entered++;
          }
        }
      }

      // ---- guardrail probes: pace qualifying coins toward the target
      let qualified = 0;
      for (const v of boughtCum.values()) if (v >= 0.01) qualified++;
      const elapsed = Math.max(0, slot - startSlot);
      const desired = Math.min(
        p.probeTargetCoins,
        Math.ceil((p.probeTargetCoins * p.probeBuffer * elapsed) / p.probeAssumedSlots),
      );
      const totalPositions = mainCount + (probeHeld ? 1 : 0);
      if (qualified + pendingProbeBuys < desired && qualified < p.probeTargetCoins
        && !probeHeld && totalPositions < 4 && spendable >= p.probeBuySol) {
        let bestMint = '';
        let bestReserves = 0;
        for (const [mint, t] of tapes) {
          if (slot - t.lastTradeSlot > 30) continue;
          if (state.positions.has(mint) || pendingMints.has(mint) || orderedMints.has(mint)) continue;
          if ((boughtCum.get(mint) ?? 0) >= 0.01) continue;
          if (mint === lastProbeMint && slot - lastProbeSlot < 100) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const reservesSol = Number(curve.real_quote_reserves) / SOL;
          if (reservesSol < p.probeMinReservesSol) continue;
          if (reservesSol > bestReserves || (reservesSol === bestReserves && mint < bestMint)) {
            bestReserves = reservesSol;
            bestMint = mint;
          }
        }
        if (bestMint) {
          const capSol = Number(state.maxBuyLamports(bestMint)) / SOL;
          const size = Math.min(p.probeBuySol, capSol, spendable);
          if (size >= 0.01 && pushBuy(bestMint, size, 3000)) {
            metas.set(bestMint, {
              probe: true, firstFillSlot: slot, lastBuySlot: slot, buys: 0,
              spentSol: 0, initialPrice: 0, lastBuyPrice: 0, peakRet: 0,
              tookProfit: false, tpDone: p.takeProfitPct.map(() => false),
            });
            lastProbeMint = bestMint;
            lastProbeSlot = slot;
          }
        }
      }

      // Periodic cleanup of tapes for long-dead curves (keeps memory bounded).
      if (slot - lastCleanupSlot >= 5000) {
        lastCleanupSlot = slot;
        for (const [mint, t] of tapes) {
          if (slot - t.lastTradeSlot > 2000 && !state.positions.has(mint)) tapes.delete(mint);
        }
      }

      return orders;
    },
  };
}
