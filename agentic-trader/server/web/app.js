/*
 * The web app: a read-only, phone-first view of the two paper-trading agents. Hash routes (#/overview, #/swing, #/day,
 * #/holding/<agent>/<SYMBOL>, #/activity[/<filter>], #/login); any 401 from the API leads to the sign-in. Each screen's
 * data is fetched again every 60 s while the page is visible; a screen with prices (view.live) also polls their quotes
 * every 15 s while it is visible and the session is open. Nothing here can trade, cancel or change anything: the only
 * POSTs are sign-in and sign-out.
 */

import {h, replace} from '{{asset:dom.js}}';
import {get, signOut} from '{{asset:api.js}}';
import {clock, isStale, liveOpen, marketOpen, refreshStep, updatedLabel} from '{{asset:lib/time.js}}';
import {bannerState} from '{{asset:lib/alerts.js}}';
import {alertBanner, card, fillLive, flashChanged, patchLiveRows} from '{{asset:ui.js}}';
import overview from '{{asset:views/overview.js}}';
import swing from '{{asset:views/swing.js}}';
import day from '{{asset:views/day.js}}';
import holding from '{{asset:views/holding.js}}';
import activity from '{{asset:views/activity.js}}';
import {renderLogin} from '{{asset:views/login.js}}';

const REFRESH_MS = 60e3;
const QUOTES_POLL_MS = 15e3;
// No good quotes for this long while polling (two polls and a margin) and the prices are marked stale.
const QUOTES_LATE_MS = (2 * QUOTES_POLL_MS) + 5e3;
const LABEL_TICK_MS = 30e3;
const ICON_URL = '{{asset:icon.svg}}';

const els = {
  top: document.getElementById('top'),
  titleSlot: document.getElementById('title-slot'),
  updated: document.getElementById('updated'),
  banner: document.getElementById('banner'),
  view: document.getElementById('view'),
  tabbar: document.getElementById('tabbar'),
  badge: document.getElementById('badge'),
};

const state = {
  seq: 0,
  // When the last load started; the next refresh is due a minute after it.
  lastLoadAt: 0,
  refreshTimer: null,
  // The last /v1/status that loaded: its alerts stay on screen (marked) when a later fetch fails.
  lastStatus: null,
  route: null,
  asOf: null,
  stale: false,
  // When the oldest cached Alpaca value a stale response fell back to was fetched (its staleAsOf), or null.
  pricesAsOf: null,
  afterLogin: '#/overview',
  // The screen's live prices (view.live(): {path, day, parts}), its results (the latest quotes put in), when quotes last
  // came (client clock) and whether the last poll failed, and the prices last seen, to highlight a change.
  live: null,
  results: null,
  quotesOkAt: 0,
  quotesFailed: false,
  seenPrices: new Map(),
  polling: false,
};

/**
 * @description The route of a hash.
 * @param {string} hash location.hash.
 * @returns { {name: string, view: Object|null, params: Object} } route
 */
export function parseRoute(hash) {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const [name = 'overview', a, b] = parts;
  switch(name) {
    case 'swing':
      return {name, view: swing, params: {}};
    case 'day':
      return {name, view: day, params: {}};
    case 'activity':
      return {name, view: activity, params: {filter: a || 'all'}};
    case 'holding':
      return {name, view: holding, params: {agent: a, symbol: b}};
    case 'login':
      return {name, view: null, params: {}};
    default:
      return {name: 'overview', view: overview, params: {}};
  }
}

/**
 * @description A view's property that may depend on the params.
 * @param {*} v Value or function of params.
 * @param {Object} params Params.
 * @returns {*} value
 */
const valueOf = (v, params) => (typeof v === 'function' ? v(params) : v);

/**
 * @description Marks the current tab and shows the open alerts' count on Activity.
 * @param {string|null} tab Current tab.
 * @param {number|null} alerts Open alerts.
 */
function updateTabs(tab, alerts) {
  for(const a of els.tabbar.querySelectorAll('a[data-tab]')) {
    if(a.dataset.tab === tab) {
      a.setAttribute('aria-current', 'page');
    } else {
      a.removeAttribute('aria-current');
    }
  }
  if(typeof alerts === 'number') {
    els.badge.hidden = alerts === 0;
    els.badge.textContent = String(alerts);
    els.badge.setAttribute('aria-label', `${alerts} open ${alerts === 1 ? 'alert' : 'alerts'}`);
  }
}

/**
 * @description Writes "Updated 12:02 ET", with a stale marker when the data is over 3 minutes old or the server says
 * stale, and when it fell back to cached prices, how old they are ("Stale · prices as of 11:58 ET").
 */
function updateLabel() {
  let key = '';
  let stale = false;
  if(state.asOf) {
    stale = isStale(state.asOf, state.stale, Date.now());
    const prices = stale && state.pricesAsOf ? `prices as of ${clock(state.pricesAsOf)} ET` : null;
    key = `${stale ? 'Stale · ' : ''}${prices || updatedLabel(state.asOf)}`;
  } else if(state.route && state.route.view) {
    key = state.offline ? 'Offline' : 'Not updated';
  }
  // Only a change is written, so screen readers (aria-live) hear it once.
  if(els.updated.dataset.text === key) {
    return;
  }
  els.updated.dataset.text = key;
  if(state.asOf) {
    replace(
      els.updated,
      stale ? h('span', {class: 'stale'}, h('span', {'aria-hidden': 'true'}, '⚠ '), 'Stale · ') : null,
      key.replace(/^Stale · /, ''),
    );
  } else {
    replace(els.updated, key && key !== 'Not updated' ? h('span', {class: 'stale'}, key) : key);
  }
  els.updated.classList.toggle('is-stale', stale || key === 'Offline');
}

/**
 * @description The header's left side: the screen's title, or a back link.
 * @param {Object} view View.
 * @param {Object} params Params.
 */
function renderTitle(view, params) {
  const back = valueOf(view.back, params);
  if(back) {
    replace(els.titleSlot, h('a', {class: 'back', href: back.href}, h('span', {'aria-hidden': 'true'}, '‹ '), back.label));
    els.top.classList.add('with-back');
  } else {
    replace(els.titleSlot, h('h1', {tabindex: '-1'}, valueOf(view.title, params)));
    els.top.classList.remove('with-back');
  }
}

/**
 * @description Fetches a set of paths in parallel.
 * @param {Object<string, string>} paths key -> path.
 * @returns {Promise<Object<string, Object>>} key -> api.get() result
 */
async function fetchAll(paths) {
  const keys = Object.keys(paths);
  const results = await Promise.all(keys.map(k => get(paths[k])));
  return Object.fromEntries(keys.map((k, i) => [k, results[i]]));
}

/**
 * @description The page shown when the server cannot be reached at all.
 * @param {Function} retry Loads again.
 * @returns {HTMLElement} card
 */
function unreachable(retry) {
  return card(
    'pad unreachable',
    h('h2', null, 'Can\'t reach the trader'),
    h('p', null, 'The server did not answer. This page works only over the VPN: is WireGuard on (on this phone)? '
      + 'Is the Mac awake (asleep, it answers nothing)? Is the server running (its launchd job, app-server)?'),
    h('button', {type: 'button', class: 'btn primary', onclick: retry}, 'Try again'),
  );
}

/**
 * @description Shows the sign-in screen.
 * @param {Function} reload Loads the current route again.
 */
function showLogin(reload) {
  state.asOf = null;
  state.lastStatus = null;
  document.body.classList.add('is-login');
  replace(els.banner);
  replace(els.view, renderLogin({
    iconUrl: ICON_URL,
    onSignedIn: () => {
      const next = state.afterLogin && state.afterLogin !== '#/login' ? state.afterLogin : '#/overview';
      if(window.location.hash === next) {
        reload();
      } else {
        window.location.hash = next;
      }
    },
  }));
  document.title = 'Sign in · Trader (paper)';
  const heading = els.view.querySelector('h1');
  if(heading) {
    heading.focus({preventScroll: true});
  }
}

/**
 * @description Sends the browser to the sign-in, coming back here afterwards.
 */
function toLogin() {
  if(state.route && state.route.name !== 'login') {
    state.afterLogin = window.location.hash || '#/overview';
  }
  window.location.hash = '#/login';
}

/**
 * @description Signs out and shows the sign-in.
 */
async function doSignOut() {
  await signOut();
  state.afterLogin = '#/overview';
  window.location.hash = '#/login';
}

/**
 * @description Loads and renders the current route.
 * @param { {quiet: boolean, focus?: string} } opts quiet: a refresh (keep the scroll position and focus, no loading
 *   state); focus: a selector of what to focus afterwards (a refresh replaces the screen).
 * @returns {Promise<void>}
 */
async function load({quiet, focus = null}) {
  const route = parseRoute(window.location.hash);
  state.route = route;
  const seq = ++state.seq;
  const reload = () => load({quiet: false});
  clearTimeout(state.refreshTimer);
  state.refreshTimer = null;
  if(!quiet) {
    state.live = null;
    state.seenPrices.clear();
  }
  if(!route.view) {
    showLogin(reload);
    return;
  }
  state.lastLoadAt = Date.now();
  document.body.classList.remove('is-login');
  const {view, params} = route;
  if(view.valid && !view.valid(params)) {
    renderTitle({title: 'Not found', back: {href: '#/overview', label: 'Overview'}}, params);
    replace(els.view, card('pad', h('p', null, 'There is no such screen.')));
    return;
  }
  renderTitle(view, params);
  updateTabs(valueOf(view.tab, params), null);
  document.title = `${valueOf(view.title, params)} · Trader (paper)`;
  if(!quiet) {
    state.asOf = null;
    replace(els.view, h('p', {'class': 'loading', 'aria-live': 'polite'}, 'Loading…'));
    updateLabel();
  }
  let results = await fetchAll(view.requests(params));
  if(view.follow) {
    const more = view.follow(results, params);
    if(Object.keys(more).length) {
      results = {...results, ...await fetchAll(more)};
    }
  }
  if(seq !== state.seq) {
    return;
  }
  // eslint-disable-next-line no-use-before-define
  scheduleRefresh();
  const all = Object.values(results);
  if(all.some(r => r.status === 401)) {
    toLogin();
    return;
  }
  state.offline = all.every(r => r.network);
  if(state.offline) {
    state.asOf = null;
    replace(els.banner);
    replace(els.view, unreachable(reload));
    updateLabel();
    return;
  }
  const primary = results[view.primary];
  const statusResult = results.status;
  if(statusResult && statusResult.ok) {
    state.lastStatus = statusResult.body;
  }
  state.asOf = primary && primary.ok ? primary.body.asOf : null;
  const serverStale = r => r.ok && Object.prototype.hasOwnProperty.call(r.body, 'stale') && r.body.stale === true;
  state.stale = (statusResult !== undefined && !statusResult.ok) || all.some(serverStale);
  const pricesAsOf = all.filter(serverStale).map(r => r.body.staleAsOf).filter(t => typeof t === 'string').sort();
  state.pricesAsOf = pricesAsOf.length ? pricesAsOf[0] : null;
  const shown = statusResult && statusResult.ok ? statusResult.body : state.lastStatus;
  updateTabs(valueOf(view.tab, params), shown ? shown.alertsTotal : null);
  const bs = view.banner
    ? bannerState({
      result: statusResult,
      last: state.lastStatus,
      filter: a => view.banner(a, params),
      total: view.alertTotal || null,
    })
    : null;
  const banner = bs ? alertBanner(bs, {stripAgent: view.stripAgent === true, retry: reload}) : null;
  const {scrollY} = window;
  // A refresh rebuilds the screen: the link that had focus gets it back (the same href).
  const active = quiet && els.view.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
  const refresh = ({focus: sel = null} = {}) => load({quiet: true, focus: sel});
  const ctx = {now: Date.now(), params, retry: reload, refresh, signOut: doSignOut};
  let nodes;
  try {
    nodes = view.render(results, ctx);
  } catch(err) {
    nodes = [card(
      'pad error-card', 
      h('p', null, h('strong', null, 'This screen could not be shown'), ` (${err.message}).`),
      h('button', {type: 'button', class: 'btn small', onclick: reload}, 'Try again'),
    )];
  }
  if(view.bannerAfterHead && nodes.length > 1) {
    // Under the holding's own heading, as on the agents' screens it is under theirs.
    replace(els.banner);
    nodes.splice(1, 0, banner);
  } else {
    replace(els.banner, banner);
  }
  replace(els.view, nodes);
  updateLabel();
  // eslint-disable-next-line no-use-before-define
  startLive(view, results, params);
  if(quiet) {
    window.scrollTo(0, scrollY);
    const target = focus ? els.view.querySelector(focus)
      : [...els.view.querySelectorAll('a[href]')].find(a => active && a.getAttribute('href') === active);
    if(target) {
      target.focus({preventScroll: true});
    }
  } else {
    window.scrollTo(0, 0);
    const heading = document.querySelector('#top h1, #view h1');
    if(heading) {
      heading.focus({preventScroll: true});
    }
  }
}

/**
 * @description The latest quotes body of the screen, or null.
 * @returns {Object|null} body
 */
function quotesBody() {
  const q = state.results && state.results.quotes;
  return q && q.ok ? q.body : null;
}

/**
 * @description Whether the session counts as open for live prices now (lib/time.js liveOpen()).
 * @param {number} now Now.
 * @returns {boolean} whether it does
 */
const openNow = now => Boolean(state.live) && liveOpen(now, state.live.day, quotesBody());

/**
 * @description Whether the screen polls its quotes now: it has prices, the page is visible and the session is open.
 * @returns {boolean} whether it does
 */
function pollingNow() {
  return Boolean(state.live) && document.visibilityState === 'visible' && openNow(Date.now());
}

/**
 * @description While the session is open: since when the polls have brought no quotes (the last one failed, or the
 * last good one is over two polls old), or null.
 * @param {number} now Now.
 * @returns { {asOf: string}|null } stale since
 */
function liveStaleNow(now) {
  if(!quotesBody() || !state.quotesOkAt || !openNow(now)) {
    return null;
  }
  const late = state.quotesFailed || now - state.quotesOkAt > QUOTES_LATE_MS;
  return late ? {asOf: new Date(state.quotesOkAt).toISOString()} : null;
}

/**
 * @description Writes the live-price line (Live, Closed, Stale) of the screen.
 * @param {number} now Now.
 */
function showLive(now) {
  state.polling = pollingNow();
  const liveStale = state.results ? state.results.liveStale || null : null;
  const open = openNow(now);
  const quiet = Boolean(state.live) && !open && marketOpen(now, state.live.day);
  fillLive(els.view, {quotes: quotesBody(), open, quiet, polling: state.polling, liveStale, now});
}

/**
 * @description Builds the screen's live rows again from the latest quotes and puts in those that changed (a price, a
 * figure, a stale mark, a countdown), highlights changed prices, and writes the live line.
 */
function refreshLive() {
  if(!state.live) {
    return;
  }
  const now = Date.now();
  state.results.liveStale = liveStaleNow(now);
  patchLiveRows(els.view, state.live.parts(now, state.results));
  flashChanged(els.view, state.seenPrices);
  showLive(now);
}

/**
 * @description After a load: takes the screen's prices (view.live) and highlights the ones that changed since last seen.
 * @param {Object} view View.
 * @param {Object} results Results.
 * @param {Object} params Params.
 */
function startLive(view, results, params) {
  state.live = view.live ? view.live(results, params) : null;
  state.results = results;
  if(!state.live) {
    return;
  }
  if(results.quotes && results.quotes.ok) {
    state.quotesOkAt = Date.now();
    state.quotesFailed = false;
  }
  flashChanged(els.view, state.seenPrices);
  showLive(Date.now());
}

/**
 * @description Every 15 s: polls the screen's quotes when it polls (pollingNow), then puts in the rows that changed,
 * whether or not it polled (a quote can turn stale with time).
 * @returns {Promise<void>}
 */
async function pollQuotes() {
  if(!state.live) {
    return;
  }
  if(pollingNow() && state.live.path) {
    const {seq} = state;
    const r = await get(state.live.path);
    if(seq !== state.seq || !state.live) {
      return;
    }
    if(r.status === 401) {
      toLogin();
      return;
    }
    if(r.ok) {
      state.results.quotes = r;
      state.quotesOkAt = Date.now();
      state.quotesFailed = false;
    } else {
      state.quotesFailed = true;
    }
  }
  refreshLive();
}

/**
 * @description Refreshes when the page is visible and a minute has passed since the last load started; when visible
 * but not yet due (a timer that fired early, or the page just became visible), waits for the rest of the minute.
 */
function maybeRefresh() {
  if(!state.route || !state.route.view) {
    return;
  }
  const step = refreshStep({
    visible: document.visibilityState === 'visible',
    now: Date.now(),
    lastLoadAt: state.lastLoadAt,
    interval: REFRESH_MS,
  });
  if(step.load) {
    load({quiet: true});
  } else if(step.waitMs !== undefined) {
    clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(maybeRefresh, step.waitMs);
  }
}

/**
 * @description Schedules the next refresh a minute after the last load started (not after it ended, so a slow server
 * does not stretch the cadence). A hidden page refreshes when it becomes visible again.
 */
function scheduleRefresh() {
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(maybeRefresh, Math.max(0, state.lastLoadAt + REFRESH_MS - Date.now()));
}

window.addEventListener('hashchange', () => load({quiet: false}));
document.addEventListener('visibilitychange', () => {
  maybeRefresh();
  if(state.live) {
    showLive(Date.now());
  }
});
setInterval(pollQuotes, QUOTES_POLL_MS);
setInterval(updateLabel, LABEL_TICK_MS);
load({quiet: false});
