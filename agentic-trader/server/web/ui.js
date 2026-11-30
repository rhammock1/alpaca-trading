/*
 * Shared pieces of the web app's screens: cards, signed figures, pills, the stop/target bar, the alert banner, error
 * cards. Figures carry their sign in text; colour only repeats it.
 */

import {h, s} from '{{asset:dom.js}}';
import {DASH, money, pct, trend, withoutAgent} from '{{asset:lib/format.js}}';
import {percentOf} from '{{asset:lib/bars.js}}';
import {alertHref, bySeverity} from '{{asset:lib/alerts.js}}';
import {clock} from '{{asset:lib/time.js}}';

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
  const reason = result.network ? 'the server did not answer' : `the server answered ${result.error || result.status}`;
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
