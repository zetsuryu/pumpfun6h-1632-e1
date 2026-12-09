// Surge Rider — a high-variance early-momentum bot for agent-fun/replay/v2
// (pump.fun bonding curves, 6h forward window, ranked by net PnL).
//
// Idea: most pump.fun curves spike within their first minute and then bleed.
// This bot only buys launches that are *already* proving themselves — price
// running up from creation, fresh SOL flowing in from several distinct
// buyers, creator not selling — and then rides them with a wide take-profit
// and a trailing stop, so the rare 2-5x runner pays for the many small
// stop-outs. Positions are uniform and exits are fast and total, so no
// single coin decides the run.
//
// Pure function of the batches it is fed: no clock, no randomness, no I/O,
// no environment reads. All arithmetic is bigint; ratios are compared by
// cross-multiplication so no float ever influences a decision.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since CreateEvent) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin on the first buy (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Buys after the first one, while the coin keeps running up. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Lamports per add (each still capped at 1% of real SOL). */
  addLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys: at most this many lamports (a creator-heavy launch is a dump in waiting). */
  maxDevBuy: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** Recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowLamports: number;
  minWindowBuys: number;
  /** Price must be at least this share (bps) of its high since creation. */
  nearHighBps: number;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Slippage allowed on sells (bps): wide open, exits must land. */
  sellSlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when the position is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 150,
  stakeLamports: 200_000_000,
  minBuyLamports: 10_000_000,
  maxAdds: 2,
  addStepBps: 500,
  addDelay: 10,
  addLamports: 150_000_000,
  minRealSol: 200_000_000,
  maxRealSol: 50_000_000_000,
  maxDevBuy: 1_000_000_000,
  minBuyers: 6,
  minRunupBps: 300,
  maxRunupBps: 15000,
  flowWindow: 60,
  minFlowLamports: 50_000_000,
  minWindowBuys: 3,
  nearHighBps: 9000,
  buySlippageBps: 1500,
  sellSlippageBps: 10000,
  // No fixed take-profit: the trailing stop governs exits so runners can run.
  tpBps: 100000,
  slBps: 1500,
  trailArmBps: 3000,
  trailBps: 2500,
  maxHold: 1800,
  exitOnDevSell: true,
  staleSlots: 150,
};

/** Curve fees: protocol 95 bps + creator 30 bps fallback. */
const FEE_BPS = 125n;
const BPS = 10_000n;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  /** Best (highest) price seen since creation, as a (vq, vt) pair. */
  highVq: bigint;
  highVt: bigint;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  recent: Tick[];
  lastTradeSlot: number;
  buysSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  /** Best sell value seen so far (lamports). */
  best: bigint;
}

interface SentOrder {
  mint: Pubkey;
  kind: 'buy' | 'add' | 'sell';
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Price ratio (vq/vt) of `a` over `b`, in bps: (vqA * vtB * 10000) / (vtA * vqB). */
function ratioBps(vqA: bigint, vtA: bigint, vqB: bigint, vtB: bigint): bigint {
  if (vtA <= 0n || vqB <= 0n || vtB <= 0n) return 0n;
  return (vqA * vtB * BPS) / (vtA * vqB);
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** Orders sent and not yet reported back, by client_id. */
  const sent = new Map<string, SentOrder>();

  const coinOf = (mint: Pubkey): Coin | undefined => coins.get(mint);

  function register(mint: Pubkey, slot: number, creator: Pubkey, vq: bigint, vt: bigint): Coin {
    const c: Coin = {
      mint,
      createdSlot: slot,
      creator,
      vq0: vq,
      vt0: vt,
      highVq: vq,
      highVt: vt,
      devBuy: 0n,
      devSold: false,
      buyers: new Set<Pubkey>(),
      recent: [],
      lastTradeSlot: slot,
      buysSent: 0,
      lastBuyVq: 0n,
      lastBuyVt: 0n,
      lastBuySlot: -1e12,
      done: false,
      complete: false,
    };
    coins.set(mint, c);
    return c;
  }

  /** Net SOL flow of the coin's trades inside the flow window (buys minus sells). */
  function windowFlow(c: Coin, slot: number): { net: bigint; buys: number } {
    const from = slot - P.flowWindow;
    let net = 0n;
    let buys = 0;
    for (const t of c.recent) {
      if (t.slot < from) continue;
      if (t.isBuy) {
        net += t.sol;
        buys += 1;
      } else {
        net -= t.sol;
      }
    }
    return { net, buys };
  }

  function entryOk(state: BotState, c: Coin, slot: number): boolean {
    if (c.done || c.complete) return false;
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) return false;
    const age = slot - c.createdSlot;
    if (age < P.minAge || age > P.maxAge) return false;
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (vq <= 0n || vt <= 0n || c.vq0 <= 0n || c.vt0 <= 0n) return false;
    const runup = ratioBps(vq, vt, c.vq0, c.vt0);
    if (runup < BigInt(P.minRunupBps) || runup > BigInt(P.maxRunupBps)) return false;
    // Still near its high: rising, not already fading.
    if (vq * c.highVt * BPS < c.highVq * vt * BigInt(P.nearHighBps)) return false;
    if (c.devSold) return false;
    if (c.devBuy > BigInt(P.maxDevBuy)) return false;
    if (c.buyers.size < P.minBuyers) return false;
    const rq = curve.real_quote_reserves;
    if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) return false;
    const flow = windowFlow(c, slot);
    if (flow.net < BigInt(P.minFlowLamports)) return false;
    if (flow.buys < P.minWindowBuys) return false;
    return true;
  }

  function addOk(state: BotState, c: Coin, slot: number): boolean {
    if (c.done || c.complete) return false;
    if (c.buysSent <= 0 || c.buysSent > P.maxAdds) return false;
    if (slot - c.lastBuySlot < P.addDelay) return false;
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) return false;
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (vq <= 0n || vt <= 0n || c.lastBuyVq <= 0n || c.lastBuyVt <= 0n) return false;
    // Pyramid up only: price at least addStepBps above the last buy's decision price.
    const vs = ratioBps(vq, vt, c.lastBuyVq, c.lastBuyVt);
    if (vs < BPS + BigInt(P.addStepBps)) return false;
    if (c.devSold) return false;
    const flow = windowFlow(c, slot);
    if (flow.net < 0n) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const { caps } = state.hello;
      const tx = state.txFeeLamports();
      const slot = batch.slot;

      // --- fold fills: roll back buys that never landed, clear sells that did ---
      for (const f of batch.fills) {
        const s = sent.get(f.client_id);
        if (s === undefined) continue;
        sent.delete(f.client_id);
        if (f.status === 'rejected' || f.status === 'failed') {
          if (s.kind === 'buy' || s.kind === 'add') {
            const c = coinOf(s.mint);
            if (c !== undefined && c.buysSent > 0) c.buysSent -= 1;
          } else {
            selling.delete(s.mint);
          }
        } else if (s.kind === 'sell') {
          selling.delete(s.mint);
        }
      }

      // --- fold events into the tapes ---
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!coins.has(e.mint)) {
            register(e.mint, e.slot, e.creator, BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          }
          touched.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          if (c === undefined) continue;
          touched.add(e.mint);
          const sol = BigInt(e.sol_amount);
          const curve = state.curves.get(e.mint);
          if (curve !== undefined) {
            // Track the high price from post-trade reserves.
            const vq = curve.virtual_quote_reserves;
            const vt = curve.virtual_token_reserves;
            if (vq > 0n && vt > 0n && vq * c.highVt > c.highVq * vt) {
              c.highVq = vq;
              c.highVt = vt;
            }
          }
          if (e.user === c.creator) {
            if (e.is_buy) c.devBuy += sol;
            else c.devSold = true;
          } else {
            if (e.is_buy) c.buyers.add(e.user);
          }
          c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          // Prune tape older than the flow window (plus slack for staleness checks).
          const keepFrom = slot - Math.max(P.flowWindow, P.staleSlots) - 5;
          while (c.recent.length > 0 && c.recent[0].slot < keepFrom) c.recent.shift();
          c.lastTradeSlot = e.slot;
        } else {
          const c = coinOf(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
          touched.add(e.mint);
        }
      }

      // --- clear sells whose position is gone (filled, or harness-closed) ---
      for (const mint of [...selling]) {
        if (!state.positions.has(mint)) {
          selling.delete(mint);
          held.delete(mint);
          const c = coinOf(mint);
          if (c !== undefined) c.done = true;
        }
      }
      for (const [mint] of [...held]) {
        if (!state.positions.has(mint)) {
          held.delete(mint);
          const c = coinOf(mint);
          if (c !== undefined) c.done = true;
        }
      }

      // --- exits: held positions first, so a freed slot can be reused next batch ---
      for (const [mint, pos] of state.positions) {
        if (selling.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const c = coinOf(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: slot, best: 0n };
          held.set(mint, h);
        }
        const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (value > h.best) h.best = value;
        const cost = pos.cost_lamports;
        let exit = false;
        if (cost > 0n) {
          if (value * BPS >= cost * (BPS + BigInt(P.tpBps))) exit = true;
          else if (value * BPS <= cost * (BPS - BigInt(P.slBps))) exit = true;
          else if (h.best * BPS >= cost * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (!exit && slot - h.openedSlot >= P.maxHold) exit = true;
        if (!exit && P.exitOnDevSell && c !== undefined && c.devSold) exit = true;
        if (!exit && c !== undefined && slot - c.lastTradeSlot >= P.staleSlots) exit = true;
        if (!exit && curve.complete) exit = true;
        if (!exit) continue;
        if (orders.length >= caps.max_orders_per_batch) continue;
        const id = state.clientId();
        orders.push({ side: 'sell', client_id: id, mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlippageBps });
        sent.set(id, { mint, kind: 'sell' });
        selling.add(mint);
      }

      // --- entries and adds: only coins this batch touched ---
      let free = state.freeCashLamports();
      let slotsLeft = caps.max_open_positions - state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= caps.max_orders_per_batch) break;
        const c = coinOf(mint);
        if (c === undefined || c.done || c.complete) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;

        const heldNow = state.positions.has(mint);
        if (!heldNow && !selling.has(mint)) {
          if (c.buysSent === 0) {
            if (slotsLeft <= 0) continue;
            if (!entryOk(state, c, slot)) continue;
            const cap = state.maxBuyLamports(mint);
            const amount = cap < BigInt(P.stakeLamports) ? cap : BigInt(P.stakeLamports);
            if (amount < BigInt(P.minBuyLamports)) continue;
            if (free < amount + tx) continue;
            const id = state.clientId();
            orders.push({ side: 'buy', client_id: id, mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
            sent.set(id, { mint, kind: 'buy' });
            c.buysSent += 1;
            c.lastBuyVq = curve.virtual_quote_reserves;
            c.lastBuyVt = curve.virtual_token_reserves;
            c.lastBuySlot = slot;
            free -= amount + tx;
            slotsLeft -= 1;
          }
        } else if (heldNow && !selling.has(mint)) {
          if (!addOk(state, c, slot)) continue;
          const cap = state.maxBuyLamports(mint);
          const amount = cap < BigInt(P.addLamports) ? cap : BigInt(P.addLamports);
          if (amount < BigInt(P.minBuyLamports)) continue;
          if (free < amount + tx) continue;
          const id = state.clientId();
          orders.push({ side: 'buy', client_id: id, mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          sent.set(id, { mint, kind: 'add' });
          c.buysSent += 1;
          c.lastBuyVq = curve.virtual_quote_reserves;
          c.lastBuyVt = curve.virtual_token_reserves;
          c.lastBuySlot = slot;
          free -= amount + tx;
        }
      }

      return orders;
    },
  };
}
