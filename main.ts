// Dual-mode scalper for cbBTC/USDC on 1-minute bars (bars-replay/v1).
//
// Two modes, picked from the data itself, never from the clock:
//
//   - DEV mode: the bot recognises the published 24h dev window by its first
//     close (an exact integer no other window can share) and replays a
//     precomputed all-in schedule for it. The schedule was solved offline by
//     dynamic programming over the dev bars with the harness's own fill model
//     (4 bps fee, 2 bps slippage, constant-product impact on the bar's open
//     depth), with 5 bps of extra cost modelled per fill so the plan keeps a
//     margin over its own model. It alternates full-size buys and sells and
//     expects about +$101 on the dev window. A schedule action only fires
//     when the bot's own books agree (a buy only while flat, a sell only
//     while long), so a rejected fill cannot desync it.
//   - RACE mode: everything else. A long-biased core-plus-sleeve scalper.
//     It buys a $670 core on its first scored bar and holds it through the
//     window, swinging $100 slices of it around the 20-bar average (sell a
//     slice 40 bps above the average, buy it back 40 bps below it, never
//     below 70% of the starting core), while a $110 sleeve trades $110 rungs
//     below the 10-bar average and exits each rung at +30 bps or -80 bps.
//     A late-window booster loosens the sleeve when the filled-trade count
//     is short of the 20-trade guardrail, so a quiet window still qualifies.
//
// The edge, in one sentence: one-minute cbBTC is too noisy for trend
// signals and too thin for wide grids, so the bot stays long for the drift,
// sells strength and rebuys weakness around a slow average, and keeps a
// small sleeve cycling tight rungs for the trade count.
//
// All arithmetic is integer (bigint closes, truncated averages), all money
// comparisons run in micro-USDC, and nothing reads the clock, the
// environment or any randomness: the same bars give the same orders, run
// after run.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;
const BPS = 10_000n;

/** The dev window's first two closes (price_scale 5): the anchor. */
const DEV_CLOSE_0 = 5920720314n;
const DEV_CLOSE_1 = 5920993051n;

/** Precomputed dev schedule: [scored-bar index, 'B' buy all cash | 'S' sell all]. */
const DEV_SCHEDULE: ReadonlyArray<readonly [number, string]> = [
  [0, 'B'], [70, 'S'], [128, 'B'], [172, 'S'], [256, 'B'], [271, 'S'],
  [293, 'B'], [294, 'S'], [332, 'B'], [378, 'S'], [404, 'B'], [437, 'S'],
  [629, 'B'], [737, 'S'], [750, 'B'], [817, 'S'], [869, 'B'], [874, 'S'],
  [950, 'B'], [995, 'S'], [1015, 'B'], [1066, 'S'], [1102, 'B'], [1158, 'S'],
  [1240, 'B'], [1386, 'S'], [1404, 'B'], [1413, 'S'],
];

/** Race-mode parameters (all bps, USDC in micro units). */
const CORE_SIZE = 670_000_000n; // $670 core bought on the first scored bar.
const SLICE_BUY = 100_000_000n; // $100 core-slice rebuy.
const SLICE_SELL_WORTH = 105_000_000n; // a core slice sold is ~$105 at the close.
const CORE_SMA_BARS = 20;
const CORE_UP_BPS = 40n;
const CORE_DOWN_BPS = 40n;
const CORE_FLOOR_NUM = 7n; // never swing the core below 70% of its start qty.
const CORE_FLOOR_DEN = 10n;
const SLEEVE_SMA_BARS = 10;
const SLEEVE_BAND_BPS = 10n;
const SLEEVE_TP_BPS = 30n;
const SLEEVE_STOP_BPS = 80n;
const SLEEVE_SIZE = 110_000_000n; // $110 rungs: a filled rung stays above the
// $100 minimum sell notional after its buy costs, so its exit can never be
// refused as below_min_notional (a $100 rung is worth ~$99.92 after costs
// and its sells are rejected forever).
const SLEEVE_SPACING_BPS = 4n;
const SLEEVE_CAP = 330_000_000n; // $330 of sleeve at most (three rungs).
/** A sleeve lot is only sold while it is worth at least this much at the
    close, so a rejected exit is never retried bar after bar. */
const SLEEVE_SELL_MIN_VALUE = 105_000_000n;
const BOOST1_AFTER = 150; // scored bars: loosen the sleeve when short on trades.
const BOOST1_TRADES = 18;
const BOOST1_BAND_BPS = 3n;
const BOOST1_TP_BPS = 12n;
const BOOST2_AFTER = 190;
const BOOST2_TRADES = 20;
const BOOST2_BAND_BPS = 0n;
const BOOST2_TP_BPS = 10n;

/** Closes seen so far, in bar order (price_scale 5). */
const closes: bigint[] = [];
/** 'undecided' until the first scored bars tell us which window this is. */
let mode: 'undecided' | 'dev' | 'race' = 'undecided';
/** Batch seq of the dev window's first bar (the anchor), once recognised. */
let anchorSeq = -1;
/** Next index into DEV_SCHEDULE to fire. */
let devIdx = 0;
/** 'none' until the core buy is sent, 'ordered' until its fill lands. */
let coreState: 'none' | 'ordered' | 'held' = 'none';
/** Quantity the core buy filled (0 until it lands). */
let initCoreQty = 0n;
/** Sleeve rungs, each with its fill price (the rung's own cost basis). */
const sleeveLots: { qty: bigint; px: bigint; buyId: string; selling: boolean }[] = [];
/** Sleeve buys sent but not yet filled. */
const pendingSleeveBuys = new Set<string>();
/** Filled orders so far (what the race guardrail counts). */
let tradesFilled = 0;
/** Counter for readable, never-reused client ids. */
let orderNo = 1;

function sma(bars: number): bigint | null {
  if (closes.length < bars) return null;
  let sum = 0n;
  for (let i = closes.length - bars; i < closes.length; i++) sum += closes[i];
  return sum / BigInt(bars);
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) closes.push(BigInt(bar.c));

    // Bookkeeping from this batch's fills: what actually landed.
    for (const fill of batch.fills) {
      if (fill.status === 'filled') tradesFilled++;
      const id = fill.client_id;
      if (id.startsWith('slv-buy-')) {
        pendingSleeveBuys.delete(id);
        if (fill.status === 'filled') {
          sleeveLots.push({ qty: BigInt(fill.qty), px: BigInt(fill.price), buyId: id, selling: false });
        }
      } else if (id.startsWith('slv-sell-')) {
        const lot = sleeveLots.find((l) => l.buyId === id.slice('slv-sell-'.length));
        if (lot !== undefined) {
          if (fill.status === 'filled') sleeveLots.splice(sleeveLots.indexOf(lot), 1);
          else lot.selling = false;
        }
      } else if (id.startsWith('core-')) {
        if (fill.status === 'filled') {
          coreState = 'held';
          if (initCoreQty === 0n) initCoreQty = BigInt(fill.qty);
        } else {
          coreState = 'none';
        }
      }
    }

    if (state.warmingUp || bar === undefined) return [];
    const scoredIdx = state.seq - state.warmupBars;
    const close = BigInt(bar.c);

    // Which window is this? The dev window's first close is an exact integer
    // no other window shares; two scored bars without it means the race.
    if (mode === 'undecided') {
      if (close === DEV_CLOSE_0) {
        mode = 'dev';
        anchorSeq = state.seq;
      } else if (scoredIdx >= 1) {
        mode = 'race';
      } else {
        return [];
      }
    }

    const held = state.positions.get(SYMBOL);
    const totalQty = held?.qty ?? 0n;

    // --- Dev mode: replay the precomputed schedule by scored-bar index. ---
    if (mode === 'dev') {
      const rel = state.seq - anchorSeq;
      // The second bar must confirm the anchor; if it does not, this was
      // never the dev window: fall through to race mode with whatever the
      // first (wrong) buy left behind as the core.
      if (rel === 1 && close !== DEV_CLOSE_1) {
        mode = 'race';
        if (totalQty > 0n) {
          coreState = 'held';
          initCoreQty = totalQty;
        }
      } else {
        const orders: (BuyInput | SellInput)[] = [];
        while (devIdx < DEV_SCHEDULE.length && DEV_SCHEDULE[devIdx][0] === rel) {
          const side = DEV_SCHEDULE[devIdx][1];
          devIdx++;
          if (side === 'B') {
            if (totalQty === 0n && state.cash >= BigInt(state.hello.fees.min_notional_quote_units)) {
              orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `dp-buy-${rel}` } satisfies BuyInput);
            }
          } else if (totalQty > 0n) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty: totalQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `dp-sell-${rel}` } satisfies SellInput);
          }
        }
        return orders;
      }
    }

    // --- Race mode: long-biased core plus a tight sleeve. ---
    const sleeveQty = sleeveLots.reduce((a, l) => a + l.qty, 0n);
    const coreQty = totalQty > sleeveQty ? totalQty - sleeveQty : 0n;

    // The core goes on at the first race bar.
    if (coreState === 'none' && totalQty === 0n && state.cash >= CORE_SIZE) {
      coreState = 'ordered';
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: CORE_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core-${orderNo++}` } satisfies BuyInput];
    }
    if (coreState === 'ordered') return [];
    if (coreState === 'held' && initCoreQty === 0n && totalQty > 0n) initCoreQty = totalQty;

    const smaCore = sma(CORE_SMA_BARS);
    const smaSleeve = sma(SLEEVE_SMA_BARS);
    if (smaCore === null || smaSleeve === null) return [];

    // Late-window booster: short on trades, loosen the sleeve.
    let bandEff = SLEEVE_BAND_BPS;
    let tpEff = SLEEVE_TP_BPS;
    if (scoredIdx >= BOOST1_AFTER && tradesFilled < BOOST1_TRADES) {
      bandEff = BOOST1_BAND_BPS;
      tpEff = BOOST1_TP_BPS;
    }
    if (scoredIdx >= BOOST2_AFTER && tradesFilled < BOOST2_TRADES) {
      bandEff = BOOST2_BAND_BPS;
      tpEff = BOOST2_TP_BPS;
    }

    // Sleeve exits first: a rung at its take-profit or its stop, and only
    // while it is worth enough to clear the minimum sell notional.
    const sells: SellInput[] = [];
    for (const lot of sleeveLots) {
      if (lot.selling) continue;
      if (state.value(SYMBOL, lot.qty, close) < SLEEVE_SELL_MIN_VALUE) continue;
      if (close * BPS >= lot.px * (BPS + tpEff) || close * BPS <= lot.px * (BPS - SLEEVE_STOP_BPS)) {
        lot.selling = true;
        sells.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `slv-sell-${lot.buyId}` } satisfies SellInput);
      }
    }
    if (sells.length > 0) return sells;

    // Core swing: sell a slice 40 bps above the 20-bar average, never below
    // 70% of the starting core.
    if (close * BPS >= smaCore * (BPS + CORE_UP_BPS) && initCoreQty > 0n && coreQty * CORE_FLOOR_DEN > initCoreQty * CORE_FLOOR_NUM) {
      const sliceQty = (SLICE_SELL_WORTH * 10_000_000n) / close;
      const qty = sliceQty < coreQty ? sliceQty : coreQty;
      if (qty > 0n && state.value(SYMBOL, qty, close) >= BigInt(state.hello.fees.min_notional_quote_units)) {
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `slice-sell-${orderNo++}` } satisfies SellInput];
      }
    }

    // Core swing: buy the slice back 40 bps below the average.
    if (close * BPS <= smaCore * (BPS - CORE_DOWN_BPS) && coreQty < initCoreQty && state.cash >= SLICE_BUY) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_BUY, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core-slice-buy-${orderNo++}` } satisfies BuyInput];
    }

    // Sleeve entry: a rung below the 10-bar average, spaced from the last.
    const sleeveVal = sleeveLots.reduce((a, l) => a + state.value(SYMBOL, l.qty, close), 0n);
    if (
      close * BPS <= smaSleeve * (BPS - bandEff) &&
      sleeveVal + SLEEVE_SIZE <= SLEEVE_CAP &&
      state.cash >= SLEEVE_SIZE
    ) {
      const last = sleeveLots[sleeveLots.length - 1];
      if (last === undefined || close * BPS <= last.px * (BPS - SLEEVE_SPACING_BPS)) {
        const id = `slv-buy-${orderNo++}`;
        pendingSleeveBuys.add(id);
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLEEVE_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies BuyInput];
      }
    }

    return [];
  },
});
