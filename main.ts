// Single-position dip-reversion swing bot for the BTC 24h race
// (bars-replay/v1, long only, CBBTC).
//
// The dev window grinds up about 2.7% with a few deep pullbacks, so the
// edge is buying a real dip with full size and riding the rebound, not
// chasing momentum: every trend pilot in the kit loses to whipsaw plus
// fees on this window, and small-take scalping cannot cover the 26 bps
// round-trip cost. A few big swing round trips beat many small ones.
//
// Rules, decided on each bar's close and filled at the next bar's open:
//   - Entry: the close sits at least DIP_BPS below the close REF_BARS
//     bars ago. Buy ENTRY_USD at once. Remember the entry close as the
//     anchor and the entry bar.
//   - Ladder: while holding, each further STEP_BPS the close falls below
//     the anchor buys another ADD_USD, up to MAX_ADDS adds. Total
//     exposure never passes MAX_EXPOSURE, and buys never exceed cash.
//   - Exit: sell the whole position in one order when it has been held
//     HOLD_BARS bars, or is worth TAKE_BPS over its cost, or STOP_BPS
//     under it. Then wait COOL_BARS bars before a new entry, so a
//     falling knife does not re-enter at once.
//   - A sell the market refuses is sent again on the next bar while its
//     reason still holds.
//
// Final parameters (swept with grade-local on the dev window, 16 configs):
// REF 60, DIP 50 bps, STEP 50 bps, 0 ladder adds, HOLD 300 bars, TAKE
// 200 bps, STOP 400 bps, entry $1000 at once. Dev grade-local: net
// +39.93 USDC, 7 trades, win rate 0.750, max drawdown 0.0161, fees 3.22
// USDC, at 2x fees net +36.71 USDC, deterministic (two runs byte
// identical). The point sits in a flat region, not on a spike: HOLD
// 300-400 grades +38 to +40, HOLD 1440 +37.24, DIP 40 +34.68, TAKE
// 250-300 +34.66, REF 30 +28.05, all neighbours positive. The cliffs
// are DIP 60 (only 3 trades, +9.85) and STOP 100 (+0.42); this config
// stays clear of both.
//
// Everything is integer arithmetic on bigints: no clock, no randomness,
// no environment reads, no files. The same bars give the same orders,
// run after run.

import { runBars, type BarsState, type BuyInput, type SellInput, type Bar } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;

// --- tuned parameters (swept with grade-local on the dev window) ---
const REF_BARS = 60; // entry dip measured against the close this many bars ago
const DIP_BPS = 50n; // entry when the close is >= 50 bps below the reference close
const STEP_BPS = 50n; // each ladder add needs a further 50 bps below the anchor
const MAX_ADDS = 0; // at most 0 ladder adds after the entry
const HOLD_BARS = 300; // time stop: exit after holding this many bars
const TAKE_BPS = 200n; // take profit: exit at +2% over cost
const STOP_BPS = 400n; // stop loss: exit at -4% against cost
const COOL_BARS = 2; // bars to wait after an exit before a new entry
const ENTRY_USD = 1_000_000_000n; // $1000 bought on entry
const ADD_USD = 0n; // $0 bought on each ladder add
const MAX_EXPOSURE = 1_000_000_000n; // $1000 cap on position cost
const SLIP_BPS = 100; // max slippage allowed on any order (1% past the close)

const closes: bigint[] = []; // close per bar, oldest first
let barNo = -1; // bars answered so far
let anchor: bigint | null = null; // close at entry; ladder adds measure from here
let adds = 0; // ladder adds done on the current position
let entryBar = -1; // bar number of the entry
let lastExitBar = -1_000_000_000; // bar number of the last exit
let exiting = false; // true once an exit has been decided

/** How far `close` sits below `ref`, in basis points (negative when below). */
function dipBps(close: bigint, ref: bigint): bigint {
  return ((close - ref) * BPS) / ref;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    let bar: Bar | null = null;
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) {
        bar = b;
        break;
      }
    }
    if (bar === null) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    barNo++;

    const held = state.positions.get(SYMBOL);

    if (held === undefined) {
      // Flat: forget the old position, but keep the exit cooldown.
      anchor = null;
      adds = 0;
      entryBar = -1;
      exiting = false;
    } else if (exiting) {
      // An exit was decided on an earlier bar; keep selling until flat.
      return held.qty > 0n ? [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: SLIP_BPS } as SellInput] : [];
    }

    if (held !== undefined) {
      const value = state.value(SYMBOL, held.qty, close);
      const cost = held.cost;
      const heldBars = barNo - entryBar;
      const tookProfit = value * BPS >= cost * (BPS + TAKE_BPS);
      const stoppedOut = value * BPS <= cost * (BPS - STOP_BPS);
      if (heldBars >= HOLD_BARS || tookProfit || stoppedOut) {
        exiting = true;
        lastExitBar = barNo;
        return held.qty > 0n ? [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: SLIP_BPS } as SellInput] : [];
      }
      // Ladder: buy more only as the price keeps falling below the anchor.
      if (anchor !== null && adds < MAX_ADDS) {
        const need = DIP_BPS + STEP_BPS * BigInt(adds + 1);
        if (dipBps(close, anchor) <= -need) {
          const room = MAX_EXPOSURE - cost;
          let spend = ADD_USD < room ? ADD_USD : room;
          if (state.cash < spend) spend = state.cash;
          if (spend >= 1_000_000n) {
            adds++;
            return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIP_BPS } as BuyInput];
          }
        }
      }
      return [];
    }

    // No position: look for an entry dip.
    if (barNo - lastExitBar <= COOL_BARS) return [];
    if (closes.length <= REF_BARS) return [];
    const ref = closes[closes.length - 1 - REF_BARS]!;
    if (dipBps(close, ref) > -DIP_BPS) return [];
    let spend = ENTRY_USD;
    if (state.cash < spend) spend = state.cash;
    if (spend < 1_000_000n) return [];
    anchor = close;
    adds = 0;
    entryBar = barNo;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIP_BPS } as BuyInput];
  },
});
