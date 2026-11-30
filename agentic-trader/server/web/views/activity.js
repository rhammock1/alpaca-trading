/*
 * Activity: both agents' feeds of the last 7 days, newest first, grouped by ET day, filtered All / Swing / Day / Alerts.
 * Reads /v1/activity?days=7&agent=...(&kind=alerts) and /v1/status for the open alerts' count.
 */

import {h} from '{{asset:dom.js}}';
import {clock, dayHeading, etDate} from '{{asset:lib/time.js}}';
import {card, chip, errorCard} from '{{asset:ui.js}}';

const FILTERS = Object.freeze([
  {id: 'all', label: 'All', path: '/v1/activity?days=7&agent=all'},
  {id: 'swing', label: 'Swing', path: '/v1/activity?days=7&agent=swing'},
  {id: 'day', label: 'Day', path: '/v1/activity?days=7&agent=day'},
  {id: 'alerts', label: 'Alerts', path: '/v1/activity?days=7&agent=all&kind=alerts'},
]);
const KIND_CHIP = Object.freeze({alert: ['! Alert', 'alert'], rejected: ['Rejected', null], checkin: ['Claude', null]});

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
    ),
  );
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
    const days = new Map();
    for(const item of r.feed.body.items) {
      const day = etDate(item.time);
      if(!days.has(day)) {
        days.set(day, []);
      }
      days.get(day).push(item);
    }
    if(!days.size) {
      return [filters, card('pad', h('p', {class: 'muted'}, 'Nothing in the last 7 days.'))];
    }
    return [filters, ...[...days].flatMap(([day, items]) => [
      h('h2', {class: 'day-h'}, dayHeading(day, ctx.now)),
      card('list feed', h('ul', {class: 'plain'}, items.map(itemRow))),
    ])];
  },
};
