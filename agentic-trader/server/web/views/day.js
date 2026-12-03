/*
 * Day trader: the sleeve, whether it may buy, its holdings with today's sparkline, their live price and deadlines,
 * today's trades, today's planning sessions and the last trading day's. Reads /v1/day/overview, /v1/day/holdings,
 * /v1/day/trades, /v1/day/sessions (today's, then the previous trading day's), /v1/status for the banner, the holdings'
 * 1D sparklines, and the quotes of every holding of both agents (swing's holdings only for that set of symbols: one set
 * for every screen, so they share the server's copy).
 */

import {h} from '{{asset:dom.js}}';
import {heldFor, isNum, money, plural, qty} from '{{asset:lib/format.js}}';
import {clock, closeLabel, countdown, monthName, msOf, sessionReason, shortDate, tradingDayLabel, when} from '{{asset:lib/time.js}}';
import {rangeBar} from '{{asset:lib/bars.js}}';
import {
  bookingNote, card, chip, errorCard, heading, isBooking, liveFigures, liveSlot, priceLine, quoteOf, quoteOpts,
  quotesPath, rangeTrack,
  signedMoney, signedPct, why,
} from '{{asset:ui.js}}';

const HORIZON = Object.freeze({same_day: 'Same day', two_day: 'Two day'});
const EXIT_REASON = Object.freeze({
  stop: 'Stop',
  target: 'Target',
  plan_exit: 'Claude\'s exit',
  overdue: 'Overdue',
  deadline: 'Deadline',
  horizon_shortened: 'Horizon shortened',
});

/**
 * @description The sleeve card.
 * @param {Object} ov /v1/day/overview (started).
 * @returns {HTMLElement} card
 */
function sleeveCard(ov) {
  const since = ov.sinceStart;
  const ok = since.state === 'ok';
  return card(
    'hero',
    h('div', {class: 'lbl'}, 'Day sleeve'),
    h('div', {class: 'big num'}, money(ov.sleeve.equityUsd)),
    h(
      'div',
      {class: 'sub'},
      h('span', null, signedMoney(ov.today.changeUsd), ' today (', signedPct(ov.today.changePct), ')'),
      ok ? h('span', null, signedPct(since.traderPct), ` since ${shortDate(since.startDate)}`) : h('span', {class: 'muted'}, since.message),
    ),
    h(
      'div',
      {class: 'kv kv3'},
      h('div', null, 'Realized today', h('b', null, signedMoney(ov.today.realizedUsd))),
      h('div', null, 'Cash', h('b', {class: 'num'}, money(ov.sleeve.cashUsd))),
      h('div', null, ok ? `SPY since ${shortDate(since.startDate)}` : 'SPY', h('b', null, ok ? signedPct(since.spyPct) : '—')),
    ),
    why(ov.sleeve.unknownReason, ov.today.unknownReason),
  );
}

/**
 * @description Whether the day trader may buy, and today's loss against its stop.
 * @param {Object} ov /v1/day/overview (started).
 * @param {number} now Now.
 * @returns {HTMLElement} card
 */
function buysCard(ov, now) {
  const b = ov.buys;
  const loss = b.dailyLoss;
  const lossText = isNum(loss.usedUsd) ? `loss today ${money(loss.usedUsd)} of ${money(loss.limitUsd, {whole: true})} stop` : null;
  return card(
    'ok-line',
    h(
      'span',
      {class: ['pill', b.allowed ? 'ok' : 'bad']},
      h('span', {'class': 'dot', 'aria-hidden': 'true'}),
      b.allowed ? 'Buys allowed' : 'Buys stopped',
    ),
    lossText ? h('span', {class: 'muted num'}, lossText) : null,
    b.allowed ? null : h('p', {class: 'reasons'}, b.reasons.join('; ')),
    bookingNote(ov.booking, now),
    b.disputedSymbols && b.disputedSymbols.length ? h('p', {class: 'reasons'}, `Disputed: ${b.disputedSymbols.join(', ')}`) : null,
    // While new fills are being booked, the note says why the loss is unknown.
    ov.booking ? null : why(loss.unknownReason),
  );
}

/**
 * @description The deadline line of a holding: "Sell from today 15:30" and how long until then.
 * @param {Object} p Day holding.
 * @param {number} now Now.
 * @returns {HTMLElement} div
 */
function deadlineLine(p, now) {
  const left = countdown(p.sellFrom, now);
  let right;
  if(p.flags.overdue) {
    right = h('span', {class: 'down due'}, left ? `! overdue · ${left}` : '! overdue');
  } else if(p.flags.due) {
    right = h('span', {class: 'due'}, 'due now');
  } else {
    right = h('span', {class: 'num'}, h('span', {'aria-hidden': 'true'}, '⏱ '), left || '—');
  }
  // A missing or unreadable time is a dash and says so; it never breaks the screen.
  const known = Number.isFinite(msOf(p.sellFrom));
  return h(
    'div',
    {class: 'clock'},
    h(
      'span',
      null,
      'Sell from ',
      h('b', {class: 'num'}, when(p.sellFrom, now)),
      known ? null : h('span', {class: 'muted'}, ' · time unknown'),
      known && p.sellFromAssumed ? ' at the earliest' : '',
    ),
    right,
  );
}

/**
 * @description The warning lines of a holding (below stop, exit failing or blocked, fills missing), in words.
 * @param {Object} p Day holding.
 * @param {string|null} nextRunAt When the runner tries again.
 * @param {boolean} booking Its new fills are being booked (then they are not missing).
 * @returns {Array<HTMLElement>} lines
 */
function flagLines(p, nextRunAt, booking) {
  const f = p.flags;
  const lines = [];
  if(f.exitFailing) {
    const what = [f.belowStop ? 'Below stop' : null, `sell refused (${p.exitFailingReason || 'reason unknown'})`]
      .filter(Boolean).join(' · ');
    lines.push(h(
      'div',
      {class: 'flag down'},
      h('span', null, `! ${what}`),
      nextRunAt ? h('span', {class: 'num'}, `retry ${clock(nextRunAt)}`) : null,
    ));
  } else if(f.belowStop) {
    lines.push(h('div', {class: 'flag down'}, h('span', null, '! Below stop')));
  }
  if(f.exitBlocked) {
    lines.push(h('div', {class: 'flag down'}, h('span', null, `! Can't sell yet${p.exitBlockedReason ? `: ${p.exitBlockedReason}` : ''}`)));
  }
  if(f.exitResting) {
    lines.push(h('div', {class: 'flag muted'}, h('span', null, 'Sell order resting')));
  }
  if(booking) {
    lines.push(h('div', {class: 'flag muted'}, h('span', null, 'New trade: the next run records its cost')));
  } else if(f.lagging) {
    lines.push(h('div', {class: 'flag warn-text'}, h('span', null, '! Fills may be missing from its books')));
  }
  return lines;
}

/**
 * @description A holding row.
 * @param {Object} p Day holding.
 * @param {number} now Now.
 * @param {string|null} nextRunAt Next run.
 * @param { {r: Object, o: Object} } prices Results (quotes, sparks) and quoteFigures() options.
 * @param {Object|null} [booking] The holdings' booking: its symbols' cost and P&L say "booking…".
 * @returns {HTMLElement} li
 */
function holdingRow(p, now, nextRunAt, prices, booking = null) {
  const fig = liveFigures(p, quoteOf(prices.r.quotes, p.symbol));
  const isNew = isBooking(booking, p.symbol);
  // Not in its books yet: only the price is known.
  const isUnbooked = isNew && !isNum(p.qty);
  const bar = isUnbooked ? null : rangeBar({stop: p.stop, target: p.target, price: fig.price, avgCost: p.avgCost});
  return h('li', {'data-live-row': `day:${p.symbol}`}, h(
    'a',
    {class: 'hold', href: `#/holding/day/${p.symbol}`},
    h(
      'div',
      {class: 'l1'},
      h(
        'span',
        null,
        h('span', {class: 'sym'}, p.symbol),
        p.horizon ? chip(HORIZON[p.horizon] || p.horizon, p.horizon === 'two_day' ? 'two' : null) : null,
        p.flags.dust ? chip('dust') : null,
      ),
      isNew ? h('span', {class: 'pl muted'}, 'booking…')
        : h('span', {class: 'pl'}, signedMoney(fig.unrealizedUsd), h('span', {class: 'sep'}, ' · '), signedPct(fig.unrealizedPct)),
    ),
    priceLine(p.symbol, prices.r, prices.o, '1D'),
    h(
      'div',
      {class: 'l2'},
      isNew ? h('span', {class: 'muted'}, 'Cost booking…') : h('span', {class: 'num'}, `${qty(p.qty)} sh @ ${money(p.avgCost)}`),
      h('span', {class: 'num'}, isNew ? money(fig.price) : money(fig.valueUsd)),
    ),
    bar ? h('div', {class: 'range'}, rangeTrack(bar)) : null,
    isUnbooked ? null : h(
      'div',
      {class: 'rl'},
      h('span', null, 'Stop ', h('b', {class: 'num'}, money(p.stop))),
      bar ? h('span', {class: bar.belowStop ? 'down' : 'muted'}, bar.note) : null,
      h('span', null, 'Target ', h('b', {class: 'num'}, p.target === null ? 'none' : money(p.target))),
    ),
    isUnbooked ? null : deadlineLine(p, now),
    flagLines(p, nextRunAt, isNew),
    p.factsRecorded || isUnbooked ? null : h('div', {class: 'flag muted'}, 'No exit record: same day, stop 5% under cost'),
  ));
}

/**
 * @description A closed lot of today's trades.
 * @param {Object} l Lot.
 * @returns {HTMLElement} li
 */
function tradeRow(l) {
  const bought = when(l.boughtAt, Date.parse(l.soldAt)).replace(/^today /, '');
  return h(
    'li',
    {class: 'item'},
    h(
      'div',
      {class: 'grow'},
      h('div', {class: 't'}, l.symbol, chip(EXIT_REASON[l.exitReason] || 'Sold')),
      h('div', {class: 's num'}, `${qty(l.qty)} sh · ${bought} → ${clock(l.soldAt)} · held ${heldFor(l.heldMinutes)}`),
    ),
    h('div', {class: 'r'}, h('div', null, signedMoney(l.pnlUsd, {class: 'strong'})), h('div', null, signedPct(l.pnlPct, {class: 'small'}))),
  );
}

/**
 * @description What a planning session gave: "3 buys (MSFT, NVDA, KO), exit LLY, 1 rejected".
 * @param {Object} x Session.
 * @returns {string} text
 */
function sessionSummary(x) {
  const buys = x.actions.filter(a => a.action === 'buy' || a.action === 'add').map(a => a.symbol);
  const others = x.actions.filter(a => a.action !== 'buy' && a.action !== 'add').map(a => `${a.action} ${a.symbol}`);
  const parts = [];
  if(buys.length) {
    parts.push(`${plural(buys.length, 'buy')} (${buys.join(', ')})`);
  }
  parts.push(...others);
  if(x.rejected) {
    parts.push(`${x.rejected} rejected`);
  }
  return parts.length ? parts.join(', ') : 'No changes';
}

// What the screen calls a session that was not held: missed or skipped (the day report's "not held"); the line under it says why.
const NOT_HELD = Object.freeze(['missed', 'skipped']);

const SESSION_ICON = Object.freeze({
  done: ['done', '✓'],
  next: ['next', '›'],
  running: ['next', '…'],
  planned: ['later', '·'],
  skipped: ['skipped', '!'],
  missed: ['skipped', '!'],
  failed: ['bad', '✕'],
});

/**
 * @description A session's state in words: "not held" for a missed or skipped one.
 * @param {string} state Its state.
 * @returns {string} text
 */
const stateWord = state => (NOT_HELD.includes(state) ? 'not held' : state);

/**
 * @description A session row (or a group of planned ones).
 * @param {Object[]} group Sessions (several only when planned).
 * @param {Object} day Sessions response (halfDay, close).
 * @param {number} now Now.
 * @returns {HTMLElement} li
 */
function sessionRow(group, day, now) {
  const [x] = group;
  const [cls, mark] = SESSION_ICON[x.state] || ['later', '·'];
  const ids = group.map(g => g.id.replace(/^0/, '')).join(' · ');
  let sub;
  let right = h('div', {class: 'r num muted'}, '—');
  switch(x.state) {
    case 'done':
      sub = x.reason || sessionSummary(x);
      right = h('div', {class: 'r num'}, money(x.costUsd));
      break;
    case 'next':
      sub = countdown(x.at, now);
      break;
    case 'running':
      sub = 'Claude is being asked';
      break;
    case 'planned':
      sub = 'planned';
      break;
    case 'missed':
      sub = 'Not begun within 20 minutes of its start';
      break;
    default:
      sub = sessionReason(x.reason, day) || x.state;
      right = h('div', {class: 'r num muted'}, money(x.costUsd));
  }
  return h(
    'li',
    {class: ['item', x.state === 'planned' ? 'later' : null]},
    h('span', {'class': ['ico', cls], 'aria-hidden': 'true'}, mark),
    h('div', {class: 'grow'}, h('div', {class: 't'}, x.state === 'planned' ? ids : `${ids} · ${stateWord(x.state)}`), h('div', {class: 's'}, sub)),
    right,
  );
}

/**
 * @description The session rows of a day, consecutive planned sessions grouped.
 * @param {Object} day Sessions response.
 * @param {number} now Now.
 * @returns {HTMLElement[]} rows
 */
function sessionRows(day, now) {
  const groups = [];
  for(const x of day.sessions) {
    const last = groups[groups.length - 1];
    if(last && x.state === 'planned' && last[0].state === 'planned') {
      last.push(x);
    } else {
      groups.push([x]);
    }
  }
  return groups.map(g => sessionRow(g, day, now));
}

/**
 * @description Today's planning sessions.
 * @param {Object} day Sessions response.
 * @param {Object|null} ov Day overview (for the spend).
 * @param {number} now Now.
 * @returns {Array<HTMLElement>} content
 */
function todaySessions(day, ov, now) {
  const c = ov && ov.started ? ov.claude : null;
  const aside = c ? `today ${money(c.todayUsd)} · ${monthName(c.month)} ${money(c.monthUsd)} of ${money(c.capUsd, {whole: true})}` : null;
  const rh = day.rehearsals && day.rehearsals.calls ? ` · ${plural(day.rehearsals.calls, 'rehearsal')} (${money(day.rehearsals.costUsd)})` : '';
  let note = null;
  if(day.tradingDay === false) {
    note = 'No trading today.';
  } else if(isNum(day.maxCalls)) {
    note = `${isNum(day.calls) ? day.calls : '—'} of ${day.maxCalls} calls today${rh}`;
  }
  const half = day.halfDay ? `Half day: ${closeLabel(day)}.` : null;
  return [
    heading('Planning sessions', aside),
    card(
      'list sess',
      day.sessions.length ? h('ul', {class: 'plain'}, sessionRows(day, now)) : h('p', {class: 'empty'}, 'No sessions today.'),
      half || note ? h('p', {class: 'card-note'}, [half, note].filter(Boolean).join(' ')) : null,
      why(day.unknownReason),
    ),
  ];
}

/**
 * @description The previous trading day's sessions.
 * @param {Object} day Sessions response for that date.
 * @param {number} now Now.
 * @returns {Array<HTMLElement>} content
 */
function previousSessions(day, now) {
  return [
    heading('Last trading day', tradingDayLabel(day)),
    card(
      'list sess',
      day.sessions.length ? h('ul', {class: 'plain'}, sessionRows(day, now))
        : h('p', {class: 'empty'}, day.noSessionsReason ? `No sessions: ${day.noSessionsReason}.` : 'No sessions that day.'),
      why(day.unknownReason),
    ),
  ];
}

export default {
  tab: 'day',
  title: 'Day trader',
  primary: 'overview',
  requests: () => ({
    status: '/v1/status',
    overview: '/v1/day/overview',
    holdings: '/v1/day/holdings',
    trades: '/v1/day/trades',
    sessions: '/v1/day/sessions',
    swingHoldings: '/v1/holdings',
  }),
  /**
   * @description The previous trading day's sessions, once today's say which day that is; the quotes of every holding of
   * both agents; the holdings' sparklines of today.
   * @param {Object} r Results.
   * @returns {Object} more requests
   */
  follow(r) {
    const more = {};
    const prev = r.sessions.ok ? r.sessions.body.previousTradingDay : null;
    if(prev && /^\d{4}-\d{2}-\d{2}$/.test(prev)) {
      more.previous = `/v1/day/sessions?date=${prev}`;
    }
    const quotes = quotesPath(r.swingHoldings, r.holdings);
    const own = r.holdings.ok ? r.holdings.body.positions.map(p => p.symbol) : [];
    if(quotes) {
      more.quotes = quotes;
    }
    if(own.length) {
      more.sparks = `/v1/sparklines?symbols=${own.join(',')}&range=1D`;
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
    const day = r.sessions.ok ? r.sessions.body : null;
    const hd = r.holdings.ok ? r.holdings.body : null;
    return {
      path: quotesPath(r.swingHoldings, r.holdings),
      day,
      parts: (now, latest) => (hd ? hd.positions : [])
        .map(p => [`day:${p.symbol}`, holdingRow(p, now, hd.nextRunAt, {r: latest, o: quoteOpts(latest, day, now)}, hd.booking)]),
    };
  },
  banner: alert => alert.agent === 'day',
  alertTotal: st => st.agents.day.alerts,
  stripAgent: true,
  /**
   * @description Renders the day screen.
   * @param {Object} r Results by key.
   * @param {Object} ctx {now, retry}.
   * @returns {Array<Node>} content
   */
  render(r, ctx) {
    const out = [];
    const ov = r.overview.ok ? r.overview.body : null;
    if(!ov) {
      out.push(errorCard('the day sleeve', r.overview, ctx.retry));
    } else if(ov.started) {
      out.push(sleeveCard(ov), buysCard(ov, ctx.now));
    } else {
      out.push(card('pad', h('p', null, h('strong', null, 'The day trader has not started.')), h('p', {class: 'muted'}, ov.unknownReason)));
    }
    if(r.holdings.ok) {
      const hd = r.holdings.body;
      const prices = {r, o: quoteOpts(r, r.sessions.ok ? r.sessions.body : null, ctx.now)};
      out.push(heading(`Holdings · ${hd.positions.length}`, hd.positions.length ? liveSlot() : 'soonest deadline first'));
      out.push(card('list holds', hd.positions.length
        ? h('ul', {class: 'plain'}, hd.positions.map(p => holdingRow(p, ctx.now, hd.nextRunAt, prices, hd.booking)))
        : h('p', {class: 'empty'}, 'Nothing held.'), why(hd.unknownReason, hd.factsUnknownReason)));
      if(hd.positions.length) {
        out.push(h('p', {class: 'note'}, 'Soonest deadline first · line = today in 5-minute closes, dashes = previous close'));
      }
    } else {
      out.push(heading('Holdings'), errorCard('the holdings', r.holdings, ctx.retry));
    }
    if(r.trades.ok) {
      const t = r.trades.body;
      const sm = t.summary;
      const aside = isNum(sm.wins) ? `${plural(sm.wins, 'win')} · ${plural(sm.losses, 'loss', 'losses')}` : null;
      out.push(heading(`Today's trades · ${t.lots.length}`, aside));
      out.push(card(
        'list trades',
        t.lots.length ? h('ul', {class: 'plain'}, t.lots.map(tradeRow)) : h('p', {class: 'empty'}, 'No trades closed today.'),
        t.lots.length ? h('p', {class: 'card-note'}, 'Realized ', signedMoney(sm.realizedUsd)) : null,
        why(t.unknownReason),
      ));
    } else {
      out.push(heading('Today\'s trades'), errorCard('today\'s trades', r.trades, ctx.retry));
    }
    if(r.sessions.ok) {
      out.push(...todaySessions(r.sessions.body, ov, ctx.now));
    } else {
      out.push(heading('Planning sessions'), errorCard('the planning sessions', r.sessions, ctx.retry));
    }
    if(r.previous) {
      out.push(...r.previous.ok ? previousSessions(r.previous.body, ctx.now)
        : [heading('Last trading day'), errorCard('the last trading day', r.previous, ctx.retry)]);
    }
    return out;
  },
};
