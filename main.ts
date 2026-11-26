// Quiet-Band Scalper: a deterministic paper-trading bot for the pump.fun replay sprint.
//
// Protocol notes (agent-fun/replay/v2): the harness sends one hello line, then one batch per
// slot with that slot's events, marks and fills; the bot answers each batch with orders that
// fill latency_slots later. Caps from hello bound open positions, order size (a share of the
// real SOL reserve) and orders per batch. This bot is a pure function of the batches it sees:
// no clock, no randomness, no I/O, so the two grading runs agree byte for byte.
//
// Idea, from backtesting the dev window: broad momentum chasing loses after curve fees.
// What survived was a narrow, quiet band: buy very early (first few slots) only while the
// real SOL reserve sits in a small window, a handful of distinct buyers have shown up, the
// creator put real size in at launch and has not sold. Stakes stay at the size cap, losers
// are cut quickly, winners are given room to double, and every position has a hard time
// stop. A minimum-size fallback in the same band guarantees the 20-coin guardrail.

import { BPS, LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- tunables ----
const STAKE = (LAMPORTS_PER_SOL * 2n) / 100n; // 0.02 SOL target per entry (size cap usually binds first)
const MIN_BUY = LAMPORTS_PER_SOL / 100n; // 0.01 SOL: guardrail round-trip floor and smallest worthwhile buy
const ENTRY_MIN_AGE = 1; // slots after create
const ENTRY_MAX_AGE = 5; // only the opening slots are bought
const FALLBACK_MAX_AGE = 8;
const MIN_REAL_SOL = LAMPORTS_PER_SOL; // 1 SOL real reserve floor
const MAX_REAL_SOL = LAMPORTS_PER_SOL * 2n; // 2 SOL real reserve ceiling (the quiet band)
const MIN_BUYERS = 1;
const MAX_BUYERS = 3; // more than a few opening buyers reads as a bundled launch
const MIN_DEV_BUY = (LAMPORTS_PER_SOL * 3n) / 10n; // creator bought at least 0.3 SOL in the create slot
const TAKE_PROFIT_BPS = 10000n; // exit at +100% over cost
const STOP_LOSS_BPS = 1200n; // exit at -12% under cost
const MAX_HOLD_SLOTS = 350; // hard time stop
const STALE_SLOTS = 60; // exit when no trade touched the coin for this long
const FALLBACK_AFTER_SLOTS = 150000; // elapsed slots before the guardrail fallback may fire
const FALLBACK_TARGET = 22; // distinct coins the fallback aims for
const BUY_SLIPPAGE_BPS = 5000;
const SELL_SLIPPAGE_BPS = 10000;
const CURVE_FEE_BPS = 125n; // protocol 95 + creator 30, used only to value a position

interface CoinWatch {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  devBuyLamports: bigint;
  buyers: Set<Pubkey>;
  creatorSold: boolean;
  lastTradeSlot: number;
  bought: boolean;
  finished: boolean;
}

interface OpenTrade {
  openedSlot: number;
  creatorSoldAtOpen: boolean;
}

const watches = new Map<Pubkey, CoinWatch>();
const openTrades = new Map<Pubkey, OpenTrade>();
const sellingNow = new Set<Pubkey>();
const boughtMints = new Set<Pubkey>();
let firstSlotSeen = -1;

/** Lamports a sale of `tokens` would return against reserves (vq, vt), curve fees deducted. */
function exitValueLamports(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return gross - fee;
}

function ingest(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      if (!watches.has(ev.mint)) {
        watches.set(ev.mint, {
          mint: ev.mint,
          createdSlot: ev.slot,
          creator: ev.creator,
          devBuyLamports: 0n,
          buyers: new Set<Pubkey>(),
          creatorSold: false,
          lastTradeSlot: ev.slot,
          bought: false,
          finished: false,
        });
      }
    } else if (ev.event === 'TradeEvent') {
      const watch = watches.get(ev.mint);
      if (watch === undefined) continue;
      watch.lastTradeSlot = ev.slot;
      if (ev.is_buy) {
        if (ev.user === watch.creator) {
          if (ev.slot === watch.createdSlot) watch.devBuyLamports += BigInt(ev.sol_amount);
        } else {
          watch.buyers.add(ev.user);
        }
      } else if (ev.user === watch.creator) {
        watch.creatorSold = true;
      }
    } else {
      const watch = watches.get(ev.mint);
      if (watch !== undefined) watch.finished = true;
    }
  }
}

function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(batch);
    if (firstSlotSeen < 0) firstSlotSeen = state.slot;
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    const slotNow = state.slot;

    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_')) {
        openTrades.delete(fill.mint);
        sellingNow.delete(fill.mint);
        continue;
      }
      if (fill.side === 'buy' && fill.status === 'filled') {
        boughtMints.add(fill.mint);
        if (!openTrades.has(fill.mint)) {
          openTrades.set(fill.mint, {
            openedSlot: fill.slot,
            creatorSoldAtOpen: watches.get(fill.mint)?.creatorSold ?? false,
          });
        }
      }
    }
    for (const mint of [...sellingNow]) {
      if (!pendingSide(state, mint, 'sell')) sellingNow.delete(mint);
    }
    for (const mint of [...openTrades.keys()]) {
      if (!state.positions.has(mint) && !sellingNow.has(mint) && !pendingSide(state, mint, 'buy')) {
        openTrades.delete(mint);
      }
    }

    // ---- exits first ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= orderCap) break;
      if (sellingNow.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const watch = watches.get(mint);
      let trade = openTrades.get(mint);
      if (trade === undefined) {
        trade = { openedSlot: slotNow, creatorSoldAtOpen: watch?.creatorSold ?? false };
        openTrades.set(mint, trade);
      }
      const value = exitValueLamports(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - txFee;
      const cost = pos.cost_lamports;
      let shouldExit = false;
      if (cost > 0n) {
        if (value * BPS >= cost * (BPS + TAKE_PROFIT_BPS)) shouldExit = true;
        if (value * BPS <= cost * (BPS - STOP_LOSS_BPS)) shouldExit = true;
      }
      if (slotNow - trade.openedSlot >= MAX_HOLD_SLOTS) shouldExit = true;
      if (watch !== undefined) {
        if (watch.creatorSold && !trade.creatorSoldAtOpen) shouldExit = true;
        if (slotNow - watch.lastTradeSlot >= STALE_SLOTS) shouldExit = true;
      }
      if (!shouldExit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      sellingNow.add(mint);
      if (watch !== undefined) watch.finished = true;
    }

    // ---- entries: quiet-band primary, minimum-size fallback for the coin-count guardrail ----
    let freeCash = state.freeCashLamports() - txFee * BigInt(orders.length);
    let openCount = state.committedPositionCount();
    const maxOpen = state.hello.caps.max_open_positions;
    const elapsed = Math.max(0, slotNow - firstSlotSeen);
    const fallbackOpen = elapsed > FALLBACK_AFTER_SLOTS && boughtMints.size < FALLBACK_TARGET;

    const candidates: CoinWatch[] = [];
    for (const watch of watches.values()) {
      if (watch.finished || watch.bought) continue;
      candidates.push(watch);
    }
    candidates.sort((a, b) => a.createdSlot - b.createdSlot || (a.mint < b.mint ? -1 : 1));

    for (const watch of candidates) {
      if (orders.length >= orderCap) break;
      if (openCount >= maxOpen) break;
      const age = slotNow - watch.createdSlot;
      if (age < ENTRY_MIN_AGE) continue;
      if (age > FALLBACK_MAX_AGE) {
        watch.finished = true;
        continue;
      }
      const curve = state.curves.get(watch.mint);
      if (curve === undefined || curve.complete) continue;
      if (state.positions.has(watch.mint) || pendingSide(state, watch.mint, 'buy')) continue;
      if (watch.creatorSold) {
        watch.finished = true;
        continue;
      }
      const realSol = curve.real_quote_reserves;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;

      const primary =
        age <= ENTRY_MAX_AGE &&
        watch.buyers.size >= MIN_BUYERS &&
        watch.buyers.size <= MAX_BUYERS &&
        watch.devBuyLamports >= MIN_DEV_BUY;
      const fallback = fallbackOpen && age <= FALLBACK_MAX_AGE;
      if (!primary && !fallback) continue;

      const want = primary ? STAKE : MIN_BUY;
      const sizeCap = state.maxBuyLamports(watch.mint);
      const amount = want < sizeCap ? want : sizeCap;
      if (amount < MIN_BUY) continue;
      if (freeCash < amount + txFee) continue;
      orders.push({ side: 'buy', mint: watch.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      freeCash -= amount + txFee;
      openCount += 1;
      watch.bought = true;
    }
    return orders;
  },
});
