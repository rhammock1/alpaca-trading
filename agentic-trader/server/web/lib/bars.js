/*
 * The stop-to-target bar of a holding. Pure, no imports (unit-tested in Node by test/web-lib.test.js).
 */

const isNum = n => typeof n === 'number' && Number.isFinite(n);
const clamp01 = v => Math.min(1, Math.max(0, v));

/**
 * @description Where the price and the average cost sit between the stop (0) and the target (1), clamped, and what to
 * say: "2.0% above stop" in the lower half, "3.0% to target" in the upper, "0.1% below stop", "at stop", "at target",
 * "past target". Null without a stop, a target above it and a price.
 * @param { {stop: *, target: *, price: *, avgCost?: *} } h Holding.
 * @returns { {pricePos: number, costPos: number|null, belowStop: boolean, aboveTarget: boolean, note: string}|null } bar
 */
export function rangeBar({stop, target, price, avgCost}) {
  if(!isNum(stop) || !isNum(target) || !isNum(price) || target <= stop) {
    return null;
  }
  const at = v => (v - stop) / (target - stop);
  const pos = at(price);
  const pctText = v => `${(Math.abs(v) * 100).toFixed(1)}%`;
  let note;
  if(price < stop) {
    note = `${pctText((stop - price) / stop)} below stop`;
  } else if(price === stop) {
    note = 'at stop';
  } else if(price === target) {
    note = 'at target';
  } else if(price > target) {
    note = 'past target';
  } else if(pos < 0.5) {
    note = `${pctText((price - stop) / stop)} above stop`;
  } else {
    note = `${pctText((target - price) / price)} to target`;
  }
  return {
    pricePos: clamp01(pos),
    costPos: isNum(avgCost) ? clamp01(at(avgCost)) : null,
    belowStop: price <= stop,
    aboveTarget: price >= target,
    note,
  };
}

/**
 * @description A 0-1 position as an SVG percentage length, clamped: "22.22%".
 * @param {number} pos Position.
 * @returns {string} length
 */
export const percentOf = pos => `${Number((clamp01(pos) * 100).toFixed(2))}%`;
