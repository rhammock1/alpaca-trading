/*
 * Price chart geometry (numbers only; the view draws the SVG). Pure, no imports (unit-tested in Node by
 * test/web-lib.test.js).
 */

const isNum = n => typeof n === 'number' && Number.isFinite(n);

/**
 * @description A linear scale from a domain to a range. A flat domain maps to the middle of the range.
 * @param {number[]} domain [d0, d1].
 * @param {number[]} range [r0, r1].
 * @returns {function(number): number} scale
 */
export function linear([d0, d1], [r0, r1]) {
  if(d1 === d0) {
    return () => (r0 + r1) / 2;
  }
  return v => r0 + ((v - d0) / (d1 - d0)) * (r1 - r0);
}

/**
 * @description The span of the known values, padded by a fraction of it on both sides; a flat span is widened by 1%.
 * @param {Array<*>} values Values (null and non-numbers ignored).
 * @param {number} padFrac Padding as a fraction of the span.
 * @returns {number[]|null} [min, max], or null without a value
 */
export function paddedDomain(values, padFrac) {
  const nums = values.filter(isNum);
  if(!nums.length) {
    return null;
  }
  let lo = Math.min(...nums);
  let hi = Math.max(...nums);
  if(lo === hi) {
    return [lo - Math.abs(lo) * 0.01 || -1, hi + Math.abs(hi) * 0.01 || 1];
  }
  const pad = (hi - lo) * padFrac;
  lo -= pad;
  hi += pad;
  return [Number(lo.toFixed(10)), Number(hi.toFixed(10))];
}

/**
 * @description The chart's scales: x over the time domain, y over the values (prices and level lines), inside the
 * padding; higher prices are higher up.
 * @param {Object} o {width, height, pad: {l, r, t, b}, xDomain: [t0, t1], values: number[], padFrac}
 * @returns { {x: Function, y: Function, yDomain: number[], width: number, height: number, pad: Object} } layout
 */
export function layout({width, height, pad, xDomain, values, padFrac = 0.08}) {
  const yDomain = paddedDomain(values, padFrac) || [0, 1];
  return {
    x: linear(xDomain, [pad.l, width - pad.r]),
    y: linear(yDomain, [height - pad.b, pad.t]),
    yDomain,
    width,
    height,
    pad,
  };
}

/**
 * @description SVG polyline points of the closes ("x,y x,y"), oldest first; bars without a close are skipped.
 * @param {Array<{t: number, c: *}>} bars Bars with t in ms.
 * @param { {x: Function, y: Function} } chart Layout.
 * @returns {string} points
 */
export function polyline(bars, chart) {
  return bars
    .filter(b => isNum(b.t) && isNum(b.c))
    .sort((a, b) => a.t - b.t)
    .map(b => `${chart.x(b.t).toFixed(1)},${chart.y(b.c).toFixed(1)}`)
    .join(' ');
}

/**
 * @description Groups markers closer than minGap pixels into one, with a count (e.g. four refused sells, 5 minutes
 * apart: one cross "4x"). A group sits at its first marker.
 * @param {Array<{t: number}>} items Markers with t in ms.
 * @param {Function} x Time scale.
 * @param {number} minGap Pixels.
 * @returns {Array<{t: number, x: number, count: number, items: Object[]}>} groups, by time
 */
export function groupMarkers(items, x, minGap) {
  const groups = [];
  for(const item of [...items].filter(i => isNum(i.t)).sort((a, b) => a.t - b.t)) {
    const last = groups[groups.length - 1];
    const px = x(item.t);
    if(last && px - last.lastX < minGap) {
      last.count += 1;
      last.items.push(item);
      last.lastX = px;
    } else {
      groups.push({t: item.t, x: px, count: 1, items: [item], lastX: px});
    }
  }
  return groups.map(g => ({t: g.t, x: g.x, count: g.count, items: g.items}));
}

/**
 * @description The values inside [lo, hi].
 * @param {number[]} values Values.
 * @param {number[]} range [lo, hi].
 * @returns {number[]} values
 */
export const within = (values, [lo, hi]) => values.filter(v => v >= lo && v <= hi);

/**
 * @description A sparkline's geometry: the closes as polyline points, oldest first, scaled into a small box together
 * with the reference (a 1D sparkline's previous close, drawn as a faint baseline), the last point, and the change from
 * the reference (the previous close, else the first close) in percent, with its direction.
 * @param {Array<{t: number, c: *}>} points Points with t in ms (those without a number skipped).
 * @param { {width: number, height: number, pad?: number, xDomain?: number[]|null, baseline?: *} } o Box size, padding,
 *   the time span (default: the points'), and the baseline price (null, or not above 0, for none).
 * @returns { {points: string, baselineY: number|null, end: {x: number, y: number}, changePct: number|null,
 *   direction: 'up'|'down'|'flat'|'none'}|null } geometry, or null without a point
 */
export function sparkline(points, {width, height, pad = 2, xDomain = null, baseline = null}) {
  const pts = points.filter(p => isNum(p.t) && isNum(p.c)).sort((a, b) => a.t - b.t);
  if(!pts.length) {
    return null;
  }
  const [first] = pts;
  const last = pts[pts.length - 1];
  const base = isNum(baseline) && baseline > 0 ? baseline : null;
  const ref = base === null ? first.c : base;
  const yDomain = paddedDomain([...pts.map(p => p.c), base], 0.06);
  const x = linear(xDomain || [first.t, last.t], [pad, width - pad]);
  const y = linear(yDomain, [height - pad, pad]);
  const changePct = ref > 0 ? Math.round(((last.c / ref) - 1) * 1e4) / 100 : null;
  let direction = 'none';
  if(changePct !== null) {
    direction = Math.abs(changePct) < 0.005 ? 'flat' : ['down', 'up'][Number(changePct > 0)];
  }
  return {
    points: pts.map(p => `${x(p.t).toFixed(1)},${y(p.c).toFixed(1)}`).join(' '),
    baselineY: base === null ? null : Number(y(base).toFixed(1)),
    end: {x: Number(x(last.t).toFixed(1)), y: Number(y(last.c).toFixed(1))},
    changePct,
    direction,
  };
}

/**
 * @description The index of the bar a time falls in: the last bar starting at or before it (-1 before the first). Used
 * to draw 1W bar by bar, so nights and weekends take no room, and to put a marker on its bar.
 * @param {number[]} times Bar start times (ms), oldest first.
 * @param {number} t Time.
 * @returns {number} index
 */
export function barIndexOf(times, t) {
  let i = -1;
  while(i + 1 < times.length && times[i + 1] <= t) {
    i += 1;
  }
  return i;
}
