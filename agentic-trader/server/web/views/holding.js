/*
 * One holding of one agent: price, chart (with its cost, stop and target, fills and refused sells, in a range of 1D, 1W,
 * 1M, 3M or 1Y), the figures, why Claude bought it, its sources and its orders. Day: /v1/day/symbols/:symbol; swing:
 * /v1/symbols/:symbol; both /v1/bars/:symbol in the chart's range (by default today's 5-minute bars for the day trader and
 * a month of daily bars for swing; the last range chosen is kept per agent while the page is open, never stored).
 */

import {h, s} from '{{asset:dom.js}}';
import {conf, hostOf, isNum, money, qty, safeUrl, sourceChip} from '{{asset:lib/format.js}}';
import {axisTicks, clock, countdown, etDate, etWallToMs, msOf, sessionWindow, shortDate, when} from '{{asset:lib/time.js}}';
import {barIndexOf, groupMarkers, layout, polyline} from '{{asset:lib/chart.js}}';
import {card, chevron, chip, errorCard, heading, pill, signedMoney, signedPct, why} from '{{asset:ui.js}}';

export const SYMBOL_RE = /^[A-Z]{1,5}(\.[A-Z])?$/;
const AGENT_NAME = Object.freeze({day: 'Day trader', swing: 'Swing trader'});
const HORIZON = Object.freeze({same_day: 'Same day', two_day: 'Two day'});
const W = 358;
const H = 186;
const PAD = Object.freeze({l: 8, r: 10, t: 16, b: 22});
const LEVEL_KEY = Object.freeze({target: 'target', cost: 'average cost', stop: 'stop'});
// About how wide a level label's character is (11 px bold), to keep markers out from under it.
const LABEL_CHAR_PX = 6.6;
const RANGES = Object.freeze(['1D', '1W', '1M', '3M', '1Y']);
const RANGE_WORDS = Object.freeze({'1D': '1 day', '1W': '1 week', '1M': '1 month', '3M': '3 months', '1Y': '1 year'});
const RANGE_CAPTION = Object.freeze({'1W': '1 week, 30-min', '1M': '1 month, daily', '3M': '3 months, daily', '1Y': '1 year, daily'});
// The chart's range last chosen for each agent's holdings, while the page is open (memory only).
const lastRange = {day: '1D', swing: '1M'};

/**
 * @description The level lines (target, cost, stop) with labels that do not overlap each other or a marker.
 * @param {Object[]} levels {price, label, cls}.
 * @param {Object} chart Layout.
 * @param {Array<{x: number, y: number}>} [marks] Where the markers are (px).
 * @returns {SVGElement[]} lines and labels
 */
function levelLines(levels, chart, marks = []) {
  const placed = [];
  const out = [];
  for(const lv of [...levels].sort((a, b) => b.price - a.price)) {
    const y = chart.y(lv.price);
    let ty = y - 4;
    if(placed.some(p => Math.abs(p - ty) < 12)) {
      ty = y + 12;
    }
    placed.push(ty);
    const text = `${lv.label} ${money(lv.price)}`;
    // On the right, unless a marker is where the label would be: then on the left.
    const width = (text.length * LABEL_CHAR_PX) + 8;
    const under = m => m.x >= W - PAD.r - width && m.y >= ty - 16 && m.y <= ty + 8;
    const left = marks.some(under);
    out.push(s('line', {class: ['level', lv.cls], x1: PAD.l, x2: W - PAD.r, y1: y.toFixed(1), y2: y.toFixed(1)}));
    out.push(s('text', {
      'class': ['level-label', lv.cls],
      'x': left ? PAD.l : W - PAD.r,
      'y': ty.toFixed(1),
      'text-anchor': left ? 'start' : 'end',
    }, text));
  }
  return out;
}

/**
 * @description A height for a small label away from the level lines: the middle of the widest gap between them.
 * @param {Object[]} levels Levels.
 * @param {Object} chart Layout.
 * @returns {string} y
 */
function quietY(levels, chart) {
  const ys = [PAD.t, ...levels.map(l => chart.y(l.price)), H - PAD.b].sort((a, b) => a - b);
  let best = [ys[0], ys[1]];
  for(let i = 1; i < ys.length - 1; i++) {
    if(ys[i + 1] - ys[i] > best[1] - best[0]) {
      best = [ys[i], ys[i + 1]];
    }
  }
  return ((best[0] + best[1]) / 2 + 4).toFixed(1);
}

/**
 * @description The close of the bar nearest a time.
 * @param {Object[]} bars Bars with t in ms.
 * @param {number} t Time.
 * @returns {number|null} close
 */
function closeNear(bars, t) {
  let best = null;
  for(const b of bars) {
    if(best === null || Math.abs(b.t - t) < Math.abs(best.t - t)) {
      best = b;
    }
  }
  return best ? best.c : null;
}

/**
 * @description The price chart.
 * @param {Object} o {symbol, bars (t in ms), xDomain, ticks [{t, label}], levels, buys, sells, refused, sellFrom, caption,
 *   control (the range buttons)}
 * @returns {HTMLElement} card
 */
function priceChart(o) {
  const values = [...o.bars.flatMap(b => [b.c]), ...o.levels.map(l => l.price)];
  const chart = layout({width: W, height: H, pad: PAD, xDomain: o.xDomain, values});
  const inX = t => t >= o.xDomain[0] && t <= o.xDomain[1];
  const buys = o.buys.filter(m => inX(m.t) && isNum(m.price));
  const sells = o.sells.filter(m => inX(m.t) && isNum(m.price));
  const refused = groupMarkers(o.refused.filter(m => inX(m.t)), chart.x, 14);
  const last = o.bars[o.bars.length - 1];
  const refusedY = (g) => {
    const near = closeNear(o.bars, g.t);
    return Math.min(H - PAD.b - 4, (near === null ? H - PAD.b - 10 : chart.y(near)) + 14);
  };
  const showSellFrom = Boolean(o.sellFrom && inX(o.sellFrom));
  const summary = [`${o.symbol} ${o.caption}`, last ? `last ${money(last.c)}` : null,
    ...o.levels.map(l => `${l.label.toLowerCase()} ${money(l.price)}`),
    buys.length ? `${buys.length} bought` : null, refused.length ? `${o.refused.length} sells refused` : null].filter(Boolean).join(', ');
  const svg = s(
    'svg',
    {'class': 'chart', 'viewBox': `0 0 ${W} ${H}`, 'role': 'img', 'aria-label': summary},
    showSellFrom ? [
      s('line', {class: 'sellfrom', x1: chart.x(o.sellFrom).toFixed(1), x2: chart.x(o.sellFrom).toFixed(1), y1: PAD.t, y2: H - PAD.b}),
      s(
        'text',
        {'class': 'axis', 'x': (chart.x(o.sellFrom) - 4).toFixed(1), 'y': quietY(o.levels, chart), 'text-anchor': 'end'},
        `sell from ${clock(o.sellFrom)}`,
      ),
    ] : null,
    levelLines(o.levels, chart, [
      ...buys.map(m => ({x: chart.x(m.t), y: chart.y(m.price) + 8})),
      ...sells.map(m => ({x: chart.x(m.t), y: chart.y(m.price) - 8})),
      ...refused.map(g => ({x: g.x, y: refusedY(g)})),
    ]),
    s('polyline', {class: 'price', points: polyline(o.bars, chart)}),
    last ? s('circle', {class: 'price-now', cx: chart.x(last.t).toFixed(1), cy: chart.y(last.c).toFixed(1), r: '3.5'}) : null,
    buys.map(m => s('path', {class: 'mark-buy', d: `M${chart.x(m.t).toFixed(1)},${(chart.y(m.price) + 3).toFixed(1)} l-5,9 h10 z`})),
    sells.map(m => s('path', {class: 'mark-sell', d: `M${chart.x(m.t).toFixed(1)},${(chart.y(m.price) - 3).toFixed(1)} l-5,-9 h10 z`})),
    refused.map((g) => {
      const y = refusedY(g);
      const {x} = g;
      return s(
        'g',
        {class: 'mark-refused'},
        s('line', {x1: x - 3.5, y1: y - 3.5, x2: x + 3.5, y2: y + 3.5}),
        s('line', {x1: x + 3.5, y1: y - 3.5, x2: x - 3.5, y2: y + 3.5}),
        // The count beside the cross, on its left near the right edge so it is not cut off.
        g.count > 1 ? s('text', x > W - PAD.r - 24
          ? {'x': x - 6, 'y': y + 4, 'text-anchor': 'end'}
          : {x: x + 6, y: y + 4}, `${g.count}×`) : null,
      );
    }),
    o.ticks.map((tk, i) => s('text', {
      'class': 'axis',
      'x': chart.x(tk.t).toFixed(1),
      'y': H - 6,
      'text-anchor': ['start', 'end'][[0, o.ticks.length - 1].indexOf(i)] || 'middle',
    }, tk.label)),
  );
  return card('chart-card', o.control, svg, h(
    'ul',
    {class: 'legend'},
    h('li', null, h('span', {'class': 'key-line', 'aria-hidden': 'true'}), o.caption),
    buys.length ? h('li', null, '▲ bought') : null,
    sells.length ? h('li', null, '▼ sold') : null,
    refused.length ? h('li', {class: 'down'}, '✕ sell refused') : null,
    o.levels.map(l => h('li', null, h('span', {'class': ['key-dash', l.cls], 'aria-hidden': 'true'}), LEVEL_KEY[l.cls])),
    showSellFrom ? h('li', null, h('span', {'class': 'key-dot', 'aria-hidden': 'true'}), 'sell from (deadline)') : null,
  ));
}

/**
 * @description The range buttons (a segmented control): one press loads the chart in that range, and is remembered for
 * this agent's holdings while the page is open. Buttons with aria-pressed, 44 px high, in the tab order.
 * @param {string} agent Agent.
 * @param {string} current The range shown.
 * @param {Function} refresh ctx.refresh.
 * @returns {HTMLElement} group
 */
function rangeControl(agent, current, refresh) {
  const choose = (range, button) => {
    if(range === lastRange[agent] && range === current) {
      return;
    }
    lastRange[agent] = range;
    for(const b of button.parentElement.querySelectorAll('button')) {
      b.setAttribute('aria-pressed', String(b === button));
    }
    button.closest('.card').classList.add('is-loading');
    refresh({focus: `.seg button[data-range="${range}"]`});
  };
  return h(
    'div',
    {'class': 'seg', 'role': 'group', 'aria-label': 'Chart range'},
    RANGES.map(range => h('button', {
      'type': 'button',
      'class': 'seg-b',
      'data-range': range,
      'aria-pressed': String(range === current),
      'aria-label': `${range}, ${RANGE_WORDS[range]}`,
      'onclick': e => choose(range, e.currentTarget),
    }, range)),
  );
}

/**
 * @description The chart, or why there is none, under the range buttons.
 * @param {Object} r Results.
 * @param {Object} o {agent, symbol, position, plan, detail, now, range}
 * @param {Object} ctx {retry, refresh}.
 * @returns {HTMLElement|HTMLElement[]} card (or the buttons' card and an error card)
 */
function chartPart(r, o, ctx) {
  const control = rangeControl(o.agent, o.range, ctx.refresh);
  if(!r.bars.ok) {
    return [card('chart-card', control), errorCard(`the prices (${RANGE_WORDS[o.range]})`, r.bars, ctx.retry)];
  }
  const b = r.bars.body;
  const {range} = b;
  let bars = b.bars.map(x => ({t: Date.parse(x.t), c: x.c})).filter(x => isNum(x.t) && isNum(x.c));
  if(!bars.length) {
    return card('pad chart-card', control, h('p', {class: 'muted'}, `No prices in this range (${RANGE_WORDS[range]}).`));
  }
  const stop = o.agent === 'day' ? o.position && o.position.stop : o.plan && o.plan.exitPlan && o.plan.exitPlan.stop;
  const target = o.agent === 'day' ? o.position && o.position.target : o.plan && o.plan.exitPlan && o.plan.exitPlan.target;
  const levels = [
    isNum(target) ? {price: target, label: 'Target', cls: 'target'} : null,
    o.position && isNum(o.position.avgCost) ? {price: o.position.avgCost, label: 'Cost', cls: 'cost'} : null,
    isNum(stop) ? {price: stop, label: 'Stop', cls: 'stop'} : null,
  ].filter(Boolean);
  let xDomain;
  let ticks;
  let sellFrom = null;
  const feed = `${b.feed === 'sip' ? 'SIP' : 'IEX'}${b.stale ? ', stale' : ''}`;
  let caption;
  // A fill or refused sell is drawn on its bar: a daily bar starts at ET midnight; 1W is drawn bar by bar (see below).
  const daily = b.timeframe === '1Day';
  const times = bars.map(x => x.t);
  const place = (t) => {
    if(daily) {
      return etWallToMs(etDate(t), '00:00');
    }
    return range === '1W' ? barIndexOf(times, t) : t;
  };
  if(range === '1D') {
    const date = etDate(bars[bars.length - 1].t);
    const sf = o.agent === 'day' && o.position ? msOf(o.position.sellFrom) : null;
    // The session's close as the API gives it (a half day closes early); 16:00 only when it cannot say.
    const day = r.session && r.session.ok && r.session.body.date === date ? r.session.body : null;
    const closeAssumed = !day || !day.close;
    const win = sessionWindow({date, close: day ? day.close : null});
    xDomain = [win.open, win.close];
    bars = bars.filter(x => x.t >= win.open && x.t <= win.close);
    ticks = axisTicks('1D', {open: win.open, close: win.close});
    sellFrom = sf && date !== null && etDate(sf) === date ? sf : null;
    caption = `${date !== null && date === etDate(o.now) ? 'today' : shortDate(date)}, 5-min, ${feed}${closeAssumed ? ', close assumed 16:00' : ''}`;
  } else {
    ticks = axisTicks(range, {times});
    if(range === '1W') {
      // Bar by bar: the sessions side by side, nights and weekends taking no room.
      ticks = ticks.map(tk => ({...tk, t: barIndexOf(times, tk.t)}));
      bars = bars.map((x, i) => ({t: i, c: x.c}));
    }
    xDomain = [bars[0].t, Math.max(bars[bars.length - 1].t, bars[0].t + 1)];
    caption = `${RANGE_CAPTION[range] || range}, ${feed}`;
  }
  if(!bars.length) {
    return card('pad chart-card', control, h('p', {class: 'muted'}, 'No prices of the session yet.'));
  }
  // After the last bar (still in the range, which runs to now): on the last bar.
  const at = t => (range === '1D' ? t : Math.min(place(t), xDomain[1]));
  const marks = {buys: [], sells: [], refused: []};
  if(o.agent === 'day') {
    for(const od of o.detail.orders) {
      if((od.status === 'filled' || od.status === 'partially_filled') && od.filledAt) {
        marks[od.side === 'buy' ? 'buys' : 'sells'].push({t: at(Date.parse(od.filledAt)), price: od.filledAvgPrice});
      } else if(od.status === 'refused' && od.side === 'sell') {
        marks.refused.push({t: at(Date.parse(od.submittedAt))});
      }
    }
  } else {
    for(const f of o.detail.fills) {
      marks[f.side === 'buy' ? 'buys' : 'sells'].push({t: at(Date.parse(f.time)), price: f.price});
    }
  }
  return priceChart({symbol: o.symbol, bars, xDomain, ticks, levels, sellFrom, caption, control, ...marks});
}

/**
 * @description The figures grid.
 * @param {Object} o {agent, position, plan, detail, now}
 * @returns {HTMLElement} card
 */
function factsCard(o) {
  const p = o.position;
  const cell = (k, v) => h('div', null, k, h('b', {class: 'num'}, v));
  let last;
  if(o.agent === 'day') {
    last = [cell('Bought', when(p.boughtAt, o.now).replace(/^today /, '')), cell('Sell from', when(p.sellFrom, o.now).replace(/^today /, ''))];
  } else {
    const firstBuy = o.detail.fills.find(f => f.side === 'buy');
    const reviewBy = o.plan && o.plan.exitPlan ? o.plan.exitPlan.reviewBy : null;
    last = [cell('Bought', firstBuy ? shortDate(etDate(firstBuy.time)) : '—'), cell('Review by', reviewBy ? shortDate(reviewBy) : '—')];
  }
  return card(
    'facts',
    cell('Shares', qty(p.qty)),
    cell('Avg cost', money(p.avgCost)),
    cell('Value', money(p.valueUsd)),
    h('div', null, 'Unrealized', h('b', null, signedMoney(p.unrealizedUsd))),
    ...last,
  );
}

/**
 * @description Why Claude bought it (or its plan), and the sources.
 * @param {Object} plan Plan entry.
 * @param {string} agent Agent.
 * @returns {Array<HTMLElement>} content
 */
function planPart(plan, agent) {
  const buying = plan.action === 'buy' || plan.action === 'add';
  const from = agent === 'day' && plan.session ? `${plan.session.replace(/^0/, '')} session`
    : `${plan.origin === 'checkin' ? 'check-in' : 'review'} ${shortDate(etDate(plan.createdAt))}`;
  const aside = [from, conf(plan.confidence)].filter(Boolean).join(' · ');
  // A day holding's deadline is its sell-from, not the plan's review date.
  const reviewBy = agent === 'swing' && plan.exitPlan && plan.exitPlan.reviewBy ? `review by ${shortDate(plan.exitPlan.reviewBy)}` : null;
  const exit = plan.exitPlan
    ? [`Stop ${money(plan.exitPlan.stop)}`, `target ${money(plan.exitPlan.target)}`, reviewBy].filter(Boolean).join(' · ')
    : null;
  const sources = plan.sources.map((src) => {
    const url = safeUrl(src.url);
    const main = src.title || src.label;
    const where = url ? hostOf(url) : null;
    const inner = [chip(sourceChip(src.type), 'src-chip'),
      h('span', {class: 'grow'}, main, where && where !== main ? h('span', {class: 'dom'}, where) : null),
      url ? chevron() : null];
    return h('li', null, url
      ? h('a', {class: 'src', href: url, target: '_blank', rel: 'noopener noreferrer'}, inner)
      : h('div', {class: 'src'}, inner));
  });
  return [
    heading(buying ? 'Why Claude bought' : `Claude's plan · ${plan.action}`, aside),
    card('pad mv thesis', plan.thesis || 'No reason recorded.', exit ? h('p', {class: 'exit-plan num'}, exit) : null),
    sources.length ? card('list sources', h('ul', {class: 'plain'}, sources)) : null,
  ];
}

const ORDER_PILL = Object.freeze({
  refused: ['✕ Refused', 'bad'],
  filled: ['✓ Filled', 'ok'],
  partially_filled: ['Part filled', 'warn'],
  open: ['Open', 'info'],
  submitted: ['Sent', 'neutral'],
  cancelled: ['Cancelled', 'neutral'],
  unknown: ['? Unknown', 'warn'],
});

/**
 * @description The day trader's orders of the symbol, newest first.
 * @param {Object[]} orders Orders.
 * @param {number} now Now.
 * @returns {Array<HTMLElement>|null} content
 */
function ordersPart(orders, now) {
  if(!orders.length) {
    return null;
  }
  const rows = [...orders].reverse().map((od) => {
    const head = [when(od.submittedAt, now).replace(/^today /, ''), od.side === 'buy' ? 'Buy' : 'Sell', isNum(od.qty) ? qty(od.qty) : null]
      .filter(Boolean).join(' ');
    const title = isNum(od.limitPrice) ? `${head} · limit ${money(od.limitPrice)}` : head;
    let sub;
    if(od.status === 'refused') {
      sub = `Refused by Alpaca: ${od.error || 'no reason given'}`;
    } else if(od.status === 'filled' || od.status === 'partially_filled') {
      const total = isNum(od.filledQty) && isNum(od.filledAvgPrice) ? ` · ${money(od.filledQty * od.filledAvgPrice)}` : '';
      sub = `Filled ${od.status === 'partially_filled' ? `${qty(od.filledQty)} ` : ''}at ${money(od.filledAvgPrice)}${total}`;
    } else if(od.status === 'unknown') {
      sub = 'Its answer was lost';
    } else {
      sub = od.error || '';
    }
    const [text, kind] = ORDER_PILL[od.status] || [od.status, 'neutral'];
    return h(
      'li',
      {class: 'item'},
      h('div', {class: 'grow'}, h('div', {class: 't num'}, title), h('div', {class: 's num'}, [od.kind, sub].filter(Boolean).join(' · '))),
      h('span', {class: ['pill', 'nodot', kind]}, text),
    );
  });
  return [heading('Orders'), card('list ord', h('ul', {class: 'plain'}, rows))];
}

/**
 * @description The warning about an exit (failing, blocked), when no alert of the status already says it.
 * @param {Object} p Day holding.
 * @param {Object} detail Symbol detail.
 * @param {number} now Now.
 * @returns {HTMLElement|null} banner
 */
function exitWarning(p, detail, now) {
  const f = p.flags;
  if(!f.exitFailing && !f.exitBlocked) {
    return null;
  }
  const refusedToday = detail.orders.filter(od => od.status === 'refused' && etDate(od.submittedAt) === etDate(now)).length;
  const title = f.exitFailing ? `Exit failing · ${p.exitFailingReason || 'reason unknown'}` : `Can't sell yet · ${p.exitBlockedReason || ''}`;
  const parts = [];
  if(f.exitFailing && p.exitFailingSince) {
    parts.push(`Failing since ${clock(p.exitFailingSince)} (${p.exitFailingCount} ${p.exitFailingCount === 1 ? 'run' : 'runs'}).`);
  }
  if(refusedToday) {
    parts.push(`${refusedToday} sell ${refusedToday === 1 ? 'try' : 'tries'} refused today.`);
  }
  if(detail.nextRunAt) {
    const left = countdown(detail.nextRunAt, now);
    parts.push(left ? `Next try ${clock(detail.nextRunAt)} (${left}).` : `Next try ${clock(detail.nextRunAt)} (time unknown).`);
  }
  return h(
    'div',
    {class: 'banner urgent static', role: 'status'},
    h('span', {'class': 'b-ic', 'aria-hidden': 'true'}, '!'),
    h('span', {class: 'b-text'}, h('strong', null, title), h('span', {class: 'b-t'}, parts.join(' '))),
  );
}

export default {
  tab: params => params.agent,
  title: params => params.symbol,
  back: params => ({href: `#/${params.agent}`, label: params.agent === 'day' ? 'Day' : 'Swing'}),
  primary: 'detail',
  /**
   * @description Valid params only: agent swing or day and a symbol of the trader's rule.
   * @param {Object} params {agent, symbol}.
   * @returns {boolean} whether they are
   */
  valid: params => (params.agent === 'day' || params.agent === 'swing') && SYMBOL_RE.test(params.symbol || ''),
  requests: params => ({
    status: '/v1/status',
    detail: params.agent === 'day' ? `/v1/day/symbols/${params.symbol}` : `/v1/symbols/${params.symbol}`,
    bars: `/v1/bars/${params.symbol}?range=${lastRange[params.agent]}`,
  }),
  /**
   * @description In the 1D range, the trading day of its bars, for the session's close.
   * @param {Object} r Results.
   * @returns {Object} more requests
   */
  follow(r) {
    const bars = r.bars.ok && Array.isArray(r.bars.body.bars) ? r.bars.body.bars : [];
    if(!r.bars.ok || r.bars.body.range !== '1D' || !bars.length) {
      return {};
    }
    const date = etDate(bars[bars.length - 1].t);
    return /^\d{4}-\d{2}-\d{2}$/.test(date) ? {session: `/v1/day/sessions?date=${date}`} : {};
  },
  banner: (alert, params) => alert.agent === params.agent && alert.symbol === params.symbol,
  stripAgent: true,
  bannerAfterHead: true,
  /**
   * @description Renders the holding.
   * @param {Object} r Results by key.
   * @param {Object} ctx {now, retry, params}.
   * @returns {Array<Node>} content
   */
  render(r, ctx) {
    const {agent, symbol} = ctx.params;
    if(!r.detail.ok) {
      return [h('h1', {class: 'detail-title', tabindex: '-1'}, symbol), errorCard(`${symbol}`, r.detail, ctx.retry)];
    }
    const d = r.detail.body;
    const p = d.position;
    const plan = d.plan || null;
    const statusAlerts = r.status.ok ? r.status.body.alerts.filter(a => a.agent === agent && a.symbol === symbol) : [];
    const out = [
      h(
        'div',
        {class: 'detail-head'},
        h(
          'div',
          {class: 'left'},
          h('h1', {class: 'detail-title', tabindex: '-1'}, symbol, agent === 'day' && p ? chip(HORIZON[p.horizon] || p.horizon) : null),
          h('div', {class: 'muted small'}, `${d.name || symbol} · ${p ? 'held by' : 'not held by'} ${AGENT_NAME[agent]}`),
        ),
        p ? h(
          'div',
          {class: 'right'},
          h('div', {class: 'price num'}, money(p.price)),
          // Two different figures: the holding's gain today (from its buy price when bought today) and the stock's move.
          h('div', {class: 'small nowrap'}, 'Position today ', signedMoney(p.dayChangeUsd)),
          h('div', {class: 'small nowrap'}, `${symbol} `, signedPct(p.dayChangePct), ' today'),
        ) : null,
      ),
      agent === 'day' && p && !statusAlerts.length ? exitWarning(p, d, ctx.now) : null,
      chartPart(r, {agent, symbol, position: p, plan, detail: d, now: ctx.now, range: lastRange[agent]}, ctx),
      p ? factsCard({agent, position: p, plan, detail: d, now: ctx.now}) : card('pad', h('p', {class: 'muted'}, `${AGENT_NAME[agent]} holds no ${symbol} now.`)),
      why(d.unknownReason, agent === 'day' ? d.nextRunUnknownReason : null),
    ];
    if(plan) {
      out.push(...planPart(plan, agent));
    }
    if(agent === 'day') {
      out.push(...ordersPart(d.orders, ctx.now) || []);
      if(d.lotsToday.length) {
        out.push(heading('Sold today'), card('list', h('ul', {class: 'plain'}, d.lotsToday.map(l => h(
          'li',
          {class: 'item'},
          h(
            'div',
            {class: 'grow'},
            h('div', {class: 't num'}, `${qty(l.qty)} sh at ${money(l.sellPrice)}`),
            h('div', {class: 's num'}, `bought at ${money(l.buyPrice)} · ${clock(l.soldAt)}`),
          ),
          h('div', {class: 'r'}, signedMoney(l.pnlUsd), h('div', null, signedPct(l.pnlPct))),
        )))));
      }
    } else if(d.fills.length) {
      out.push(heading('Fills'), card('list ord', h('ul', {class: 'plain'}, [...d.fills].reverse().map(f => h(
        'li',
        {class: 'item'},
        h(
          'div',
          {class: 'grow'},
          h('div', {class: 't num'}, `${shortDate(etDate(f.time))} ${f.side === 'buy' ? 'Buy' : 'Sell'} ${qty(f.qty)} at ${money(f.price)}`),
          h('div', {class: 's'}, f.kind || ''),
        ),
        pill(f.side === 'buy' ? 'Bought' : 'Sold', 'neutral'),
      )))));
    }
    return out;
  },
};
