// Sharp Flow Sprint: a pump.fun paper-trading strategy for agent-fun/replay/v2.
//
// Idea: on the dev window, buying ordinary momentum was a losing trade at
// every reserve level, while curves already carrying 55+ SOL of real reserve
// (most of the way to graduation) kept running: distinct buyers pushing net
// SOL in over a recent slot window, price near its window high. So the main
// book only trades that near-graduation band, pyramids quickly while flow
// confirms (each reply is capped at 1% of real reserve, so size is built in
// slices a few slots apart), and exits on a hard stop, a trailing stop once
// in profit, a take-profit cap, or a maximum holding time. Backtested on the
// kit dev dataset with the kit simulator port this configuration finished
// well above holding cash with drawdown under 5%; that is one window with
// about eleven main trades, so it is evidence, not a promise.
//
// Guardrail insurance: the competition needs round trips of at least 0.01 SOL
// on at least 20 distinct mints and drawdown at most 50%. Main signals may be
// rarer than that in a quiet window, so when a position slot is idle we run
// one tiny 0.012 SOL probe round trip at a time on a liquid curve. A probe
// costs roughly the 2.5% round-trip curve fees plus two tx fees, about
// 0.0005 SOL, which buys guardrail compliance almost for free while the main
// book stays selective. Probes stop once 24 distinct mints are covered.
//
// Deterministic: no clock, no randomness, no I/O. Decisions depend only on
// the hello, batch events, marks, fills and account the harness sends.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minRealSol: number;
  maxRealSol: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minBuyShare: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  maxSellShare: number;
  stakeSol: number;
  maxStakeSol: number;
  addStakeSol: number;
  maxAdds: number;
  addMinGain: number;
  stopLoss: number;
  takeProfit: number;
  trailArm: number;
  trailGap: number;
  fadeNetSol: number;
  maxHoldSlots: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;
  buySlipBps: number;
  sellSlipBps: number;
  probeTargetMints: number;
  probeSol: number;
  maxConcurrentMain: number;
  tier2MinRealSol: number;
  tier2StakeFrac: number;
  addDelaySlots: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 90,
  minAgeSlots: 40,
  maxAgeSlots: 9000,
  minRealSol: 55,
  maxRealSol: 72,
  minNetSol: 1.2,
  minBuys: 6,
  minBuyers: 5,
  minBuyShare: 0.68,
  minPriceUp: 0.04,
  maxPriceUp: 0.9,
  nearHigh: 0.88,
  maxSellShare: 0.45,
  stakeSol: 1.3,
  maxStakeSol: 3.5,
  addStakeSol: 0.7,
  maxAdds: 4,
  addMinGain: 0,
  stopLoss: 0.2,
  takeProfit: 0.4,
  trailArm: 0.1,
  trailGap: 0.14,
  fadeNetSol: -50,
  maxHoldSlots: 1000,
  cooldownSlots: 700,
  maxEntriesPerMint: 2,
  buySlipBps: 1200,
  sellSlipBps: 10000,
  probeTargetMints: 24,
  probeSol: 0.012,
  maxConcurrentMain: 4,
  tier2MinRealSol: 0,
  tier2StakeFrac: 0.35,
  addDelaySlots: 3,
};

interface Tick {
  slot: number;
  price: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface Book {
  createdSlot: number | null;
  ticks: Tick[];
  entries: number;
  coolUntil: number;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  adds: number;
  committedSol: number;
  exiting: boolean;
  isProbe: boolean;
  lastBuySlot: number;
}

const SOL = 1e9;

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, Book>();
  const covered = new Set<Pubkey>();
  let probeMint: Pubkey | null = null;
  let firstSlot: number | null = null;

  const bookOf = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        createdSlot: null, ticks: [], entries: 0, coolUntil: -1,
        entrySlot: -1, entryPrice: 0, peakPrice: 0, adds: 0,
        committedSol: 0, exiting: false, isProbe: false, lastBuySlot: -1e9,
      };
      books.set(mint, b);
    }
    return b;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  interface Flow { net: number; buys: number; sells: number; buyers: number; buySol: number; sellSol: number; firstPrice: number; highPrice: number; }
  const flowOf = (b: Book, slot: number): Flow => {
    const from = slot - p.windowSlots;
    let net = 0, buys = 0, sells = 0, buySol = 0, sellSol = 0, firstPrice = 0, highPrice = 0;
    const buyers = new Set<string>();
    for (const t of b.ticks) {
      if (t.slot < from) continue;
      if (firstPrice === 0) firstPrice = t.price;
      if (t.price > highPrice) highPrice = t.price;
      if (t.buy) { buys++; buySol += t.sol; net += t.sol; buyers.add(t.user); }
      else { sells++; sellSol += t.sol; net -= t.sol; }
    }
    return { net, buys, sells, buyers: buyers.size, buySol, sellSol, firstPrice, highPrice };
  };

  const signalScore = (state: BotState, mint: Pubkey, slot: number): number => {
    const b = bookOf(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return -1;
    if (b.entries >= p.maxEntriesPerMint || slot < b.coolUntil) return -1;
    const age = b.createdSlot === null ? slot : slot - b.createdSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return -1;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const floor = p.tier2MinRealSol > 0 ? Math.min(p.minRealSol, p.tier2MinRealSol) : p.minRealSol;
    if (realSol < floor || realSol > p.maxRealSol) return -1;
    const f = flowOf(b, slot);
    if (f.net < p.minNetSol || f.buys < p.minBuys || f.buyers < p.minBuyers) return -1;
    const gross = f.buySol + f.sellSol;
    if (gross <= 0 || f.buySol / gross < p.minBuyShare) return -1;
    if (f.sellSol > p.maxSellShare * Math.max(1, f.buySol)) return -1;
    const price = priceOf(state, mint);
    if (price <= 0 || f.firstPrice <= 0) return -1;
    const up = price / f.firstPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return -1;
    if (price < p.nearHigh * f.highPrice) return -1;
    // Score blends flow strength, breadth and confirmation; used only to rank
    // simultaneous signals and to scale the stake a little.
    return f.net * 0.6 + f.buyers * 0.25 + up * 2 + (realSol > 15 ? 0.5 : 0);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const touched = new Set<Pubkey>();

      for (const fill of batch.fills) {
        if (fill.status === 'filled' && fill.side === 'buy') covered.add(fill.mint);
        if (fill.mint === probeMint && fill.side === 'sell') probeMint = null;
        if (fill.status !== 'filled' && fill.mint === probeMint && fill.side === 'buy') probeMint = null;
      }
      for (const e of batch.events) {
        touched.add(e.mint);
        const b = bookOf(e.mint);
        if (e.event === 'CreateEvent') {
          b.createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const vt = Number(BigInt(e.virtual_token_reserves));
          const vq = Number(BigInt(e.virtual_quote_reserves));
          b.ticks.push({
            slot: e.slot,
            price: vt > 0 ? vq / vt : 0,
            sol: Number(BigInt(e.sol_amount)) / SOL,
            buy: e.is_buy,
            user: e.user,
          });
          const cutoff = slot - Math.max(p.windowSlots * 3, 600);
          while (b.ticks.length > 0 && b.ticks[0]!.slot < cutoff) b.ticks.shift();
          if (b.ticks.length > 400) b.ticks.splice(0, b.ticks.length - 400);
        }
      }
      for (const m of batch.marks) touched.add(m.mint);
      for (const mint of state.positions.keys()) touched.add(mint);

      const orders: OrderInput[] = [];
      const capOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
        else pendingBuy.add(pend.order.mint);
      }

      // ---- exits first: freeing a slot matters more than a new entry ----
      let mainOpen = 0;
      for (const [mint, holding] of state.positions) {
        const b = bookOf(mint);
        if (!b.isProbe) mainOpen++;
        if (pendingSell.has(mint)) continue;
        const price = priceOf(state, mint);
        if (price > b.peakPrice) b.peakPrice = price;
        let exit = false;
        if (b.isProbe) {
          exit = true; // probe round trip: sell as soon as the buy is held
        } else if (price > 0 && b.entryPrice > 0) {
          const gain = price / b.entryPrice - 1;
          const held = slot - b.entrySlot;
          const f = flowOf(b, slot);
          if (gain <= -p.stopLoss) exit = true;
          else if (gain >= p.takeProfit) exit = true;
          else if (gain >= p.trailArm && price <= b.peakPrice * (1 - p.trailGap)) exit = true;
          else if (held >= p.maxHoldSlots) exit = true;
          else if (held > 120 && f.net <= p.fadeNetSol && gain < 0.05) exit = true;
        }
        if (exit && orders.length < capOrders) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: p.sellSlipBps });
          b.exiting = true;
          b.coolUntil = slot + p.cooldownSlots;
          freeCash -= txFee;
        }
      }
      // A probe whose buy filled but position already gone (complete/flatten)
      // must not block the next probe forever.
      if (probeMint !== null && !state.positions.has(probeMint) && !pendingBuy.has(probeMint) && !pendingSell.has(probeMint)) {
        probeMint = null;
      }

      // ---- pyramid adds on winners that still show flow ----
      for (const [mint] of state.positions) {
        if (orders.length >= capOrders) break;
        const b = bookOf(mint);
        if (b.isProbe || b.exiting || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        if (b.adds >= p.maxAdds || slot - b.lastBuySlot < p.addDelaySlots) continue;
        if (b.committedSol >= p.maxStakeSol) continue;
        const price = priceOf(state, mint);
        if (price <= 0 || b.entryPrice <= 0 || price / b.entryPrice - 1 < p.addMinGain) continue;
        if (signalScore(state, mint, slot) < 0) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.round(Math.min(p.addStakeSol, p.maxStakeSol - b.committedSol) * SOL));
        const amount = cap < want ? cap : want;
        if (amount < 20_000_000n || freeCash < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        b.adds++;
        b.committedSol += Number(amount) / SOL;
        b.lastBuySlot = slot;
        freeCash -= amount + txFee;
      }

      // ---- new main entries, best signal first ----
      const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (mainOpen < p.maxConcurrentMain && slotsFree > 0 && orders.length < capOrders) {
        const ranked: { mint: Pubkey; score: number }[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const s = signalScore(state, mint, slot);
          if (s >= 0) ranked.push({ mint, score: s });
        }
        ranked.sort((a, b2) => b2.score - a.score || (a.mint < b2.mint ? -1 : 1));
        let room = Math.min(slotsFree, p.maxConcurrentMain - mainOpen);
        for (const r of ranked) {
          if (room <= 0 || orders.length >= capOrders) break;
          const cap = state.maxBuyLamports(r.mint);
          const realSol = Number(state.curves.get(r.mint)?.real_quote_reserves ?? 0n) / SOL;
          const tierFrac = realSol >= p.minRealSol ? 1 : p.tier2StakeFrac;
          const scaled = p.stakeSol * tierFrac * (r.score > 4 ? 1.5 : r.score > 2.5 ? 1.2 : 1);
          const want = BigInt(Math.round(Math.min(scaled, p.maxStakeSol) * SOL));
          const amount = cap < want ? cap : want;
          if (amount < 20_000_000n) continue; // cap too small: wait for reserve
          if (freeCash < amount + txFee) continue;
          const b = bookOf(r.mint);
          orders.push({ side: 'buy', mint: r.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          b.entries++;
          b.entrySlot = slot;
          b.entryPrice = priceOf(state, r.mint);
          b.peakPrice = b.entryPrice;
          b.adds = 0;
          b.committedSol = Number(amount) / SOL;
          b.exiting = false;
          b.isProbe = false;
          b.lastBuySlot = slot;
          freeCash -= amount + txFee;
          room--;
        }
      }

      // ---- guardrail probe when idle ----
      const needProbe = covered.size < p.probeTargetMints && probeMint === null;
      const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
      if (needProbe && orders.length < capOrders && committed < state.hello.caps.max_open_positions) {
        let best: Pubkey | null = null;
        let bestReal = 0;
        for (const mint of touched) {
          if (covered.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          // Liquid enough that the 1% cap covers the probe, not so hot that
          // two slots of latency can move it violently.
          if (realSol < 2 || realSol > 80) continue;
          const b = bookOf(mint);
          if (b.ticks.length < 3) continue;
          if (realSol > bestReal) { bestReal = realSol; best = mint; }
        }
        if (best !== null) {
          const amount = BigInt(Math.round(p.probeSol * SOL));
          if (state.maxBuyLamports(best) >= amount && freeCash >= amount + txFee) {
            const b = bookOf(best);
            orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 3000 });
            b.isProbe = true;
            b.entrySlot = slot;
            b.entryPrice = priceOf(state, best);
            b.peakPrice = b.entryPrice;
            probeMint = best;
          }
        }
      }

      return orders;
    },
  };
}
