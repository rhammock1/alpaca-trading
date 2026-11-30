/*
 * The web app: a read-only, phone-first view of the two paper-trading agents. Hash routes (#/overview, #/swing, #/day,
 * #/holding/<agent>/<SYMBOL>, #/activity[/<filter>], #/login); any 401 from the API leads to the sign-in. Each screen's
 * data is fetched again every 60 s while the page is visible. Nothing here can trade, cancel or change anything: the
 * only POSTs are sign-in and sign-out.
 */

import {h, replace} from '{{asset:dom.js}}';
import {get, signOut} from '{{asset:api.js}}';
import {isStale, updatedLabel} from '{{asset:lib/time.js}}';
import {alertBanner, card} from '{{asset:ui.js}}';
import overview from '{{asset:views/overview.js}}';
import swing from '{{asset:views/swing.js}}';
import day from '{{asset:views/day.js}}';
import holding from '{{asset:views/holding.js}}';
import activity from '{{asset:views/activity.js}}';
import {renderLogin} from '{{asset:views/login.js}}';

const REFRESH_MS = 60e3;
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
  lastLoadAt: 0,
  route: null,
  asOf: null,
  stale: false,
  afterLogin: '#/overview',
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
 * stale.
 */
function updateLabel() {
  if(!state.asOf) {
    replace(els.updated, state.route && state.route.view ? 'Not updated' : '');
    return;
  }
  const stale = isStale(state.asOf, state.stale, Date.now());
  replace(
    els.updated,
    stale ? h('span', {class: 'stale'}, h('span', {'aria-hidden': 'true'}, '⚠ '), 'Stale · ') : null,
    updatedLabel(state.asOf),
  );
  els.updated.classList.toggle('is-stale', stale);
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
    h('p', null, 'The server did not answer. Is WireGuard on? This page works only over the VPN.'),
    h('button', {type: 'button', class: 'btn primary', onclick: retry}, 'Try again'),
  );
}

/**
 * @description Shows the sign-in screen.
 * @param {Function} reload Loads the current route again.
 */
function showLogin(reload) {
  state.asOf = null;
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
 * @param { {quiet: boolean} } opts quiet: a refresh (keep the scroll position and focus, no loading state).
 * @returns {Promise<void>}
 */
async function load({quiet}) {
  const route = parseRoute(window.location.hash);
  state.route = route;
  const seq = ++state.seq;
  const reload = () => load({quiet: false});
  if(!route.view) {
    showLogin(reload);
    return;
  }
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
  state.lastLoadAt = Date.now();
  const all = Object.values(results);
  if(all.some(r => r.status === 401)) {
    toLogin();
    return;
  }
  if(all.every(r => r.network)) {
    state.asOf = null;
    replace(els.banner);
    replace(els.view, unreachable(reload));
    replace(els.updated, h('span', {class: 'stale'}, 'Offline'));
    return;
  }
  const primary = results[view.primary];
  state.asOf = primary && primary.ok ? primary.body.asOf : null;
  state.stale = all.some(r => r.ok && Object.prototype.hasOwnProperty.call(r.body, 'stale') && r.body.stale === true);
  const status = results.status && results.status.ok ? results.status.body : null;
  updateTabs(valueOf(view.tab, params), status ? status.alertsTotal : null);
  const alerts = status && view.banner ? status.alerts.filter(a => view.banner(a, params)) : [];
  const banner = alertBanner(alerts, {stripAgent: view.stripAgent === true});
  const {scrollY} = window;
  const ctx = {now: Date.now(), params, retry: reload, signOut: doSignOut};
  const nodes = view.render(results, ctx);
  if(view.bannerAfterHead) {
    // Under the holding's own heading, as on the agents' screens it is under theirs.
    replace(els.banner);
    nodes.splice(1, 0, banner);
  } else {
    replace(els.banner, banner);
  }
  replace(els.view, nodes);
  updateLabel();
  if(quiet) {
    window.scrollTo(0, scrollY);
  } else {
    window.scrollTo(0, 0);
    const heading = document.querySelector('#top h1, #view h1');
    if(heading) {
      heading.focus({preventScroll: true});
    }
  }
}

/**
 * @description Refreshes when the page is visible and the last load is a minute old.
 */
function maybeRefresh() {
  if(document.visibilityState === 'visible' && state.route && state.route.view && Date.now() - state.lastLoadAt >= REFRESH_MS - 1e3) {
    load({quiet: true});
  }
}

window.addEventListener('hashchange', () => load({quiet: false}));
document.addEventListener('visibilitychange', maybeRefresh);
setInterval(maybeRefresh, REFRESH_MS);
setInterval(updateLabel, LABEL_TICK_MS);
load({quiet: false});
