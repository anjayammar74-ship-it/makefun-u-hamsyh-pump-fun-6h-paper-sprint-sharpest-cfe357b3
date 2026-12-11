// Undertow — a dip-reclaim bounce bot for the pump.fun replay (agent-fun/replay/v2).
//
// Idea (written from scratch for this bounty): most pump.fun curves spike, dump, and
// then either die or bounce once. Chasing the spike (momentum breakout) pays for the
// entry after the move is mostly over; buying the dip blind catches falling knives.
// Undertow waits for BOTH halves of the bounce to show in the tape before it buys:
//
//   1. a real dip: inside the last dipWindow slots the price fell at least dipPct
//      from the window high down to the window low; and
//   2. a reclaim: the price has since climbed at least reclaimPct off that low on
//      fresh buying (net inflow, several buys, several distinct buyers, no single
//      wallet dominating the rebound), while still sitting below the old high
//      (maxBelowHigh) — the bounce is alive but the top is not being chased.
//
// One buy per position, no pyramiding: a bounce either works quickly or it does not.
// A position is sold whole on the first of: take-profit, stop-loss, a fade (net SOL
// turns negative over the fade window), or a time limit (forgiven while the position
// is up at least holdIfUp).
//
// Guardrail probes keep the run above the minimum bar (round trips of >= 0.01 SOL on
// >= 20 coins): when the bot's own fills or coins lag a pace set in block time, it
// buys probeSol of a liquid, recently traded curve and sells it as soon as it lands.
//
// Deterministic by construction: no clock, no randomness, no environment; iteration
// only over insertion-ordered maps fed by the batch stream. All prices are scaled
// integers (virtual_quote_reserves * SCALE / virtual_token_reserves); comparisons are
// done in basis points so no floating point ever decides an order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

export interface Params {
  /** Dip lookback in slots (high and low are taken inside it). */
  dipWindow: number;
  /** Price must have fallen at least this share from the window high to the low. */
  dipPct: number;
  /** Price must have climbed at least this share off the window low. */
  reclaimPct: number;
  /** Price now must still be at most this share of the window high. */
  maxBelowHigh: number;
  /** Rebound lookback in slots (fresh buying is measured inside it). */
  reboundWindow: number;
  /** Net buy SOL (buys minus sells) over the rebound window. */
  minReboundNetSol: number;
  /** Buy trades in the rebound window. */
  minReboundBuys: number;
  /** Distinct buying wallets in the rebound window. */
  minReboundBuyers: number;
  /** Largest single wallet's share of the rebound window's buy SOL (bps). */
  maxBuyerShareBps: number;
  /** Fewest trades in the dip window for the signal to count. */
  minWindowTrades: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL to put into one position. */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits, as shares of cost. */
  takeProfit: number;
  stopLoss: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit after this many slots held (unless up holdIfUp). */
  maxHold: number;
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most bounce positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /**
   * Guardrail pacing: the run must end with round trips of >= 0.01 SOL on at least
   * 20 coins. When the bot's own fills or coins lag targetFills / targetCoins scaled
   * by the share of paceSecs elapsed (block time since the first batch), it opens
   * tiny probe round trips (buy probeSol, sell it all as soon as the buy lands)
   * until it is back on pace.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

// Tuned settings, chosen on the dev window with tools/sweep.ts (4 fail keys per
// cell, preferring flat regions over single best cells). Path: defaults
// -0.503 -> TP 0.3 / fade 1 -> +0.110; + stake 0.3 -> combo -0.109; + minAge
// 1500 / dip 0.45 / reclaim 0.08 -> -0.017; dip 0.35 alone +0.111 (exBest
// +0.059, ex2 +0.008) -> final combo +0.172, mean +0.175 at minReboundNetSol
// 2.5. Flat neighbours: dipPct 0.3-0.35, minAge 1000-1500, minReboundNetSol
// 1.5-2.5, takeProfit 0.25-0.3. Stop-loss never binds (gaps jump past it);
// the fade exit and the small 0.2 SOL stake are what cap the gap losses.
export const DEFAULT_PARAMS: Params = {
  dipWindow: 60,
  dipPct: 0.35,
  reclaimPct: 0.05,
  maxBelowHigh: 0.85,
  reboundWindow: 12,
  minReboundNetSol: 2.5,
  minReboundBuys: 3,
  minReboundBuyers: 3,
  maxBuyerShareBps: 6000,
  minWindowTrades: 8,
  minRqSol: 25,
  maxRqSol: 90,
  minAge: 1200,
  stakeSol: 0.2,
  minBuySol: 0.01,
  buySlipBps: 1500,
  takeProfit: 0.3,
  stopLoss: 0.2,
  fadeWindow: 16,
  fadeNetSol: 2,
  maxHold: 800,
  holdIfUp: 0.15,
  cooldown: 600,
  maxEntries: 2,
  maxMain: 4,
  maxExposureSol: 4,
  targetCoins: 21,
  targetFills: 60,
  paceSecs: 14400,
  probeSol: 0.01,
  maxProbes: 40,
};

const SCALE = 1_000_000_000n;
const BPS = 10_000n;

const solToLamports = (sol: number): bigint => BigInt(Math.round(sol * 1e9));
const lamportsToSol = (lamports: bigint): number => Number(lamports) / 1e9;
/** (a / b) in basis points, as a bigint. */
const ratioBps = (a: bigint, b: bigint): bigint => (b === 0n ? 0n : (a * BPS) / b);

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  price: bigint;
}

interface PosInfo {
  enteredSlot: number;
  probe: boolean;
}

function priceOf(vq: bigint, vt: bigint): bigint {
  return vt === 0n ? 0n : (vq * SCALE) / vt;
}

export function createStrategy(p: Params): Bot {
  // Per-curve tape, in first-seen order. Trimmed every batch to the last few hundred
  // slots so memory stays bounded over a 24h window.
  const tapes = new Map<Pubkey, TapeTrade[]>();
  // Open positions we track, by mint: entry slot (for maxHold) and probe flag.
  const tracked = new Map<Pubkey, PosInfo>();
  // Per-curve entry counts and last-exit slots (cooldown).
  const entries = new Map<Pubkey, number>();
  const lastExit = new Map<Pubkey, number>();
  // Guardrail pacing.
  let fills = 0;
  let probeCount = 0;
  let firstBlockTime = 0;
  let started = false;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = state.slot;
      const orders: OrderInput[] = [];

      // --- fold this batch's trades into the tapes ---------------------------
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const tape = tapes.get(e.mint) ?? [];
        tape.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: BigInt(e.sol_amount),
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        tapes.set(e.mint, tape);
      }
      // Count fills (for pacing) from the batch's own fill report.
      fills += batch.fills.filter((f) => f.status === 'filled').length;

      // --- exits first --------------------------------------------------------
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }
      for (const [mint, holding] of state.positions) {
        if (pendingSell.has(mint)) continue; // a sell for this mint is already in flight
        const info = tracked.get(mint);
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const value = (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
        const cost = holding.cost_lamports;
        if (cost === 0n) continue;
        const ratio = ratioBps(value, cost);
        const tp = BPS + BigInt(Math.round(p.takeProfit * 10000));
        const sl = BPS - BigInt(Math.round(p.stopLoss * 10000));
        let exit = false;
        if (info !== undefined && info.probe) {
          // Probes leave as soon as the buy has landed (this batch shows the tokens).
          exit = true;
        } else if (ratio >= tp || ratio <= sl) {
          exit = true;
        } else if (info !== undefined && slot - info.enteredSlot > p.maxHold && ratio < BPS + BigInt(Math.round(p.holdIfUp * 10000))) {
          exit = true;
        } else {
          // Fade: net SOL over the fade window turned negative enough.
          const tape = tapes.get(mint) ?? [];
          let net = 0n;
          for (let i = tape.length - 1; i >= 0; i--) {
            const t = tape[i]!;
            if (slot - t.slot > p.fadeWindow) break;
            net += t.buy ? t.sol : -t.sol;
          }
          if (net < -solToLamports(p.fadeNetSol)) exit = true;
        }
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
          // NOTE: tracked is NOT deleted here on purpose. The sell can fail (a
          // failed tx leaves the tokens in place); the drop-bookkeeping below
          // removes the entry only once the position is really gone, so a failed
          // sell is retried on the next batch instead of stranding the position.
          lastExit.set(mint, slot);
        }
      }

      // --- drop bookkeeping for positions the harness closed ------------------
      // (only when no buy for the mint is still in flight: a buy fills 2 slots
      // after it is decided, and the tracked entry must survive until then, or
      // the probe exit and maxHold would never see the position.)
      const pendingBuy = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') pendingBuy.add(po.order.mint);
      }
      for (const mint of [...tracked.keys()]) {
        if (!state.positions.has(mint) && !pendingBuy.has(mint)) tracked.delete(mint);
      }

      // --- entries ------------------------------------------------------------
      const openMain = [...tracked.values()].filter((t) => !t.probe).length;
      const committed = state.committedPositionCount();
      const capPositions = state.hello.caps.max_open_positions;
      let exposure = 0n;
      for (const h of state.positions.values()) exposure += h.cost_lamports;
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') exposure += BigInt(po.order.quote_lamports);
      }

      if (openMain < p.maxMain && committed < capPositions && exposure < solToLamports(p.maxExposureSol)) {
        for (const [mint, curve] of state.curves) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (curve.complete || curve.created_slot === null) continue;
          if (state.positions.has(mint)) continue;
          if ([...state.pending.values()].some((po) => po.order.mint === mint && po.order.side === 'buy')) continue;
          if (slot - curve.created_slot < p.minAge) continue;
          const rqSol = lamportsToSol(curve.real_quote_reserves);
          if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
          if ((entries.get(mint) ?? 0) >= p.maxEntries) continue;
          const last = lastExit.get(mint);
          if (last !== undefined && slot - last < p.cooldown) continue;

          const tape = tapes.get(mint) ?? [];
          const signal = bounceSignal(tape, slot, p);
          if (!signal) continue;

          const cap = state.maxBuyLamports(mint);
          let stake = solToLamports(p.stakeSol);
          if (stake > cap) stake = cap;
          const free = state.freeCashLamports() - state.txFeeLamports();
          if (stake > free) stake = free;
          const room = solToLamports(p.maxExposureSol) - exposure;
          if (stake > room) stake = room;
          if (stake < solToLamports(p.minBuySol)) continue;

          orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: p.buySlipBps });
          tracked.set(mint, { enteredSlot: slot, probe: false });
          entries.set(mint, (entries.get(mint) ?? 0) + 1);
          exposure += stake;
          if ([...tracked.values()].filter((t) => !t.probe).length >= p.maxMain) break;
        }
      }

      // --- guardrail probes ---------------------------------------------------
      const blockTime = batch.events.length > 0 ? (batch.events[0]!.block_time ?? 0) : 0;
      if (!started && blockTime > 0) {
        started = true;
        firstBlockTime = blockTime;
      }
      if (started && probeCount < p.maxProbes && committed + orders.filter((o) => o.side === 'buy').length < capPositions) {
        const elapsed = Math.max(0, blockTime - firstBlockTime);
        const share = Math.min(1, elapsed / p.paceSecs);
        const wantFills = Math.ceil(p.targetFills * share);
        // Coins with a filled buy so far: approximate from our own entry counts.
        const coins = entries.size + probeCount;
        if (fills < wantFills || coins < Math.ceil(p.targetCoins * share)) {
          // Most liquid recently traded curve that is not already held/pending.
          let best: Pubkey | null = null;
          let bestRq = 0n;
          for (const [mint, curve] of state.curves) {
            if (curve.complete || state.positions.has(mint)) continue;
            if ([...state.pending.values()].some((po) => po.order.mint === mint)) continue;
            const tape = tapes.get(mint);
            if (tape === undefined || tape.length === 0) continue;
            if (slot - tape[tape.length - 1]!.slot > 30) continue;
            if (curve.real_quote_reserves > bestRq) {
              bestRq = curve.real_quote_reserves;
              best = mint;
            }
          }
          if (best !== null) {
            const stake = solToLamports(p.probeSol);
            const cap = state.maxBuyLamports(best);
            const free = state.freeCashLamports() - state.txFeeLamports();
            if (stake <= cap && stake <= free && stake >= solToLamports(p.minBuySol)) {
              orders.push({ side: 'buy', mint: best, quote_lamports: stake, max_slippage_bps: p.buySlipBps });
              tracked.set(best, { enteredSlot: slot, probe: true });
              probeCount++;
            }
          }
        }
      }

      // --- prune tapes --------------------------------------------------------
      if (slot % 997 === 0) {
        for (const [mint, tape] of tapes) {
          const kept = tape.filter((t) => slot - t.slot <= 300);
          if (kept.length === 0 && !state.positions.has(mint)) tapes.delete(mint);
          else if (kept.length !== tape.length) tapes.set(mint, kept);
        }
      }

      return orders;
    },
  };
}

/** True when the tape shows a dip of at least dipPct followed by a reclaim on fresh buying. */
function bounceSignal(tape: TapeTrade[], slot: number, p: Params): boolean {
  let high = 0n;
  let low = 0n;
  let inWindow = 0;
  let lowSlot = -1;
  for (let i = tape.length - 1; i >= 0; i--) {
    const t = tape[i]!;
    if (slot - t.slot > p.dipWindow) break;
    inWindow++;
    if (high === 0n || t.price > high) high = t.price;
    if (low === 0n || t.price < low) {
      low = t.price;
      lowSlot = t.slot;
    }
  }
  if (inWindow < p.minWindowTrades || high === 0n || low === 0n) return false;
  // Dip: high at least (1 + dipPct) above the low.
  if (ratioBps(high, low) < BPS + BigInt(Math.round(p.dipPct * 10000))) return false;
  // The low must not be the very latest trade: the bounce needs room to show.
  if (lowSlot === slot) return false;

  const now = tape[tape.length - 1]!.price;
  // Reclaim: price now at least (1 + reclaimPct) above the low...
  if (ratioBps(now, low) < BPS + BigInt(Math.round(p.reclaimPct * 10000))) return false;
  // ...but still below the old high (not chasing the top).
  if (ratioBps(now, high) > BigInt(Math.round(p.maxBelowHigh * 10000))) return false;

  // Fresh buying in the rebound window: net inflow, several buys, several buyers,
  // no single wallet dominating.
  let net = 0n;
  let buys = 0;
  let buySol = 0n;
  const buyers = new Map<string, bigint>();
  for (let i = tape.length - 1; i >= 0; i--) {
    const t = tape[i]!;
    if (slot - t.slot > p.reboundWindow) break;
    if (t.buy) {
      buys++;
      net += t.sol;
      buySol += t.sol;
      buyers.set(t.user, (buyers.get(t.user) ?? 0n) + t.sol);
    } else {
      net -= t.sol;
    }
  }
  if (buys < p.minReboundBuys) return false;
  if (buyers.size < p.minReboundBuyers) return false;
  if (net < solToLamports(p.minReboundNetSol)) return false;
  let top = 0n;
  for (const v of buyers.values()) if (v > top) top = v;
  if (buySol === 0n || ratioBps(top, buySol) > BigInt(p.maxBuyerShareBps)) return false;
  return true;
}
