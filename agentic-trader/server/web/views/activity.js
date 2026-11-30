/*
 * Activity: both agents' feeds of the last 7 days, newest first, grouped by ET day, filtered All / Swing / Day / Alerts.
 * Reads /v1/activity?days=7&agent=...(&kind=alerts) and /v1/status for the open alerts' count. The server sends the newest
 * 200 items; "Show older" loads the next ones (before=nextBefore) and adds them below. Repeats of a day come as one line
 * with how many there were.
 */

import {h, replace} from '{{asset:dom.js}}';
import {get} from '{{asset:api.js}}';
import {clock, dayHeading, etDate} from '{{asset:lib/time.js}}';
import {card, chip, errorCard} from '{{asset:ui.js}}';

const FILTERS = Object.freeze([
  {id: 'all', label: 'All', path: '/v1/activity?days=7&agent=all'},
  {id: 'swing', label: 'Swing', path: '/v1/activity?days=7&agent=swing'},
  {id: 'day', label: 'Day', path: '/v1/activity?days=7&agent=day'},
  {id: 'alerts', label: 'Alerts', path: '/v1/activity?days=7&agent=all&kind=alerts'},
]);
const KIND_CHIP = Object.freeze({alert: ['! Alert', 'alert'], rejected: ['Rejected', null], checkin: ['Claude', null]});
// The older pages loaded for one feed path, kept across refreshes of that feed: {path, items, nextBefore}.
let older = {path: null, items: [], nextBefore: null};

/**
 * @description The filter of the route (All when unknown).
 * @param {Object} params {filter}.
 * @returns {Object} filter
 */
const filterOf = params => FILTERS.find(f => f.id === params.filter) || FILTERS[0];

/**
 * @description One feed item.
 * @param {Object} item Item.
 * @returns {HTMLElement} li
 */
function itemRow(item) {
  const [kindText, kindCls] = KIND_CHIP[item.kind] || [];
  return h(
    'li',
    {class: 'item'},
    h('time', {class: 'tm num', datetime: item.time}, clock(item.time)),
    h(
      'div',
      {class: 'grow'},
      h(
        'div',
        {class: 'who'},
        chip(item.agent === 'day' ? 'Day' : 'Swing', item.agent === 'day' ? 'day' : 'swing'),
        kindText ? chip(kindText, kindCls) : null,
      ),
      h('div', {class: 't'}, item.title),
      item.body ? h('div', {class: 's'}, item.body) : null,
      item.count > 1 ? h('div', {class: 'rep num'}, `${item.count} times since ${clock(item.firstTime)}`) : null,
    ),
  );
}

/**
 * @description The feed's day groups, newest first.
 * @param {Object[]} items Items, newest first.
 * @param {number} now Now.
 * @returns {HTMLElement[]} headings and cards
 */
function dayGroups(items, now) {
  const days = new Map();
  for(const item of items) {
    const day = etDate(item.time);
    if(!days.has(day)) {
      days.set(day, []);
    }
    days.get(day).push(item);
  }
  return [...days].flatMap(([day, list]) => [
    h('h2', {class: 'day-h'}, dayHeading(day, now)),
    card('list feed', h('ul', {class: 'plain'}, list.map(itemRow))),
  ]);
}

/**
 * @description The feed with the older pages loaded so far, and a way to load the next one.
 * @param {string} path The feed's path.
 * @param {Object} body Its first page.
 * @param {number} now Now.
 * @returns {HTMLElement} div
 */
function feed(path, body, now) {
  if(older.path !== path) {
    older = {path, items: [], nextBefore: body.nextBefore || null};
  }
  const box = h('div', {class: 'feed-box'});
  const status = h('p', {'class': 'muted small', 'role': 'status', 'aria-live': 'polite'});
  /**
   * @description Draws the items and the control.
   */
  function draw() {
    const seen = new Set(body.items.map(i => i.id));
    const items = [...body.items, ...older.items.filter(i => !seen.has(i.id))];
    const more = older.items.length ? older.nextBefore : body.nextBefore;
    /**
     * @description Loads the next older page and adds it.
     * @param {Event} ev Click.
     * @returns {Promise<void>}
     */
    const loadOlder = async (ev) => {
      const button = ev.currentTarget;
      button.disabled = true;
      const r = await get(`${path}&before=${encodeURIComponent(more)}`);
      if(older.path !== path) {
        return;
      }
      if(r.ok) {
        older.items = [...older.items, ...r.body.items];
        older.nextBefore = r.body.nextBefore || null;
        draw();
      } else {
        button.disabled = false;
        replace(status, 'Couldn\'t load older items. Try again.');
      }
    };
    replace(
      box,
      ...dayGroups(items, now),
      more ? h('button', {type: 'button', class: 'btn small older', onclick: loadOlder}, 'Show older') : null,
      status,
    );
  }
  draw();
  return box;
}

export default {
  tab: 'activity',
  title: 'Activity',
  primary: 'feed',
  requests: params => ({status: '/v1/status', feed: filterOf(params).path}),
  banner: null,
  /**
   * @description Renders the feed.
   * @param {Object} r Results by key.
   * @param {Object} ctx {now, retry, params}.
   * @returns {Array<Node>} content
   */
  render(r, ctx) {
    const current = filterOf(ctx.params);
    const open = r.status.ok ? r.status.body.alertsTotal : null;
    const filters = h(
      'nav',
      {'class': 'filters', 'aria-label': 'Filter the activity'},
      FILTERS.map(f => h('a', {
        'class': ['f', f.id === current.id ? 'on' : null],
        'href': f.id === 'all' ? '#/activity' : `#/activity/${f.id}`,
        'aria-current': f.id === current.id ? 'page' : null,
        'aria-label': f.id === 'alerts' && open ? `Alerts, ${open} open` : null,
      }, f.id === 'alerts' && open ? `Alerts · ${open}` : f.label)),
    );
    if(!r.feed.ok) {
      return [filters, errorCard('the activity', r.feed, ctx.retry)];
    }
    if(!r.feed.body.items.length) {
      return [filters, card('pad', h('p', {class: 'muted'}, 'Nothing in the last 7 days.'))];
    }
    return [filters, feed(current.path, r.feed.body, ctx.now)];
  },
};
