/*
 * Overview: a ticker strip of every holding of both agents, both sleeves added up, each agent's card, what comes up,
 * Claude's spend this month. Reads /v1/status, /v1/overview (swing), /v1/day/overview, both agents' holdings (for the
 * strip's symbols), today's /v1/day/sessions (when the session is open) and the quotes of every holding.
 */

import {h} from '{{asset:dom.js}}';
import {money, plural, isNum} from '{{asset:lib/format.js}}';
import {clock, clockOrWhen, countdown, monthName, ranAt, shortDate, weekdayDate} from '{{asset:lib/time.js}}';
import {
  card, chevron, errorCard, heading, liveSlot, pill, quoteFigures, quoteOf, quoteOpts, quotesPath, row, signedMoney,
  signedPct, why,
} from '{{asset:ui.js}}';

/**
 * @description The pill of an agent's state, in words.
 * @param {Object} agent /v1/status agent.
 * @returns {HTMLElement} pill
 */
export function statePill(agent) {
  const alerts = agent.alerts ? ` · ${plural(agent.alerts, 'alert')}` : '';
  switch(agent.state) {
    case 'not_started':
      return pill('Not started', 'neutral');
    case 'kill_switch':
      return pill(`Kill switch on${alerts}`, 'bad');
    case 'halted':
      return pill(`Buys halted${alerts}`, 'bad');
    case 'stale':
      return pill(`No recent run${alerts}`, 'warn');
    default:
      return pill(`Running${alerts}`, agent.alerts ? 'warn' : 'ok');
  }
}

const AGENT_TAG = Object.freeze({swing: ['S', 'Swing'], day: ['D', 'Day']});

/**
 * @description The strip's holdings: [agent, symbol], swing's first.
 * @param {Object} r Results (holdings, dayHoldings).
 * @returns {Array<string[]>} holdings
 */
const stripRows = r => [
  ...r.holdings.ok ? r.holdings.body.positions.map(p => ['swing', p.symbol]) : [],
  ...r.dayHoldings.ok ? r.dayHoldings.body.positions.map(p => ['day', p.symbol]) : [],
];

/**
 * @description One tick of the strip: symbol, agent, price and today's change, a link to the holding.
 * @param {string} agent Agent.
 * @param {string} symbol Symbol.
 * @param {Object} r Results (quotes).
 * @param {Object} o quoteOpts().
 * @returns {HTMLElement} li
 */
function tick(agent, symbol, r, o) {
  const [tag, name] = AGENT_TAG[agent];
  const {price, chg} = quoteFigures(symbol, quoteOf(r.quotes, symbol), o);
  return h('li', {'data-live-row': `tick:${agent}:${symbol}`}, h(
    'a',
    {class: 'tick', href: `#/holding/${agent}/${symbol}`},
    h(
      'span',
      {class: 't-top'},
      h('span', {class: 't-sym'}, symbol),
      h('span', {'class': ['t-tag', agent], 'aria-hidden': 'true'}, tag),
      h('span', {class: 'visually-hidden'}, ` ${name}, `),
    ),
    price,
    chg,
  ));
}

/**
 * @description The ticker strip: every holding of both agents (symbol, agent, price, day change), each a link to it,
 * scrolled sideways by hand (it never moves by itself). The live line says Live, Closed or Stale.
 * @param {Object} r Results (holdings, dayHoldings, quotes, session).
 * @param {number} now Now.
 * @returns {HTMLElement} section
 */
function tickerStrip(r, now) {
  const o = quoteOpts(r, r.session.ok ? r.session.body : null, now);
  const items = stripRows(r).map(([agent, symbol]) => tick(agent, symbol, r, o));
  const quotesFailed = r.quotes && !r.quotes.ok ? r.quotes : null;
  const missing = [
    r.holdings.ok ? null : 'swing\'s holdings could not be loaded',
    r.dayHoldings.ok ? null : 'the day trader\'s holdings could not be loaded',
    quotesFailed ? `prices: ${quotesFailed.error || 'no answer'}` : null,
  ];
  return h(
    'section',
    {'class': 'ticker', 'aria-label': 'Prices of every holding'},
    h('div', {class: 'ticker-head'}, h('span', {class: 'lbl'}, 'Holdings'), liveSlot()),
    items.length ? h('ul', {class: 'ticker-list plain'}, items) : h('p', {class: 'empty small'}, 'Nothing held.'),
    why(...missing),
  );
}

/**
 * @description The combined card: both sleeves' value and today's change.
 * @param {Object} status /v1/status.
 * @returns {HTMLElement} card
 */
function combinedCard(status) {
  const c = status.combined;
  const both = c.agents.length > 1;
  const label = `${both ? 'Both sleeves' : 'Swing sleeve'} · started with ${money(c.startingCapitalUsd, {whole: true})}`;
  return card(
    'combined',
    h(
      'div',
      {class: 'combined-row'},
      h('div', null, h('div', {class: 'lbl'}, label), h('div', {class: 'big num'}, money(c.equityUsd))),
      h(
        'div',
        {class: 'right'},
        h('div', {class: 'lbl'}, 'Today'),
        signedMoney(c.todayUsd, {class: 'today-usd'}),
        h('div', null, signedPct(c.todayPct, {class: 'today-pct'})),
      ),
    ),
    why(c.unknownReason),
  );
}

/**
 * @description One agent's card.
 * @param {Object} o {name, href, agent (status), equity, today, since, spy, positions, last, next, nextLabel, reasons, now}
 * @returns {HTMLElement} card
 */
function agentCard(o) {
  return h(
    'a',
    {class: 'card agent', href: o.href},
    h('div', {class: 'name'}, h('h2', null, o.name), chevron()),
    h('div', {class: 'state'}, statePill(o.agent)),
    h('div', {class: 'val num'}, money(o.equity)),
    row('Today', signedMoney(o.today)),
    row(o.sinceLabel, signedPct(o.since)),
    row('SPY', signedPct(o.spy)),
    row('Positions', o.positions),
    h('hr'),
    row('Last run', ranAt(o.last, o.now)),
    row(o.nextLabel, o.next),
    why(...o.reasons),
  );
}

/**
 * @description Swing's card from status and its overview.
 * @param {Object} agent Status agent.
 * @param {Object|null} ov /v1/overview body (null when it failed).
 * @param {number} now Now.
 * @returns {HTMLElement} card
 */
function swingCard(agent, ov, now) {
  const since = ov && ov.sinceStart;
  const sinceOk = since && since.state === 'ok';
  return agentCard({
    name: 'Swing',
    href: '#/swing',
    agent,
    equity: ov ? ov.sleeve.equityUsd : null,
    today: ov ? ov.today.changeUsd : null,
    sinceLabel: sinceOk ? `Since ${shortDate(since.startDate)}` : 'Since start',
    since: sinceOk ? since.traderPct : null,
    spy: sinceOk ? since.spyPct : null,
    positions: ov && isNum(ov.invested.positions) ? `${ov.invested.positions} of ${ov.invested.maxPositions}` : '—',
    last: agent.lastRunAt,
    nextLabel: 'Next run',
    next: agent.nextRunAt ? `~${clockOrWhen(agent.nextRunAt, now)}` : '—',
    now,
    reasons: [
      ov ? null : 'its overview could not be loaded',
      ov && ov.sleeve.unknownReason,
      ov && ov.today.unknownReason,
      since && since.state !== 'ok' ? since.message : null,
      agent.nextRunAt ? null : agent.nextRunUnknownReason,
    ],
  });
}

/**
 * @description The day trader's card from status and its overview.
 * @param {Object} agent Status agent.
 * @param {Object|null} ov /v1/day/overview body.
 * @param {number} now Now.
 * @returns {HTMLElement} card
 */
function dayCard(agent, ov, now) {
  const started = ov && ov.started;
  const since = started ? ov.sinceStart : null;
  const sinceOk = since && since.state === 'ok';
  const session = started ? ov.nextSession : null;
  return agentCard({
    name: 'Day',
    href: '#/day',
    agent,
    equity: started ? ov.sleeve.equityUsd : null,
    today: started ? ov.today.changeUsd : null,
    sinceLabel: sinceOk ? `Since ${shortDate(since.startDate)}` : 'Since start',
    since: sinceOk ? since.traderPct : null,
    spy: sinceOk ? since.spyPct : null,
    positions: started && isNum(ov.positions.count) ? `${ov.positions.count} of ${ov.positions.max}` : '—',
    last: agent.lastRunAt,
    nextLabel: 'Next session',
    next: session && session.at ? clockOrWhen(session.at, now) : '—',
    now,
    reasons: [
      ov ? null : 'its overview could not be loaded',
      ov && !ov.started ? ov.unknownReason : null,
      started ? ov.sleeve.unknownReason : null,
      started ? ov.today.unknownReason : null,
      since && since.state !== 'ok' ? since.message : null,
      session && !session.at ? session.unknownReason : null,
    ],
  });
}

/**
 * @description The right-hand side of a coming-up item.
 * @param {Object} item Item.
 * @param {number} now Now.
 * @returns {HTMLElement} div
 */
function comingUpWhen(item, now) {
  if(!item.at) {
    return h('div', {class: 'r num'}, '—');
  }
  if(item.kind === 'swing_review') {
    const word = item.state === 'failed' || item.state === 'missed' ? `${item.state} · ` : '';
    return h('div', {class: 'r num'}, `${word}${weekdayDate(item.at)}`);
  }
  const lead = item.kind === 'same_day_sells' ? `from ${clock(item.at)}` : clock(item.at);
  return h('div', {class: 'r num'}, lead, h('div', {class: 's'}, countdown(item.at, now)));
}

/**
 * @description The coming-up list.
 * @param {Object} status /v1/status.
 * @param {number} now Now.
 * @returns {Array<HTMLElement>} heading and card
 */
function comingUp(status, now) {
  const items = status.comingUp.map((item) => {
    const agentName = item.agent === 'day' ? 'Day' : 'Swing';
    return h(
      'li',
      {class: 'item'},
      h('div', {class: 'grow'}, h('div', {class: 't'}, item.title), h('div', {class: 's'}, `${agentName} · ${item.detail || ''}`)),
      comingUpWhen(item, now),
    );
  });
  return [
    heading('Coming up'),
    card(
      'list',
      items.length ? h('ul', {class: 'plain'}, items) : h('p', {class: 'empty'}, 'Nothing scheduled.'),
      why(status.comingUpUnknownReason),
    ),
  ];
}

/**
 * @description Claude's spend this month, per agent.
 * @param {Object|null} swing /v1/overview.
 * @param {Object|null} day /v1/day/overview.
 * @returns {Array<HTMLElement>|null} heading and card
 */
function claudeSpend(swing, day) {
  const items = [];
  if(swing) {
    const sp = swing.spend;
    items.push(h(
      'li',
      {class: 'item'},
      h(
        'div',
        {class: 'grow'},
        h('div', {class: 't'}, 'Swing'),
        sp.unreadable ? h('div', {class: 's down'}, 'Spend file unreadable: counted as the cap reached') : null,
      ),
      h('div', {class: 'r num'}, money(sp.spentUsd), h('span', {class: 'muted'}, ` of ${money(sp.capUsd, {whole: true})}`)),
    ));
  }
  if(day && day.started) {
    const c = day.claude;
    items.push(h(
      'li',
      {class: 'item'},
      h(
        'div',
        {class: 'grow'},
        h('div', {class: 't'}, 'Day'),
        h('div', {class: 's num'}, `today ${money(c.todayUsd)} · ${isNum(c.callsToday) ? c.callsToday : '—'} of ${c.maxCallsPerDay} calls`),
        c.unreadable ? h('div', {class: 's down'}, 'Usage file unreadable: counted as the cap reached') : null,
      ),
      h('div', {class: 'r num'}, money(c.monthUsd), h('span', {class: 'muted'}, ` of ${money(c.capUsd, {whole: true})}`)),
    ));
  }
  if(!items.length) {
    return null;
  }
  const month = swing ? swing.spend.month : day.claude.month;
  return [heading('Claude this month', monthName(month)), card(
    'list',
    h('ul', {class: 'plain'}, items),
    why(day && day.started ? day.claude.unknownReason : null),
  )];
}

export default {
  tab: 'overview',
  title: 'Overview',
  primary: 'status',
  requests: () => ({
    status: '/v1/status',
    swing: '/v1/overview',
    day: '/v1/day/overview',
    holdings: '/v1/holdings',
    dayHoldings: '/v1/day/holdings',
    session: '/v1/day/sessions',
  }),
  /**
   * @description The quotes of every holding of both agents.
   * @param {Object} r Results.
   * @returns {Object} more requests
   */
  follow(r) {
    const path = quotesPath(r.holdings, r.dayHoldings);
    return path ? {quotes: path} : {};
  },
  /**
   * @description The prices this screen polls, today's calendar for whether the session is open, and its ticks built
   *   again from the latest quotes (app.js puts in place those that changed).
   * @param {Object} r Results.
   * @returns { {path: string|null, day: Object|null, parts: Function} } live prices
   */
  live(r) {
    const day = r.session.ok ? r.session.body : null;
    const rows = stripRows(r);
    return {
      path: quotesPath(r.holdings, r.dayHoldings),
      day,
      parts: (now, latest) => rows.map(([agent, symbol]) => [`tick:${agent}:${symbol}`, tick(agent, symbol, latest, quoteOpts(latest, day, now))]),
    };
  },
  banner: () => true,
  alertTotal: st => st.alertsTotal,
  /**
   * @description Renders the overview.
   * @param {Object} r Results by key.
   * @param {Object} ctx {now, retry, signOut}.
   * @returns {Array<Node>} content
   */
  render(r, ctx) {
    const swing = r.swing.ok ? r.swing.body : null;
    const day = r.day.ok ? r.day.body : null;
    if(!r.status.ok) {
      return [tickerStrip(r, ctx.now), errorCard('the status of both agents', r.status, ctx.retry)];
    }
    const status = r.status.body;
    const out = [
      tickerStrip(r, ctx.now),
      combinedCard(status),
      h('div', {class: 'duo'}, swingCard(status.agents.swing, swing, ctx.now), dayCard(status.agents.day, day, ctx.now)),
      r.swing.ok ? null : errorCard('the swing overview', r.swing, ctx.retry),
      r.day.ok ? null : errorCard('the day overview', r.day, ctx.retry),
      ...comingUp(status, ctx.now),
      ...claudeSpend(swing, day) || [],
    ];
    if(swing && swing.status.halts.length) {
      out.splice(3, 0, card(
        'pad note-card',
        h('strong', null, 'Swing: '),
        swing.status.halts.map(x => `${x.kind.replace(/_/g, ' ')} halt${x.reason ? ` (${x.reason})` : ''}`).join(', '),
      ));
    }
    out.push(h(
      'div',
      {class: 'foot'},
      h('p', null, 'Read-only: nothing here can trade, cancel or change anything.'),
      h('button', {type: 'button', class: 'btn link', onclick: ctx.signOut}, 'Sign out of this browser'),
    ));
    return out;
  },
};
