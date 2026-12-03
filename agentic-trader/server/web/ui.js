/*
 * Shared pieces of the web app's screens: cards, signed figures, pills, the stop/target bar, the alert banner, error
 * cards, sparklines and the live quote figures. Figures carry their sign in text; colour only repeats it.
 */

import {h, replace, s} from '{{asset:dom.js}}';
import {DASH, isNum, money, pct, symbolSet, trend, withoutAgent} from '{{asset:lib/format.js}}';
import {percentOf} from '{{asset:lib/bars.js}}';
import {sparkline} from '{{asset:lib/chart.js}}';
import {alertHref, bySeverity} from '{{asset:lib/alerts.js}}';
import {clock, etDate, failureReason, liveOpen, liveStatus, msOf, shortDate} from '{{asset:lib/time.js}}';

/**
 * @description A signed dollar figure, coloured by its sign: "+$2.52".
 * @param {*} n Dollars.
 * @param {Object} [attrs] More attributes (class added).
 * @returns {HTMLElement} span
 */
export function signedMoney(n, attrs = {}) {
  return h('span', {...attrs, class: ['num', trend(n), attrs.class]}, money(n, {sign: true}));
}

/**
 * @description A signed percent, coloured by its sign: "+0.13%".
 * @param {*} n Percent.
 * @param {Object} [attrs] More attributes.
 * @returns {HTMLElement} span
 */
export function signedPct(n, attrs = {}) {
  return h('span', {...attrs, class: ['num', trend(n), attrs.class]}, pct(n));
}

/**
 * @description A card.
 * @param {string|string[]} cls More classes.
 * @param {...*} children Children.
 * @returns {HTMLElement} section
 */
export const card = (cls, ...children) => h('section', {class: ['card', cls]}, ...children);

/**
 * @description A section heading with an optional note on the right.
 * @param {string} title Title.
 * @param {*} [aside] Right-hand note.
 * @returns {HTMLElement} h2
 */
export const heading = (title, aside) => h('h2', {class: 'sec'}, h('span', null, title), aside ? h('span', {class: 'aside'}, aside) : null);

/**
 * @description A status pill with a dot: kind ok (green), warn, bad, neutral, info.
 * @param {string} text Text (says the state in words).
 * @param {string} [kind] Kind.
 * @returns {HTMLElement} span
 */
export const pill = (text, kind = 'ok') => h('span', {class: ['pill', kind]}, h('span', {'class': 'dot', 'aria-hidden': 'true'}), text);

/**
 * @description A small chip ("Same day", "Stop").
 * @param {string} text Text.
 * @param {string} [kind] Extra class.
 * @returns {HTMLElement} span
 */
export const chip = (text, kind) => h('span', {class: ['chip', kind]}, text);

/**
 * @description A chevron that marks a link.
 * @returns {HTMLElement} span
 */
export const chevron = () => h('span', {'class': 'chev', 'aria-hidden': 'true'}, '›');

/**
 * @description Why figures are a dash: "— unknown: <reason>". Nothing when there is no reason.
 * @param {...(string|null)} reasons Reasons (duplicates and nulls dropped).
 * @returns {HTMLElement|null} p
 */
export function why(...reasons) {
  const list = [...new Set(reasons.filter(Boolean))];
  if(!list.length) {
    return null;
  }
  return h('p', {class: 'why'}, h('span', {'aria-hidden': 'true'}, `${DASH} `), `Unknown: ${list.join('; ')}`);
}

/**
 * @description The neutral note while an agent's new fills are being booked by its next run (the server's `booking`):
 * "Recording new trades: MU (normal; the next run books them by ~9:51)". Nothing when there is no booking.
 * @param {Object|null} b Booking {symbols, since, expectedBy}.
 * @returns {HTMLElement|null} p
 */
export function bookingNote(b) {
  if(!b || !Array.isArray(b.symbols) || !b.symbols.length) {
    return null;
  }
  const by = Number.isFinite(msOf(b.expectedBy)) ? ` by ~${clock(b.expectedBy)}` : '';
  return h('p', {class: 'booking', role: 'status'}, `Recording new trades: ${b.symbols.join(', ')} (normal; the next run books them${by})`);
}

/**
 * @description Whether a holding's symbol has fills being booked: its cost and P&L wait for the next run.
 * @param {Object|null} b Booking.
 * @param {string} symbol Symbol.
 * @returns {boolean} whether it has
 */
export const isBooking = (b, symbol) => !!b && Array.isArray(b.symbols) && b.symbols.includes(symbol);

/**
 * @description The stop-to-target bar: the track, the cost as a tick, the price as a ring (red at or under the stop).
 * Decorative: the numbers and the note beside it say the same in words.
 * @param {Object} bar lib/bars.js rangeBar().
 * @returns {SVGElement} svg
 */
export function rangeTrack(bar) {
  return s(
    'svg',
    {'class': 'track', 'width': '100%', 'height': '20', 'aria-hidden': 'true', 'focusable': 'false'},
    s('rect', {class: 'track-bg', x: '0', y: '6', width: '100%', height: '8', rx: '4'}),
    bar.costPos === null ? null : s('line', {class: 'track-cost', x1: percentOf(bar.costPos), x2: percentOf(bar.costPos), y1: '2', y2: '18'}),
    s('circle', {class: ['track-now', bar.belowStop ? 'below' : null], cx: percentOf(bar.pricePos), cy: '10', r: '7.5'}),
  );
}

/**
 * @description An error card for one part of a screen that could not be loaded.
 * @param {string} what What it is ("holdings").
 * @param {Object} result api.get() result.
 * @param {Function} retry Called by the retry button.
 * @returns {HTMLElement} card
 */
export function errorCard(what, result, retry) {
  const reason = failureReason(result, Date.now());
  return card(
    'error-card',
    h('p', null, h('strong', null, `Couldn't load ${what}`), ` (${reason}).`),
    h('button', {type: 'button', class: 'btn small', onclick: retry}, 'Try again'),
  );
}

/**
 * @description The alert banner: the most severe alert as a link, how many more there are, and, when /v1/status could
 * not be loaded, the last alerts marked with their time and a way to try again.
 * @param {Object} bs lib/alerts.js bannerState().
 * @param { {stripAgent?: boolean, retry?: Function} } [opts] stripAgent: drop "Day trader:" (on that agent's own
 *   screen); retry: loads again.
 * @returns {HTMLElement|null} banner
 */
export function alertBanner(bs, {stripAgent = false, retry = null} = {}) {
  if(!bs.alerts.length && !bs.failed) {
    return null;
  }
  const [top] = bySeverity(bs.alerts);
  let link = null;
  if(top) {
    const title = stripAgent ? withoutAgent(top.title) : top.title;
    const words = top.severity === 'urgent' ? 'Urgent' : 'Warning';
    link = h(
      'a',
      {class: ['banner', top.severity === 'urgent' ? 'urgent' : 'warning', bs.failed ? 'old' : null], href: alertHref(top)},
      h('span', {'class': 'b-ic', 'aria-hidden': 'true'}, '!'),
      h(
        'span',
        {class: 'b-text'},
        h('span', {class: 'visually-hidden'}, `${words}: `),
        h('strong', null, title),
        top.detail ? h('span', {class: 'b-t'}, top.detail) : null,
        bs.failed ? h('span', {class: 'b-old'}, `As of ${clock(bs.asOf)} ET; not refreshed`) : null,
      ),
      chevron(),
    );
  }
  return h(
    'div',
    {class: 'banner-wrap'},
    link,
    bs.more ? h('a', {class: 'more-alerts', href: '#/activity/alerts'}, bs.more === 1 ? '1 more alert' : `${bs.more} more alerts`) : null,
    bs.failed ? h(
      'div',
      {class: 'alerts-failed', role: 'status'},
      h('span', null, h('span', {'aria-hidden': 'true'}, '⚠ '), 'Couldn\'t load alerts'),
      retry ? h('button', {type: 'button', class: 'btn small', onclick: retry}, 'Try again') : null,
    ) : null,
  );
}

/**
 * @description A key/value row (agent cards).
 * @param {string} key Label.
 * @param {*} value Value node or text.
 * @returns {HTMLElement} div
 */
export const row = (key, value) => h('div', {class: 'row'}, h('span', {class: 'k'}, key), h('span', {class: 'v num'}, value));

// ------------------------------------------------------------------ prices

// A quote older than this while the session is open is marked stale (an illiquid symbol on IEX can be).
const QUOTE_OLD_MS = 15 * 60e3;
const FLASH_MS = 1600;
const SPARK_W = 84;
const SPARK_H = 28;

/**
 * @description The path of the quotes of every holding of both agents (one set, sorted, for every screen), or null when
 * nothing is held (or the holdings could not be loaded).
 * @param {...Object} results api.get() results of /v1/holdings and /v1/day/holdings.
 * @returns {string|null} path
 */
export function quotesPath(...results) {
  const symbols = symbolSet(...results.map(r => (r && r.ok ? r.body.positions.map(p => p.symbol) : [])));
  return symbols.length ? `/v1/quotes?symbols=${symbols.join(',')}` : null;
}

/**
 * @description The quote of a symbol from a quotes result, or null.
 * @param {Object|undefined} result api.get() result of /v1/quotes.
 * @param {string} symbol Symbol.
 * @returns {Object|null} quote
 */
export function quoteOf(result, symbol) {
  return result && result.ok ? result.body.quotes.find(q => q.symbol === symbol) || null : null;
}

/**
 * @description The series of a symbol from a sparklines result, or null.
 * @param {Object|undefined} result api.get() result of /v1/sparklines.
 * @param {string} symbol Symbol.
 * @returns {Object|null} series
 */
export function seriesOf(result, symbol) {
  return result && result.ok ? result.body.series.find(x => x.symbol === symbol) || null : null;
}

/**
 * @description The price options of a screen: whether its quotes are stale (the server fell back to cached ones, or the
 * polls stopped bringing them: r.liveStale, set by the app), whether the session is open for live prices, now.
 * @param {Object} r Results (quotes, liveStale).
 * @param {Object|null} day Today's sessions body.
 * @param {number} now Now.
 * @returns { {stale: boolean, open: boolean, now: number} } options
 */
export function quoteOpts(r, day, now) {
  const body = r.quotes && r.quotes.ok ? r.quotes.body : null;
  return {stale: Boolean(body && body.stale) || Boolean(r.liveStale), open: liveOpen(now, day, body), now};
}

/**
 * @description A holding's figures at the live price: price, value and unrealized gain from the quote (with the
 * holding's own shares and average cost), else the holding's own. A figure the server could not know stays unknown.
 * @param {Object} p Holding (price, qty, avgCost, valueUsd, unrealizedUsd, unrealizedPct).
 * @param {Object|null} q Quote.
 * @returns { {price: *, valueUsd: *, unrealizedUsd: *, unrealizedPct: *} } figures
 */
export function liveFigures(p, q) {
  const own = {price: p.price, valueUsd: p.valueUsd, unrealizedUsd: p.unrealizedUsd, unrealizedPct: p.unrealizedPct};
  if(!q || !isNum(q.price) || !isNum(p.qty)) {
    return own;
  }
  const cents = v => Math.round(v * 100) / 100;
  const cost = isNum(p.avgCost) && p.avgCost > 0;
  return {
    price: q.price,
    valueUsd: cents(p.qty * q.price),
    unrealizedUsd: cost && isNum(own.unrealizedUsd) ? cents(p.qty * (q.price - p.avgCost)) : own.unrealizedUsd,
    unrealizedPct: cost && isNum(own.unrealizedPct) ? Math.round(((q.price / p.avgCost) - 1) * 1e4) / 100
      : own.unrealizedPct,
  };
}

/**
 * @description The sparkline's points with the live price as its last point: 1D adds the quote's trade to the same
 * day's bars; 1M puts it in place of today's (partial) daily close, or after the last day.
 * @param {Object} series /v1/sparklines series.
 * @param {string} range 1D or 1M.
 * @param {Object|null} q Quote.
 * @returns {Array<{t: number, c: number}>} points
 */
function withLivePoint(series, range, q) {
  const points = series.points.map(p => ({t: msOf(p.t), c: p.c}));
  const t = q && isNum(q.price) ? msOf(q.t) : Number.NaN;
  const last = points[points.length - 1];
  if(!last || Number.isNaN(t) || t <= last.t) {
    return points;
  }
  if(range === '1D') {
    return series.date === etDate(t) ? [...points, {t, c: q.price}] : points;
  }
  if(etDate(last.t) === etDate(t)) {
    return [...points.slice(0, -1), {t: last.t, c: q.price}];
  }
  return [...points, {t, c: q.price}];
}

/**
 * @description A sparkline and its label: 1D is the day's 5-minute closes up to the live price, over the quote's
 * previous close as a faint baseline, labelled "1D" (or the day it shows, "Nov 27", when not today), and coloured by the
 * move from that close (the row's change figure says it in numbers); 1M is a month of daily closes up to the live price,
 * labelled with its change ("1M +2.13%"). A dash and why when there is nothing to draw.
 * @param {string} symbol Symbol.
 * @param {Object|null} series /v1/sparklines series.
 * @param {string} range 1D or 1M.
 * @param { {failed: string|null, quote: Object|null, now: number} } o Why the sparklines could not be loaded (or
 *   null), the symbol's quote, now.
 * @returns {HTMLElement} span
 */
export function sparkCell(symbol, series, range, {failed, quote, now}) {
  const points = series ? withLivePoint(series, range, quote) : [];
  // The quote's previous close is the baseline of the day the quote is from (not of an earlier day's bars).
  const quoteDay = quote ? etDate(msOf(quote.t)) : null;
  const sameDay = range === '1D' && quoteDay !== null && series && series.date === quoteDay;
  const baseline = sameDay ? quote.prevClose : null;
  const g = sparkline(points, {width: SPARK_W, height: SPARK_H, baseline});
  if(!g) {
    const reason = failed || (series ? 'no prices yet' : 'not loaded');
    return h('span', {class: 'spark-cell'}, h('span', {class: 'spark-none muted small'}, `${DASH} chart: ${reason}`));
  }
  let label;
  let words;
  if(range === '1D') {
    const today = series.date === etDate(now);
    label = today ? '1D' : shortDate(series.date);
    const move = {up: 'up', down: 'down', flat: 'flat'}[g.direction];
    words = `${today ? 'today' : shortDate(series.date)}${g.baselineY === null || !move ? '' : `, ${move} from the previous close`}`;
  } else {
    label = `1M ${pct(g.changePct)}`;
    words = `1 month: ${pct(g.changePct)}`;
  }
  const svg = s(
    'svg',
    {
      'class': ['spark', g.direction],
      'viewBox': `0 0 ${SPARK_W} ${SPARK_H}`,
      'width': SPARK_W,
      'height': SPARK_H,
      'role': 'img',
      'aria-label': `${symbol} ${words}`,
    },
    g.baselineY === null ? null : s('line', {class: 'spark-base', x1: 0, x2: SPARK_W, y1: g.baselineY, y2: g.baselineY}),
    s('polyline', {class: 'spark-line', points: g.points}),
    s('circle', {class: 'spark-end', cx: g.end.x, cy: g.end.y, r: '2.2'}),
  );
  return h('span', {class: 'spark-cell'}, svg, h('span', {'class': ['spark-chg', 'num', g.direction], 'aria-hidden': 'true'}, label));
}

/**
 * @description The text of a quote's day change: "+$5.20 +1.20%", or a dash and why.
 * @param {Object|null} q Quote.
 * @returns {string} text
 */
function changeText(q) {
  if(!q || !isNum(q.price)) {
    return `${DASH} no quote`;
  }
  if(!isNum(q.dayChangeUsd)) {
    return `${DASH} no previous close`;
  }
  return `${money(q.dayChangeUsd, {sign: true})} ${pct(q.dayChangePct)}`;
}

/**
 * @description Whether a quote is stale: the screen's quotes are, or (while the session is open) its trade is over 15
 * minutes old.
 * @param {Object|null} q Quote.
 * @param { {stale: boolean, open: boolean, now: number} } o quoteOpts().
 * @returns {boolean} whether it is
 */
function quoteStale(q, {stale, open, now}) {
  if(!q || !isNum(q.price)) {
    return false;
  }
  return stale || (open && now - msOf(q.t) > QUOTE_OLD_MS);
}

/**
 * @description A quote's price and day change (the price marked when stale).
 * @param {string} symbol Symbol.
 * @param {Object|null} q Quote.
 * @param {Object} o quoteOpts().
 * @returns { {price: HTMLElement, chg: HTMLElement} } elements
 */
export function quoteFigures(symbol, q, o) {
  const known = q && isNum(q.price);
  const stale = quoteStale(q, o);
  const price = h(
    'span',
    {'class': ['q-price', 'num', stale ? 'is-stale' : null], 'data-q-price': symbol, 'data-price': known ? String(q.price) : ''},
    stale ? h('span', {'class': 'q-stale', 'aria-hidden': 'true'}, '⚠ ') : null,
    known ? money(q.price) : DASH,
    stale ? h('span', {class: 'visually-hidden'}, ' (stale)') : null,
  );
  const chg = h('span', {'class': ['q-chg', 'num', known ? trend(q.dayChangeUsd) : 'none'], 'data-q-chg': symbol}, changeText(q));
  return {price, chg};
}

/**
 * @description A holding's price line: its sparkline (a month, or the day) with its label, and the live price with
 * today's change.
 * @param {string} symbol Symbol.
 * @param {Object} r Results (quotes, sparks).
 * @param {Object} o quoteOpts().
 * @param {string} range 1D or 1M.
 * @returns {HTMLElement} div
 */
export function priceLine(symbol, r, o, range) {
  const q = quoteOf(r.quotes, symbol);
  const {price, chg} = quoteFigures(symbol, q, o);
  const failed = r.sparks && !r.sparks.ok ? r.sparks.error || 'no answer' : null;
  return h(
    'div',
    {class: 'qline'},
    sparkCell(symbol, seriesOf(r.sparks, symbol), range, {failed, quote: q, now: o.now}),
    h('span', {class: 'q-fig'}, price, chg),
  );
}

/**
 * @description Brings an element in line with its new version without replacing it: its attributes, then its children,
 * keeping (and doing the same inside) every child that is or holds a link or button, so focus and a tap in progress stay
 * where they are; any other child that differs is replaced.
 * @param {Element} el The element on screen.
 * @param {Element} next Its new version.
 */
function patchInPlace(el, next) {
  for(const name of el.getAttributeNames().filter(n => !next.hasAttribute(n))) {
    el.removeAttribute(name);
  }
  for(const name of next.getAttributeNames().filter(n => el.getAttribute(n) !== next.getAttribute(n))) {
    el.setAttribute(name, next.getAttribute(name));
  }
  const now = [...el.childNodes];
  const want = [...next.childNodes];
  if(now.length !== want.length) {
    el.replaceChildren(...want);
    return;
  }
  now.forEach((child, k) => {
    const other = want[k];
    if(child.isEqualNode(other)) {
      return;
    }
    const holdsControl = child.nodeType === 1 && child.nodeName === other.nodeName
      && (child.matches('a, button') || child.querySelector('a, button'));
    if(holdsControl) {
      patchInPlace(child, other);
    } else {
      child.replaceWith(other);
    }
  });
}

/**
 * @description Brings a screen's live rows up to date: each `[data-live-row]` element whose new version differs (a price,
 * a figure, a stale mark, a countdown) is patched in place (its link stays the same element); an unchanged one is left
 * as it is.
 * @param {Element} root The screen.
 * @param {Array<Array>} parts [key, element] of every live row, built from the latest results.
 * @returns {number} how many rows changed
 */
export function patchLiveRows(root, parts) {
  const fresh = new Map(parts);
  let n = 0;
  for(const el of root.querySelectorAll('[data-live-row]')) {
    const next = fresh.get(el.dataset.liveRow);
    if(next && !next.isEqualNode(el)) {
      patchInPlace(el, next);
      n += 1;
    }
  }
  return n;
}

/**
 * @description Briefly highlights every price that changed since it was last seen (up or down, also said by the change
 * text beside it), and remembers the prices. With reduced motion the highlight is static (see app.css).
 * @param {Element} root The screen.
 * @param {Map<string, number>} seen Symbol -> last price seen.
 */
export function flashChanged(root, seen) {
  const now = new Map();
  for(const el of root.querySelectorAll('[data-q-price]')) {
    const p = Number(el.dataset.price);
    if(el.dataset.price && Number.isFinite(p)) {
      const before = seen.get(el.dataset.qPrice);
      if(before !== undefined && before !== p) {
        el.classList.add(p > before ? 'q-flash-up' : 'q-flash-down');
        setTimeout(() => el.classList.remove('q-flash-up', 'q-flash-down'), FLASH_MS);
      }
      now.set(el.dataset.qPrice, p);
    }
  }
  for(const [k, v] of now) {
    seen.set(k, v);
  }
}

/**
 * @description An empty slot for the live-price line, filled by fillLive().
 * @returns {HTMLElement} span
 */
export const liveSlot = () => h('span', {'class': 'live', 'data-live': '', 'role': 'status'});

/**
 * @description Writes the live-price line into every slot on the screen: a dot and "Live", "Closed · last price 16:00",
 * "Stale · prices as of 11:58" or "Prices unavailable".
 * @param {Element} root The screen.
 * @param {Object} o As lib/time.js liveStatus().
 */
export function fillLive(root, o) {
  const st = liveStatus(o);
  for(const slot of root.querySelectorAll('[data-live]')) {
    if(slot.dataset.text !== st.text) {
      slot.dataset.text = st.text;
      slot.className = `live is-${st.kind}`;
      replace(slot, h('span', {'class': 'live-dot', 'aria-hidden': 'true'}), st.kind === 'stale' ? '⚠ ' : null, st.text);
    }
  }
}
