/*
 * Shared pieces of the web app's screens: cards, signed figures, pills, the stop/target bar, the alert banner, error
 * cards, sparklines and the live quote figures. Figures carry their sign in text; colour only repeats it.
 */

import {h, replace, s} from '{{asset:dom.js}}';
import {DASH, isNum, money, pct, symbolSet, trend, withoutAgent} from '{{asset:lib/format.js}}';
import {percentOf} from '{{asset:lib/bars.js}}';
import {sparkline} from '{{asset:lib/chart.js}}';
import {alertHref, bySeverity} from '{{asset:lib/alerts.js}}';
import {clock, failureReason, liveStatus, marketOpen, msOf} from '{{asset:lib/time.js}}';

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
const RANGE_WORDS = Object.freeze({'1D': 'today', '1M': '1 month'});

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
 * @description A sparkline and its change label ("1M +2.13%", "today −0.40%"): 1D over the session from its first
 * point, with the previous close as a faint baseline; 1M over its days. Coloured by direction; the label says it too.
 * A dash and why when there is nothing to draw.
 * @param {string} symbol Symbol.
 * @param {Object|null} series /v1/sparklines series.
 * @param {string} range 1D or 1M.
 * @param {string|null} failed Why the sparklines could not be loaded, or null.
 * @returns {HTMLElement} span
 */
export function sparkCell(symbol, series, range, failed) {
  const points = series ? series.points.map(p => ({t: msOf(p.t), c: p.c})) : [];
  const g = sparkline(points, {width: SPARK_W, height: SPARK_H, baseline: range === '1D' && series ? series.prevClose : null});
  if(!g) {
    const reason = failed || (series ? 'no prices yet' : 'not loaded');
    return h('span', {class: 'spark-cell'}, h('span', {class: 'spark-none muted small'}, `${DASH} chart: ${reason}`));
  }
  const words = `${RANGE_WORDS[range] || range}${range === '1D' && !isNum(series.prevClose) ? ' (from the open)' : ''}`;
  const change = pct(g.changePct);
  const svg = s(
    'svg',
    {
      'class': ['spark', g.direction],
      'viewBox': `0 0 ${SPARK_W} ${SPARK_H}`,
      'width': SPARK_W,
      'height': SPARK_H,
      'role': 'img',
      'aria-label': `${symbol} ${words}: ${change}`,
    },
    g.baselineY === null ? null : s('line', {class: 'spark-base', x1: 0, x2: SPARK_W, y1: g.baselineY, y2: g.baselineY}),
    s('polyline', {class: 'spark-line', points: g.points}),
    s('circle', {class: 'spark-end', cx: g.end.x, cy: g.end.y, r: '2.2'}),
  );
  return h(
    'span',
    {class: 'spark-cell'},
    svg,
    h('span', {'class': ['spark-chg', 'num', g.direction], 'aria-hidden': 'true'}, `${range} ${change}`),
  );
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
 * @description Whether a quote is stale: the server fell back to cached quotes, or (while the session is open) its trade
 * is over 15 minutes old.
 * @param {Object|null} q Quote.
 * @param { {stale: boolean, open: boolean, now: number} } o The response's stale flag, whether the session is open, now.
 * @returns {boolean} whether it is
 */
function quoteStale(q, {stale, open, now}) {
  if(!q || !isNum(q.price)) {
    return false;
  }
  return stale || (open && now - msOf(q.t) > QUOTE_OLD_MS);
}

/**
 * @description Writes a quote into its price and change elements (all of a symbol's, wherever they are).
 * @param {Element} price Price element (data-q-price).
 * @param {Element} chg Change element (data-q-chg) or null.
 * @param {Object|null} q Quote.
 * @param {boolean} stale Whether to mark it stale.
 */
function writeQuote(price, chg, q, stale) {
  const known = q && isNum(q.price);
  price.dataset.price = known ? String(q.price) : '';
  replace(
    price,
    stale ? h('span', {'class': 'q-stale', 'aria-hidden': 'true'}, '⚠ ') : null,
    known ? money(q.price) : DASH,
    stale ? h('span', {class: 'visually-hidden'}, ' (stale)') : null,
  );
  price.classList.toggle('is-stale', stale);
  if(chg) {
    chg.textContent = changeText(q);
    chg.className = ['q-chg', 'num', known ? trend(q.dayChangeUsd) : 'none'].join(' ');
  }
}

/**
 * @description A quote's price and day change, updatable in place by applyQuotes().
 * @param {string} symbol Symbol.
 * @param {Object|null} q Quote.
 * @param { {stale: boolean, open: boolean, now: number} } o As quoteStale().
 * @returns { {price: HTMLElement, chg: HTMLElement} } elements
 */
export function quoteFigures(symbol, q, o) {
  const price = h('span', {'class': 'q-price num', 'data-q-price': symbol});
  const chg = h('span', {'class': 'q-chg num', 'data-q-chg': symbol});
  writeQuote(price, chg, q, quoteStale(q, o));
  return {price, chg};
}

/**
 * @description Writes a new /v1/quotes body into every price and change on the screen.
 * @param {Element} root The screen.
 * @param {Object} body /v1/quotes body.
 * @param { {open: boolean, now: number} } o Whether the session is open, now.
 */
export function applyQuotes(root, body, {open, now}) {
  const bySymbol = new Map(body.quotes.map(q => [q.symbol, q]));
  for(const price of root.querySelectorAll('[data-q-price]')) {
    const sym = price.dataset.qPrice;
    const q = bySymbol.get(sym) || null;
    const chg = [...price.parentElement.querySelectorAll('[data-q-chg]')].find(c => c.dataset.qChg === sym) || null;
    writeQuote(price, chg, q, quoteStale(q, {stale: body.stale === true, open, now}));
  }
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
        el.classList.remove('q-flash-up', 'q-flash-down');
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
 * @param { {quotes: Object|null, open: boolean, polling: boolean} } o As lib/time.js liveStatus().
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

/**
 * @description A holding's price line: its sparkline (a month, or today's session) with the change, and the live price
 * with today's change.
 * @param {string} symbol Symbol.
 * @param {Object} r Results (quotes, sparks).
 * @param {Object} o quoteFigures() options.
 * @param {string} range 1D or 1M.
 * @returns {HTMLElement} div
 */
export function priceLine(symbol, r, o, range) {
  const {price, chg} = quoteFigures(symbol, quoteOf(r.quotes, symbol), o);
  const failed = r.sparks && !r.sparks.ok ? r.sparks.error || 'no answer' : null;
  return h('div', {class: 'qline'}, sparkCell(symbol, seriesOf(r.sparks, symbol), range, failed), h('span', {class: 'q-fig'}, price, chg));
}

/**
 * @description The quoteFigures() options of a screen: stale quotes, whether the session is open, now.
 * @param {Object} r Results (quotes).
 * @param {Object|null} day Today's sessions body.
 * @param {number} now Now.
 * @returns { {stale: boolean, open: boolean, now: number} } options
 */
export const quoteOpts = (r, day, now) => ({
  stale: Boolean(r.quotes && r.quotes.ok && r.quotes.body.stale),
  open: marketOpen(now, day),
  now,
});
