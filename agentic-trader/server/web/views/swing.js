/*
 * Swing: the sleeve, its holdings with a month's sparkline, their live price and their stop/target bars, buys waiting at
 * their limit, and this week's plan. Reads /v1/overview, /v1/holdings and /v1/plan (and /v1/status for the banner), the
 * month's sparklines, and the quotes of every holding of both agents (the day trader's holdings and today's sessions
 * only for that set of symbols and whether the session is open: one set for every screen, so they share the server's copy).
 */

import {h} from '{{asset:dom.js}}';
import {conf, isNum, money, plural, qty} from '{{asset:lib/format.js}}';
import {shortDate} from '{{asset:lib/time.js}}';
import {rangeBar} from '{{asset:lib/bars.js}}';
import {
  bookingNote, card, chevron, chip, errorCard, heading, isBooking, liveFigures, liveSlot, priceLine, quoteOf, quoteOpts,
  quotesPath, rangeTrack,
  signedMoney, signedPct, why,
} from '{{asset:ui.js}}';

/**
 * @description The sleeve card.
 * @param {Object} ov /v1/overview.
 * @returns {HTMLElement} card
 */
function sleeveCard(ov) {
  const since = ov.sinceStart;
  const ok = since.state === 'ok';
  const sinceWords = ok ? `since ${shortDate(since.startDate)}` : '';
  return card(
    'hero',
    h('div', {class: 'lbl'}, 'Swing sleeve'),
    h('div', {class: 'big num'}, money(ov.sleeve.equityUsd)),
    h(
      'div',
      {class: 'sub'},
      h(
        'span',
        null,
        signedMoney(ov.today.changeUsd),
        ' today ',
        h('span', {class: 'muted'}, '('),
        signedPct(ov.today.changePct),
        h('span', {class: 'muted'}, ')'),
      ),
      ok ? h('span', null, signedPct(since.traderPct), ` ${sinceWords}`) : h('span', {class: 'muted'}, since.message),
    ),
    h(
      'div',
      {class: 'kv kv3'},
      h('div', null, 'Invested', h('b', {class: 'num'}, money(ov.invested.valueUsd))),
      h('div', null, 'Cash', h('b', {class: 'num'}, money(ov.cash.sleeveCashUsd))),
      h('div', null, ok ? `SPY ${sinceWords}` : 'SPY', h('b', null, ok ? signedPct(since.spyPct) : '—')),
    ),
    why(ov.sleeve.unknownReason, ov.today.unknownReason, ov.invested.unknownReason),
  );
}

/**
 * @description What stops or limits buying, in one card (kill switch, halts, buys this week, cash after the reserve).
 * @param {Object} ov /v1/overview.
 * @param {number} now Now.
 * @returns {HTMLElement} card
 */
function statusCard(ov, now) {
  const st = ov.status;
  let stop = null;
  if(st.killSwitch) {
    stop = 'kill switch on';
  } else if(st.halts.length) {
    stop = st.halts.map(x => `${x.kind.replace(/_/g, ' ')} halt`).join(', ');
  } else if(st.sleeveStopsBuys) {
    stop = 'sleeve unknown';
  }
  const week = ov.buysThisWeek;
  const weekText = isNum(week.count) ? `${week.count} of ${week.cap} new buys this week` : 'New buys this week unknown';
  const free = isNum(ov.cash.availableUsd)
    ? `${money(ov.cash.availableUsd)} free after the ${money(ov.cash.reserveUsd, {whole: true})} reserve`
    : 'free cash unknown';
  return card(
    'ok-line',
    h('span', {class: ['pill', stop ? 'bad' : 'ok']}, h('span', {'class': 'dot', 'aria-hidden': 'true'}), stop ? `Buys stopped: ${stop}` : 'No halts'),
    h('span', {class: 'muted'}, `${weekText} · ${free}`),
    bookingNote(ov.booking, now),
    why(week.unknownReason),
  );
}

/**
 * @description A holding row with its sparkline, live price and stop/target bar.
 * @param {Object} p Holdings row.
 * @param {Object} r Results.
 * @param {Object} o quoteFigures() options.
 * @param {Object|null} [booking] The holdings' booking: its symbols' cost and P&L say "booking…".
 * @returns {HTMLElement} link
 */
function holdingRow(p, r, o, booking = null) {
  const plan = p.plan || {};
  const fig = liveFigures(p, quoteOf(r.quotes, p.symbol));
  const isNew = isBooking(booking, p.symbol);
  const bar = rangeBar({stop: plan.stop, target: plan.target, price: fig.price, avgCost: p.avgCost});
  return h('li', {'data-live-row': `swing:${p.symbol}`}, h(
    'a',
    {class: 'hold', href: `#/holding/swing/${p.symbol}`},
    h(
      'div',
      {class: 'l1'},
      h('span', null, h('span', {class: 'sym'}, p.symbol), p.name ? h('span', {class: 'nm'}, p.name) : null),
      isNew ? h('span', {class: 'pl muted'}, 'booking…')
        : h('span', {class: 'pl'}, signedMoney(fig.unrealizedUsd), h('span', {class: 'sep'}, ' · '), signedPct(fig.unrealizedPct)),
    ),
    priceLine(p.symbol, r, o, '1M'),
    h(
      'div',
      {class: 'l2'},
      isNew ? h('span', {class: 'muted'}, 'Cost booking…') : h('span', {class: 'num'}, `${qty(p.qty)} sh @ ${money(p.avgCost)}`),
      h('span', {class: 'num'}, isNew ? money(fig.price) : money(fig.valueUsd)),
    ),
    bar ? h(
      'div',
      {class: 'range'},
      rangeTrack(bar),
      h(
        'div',
        {class: 'rl'},
        h('span', null, 'Stop ', h('b', {class: 'num'}, money(plan.stop))),
        h('span', {class: bar.belowStop ? 'down' : null}, bar.note),
        h('span', null, 'Target ', h('b', {class: 'num'}, money(plan.target))),
      ),
    )
      : h('div', {class: 'rl'}, h('span', null, p.plan ? `Stop ${money(plan.stop)} · target ${money(plan.target)}` : 'No plan entry covers it')),
  ));
}

/**
 * @description The words of a plan action.
 * @param {Object} a Plan action (as /v1/plan actions[]).
 * @returns {string} text
 */
function actionDetail(a) {
  const parts = [];
  if(a.entry && (a.action === 'buy' || a.action === 'add')) {
    const up = isNum(a.targetUsd) ? `Up to ${money(a.targetUsd, {whole: true})}, ` : '';
    parts.push(`${up}limit ${money(a.entry.limitPrice)} until ${shortDate(a.entry.validUntil)}`);
  }
  if(a.status === 'filled') {
    parts.push('filled');
  }
  if(a.exitPlan) {
    parts.push(`stop ${money(a.exitPlan.stop)}`, `target ${money(a.exitPlan.target)}`);
    if(a.exitPlan.reviewBy) {
      parts.push(`review by ${shortDate(a.exitPlan.reviewBy)}`);
    }
  }
  return parts.join(' · ');
}

/**
 * @description This week's plan, the rejected actions and the market view.
 * @param {Object} plan /v1/plan.
 * @returns {Array<HTMLElement>} content
 */
function planSection(plan) {
  if(plan.state !== 'ok') {
    return [heading('This week\'s plan'), card('pad', h('p', {class: 'muted'}, plan.message || 'No plan yet.'))];
  }
  const aside = plan.review ? `review ${shortDate(plan.review.date)} · ${money(plan.review.costUsd)}` : null;
  const actions = plan.actions.map(a => h('li', null, h(
    'a',
    {class: 'item', href: `#/holding/swing/${a.symbol}`},
    h(
      'div',
      {class: 'grow'},
      h(
        'div',
        {class: 't'},
        `${a.symbol} · ${a.action}`,
        conf(a.confidence) ? chip(conf(a.confidence)) : null,
        a.origin === 'checkin' ? chip('check-in') : null,
      ),
      h('div', {class: 's num'}, actionDetail(a)),
    ),
    chevron(),
  )));
  const rejected = plan.rejected.map(x => h('li', {class: 'item'}, h(
    'div',
    {class: 'grow'},
    h('div', {class: 't'}, `${x.symbol || 'Unreadable action'}${x.action ? ` · ${x.action}` : ''}`, chip('rejected')),
    h('div', {class: 's'}, x.reasons.join('; ')),
  )));
  return [
    heading('This week\'s plan', aside),
    card('list', actions.length ? h('ul', {class: 'plain'}, actions) : h('p', {class: 'empty'}, 'No actions this week.')),
    rejected.length ? heading('Rejected by the code') : null,
    rejected.length ? card('list', h('ul', {class: 'plain'}, rejected)) : null,
    plan.marketView ? heading('Market view') : null,
    plan.marketView ? card('pad mv', plan.marketView) : null,
  ];
}

export default {
  tab: 'swing',
  title: 'Swing',
  primary: 'overview',
  requests: () => ({
    status: '/v1/status',
    overview: '/v1/overview',
    holdings: '/v1/holdings',
    plan: '/v1/plan',
    dayHoldings: '/v1/day/holdings',
    session: '/v1/day/sessions',
  }),
  /**
   * @description The quotes of every holding of both agents, and the holdings' month sparklines.
   * @param {Object} r Results.
   * @returns {Object} more requests
   */
  follow(r) {
    const more = {};
    const quotes = quotesPath(r.holdings, r.dayHoldings);
    const own = r.holdings.ok ? r.holdings.body.positions.map(p => p.symbol) : [];
    if(quotes) {
      more.quotes = quotes;
    }
    if(own.length) {
      more.sparks = `/v1/sparklines?symbols=${own.join(',')}&range=1M`;
    }
    return more;
  },
  /**
   * @description The prices this screen polls, today's calendar for whether the session is open, and its rows built
   *   again from the latest quotes (app.js puts in place those that changed).
   * @param {Object} r Results.
   * @returns { {path: string|null, day: Object|null, parts: Function} } live prices
   */
  live(r) {
    const day = r.session.ok ? r.session.body : null;
    const positions = r.holdings.ok ? r.holdings.body.positions : [];
    const booking = r.holdings.ok ? r.holdings.body.booking : null;
    return {
      path: quotesPath(r.holdings, r.dayHoldings),
      day,
      parts: (now, latest) => positions.map(p => [`swing:${p.symbol}`, holdingRow(p, latest, quoteOpts(latest, day, now), booking)]),
    };
  },
  banner: alert => alert.agent === 'swing',
  alertTotal: st => st.agents.swing.alerts,
  stripAgent: true,
  /**
   * @description Renders the swing screen.
   * @param {Object} r Results by key.
   * @param {Object} ctx {now, retry}.
   * @returns {Array<Node>} content
   */
  render(r, ctx) {
    const out = [];
    if(r.overview.ok) {
      out.push(sleeveCard(r.overview.body), statusCard(r.overview.body, ctx.now));
    } else {
      out.push(errorCard('the swing sleeve', r.overview, ctx.retry));
    }
    if(r.holdings.ok) {
      const hd = r.holdings.body;
      const o = quoteOpts(r, r.session.ok ? r.session.body : null, ctx.now);
      out.push(heading(`Holdings · ${hd.positions.length}`, hd.positions.length ? liveSlot() : 'losers first'));
      out.push(card('list holds', hd.positions.length
        ? h('ul', {class: 'plain'}, hd.positions.map(p => holdingRow(p, r, o, hd.booking)))
        : h('p', {class: 'empty'}, 'Nothing held.'), why(hd.unknownReason)));
      if(hd.positions.length) {
        out.push(h('p', {class: 'note'}, 'Losers first · line = 1 month of daily closes · ring = price · tick = average cost'));
      }
      if(hd.pending.length) {
        out.push(heading('Waiting to buy', plural(hd.pending.length, 'entry', 'entries')));
        out.push(card('list', h('ul', {class: 'plain'}, hd.pending.map(p => h(
          'li',
          {class: 'item'},
          h(
            'div',
            {class: 'grow'},
            h('div', {class: 't'}, `${p.symbol} · ${p.action}`, conf(p.confidence) ? chip(conf(p.confidence)) : null),
            h('div', {class: 's num'}, `limit ${money(p.limitPrice)} until ${shortDate(p.validUntil)} · now ${money(p.price)}`),
          ),
          h('div', {class: 'r'}, chip({waiting: 'above limit', at_limit: 'at limit', no_price: 'no price'}[p.status] || p.status)),
        )))));
      }
    } else {
      out.push(heading('Holdings'), errorCard('the holdings', r.holdings, ctx.retry));
    }
    if(r.plan.ok) {
      out.push(...planSection(r.plan.body).filter(Boolean));
    } else {
      out.push(heading('This week\'s plan'), errorCard('the plan', r.plan, ctx.retry));
    }
    return out;
  },
};
