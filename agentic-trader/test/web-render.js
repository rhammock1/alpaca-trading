/*
 * Render check of the web app with a real browser (not part of `npm run agent:test`: it needs Playwright, which is
 * not a dependency of this repository). It serves the real app in-process on 127.0.0.1 over the recorded fixtures'
 * sample state (both agents, with alerts), signs in with the sample token, and screenshots every screen at 390x844.
 * It fails on any console error, page error or CSP violation, and records every response field the app reads. It runs
 * in WebKit (the engine of iPhone Safari; `npx playwright install webkit` in PLAYWRIGHT_DIR), or in Chromium with
 * BROWSER=chromium, as a phone (touch, mobile viewport, 3x); at every screenshot it also checks that nothing makes the
 * page wider than the screen, at 390x844, 375x667, 320x568 and 260x560 (a large text size; Safari would zoom the whole
 * page out).
 *
 *   PLAYWRIGHT_DIR=<folder with node_modules/playwright> node agentic-trader/test/web-render.js <screenshot dir>
 *
 * The field trace goes to <screenshot dir>/fields-read.json; test/web-fields.test.js checks the declared list
 * (test/web-fields.json) against the fixtures, and this script checks the trace against the declared list.
 */

const fs = require('fs');
const path = require('path');
const {startSample, withAlerts, withDailyLossHalt, withFreshFills, withOldFills, alpacaWithMu, TOKEN} = require('./record-server-fixtures');
const {fakeAlpaca, NOW} = require('./server-state-fixture');
const {endpointOf} = require('./web-fields-paths');

const DECLARED = require('./web-fields.json');

/**
 * @description The sample's fake Alpaca, with NVDA bars too (MSFT's, scaled to NVDA's price), so the day holding has a
 * chart. Multi-symbol requests (sparklines) are the sample's own.
 * @returns {Object} client
 */
function alpacaWithNvdaBars() {
  const {client} = fakeAlpaca({planted: '', day: true});
  const k = 196.4 / 445;
  const scale = v => Math.round(v * k * 100) / 100;
  return {
    ...client,
    getBars: async (symbols, opts) => {
      if(symbols.length !== 1 || symbols[0] !== 'NVDA') {
        return client.getBars(symbols, opts);
      }
      const {MSFT = []} = await client.getBars(['MSFT'], opts);
      return {NVDA: MSFT.map(b => ({...b, o: scale(b.o), h: scale(b.h), l: scale(b.l), c: scale(b.c)}))};
    },
  };
}

// Runs in the page before the app: CSP violations become console errors, and every JSON body the app reads is wrapped
// so each field it touches is recorded by endpoint path (arrays as []).
const TRACE = `
  window.traceReads = [];
  document.addEventListener('securitypolicyviolation', (e) => {
    console.error('CSP violation: ' + e.violatedDirective + ' ' + e.blockedURI);
  });
  const wrap = (value, url, at) => {
    if(value === null || typeof value !== 'object') {
      return value;
    }
    return new Proxy(value, {
      get(target, prop, receiver) {
        if(typeof prop !== 'string') {
          return Reflect.get(target, prop, receiver);
        }
        if(Array.isArray(target)) {
          if(/^\\d+$/.test(prop)) {
            return wrap(target[prop], url, at + '[]');
          }
          return Reflect.get(target, prop, receiver);
        }
        if(prop === 'then' || prop === 'toJSON' || prop === 'constructor') {
          return Reflect.get(target, prop, receiver);
        }
        const p = at ? at + '.' + prop : prop;
        window.traceReads.push(url + ' ' + p);
        return wrap(target[prop], url, p);
      },
    });
  };
  const json = Response.prototype.json;
  Response.prototype.json = async function tracedJson() {
    const body = await json.call(this);
    if(!this.ok) {
      return body;
    }
    const u = new URL(this.url);
    return wrap(body, u.pathname + u.search, '');
  };
`;

/**
 * @description Asserts, collecting a problem when it does not hold.
 * @param {string[]} problems Collected problems.
 * @param {boolean} ok Condition.
 * @param {string} what What should hold.
 */
const expect = (problems, ok, what) => {
  if(!ok) {
    problems.push(`expected: ${what}`);
  }
};

const PHONE_VIEW = Object.freeze({width: 390, height: 844});
const PHONE = Object.freeze({viewport: PHONE_VIEW, deviceScaleFactor: 3, isMobile: true, hasTouch: true});
// A company name of one unbroken word, longer than any phone is wide.
const LONG_NAME = `Supercalifragilistic${'expialidocious'.repeat(4)}Holdings`;

// What WebKit logs when the page's CSP refuses the stylesheet Playwright injects for a screenshot.
const SHOT_CSP = new RegExp('^console error: (Refused to apply a stylesheet because its hash, its nonce, or '
  + '\'unsafe-inline\' does not|CSP violation: style-src-elem inline$)');
const SIZES = Object.freeze([
  {width: 390, height: 844}, {width: 375, height: 667}, {width: 320, height: 568}, {width: 260, height: 560},
]);

/**
 * @description Checks, at each phone size, that the page is no wider than the screen: the document's scroll width
 * within the window's, and the window as wide as the screen (a mobile browser widens its layout viewport to fit wide
 * content and zooms the page out). Names the elements that stick out past the right edge. Restores the size.
 * @param {Object} page Page.
 * @param {string[]} problems Collected problems.
 * @param {string} name The screen and state.
 * @returns {Promise<void>}
 */
async function checkFits(page, problems, name) {
  const was = page.viewportSize();
  for(const size of SIZES) {
    // eslint-disable-next-line no-await-in-loop
    await page.setViewportSize(size);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(30);
    // eslint-disable-next-line no-await-in-loop
    const m = await page.evaluate((w) => {
      const de = document.documentElement;
      const scroller = (el) => {
        for(let p = el.parentElement; p; p = p.parentElement) {
          if(/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowX)) {
            return p;
          }
        }
        return null;
      };
      const wide = [...document.body.querySelectorAll('*')].filter((el) => {
        const r = el.getBoundingClientRect();
        // Inside a sideways scroller only what escapes it counts: absolute or fixed boxes placed by an outer box.
        if(!r.width || r.right <= w + 0.5) {
          return false;
        }
        const sc = scroller(el);
        if(!sc) {
          return true;
        }
        // An absolute or fixed box is clipped only when its containing block is inside the scroller.
        const cb = el.offsetParent;
        return /absolute|fixed/.test(getComputedStyle(el).position) && !(cb && (cb === sc || sc.contains(cb)));
      }).slice(0, 4).map(el => `${el.tagName.toLowerCase()}.${[...el.classList].join('.')} ${Math.round(el.getBoundingClientRect().right)}`);
      return {scrollWidth: de.scrollWidth, innerWidth: window.innerWidth, wide};
    }, size.width);
    const at = `${name} at ${size.width}x${size.height}`;
    const why = `scrollWidth ${m.scrollWidth}, innerWidth ${m.innerWidth}; ${m.wide.join(', ') || '-'}`;
    expect(problems, m.scrollWidth <= m.innerWidth && m.innerWidth === size.width, `${at}: nothing wider than the screen (${why})`);
  }
  await page.setViewportSize(was);
  await page.waitForTimeout(30);
}

/**
 * @description A page of a fresh browser context: phone viewport, the sample's clock, the trace, and every console
 * error, page error and CSP violation collected.
 * @param {Object} browser Playwright browser.
 * @param {string[]} problems Collected problems.
 * @param {number} [at] The page's clock (default: the sample's, 30 s on).
 * @returns {Promise<{context: Object, page: Object}>} page
 */
async function phonePage(browser, problems, at = NOW.getTime() + 30e3) {
  const context = await browser.newContext({...PHONE, colorScheme: 'light'});
  const page = await context.newPage();
  await page.clock.install({time: new Date(at)});
  await page.addInitScript(TRACE);
  page.on('console', (msg) => {
    // A 401 before sign-in and for the wrong token is the app working as designed.
    if(/status of 401/.test(msg.text())) {
      return;
    }
    if(msg.type() === 'error' || msg.type() === 'warning') {
      problems.push(`console ${msg.type()}: ${msg.text()}`);
    }
  });
  page.on('pageerror', err => problems.push(`page error: ${err.message}`));
  page.on('dialog', (d) => {
    problems.push(`a dialog opened: ${d.message()}`);
    d.dismiss();
  });
  return {context, page};
}

/**
 * @description Screenshot and navigation helpers for a page.
 * @param {Object} page Page.
 * @param {string} outDir Screenshot folder.
 * @param {string[]} shots Collected file names.
 * @param {string[]} problems Collected problems (the width check's).
 * @returns {{shot: Function, go: Function, signIn: Function}} helpers
 */
function helpers(page, outDir, shots, problems) {
  const shot = async (name, opts = {}) => {
    await page.waitForTimeout(150);
    await checkFits(page, problems, name);
    const file = path.join(outDir, `${name}.png`);
    const before = problems.length;
    await page.screenshot({path: file, ...opts});
    // WebKit: the page's CSP refuses the stylesheet Playwright injects for the screenshot itself; only that is dropped.
    await page.waitForTimeout(50);
    for(let i = problems.length - 1; i >= before; i--) {
      if(SHOT_CSP.test(problems[i])) {
        problems.splice(i, 1);
      }
    }
    shots.push(file);
  };
  const go = async (hash, waitFor) => {
    await page.evaluate((h) => {
      window.location.hash = h;
    }, hash);
    await page.waitForSelector(waitFor);
  };
  const signIn = async (token) => {
    await page.fill('#token', token);
    await page.click('button[type=submit]');
  };
  return {shot, go, signIn};
}

/**
 * @description Adds a page's traced reads to fields (endpoint -> Set of paths).
 * @param {Object} page Page.
 * @param {Object} fields Accumulator.
 * @param {string[]} problems Collected problems.
 * @returns {Promise<void>}
 */
async function collectReads(page, fields, problems) {
  for(const r of await page.evaluate(() => window.traceReads)) {
    const [url, field] = r.split(' ');
    const ep = endpointOf(url);
    if(ep) {
      fields[ep] = fields[ep] || new Set();
      fields[ep].add(field);
    } else {
      problems.push(`a read of an unknown endpoint: ${url}`);
    }
  }
}

/**
 * @description The Overview's ticker strip: every holding of both agents, a link each, sideways scroll and no motion of
 * its own; the quotes polled every 15 s while the session is open (Live), a changed price highlighted.
 * @param {Object} page Page.
 * @param {string[]} problems Collected problems.
 * @param {Function} shot Screenshot.
 * @returns {Promise<void>}
 */
async function checkTicker(page, problems, shot) {
  const ticks = page.locator('.ticker .tick');
  expect(problems, await ticks.count() === 9, `the strip: 5 swing and 4 day holdings, got ${await ticks.count()}`);
  const hrefs = await ticks.evaluateAll(as => as.map(a => a.getAttribute('href')));
  expect(problems, hrefs.includes('#/holding/swing/MSFT') && hrefs.includes('#/holding/day/KO'), `the strip links each holding: ${hrefs}`);
  const first = await ticks.first().textContent();
  expect(problems, /XLE.*S.*Swing.*\$89\.10.*−\$1\.10 −1\.22%/.test(first), `a tick says symbol, agent, price, change: ${first}`);
  const list = await page.locator('.ticker-list').evaluate(el => ({overflow: getComputedStyle(el).overflowX, wider: el.scrollWidth > el.clientWidth, anim: getComputedStyle(el).animationName}));
  expect(problems, list.overflow === 'auto' && list.wider && list.anim === 'none', `the strip scrolls sideways, still: ${JSON.stringify(list)}`);
  expect(problems, (await page.locator('.ticker [data-live]').textContent()).includes('Live'), 'Live while polling an open session');
  // A poll every 15 s; a changed price is highlighted (the change text says which way).
  let polls = 0;
  const onRequest = (req) => {
    if(req.url().includes('/v1/quotes?')) {
      polls += 1;
    }
  };
  page.on('request', onRequest);
  await page.route('**/v1/quotes?*', async (route) => {
    const res = await route.fetch();
    const b = await res.json();
    const q = b.quotes.find(x => x.symbol === 'XLE');
    q.price = 89.6;
    q.dayChangeUsd = -0.6;
    q.dayChangePct = -0.67;
    await route.fulfill({response: res, json: b});
  });
  await page.clock.runFor(15e3);
  await page.waitForFunction(() => document.querySelector('.ticker [data-q-price="XLE"]').textContent.includes('89.60'));
  expect(problems, polls === 1, `one quotes poll in 15 s, got ${polls}`);
  const flashed = await page.locator('.ticker [data-q-price="XLE"]').first().evaluate(el => ({cls: el.className, anim: getComputedStyle(el).animationName}));
  expect(problems, /q-flash-up/.test(flashed.cls) && flashed.anim === 'q-flash-up', `the changed price is highlighted: ${JSON.stringify(flashed)}`);
  await shot('03b-overview-price-changed');
  await page.emulateMedia({reducedMotion: 'reduce'});
  const still = await page.locator('.ticker [data-q-price="XLE"]').first().evaluate(el => getComputedStyle(el).animationName);
  expect(problems, still === 'none', `with reduced motion the highlight does not animate: ${still}`);
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.unroute('**/v1/quotes?*');
  await page.clock.runFor(15e3);
  expect(problems, polls === 2, `a poll every 15 s, got ${polls} in 30 s`);
  // A hidden page does not poll.
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', {value: 'hidden', configurable: true});
  });
  await page.clock.runFor(45e3);
  expect(problems, polls === 2, `no polls while hidden, got ${polls - 2}`);
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  page.off('request', onRequest);
  // A failed poll: no longer Live, the last good prices marked stale; the next good poll is Live again.
  await page.clock.runFor(15e3);
  await page.route('**/v1/quotes?*', r => r.fulfill({status: 503, contentType: 'application/json', body: '{"error":"busy"}'}));
  await page.clock.runFor(15e3);
  await page.waitForSelector('.ticker [data-live].is-stale');
  const failed = await page.locator('.ticker [data-live]').textContent();
  expect(problems, /^⚠ Stale · prices as of \d+:\d\d$/.test(failed), `a failed poll: stale, not Live: ${failed}`);
  expect(problems, await page.locator('.ticker .q-price.is-stale').count() === 9, 'a failed poll: every price marked stale');
  await shot('03c-overview-poll-failed');
  await page.unroute('**/v1/quotes?*');
  await page.clock.runFor(15e3);
  await page.waitForSelector('.ticker [data-live].is-live');
  for(let i = problems.length - 1; i >= 0; i--) {
    if(/Failed to load resource: the server responded with a status of 503/.test(problems[i])) {
      problems.splice(i, 1);
    }
  }
}

/**
 * @description Swing's rows with a new quote: the price, the gain, the value and the ring follow it; a row whose quote did
 * not change is not rewritten.
 * @param {Object} page Page.
 * @param {string[]} problems Collected problems.
 * @param {Function} shot Screenshot.
 * @returns {Promise<void>}
 */
async function checkSwingLive(page, problems, shot) {
  const row = sym => page.locator(`[data-live-row="swing:${sym}"]`);
  const before = await row('XLE').textContent();
  expect(problems, /−\$5\.93 · −4\.33%/.test(before) && /\$131\.00/.test(before), `XLE before: ${before}`);
  const ring = async () => row('XLE').locator('.track-now').getAttribute('cx');
  const ringBefore = await ring();
  await page.evaluate(() => {
    // A property, not an attribute (an attribute would make the node differ).
    document.querySelector('[data-live-row="swing:COST"]').seenBefore = true;
  });
  await page.route('**/v1/quotes?*', async (route) => {
    const res = await route.fetch();
    const b = await res.json();
    Object.assign(b.quotes.find(x => x.symbol === 'XLE'), {price: 91.1, dayChangeUsd: 0.9, dayChangePct: 1});
    await route.fulfill({response: res, json: b});
  });
  await page.clock.runFor(15e3);
  await page.waitForFunction(() => document.querySelector('[data-live-row="swing:XLE"] .q-price').textContent.includes('91.10'));
  const after = await row('XLE').textContent();
  expect(problems, /−\$2\.98 · −2\.18%/.test(after) && /\$133\.94/.test(after), `XLE at $91.10: gain and value follow: ${after}`);
  expect(problems, Number(await ring().then(x => parseFloat(x))) > parseFloat(ringBefore), 'XLE at $91.10: the ring moves up');
  const kept = await page.evaluate(() => document.querySelector('[data-live-row="swing:COST"]').seenBefore === true);
  expect(problems, kept, 'an unchanged row is not rewritten');
  await shot('05c-swing-live-quote');
  await page.unroute('**/v1/quotes?*');
}

/**
 * @description Day rows while polling: a focused row link keeps focus across polls and minute ticks (its countdown and
 * price change under it), and a tap while a poll is on its way still opens the holding.
 * @param {Object} page Page.
 * @param {string[]} problems Collected problems.
 * @returns {Promise<void>}
 */
async function checkRowFocus(page, problems) {
  await page.route('**/v1/quotes?*', async (route) => {
    const res = await route.fetch();
    const b = await res.json();
    for(const q of b.quotes) {
      q.price = Math.round((q.price + 0.11) * 100) / 100;
    }
    await route.fulfill({response: res, json: b});
  });
  await page.locator('[data-live-row="day:KO"] a.hold').focus();
  await page.evaluate(() => {
    document.activeElement.keptLink = true;
  });
  const countdown = await page.locator('[data-live-row="day:KO"] .clock').textContent();
  await page.clock.runFor(45e3); // three polls, and the countdown's minute turns (before the 60 s reload)
  await page.waitForTimeout(300);
  const focus = await page.evaluate(() => ({href: document.activeElement.getAttribute('href'), same: document.activeElement.keptLink === true}));
  expect(problems, focus.href === '#/holding/day/KO' && focus.same, `focus stays on the row link across polls: ${JSON.stringify(focus)}`);
  const changed = await page.locator('[data-live-row="day:KO"] .q-price').textContent();
  expect(problems, !/72\.30/.test(changed), `the focused row's price was updated in place: ${changed}`);
  const ticked = await page.locator('[data-live-row="day:KO"] .clock').textContent();
  expect(problems, ticked !== countdown, `its countdown was updated in place: ${countdown} -> ${ticked}`);
  // The minute's reload rebuilds the screen: focus goes back to the same row's link.
  await page.clock.runFor(20e3);
  await page.waitForTimeout(500);
  const reloaded = await page.evaluate(() => document.activeElement.getAttribute('href'));
  expect(problems, reloaded === '#/holding/day/KO', `after the 60 s reload the row link has focus again: ${reloaded}`);
  // A tap while a poll is on its way (the answer held back) opens the holding.
  await page.unroute('**/v1/quotes?*');
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  await page.route('**/v1/quotes?*', async (route) => {
    await held;
    await route.continue();
  });
  await page.clock.runFor(15e3);
  await page.locator('[data-live-row="day:KO"] a.hold').click();
  release();
  await page.waitForFunction(() => window.location.hash === '#/holding/day/KO');
  await page.waitForSelector('.detail-title');
  await page.unroute('**/v1/quotes?*');
  await page.goBack();
  await page.waitForSelector('.hold .spark');
}

/**
 * @description A holding's chart in each range: the buttons (44 px, aria-pressed, focus kept), the bars of that range,
 * axis labels (times for 1D and 1W, dates for 1M and 3M, months for 1Y), and the range kept for that agent.
 * @param {Object} page Page.
 * @param {string[]} problems Collected problems.
 * @param {Function} shot Screenshot.
 * @param {string} agent Agent.
 * @param {string} symbol Symbol.
 * @returns {Promise<void>}
 */
async function checkRanges(page, problems, shot, agent, symbol) {
  const labels = {
    '1D': /^\d{1,2}:\d{2}$/,
    '1W': /^(Mon|Tue|Wed|Thu|Fri) \d{1,2}:\d{2}$/,
    '1M': /^[A-Z][a-z]{2} \d{1,2}$/,
    '3M': /^[A-Z][a-z]{2} \d{1,2}$/,
    '1Y': /^[A-Z][a-z]{2} \d{4}$/,
  };
  const sizes = await page.locator('.seg-b').evaluateAll(bs => bs.map(b => b.getBoundingClientRect().height));
  expect(problems, sizes.length === 5 && sizes.every(x => x >= 44), `five range buttons, 44 px high: ${sizes}`);
  for(const range of ['1D', '1W', '1M', '3M', '1Y']) {
    const button = page.locator(`.seg-b[data-range="${range}"]`);
    // eslint-disable-next-line no-await-in-loop
    await button.focus();
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press('Enter');
    // eslint-disable-next-line no-await-in-loop
    await page.waitForFunction((r) => {
      const b = document.querySelector(`.seg-b[data-range="${r}"]`);
      return b && b.getAttribute('aria-pressed') === 'true' && !document.querySelector('.chart-card.is-loading')
        && document.activeElement === b;
    }, range);
    // eslint-disable-next-line no-await-in-loop
    const axis = await page.locator('.chart .axis').allTextContents();
    const ticks = axis.filter(a => !/^sell from/.test(a));
    expect(problems, ticks.length >= 2 && ticks.every(a => labels[range].test(a)), `${agent} ${symbol} ${range} axis: ${ticks}`);
    // eslint-disable-next-line no-await-in-loop
    const name = await page.locator('.seg-b[aria-pressed="true"]').getAttribute('aria-label');
    const words = {'1D': '1 day', '1W': '1 week', '1M': '1 month', '3M': '3 months', '1Y': '1 year'}[range];
    expect(problems, name === `${range}, ${words}`, `the pressed button's name holds its visible text: ${name}`);
    // No marker under a level label.
    // eslint-disable-next-line no-await-in-loop
    const overlaps = await page.evaluate(() => {
      const boxes = sel => [...document.querySelectorAll(sel)].map(e => e.getBoundingClientRect());
      const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      const labelBoxes = boxes('.chart .level-label');
      return boxes('.chart .mark-buy, .chart .mark-sell, .chart .mark-refused').filter(m => labelBoxes.some(l => hit(m, l))).length;
    });
    expect(problems, overlaps === 0, `${agent} ${symbol} ${range}: ${overlaps} markers under a level label`);
    if(range === '1W') {
      // Bar by bar: the steps between points are all alike (no nights or weekends).
      // eslint-disable-next-line no-await-in-loop
      const xs = await page.locator('.chart .price').evaluate(el => el.getAttribute('points').split(' ').map(p => Number(p.split(',')[0])));
      const steps = xs.slice(1).map((x, i) => x - xs[i]);
      expect(problems, Math.max(...steps) - Math.min(...steps) < 0.2, `1W: even steps, got ${Math.min(...steps)} to ${Math.max(...steps)}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await shot(`11-holding-${agent}-${symbol}-${range}`);
  }
  expect(problems, await page.locator('.chart .mark-buy, .chart .mark-refused').count() > 0, `${agent} ${symbol} 1Y: its buys are marked`);
  // Kept for the agent's other holdings while the page is open; back to the default for the next checks.
  const other = agent === 'day' ? 'KO' : 'COST';
  await page.evaluate((h) => {
    window.location.hash = h;
  }, `#/holding/${agent}/${other}`);
  await page.waitForSelector('.detail-title');
  await page.waitForFunction(() => document.querySelector('.seg-b[aria-pressed="true"]'));
  const kept = await page.locator('.seg-b[aria-pressed="true"]').getAttribute('data-range');
  expect(problems, kept === '1Y', `${agent}: the last range is kept for its other holdings, got ${kept}`);
  const back = agent === 'day' ? '1D' : '1M';
  await page.locator(`.seg-b[data-range="${back}"]`).click();
  await page.waitForFunction(r => document.querySelector(`.seg-b[data-range="${r}"]`).getAttribute('aria-pressed') === 'true'
    && !document.querySelector('.chart-card.is-loading'), back);
}

/**
 * @description Pass 1: both agents with alerts; every screen, light and dark, then the server goes away.
 * @param {Object} browser Browser.
 * @param {Object} env {outDir, problems, shots, fields}.
 * @returns {Promise<void>}
 */
async function passAll(browser, {outDir, problems, shots, fields}) {
  const sample = await startSample({day: true, prepare: withAlerts, alpaca: alpacaWithNvdaBars()});
  const {context, page} = await phonePage(browser, problems);
  const {shot, go, signIn} = helpers(page, outDir, shots, problems);
  try {
    await page.goto(`${sample.base}/`);
    await page.waitForSelector('form.login-form');
    await shot('01-login');
    await signIn('not-the-token');
    await page.waitForFunction(() => document.querySelector('.login-msg').textContent.length > 0);
    await shot('02-login-wrong-token');
    await signIn(TOKEN);
    await page.waitForSelector('.agent');
    await page.waitForSelector('.ticker [data-live].is-live');
    await shot('03-overview');
    await shot('03-overview-full', {fullPage: true});
    await checkTicker(page, problems, shot);
    await page.emulateMedia({colorScheme: 'dark'});
    await shot('04-overview-dark');
    await page.emulateMedia({colorScheme: 'light'});
    await go('#/swing', '.hold');
    await page.waitForSelector('.hold .spark');
    expect(problems, await page.locator('.holds .spark').count() === 5, 'swing: a sparkline in each of the 5 rows');
    expect(problems, await page.locator('.holds .spark-base').count() === 0, 'swing (1M): no previous-close baseline');
    expect(problems, /^1M [+−]\d/.test(await page.locator('.holds .spark-chg').first().textContent()), 'swing: a 1M change label with its sign');
    await shot('05-swing');
    await shot('05-swing-full', {fullPage: true});
    await checkSwingLive(page, problems, shot);
    await page.emulateMedia({colorScheme: 'dark'});
    await shot('05b-swing-dark');
    await page.emulateMedia({colorScheme: 'light'});
    await go('#/day', '.sess');
    await page.waitForSelector('.hold .spark');
    expect(problems, await page.locator('.holds .spark-base').count() === 4, 'day (1D): the previous close as a baseline in each row');
    // One "today" figure per row: the quote's change; the sparkline says only "1D", coloured by the same move.
    const dayLabels = await page.locator('.holds .spark-chg').allTextContents();
    expect(problems, dayLabels.length === 4 && dayLabels.every(x => x === '1D'), `day: the sparklines are labelled 1D: ${dayLabels}`);
    const dirs = await page.locator('.holds .hold').evaluateAll(rows => rows.map(r => [
      r.querySelector('.spark').classList.contains('up') ? 'up' : 'down', r.querySelector('.q-chg').classList.contains('up') ? 'up' : 'down',
    ]));
    expect(problems, dirs.every(([a, b]) => a === b), `day: each sparkline goes the way of its quote's change: ${JSON.stringify(dirs)}`);
    await shot('06-day');
    await page.evaluate(() => window.scrollTo(0, 1100));
    await shot('07-day-scrolled');
    await shot('07-day-full', {fullPage: true});
    await go('#/holding/day/NVDA', '.chart');
    await shot('08-holding-day-NVDA');
    await page.evaluate(() => window.scrollTo(0, 650));
    await shot('09-holding-day-NVDA-scrolled');
    await shot('09-holding-day-NVDA-full', {fullPage: true});
    await page.emulateMedia({colorScheme: 'dark'});
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot('10-holding-day-NVDA-dark');
    await page.emulateMedia({colorScheme: 'light'});
    await go('#/holding/swing/MSFT', '.chart');
    await shot('11-holding-swing-MSFT');
    await shot('11-holding-swing-MSFT-full', {fullPage: true});
    await go('#/activity', '.feed');
    await shot('12-activity');
    await go('#/activity/alerts', '.filters .f.on[href="#/activity/alerts"]');
    await page.waitForSelector('.feed');
    await shot('13-activity-alerts');
    await go('#/holding/day/AAPL', '.detail-title');
    await shot('14-holding-not-held');
    await go('#/holding/day/XOM', '.detail-title');
    await shot('14b-holding-day-XOM-sold-today', {fullPage: true});
    await collectReads(page, fields, problems);
    // The server goes away (WireGuard off): the next load says so and offers a retry.
    await sample.close();
    await go('#/overview', '.unreachable');
    await shot('15-unreachable');
    // The browser logs the refused fetches themselves; those are expected here.
    for(let i = problems.length - 1; i >= 0; i--) {
      if(/ERR_CONNECTION_REFUSED|Failed to load resource: (net::|Could not connect to the server)/.test(problems[i])) {
        problems.splice(i, 1);
      }
    }
  } catch(err) {
    await page.screenshot({path: path.join(outDir, 'failure.png')}).catch(() => {});
    throw err;
  } finally {
    await context.close();
    await sample.close().catch(() => {});
    fs.rmSync(sample.dirs.root, {recursive: true, force: true});
  }
}

/**
 * @description Pass 5: a holding's chart in every range, on a sample of its own (the server's clock stands still, so its
 *   Alpaca budget of 20 calls a minute would otherwise run out over all the passes' charts).
 * @param {Object} browser Browser.
 * @param {Object} env {outDir, problems, shots, fields}.
 * @param {string} agent Agent.
 * @param {string} symbol Symbol.
 * @returns {Promise<void>}
 */
async function passRanges(browser, {outDir, problems, shots, fields}, agent, symbol) {
  const sample = await startSample({day: true, prepare: withAlerts, alpaca: alpacaWithNvdaBars()});
  const {context, page} = await phonePage(browser, problems);
  const {shot, signIn} = helpers(page, outDir, shots, problems);
  try {
    // Straight to the holding (back there after the sign-in), so the Overview's reads do not spend the budget.
    await page.goto(`${sample.base}/#/holding/${agent}/${symbol}`);
    await page.waitForSelector('form.login-form');
    await signIn(TOKEN);
    await page.waitForSelector('.chart');
    await checkRanges(page, problems, shot, agent, symbol);
    if(agent === 'swing') {
      await page.evaluate((h) => {
        window.location.hash = h;
      }, `#/holding/${agent}/${symbol}`);
      await page.waitForSelector('.chart');
      await page.emulateMedia({colorScheme: 'dark'});
      await page.locator('.seg-b[data-range="3M"]').click();
      await page.waitForFunction(() => document.querySelector('.seg-b[data-range="3M"]').getAttribute('aria-pressed') === 'true'
        && !document.querySelector('.chart-card.is-loading'));
      await shot(`11-holding-${agent}-${symbol}-3M-dark`);
    }
    await collectReads(page, fields, problems);
  } catch(err) {
    await page.screenshot({path: path.join(outDir, 'failure.png')}).catch(() => {});
    throw err;
  } finally {
    await context.close();
    await sample.close().catch(() => {});
    fs.rmSync(sample.dirs.root, {recursive: true, force: true});
  }
}

/**
 * @description Pass 6: the session closed (17:30 ET): no polling, "Closed · last price"; then the server falls back to
 * cached quotes: "Stale · prices as of", and each price is marked.
 * @param {Object} browser Browser.
 * @param {Object} env {outDir, problems, shots, fields}.
 * @returns {Promise<void>}
 */
async function passClosedAndStale(browser, {outDir, problems, shots, fields}) {
  const sample = await startSample({day: true, prepare: withAlerts, alpaca: alpacaWithNvdaBars()});
  const {context, page} = await phonePage(browser, problems, Date.parse('2026-12-02T22:30:00Z'));
  const {shot, go, signIn} = helpers(page, outDir, shots, problems);
  try {
    await page.goto(`${sample.base}/`);
    await page.waitForSelector('form.login-form');
    await signIn(TOKEN);
    await page.waitForSelector('.ticker [data-live].is-closed');
    const closed = await page.locator('.ticker [data-live]').textContent();
    expect(problems, /Closed · last price 10:46/.test(closed), `closed: ${closed}`);
    let polls = 0;
    page.on('request', (req) => {
      if(req.url().includes('/v1/quotes?')) {
        polls += 1;
      }
    });
    await page.clock.runFor(45e3);
    expect(problems, polls === 0, `no polling while closed (only the 60 s refresh), got ${polls} in 45 s`);
    await page.clock.runFor(20e3);
    await page.waitForTimeout(500);
    expect(problems, polls === 1, `the quotes once with the 60 s refresh, got ${polls}`);
    await shot('30-overview-closed');
    // A 1D sparkline of an earlier day says which day.
    await page.route('**/v1/sparklines?*', async (route) => {
      const res = await route.fetch();
      const b = await res.json();
      for(const x of b.series) {
        x.date = '2026-12-01';
        x.points = x.points.map(p => ({...p, t: p.t.replace('2026-12-02', '2026-12-01')}));
      }
      await route.fulfill({response: res, json: b});
    });
    await go('#/day', '.hold .spark');
    const earlier = await page.locator('.holds .spark-chg').allTextContents();
    expect(problems, earlier.length === 4 && earlier.every(x => x === 'Dec 1'), `an earlier day's sparkline says its date: ${earlier}`);
    expect(problems, await page.locator('.holds .spark-base').count() === 0, 'no previous close of another day under it');
    await shot('30b-day-sparkline-earlier-day');
    await page.unroute('**/v1/sparklines?*');
    await go('#/swing', '.hold .spark');
    expect(problems, /Closed/.test(await page.locator('.sec [data-live]').textContent()), 'swing: closed');
    await shot('31-swing-closed');
    // The server fell back to cached quotes.
    const asStale = async (route) => {
      const res = await route.fetch();
      const b = await res.json();
      b.stale = true;
      b.staleAsOf = '2026-12-02T15:44:00.000Z';
      await route.fulfill({response: res, json: b});
    };
    await page.route('**/v1/quotes?*', asStale);
    await go('#/overview', '.agent');
    await page.waitForSelector('.ticker [data-live].is-stale');
    const stale = await page.locator('.ticker [data-live]').textContent();
    expect(problems, /Stale · prices as of 10:44/.test(stale), `stale: ${stale}`);
    expect(problems, await page.locator('.ticker .q-price.is-stale').count() === 9, 'every price marked stale');
    expect(problems, /Stale/.test(await page.locator('#updated').textContent()), 'the header says stale');
    await shot('32-overview-stale-quotes');
    await go('#/day', '.hold .spark');
    expect(problems, await page.locator('.holds .q-price.is-stale').count() === 4, 'day rows: prices marked stale');
    await shot('33-day-stale-quotes');
    await page.unroute('**/v1/quotes?*');
    // Quotes and sparklines unavailable: dashes with the reason.
    await page.route('**/v1/quotes?*', r => r.fulfill({status: 503, contentType: 'application/json', body: '{"error":"market data unavailable"}'}));
    await page.route('**/v1/sparklines?*', r => r.fulfill({status: 503, contentType: 'application/json', body: '{"error":"busy"}'}));
    await go('#/swing', '.hold');
    await page.waitForSelector('.spark-none');
    const row = await page.locator('.hold').first().textContent();
    expect(problems, /— chart: busy/.test(row) && /— no quote/.test(row), `no prices: dashes with the reason: ${row}`);
    expect(problems, /Prices unavailable/.test(await page.locator('.sec [data-live]').textContent()), 'swing: prices unavailable');
    await shot('34-swing-no-prices');
    await page.unroute('**/v1/quotes?*');
    await page.unroute('**/v1/sparklines?*');
    await collectReads(page, fields, problems);
    for(let i = problems.length - 1; i >= 0; i--) {
      if(/Failed to load resource: the server responded with a status of 503/.test(problems[i])) {
        problems.splice(i, 1);
      }
    }
  } catch(err) {
    await page.screenshot({path: path.join(outDir, 'failure.png')}).catch(() => {});
    throw err;
  } finally {
    await context.close();
    await sample.close().catch(() => {});
    fs.rmSync(sample.dirs.root, {recursive: true, force: true});
  }
}

/**
 * @description Pass 7: Day rows keep focus and taps across polls; then the polls succeed but no holding has traded for 16 minutes: every price marked stale, and the line
 * says the last trade instead of Live (checked each tick, without a new load).
 * @param {Object} browser Browser.
 * @param {Object} env {outDir, problems, shots}.
 * @returns {Promise<void>}
 */
async function passOldTrades(browser, {outDir, problems, shots}) {
  const sample = await startSample({day: true, prepare: withAlerts, alpaca: alpacaWithNvdaBars()});
  const {context, page} = await phonePage(browser, problems);
  const {shot, go, signIn} = helpers(page, outDir, shots, problems);
  try {
    await page.goto(`${sample.base}/`);
    await page.waitForSelector('form.login-form');
    await signIn(TOKEN);
    await page.waitForSelector('.ticker [data-live].is-live');
    // On a sample of its own: the passes' server clock stands still, so its Alpaca budget does not come back.
    await go('#/day', '.hold .spark');
    await checkRowFocus(page, problems);
    await go('#/overview', '.ticker [data-live].is-live');
    await page.clock.runFor(16 * 60e3);
    await page.waitForSelector('.ticker [data-live].is-stale');
    const quiet = await page.locator('.ticker [data-live]').textContent();
    expect(problems, /Stale · last trade 10:46/.test(quiet), `no trade in 16 minutes: ${quiet}`);
    expect(problems, await page.locator('.ticker .q-price.is-stale').count() === 9, 'old trades: every price marked stale');
    await shot('35-overview-no-trade-16-min');
    // Without today's calendar the same quiet weekday says Quiet (maybe a holiday), and nothing is polled.
    await page.route('**/v1/day/sessions', async (route) => {
      const res = await route.fetch();
      const b = await res.json();
      b.tradingDay = null;
      b.close = null;
      await route.fulfill({response: res, json: b});
    });
    await go('#/activity', '.feed');
    await go('#/overview', '.ticker [data-live].is-quiet');
    const quietText = await page.locator('.ticker [data-live]').textContent();
    expect(problems, quietText.trim() === 'Quiet · last trade 10:46', `no calendar, no trade in 15 minutes: ${quietText}`);
    expect(problems, await page.locator('.ticker .q-price.is-stale').count() === 0, 'Quiet: prices not marked stale');
    await shot('36-overview-quiet-no-calendar');
    await page.unroute('**/v1/day/sessions');
  } catch(err) {
    await page.screenshot({path: path.join(outDir, 'failure.png')}).catch(() => {});
    throw err;
  } finally {
    await context.close();
    await sample.close().catch(() => {});
    fs.rmSync(sample.dirs.root, {recursive: true, force: true});
  }
}

/**
 * @description Pass 2: swing's sleeve unknown and the day trader not started; the screens say why, with dashes.
 * @param {Object} browser Browser.
 * @param {Object} env {outDir, problems, shots, fields}.
 * @returns {Promise<void>}
 */
async function passUnknown(browser, {outDir, problems, shots, fields}) {
  const sample = await startSample({variant: 'unknown'});
  const {context, page} = await phonePage(browser, problems);
  const {shot, go, signIn} = helpers(page, outDir, shots, problems);
  try {
    await page.goto(`${sample.base}/`);
    await page.waitForSelector('form.login-form');
    await signIn(TOKEN);
    await page.waitForSelector('.agent');
    await shot('16-overview-unknown-not-started');
    await go('#/swing', '.hero');
    await shot('17-swing-unknown');
    await go('#/day', '.view .card');
    await shot('18-day-not-started');
    await collectReads(page, fields, problems);
  } catch(err) {
    await page.screenshot({path: path.join(outDir, 'failure.png')}).catch(() => {});
    throw err;
  } finally {
    await context.close();
    await sample.close().catch(() => {});
    fs.rmSync(sample.dirs.root, {recursive: true, force: true});
  }
}

/**
 * @description Pass 3: swing hit its daily loss limit (a halt), shown on the overview and swing screens.
 * @param {Object} browser Browser.
 * @param {Object} env {outDir, problems, shots, fields}.
 * @returns {Promise<void>}
 */
async function passHalt(browser, {outDir, problems, shots, fields}) {
  const sample = await startSample({prepare: withDailyLossHalt});
  const {context, page} = await phonePage(browser, problems);
  const {shot, go, signIn} = helpers(page, outDir, shots, problems);
  try {
    await page.goto(`${sample.base}/`);
    await page.waitForSelector('form.login-form');
    await signIn(TOKEN);
    await page.waitForSelector('.agent');
    await shot('19-overview-daily-loss-halt');
    await go('#/swing', '.hero');
    await shot('20-swing-daily-loss-halt');
    await collectReads(page, fields, problems);
  } finally {
    await context.close();
    await sample.close().catch(() => {});
    fs.rmSync(sample.dirs.root, {recursive: true, force: true});
  }
}


/**
 * @description Pass 6: more holdings than the app can need (9 swing, two of them also held by the day trader, and 25 day:
 * 32 symbols, as 6 swing, 25 day and SPY would be), the longest symbols among them, on a sample of its own (Alpaca's
 * budget): the quotes are one request (the server takes 40; more would go in chunks, merged), real prices still shown;
 * the strip scrolls inside its own box and no screen is wider than the phone, light and dark; day holdings with a missing
 * or odd time say a dash and why, and the Day screen still shows; company names of one long word stay in their rows (the
 * holding screen's is in pass 4's hostile data).
 * @param {Object} browser Browser.
 * @param {Object} env {outDir, problems, shots}.
 * @returns {Promise<void>}
 */
async function passManyHoldings(browser, {outDir, problems, shots}) {
  const sample = await startSample({day: true, prepare: withAlerts, alpaca: alpacaWithNvdaBars()});
  const {context, page} = await phonePage(browser, problems);
  const {shot, go, signIn} = helpers(page, outDir, shots, problems);
  // Odd times a day holding may carry: none, empty, words, an impossible day, out of a Date's range, long past.
  const ODD = [null, '', 'soon', '2026-02-30T15:30:00Z', 9e15, '2019-01-02T15:30:00Z', undefined];
  const more = async (route, upTo, prefix, odd) => {
    const res = await route.fetch();
    const b = await res.json();
    if(!res.ok()) {
      await route.fulfill({response: res});
      return;
    }
    const n = Math.max(0, upTo - b.positions.length);
    const extra = Array.from({length: n}, (_, i) => {
      const p = {...b.positions[i % b.positions.length], symbol: `${prefix}${String.fromCharCode(65 + i)}WXY${i % 3 ? '' : '.B'}`};
      if(i % 2) {
        p.name = LONG_NAME;
      }
      if(odd && i < ODD.length) {
        p.sellFrom = ODD[i];
        p.boughtAt = ODD[(i + 3) % ODD.length];
        p.flags = {...p.flags, overdue: i % 2 === 0, due: i % 2 === 0};
      }
      return p;
    });
    await route.fulfill({response: res, json: {...b, positions: [...b.positions, ...extra]}});
  };
  const quoteSets = [];
  page.on('request', (req) => {
    const m = /\/v1\/(quotes|sparklines)\?(?:.*&)?symbols=([^&]*)/.exec(req.url());
    if(m) {
      quoteSets.push([m[1], decodeURIComponent(m[2]).split(',').length]);
    }
  });
  try {
    await page.route('**/v1/holdings', r => more(r, 9, 'S', false));
    await page.route('**/v1/day/holdings', r => more(r, 25, 'D', true));
    await page.goto(`${sample.base}/`);
    await page.waitForSelector('form.login-form');
    await signIn(TOKEN);
    await page.waitForSelector('.agent');
    await page.waitForFunction(() => document.querySelectorAll('.ticker .tick').length === 34);
    await page.waitForFunction(() => /\$/.test(document.querySelector('.ticker [data-q-price="XLE"]').textContent));
    expect(problems, quoteSets.length > 0 && quoteSets.every(([, n]) => n <= 40), `many holdings: every request of at most 40 symbols: ${JSON.stringify(quoteSets)}`);
    expect(problems, quoteSets.filter(([k]) => k === 'quotes').map(([, n]) => n).join(',') === '32', `many holdings: 32 quotes in one request: ${JSON.stringify(quoteSets)}`);
    const list = await page.locator('.ticker-list').evaluate(el => ({w: el.clientWidth, sw: el.scrollWidth}));
    expect(problems, list.sw > list.w && list.w <= 375, `many holdings: the strip scrolls inside its box: ${JSON.stringify(list)}`);
    await shot('40-overview-many-holdings');
    await page.locator('.ticker-list').evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    await shot('40b-overview-many-holdings-scrolled');
    await page.emulateMedia({colorScheme: 'dark'});
    await shot('40c-overview-many-holdings-dark');
    await go('#/swing', '.hold');
    await shot('41-swing-many-holdings-dark');
    await page.emulateMedia({colorScheme: 'light'});
    await shot('41b-swing-many-holdings');
    quoteSets.length = 0;
    await go('#/day', '.sess');
    await page.waitForSelector('.hold .spark-cell');
    expect(problems, await page.locator('.holds .hold').count() === 25, `many holdings: the day screen shows its 25 holdings, got ${await page.locator('.holds .hold').count()}`);
    const clocks = await page.locator('.holds .hold .clock').allTextContents();
    const unknown = clocks.filter(t => /Sell from — · time unknown/.test(t)).length;
    expect(problems, unknown === 6, `many holdings: each missing or unreadable sell-from time is a dash and why (6): ${unknown}`);
    expect(problems, clocks.every(t => !/null|undefined|NaN|Invalid/.test(t)), `many holdings: no null, NaN or Invalid in the deadlines: ${clocks.join(' | ')}`);
    expect(problems, quoteSets.length > 0 && quoteSets.every(([, n]) => n <= 40), `many holdings (day): every request of at most 40 symbols: ${JSON.stringify(quoteSets)}`);
    expect(problems, /\$/.test(await page.locator('.holds [data-q-price="KO"]').first().textContent()), 'many holdings (day): a real holding still has its price');
    await shot('42-day-many-holdings');
    await shot('42b-day-many-holdings-full', {fullPage: true});
    await page.emulateMedia({colorScheme: 'dark'});
    await shot('42c-day-many-holdings-dark');
    await page.emulateMedia({colorScheme: 'light'});
  } catch(err) {
    await page.screenshot({path: path.join(outDir, 'failure.png')}).catch(() => {});
    throw err;
  } finally {
    await context.close();
    await sample.close().catch(() => {});
    fs.rmSync(sample.dirs.root, {recursive: true, force: true});
  }
}

/**
 * @description Pass 4 (the reviewer's probes): /v1/status failing (500, 429, dropped) keeps the alerts, marked, and says
 * so; hostile strings in the data stay text; a slow server still refreshes once a minute.
 * @param {Object} browser Browser.
 * @param {Object} env {outDir, problems, shots}.
 * @returns {Promise<void>}
 */
async function passProbes(browser, {outDir, problems, shots}) {
  const sample = await startSample({day: true, prepare: withAlerts, alpaca: alpacaWithNvdaBars()});
  const {context, page} = await phonePage(browser, problems);
  const {shot, go, signIn} = helpers(page, outDir, shots, problems);
  const count = sel => page.locator(sel).count();
  const first = problems.length;
  try {
    await page.goto(`${sample.base}/`);
    await page.waitForSelector('form.login-form');
    await signIn(TOKEN);
    await page.waitForSelector('.agent');
    await go('#/day', '.sess');
    expect(problems, await count('#banner .banner') === 1, 'the day banner while /v1/status loads');

    // 500: the last alerts stay, marked; "Couldn't load alerts"; the header says stale.
    await page.route('**/v1/status', r => r.fulfill({status: 500, contentType: 'application/json', body: '{"error":"internal"}'}));
    await go('#/swing', '.hold');
    await go('#/day', '.sess');
    expect(problems, await count('#banner .banner.old') === 1, 'status 500: the last banner stays, marked');
    expect(problems, await count('#banner .alerts-failed') === 1, 'status 500: "Couldn\'t load alerts"');
    expect(problems, /Stale/.test(await page.locator('#updated').textContent()), 'status 500: the header says stale');
    await shot('21-day-status-500');

    // 429 and a dropped connection, on the holding.
    await page.unroute('**/v1/status');
    await page.route('**/v1/status', r => r.fulfill({status: 429, headers: {'retry-after': '30'}, contentType: 'application/json', body: '{"error":"rate_limited"}'}));
    await go('#/holding/day/NVDA', '.chart');
    expect(problems, await count('.alerts-failed') === 1, 'status 429 on the holding: "Couldn\'t load alerts"');
    expect(problems, await count('.banner.old') === 1, 'status 429 on the holding: its alert stays, marked');
    await page.unroute('**/v1/status');
    await page.route('**/v1/status', r => r.abort());
    await go('#/activity', '.feed');
    await go('#/holding/day/NVDA', '.chart');
    expect(problems, await count('.alerts-failed') === 1, 'status dropped on the holding: "Couldn\'t load alerts"');
    await shot('22-holding-status-dropped');
    await page.unroute('**/v1/status');

    // Hostile data: everything stays text; no script, image or javascript: link appears; no dialog opens.
    const x = '<img src=x onerror=alert(1)>';
    await page.route('**/v1/day/symbols/NVDA', async (route) => {
      const res = await route.fetch();
      const b = await res.json();
      b.name = `${x} ${LONG_NAME}`;
      b.plan.thesis = `${x}"><script>alert(2)</script>`;
      b.plan.sources = [
        {type: 'news', title: x, url: ['java', 'script:alert(3)'].join('')},
        {type: 'web', title: 'ok', url: ' JAVASCRIPT:alert(4)'},
        {type: 'web', title: 'd', url: 'data:text/html,<script>alert(5)</script>'},
        {type: 'sec', title: 'h', url: 'https://evil.example/"onmouseover="alert(6)'},
      ];
      b.orders[0].error = x;
      b.position.exitFailingReason = x;
      b.position.horizon = x;
      await route.fulfill({response: res, json: b});
    });
    await page.route('**/v1/status', async (route) => {
      const res = await route.fetch();
      const b = await res.json();
      b.alerts[0].title = `<b>x</b>${x}`;
      b.alerts[0].agent = `${['java', 'script'].join('')}:alert(8)//`;
      await route.fulfill({response: res, json: b});
    });
    await go('#/activity', '.feed');
    await go('#/holding/day/NVDA', '.facts');
    await page.waitForTimeout(300);
    expect(problems, await count('#view img, #view script, #banner img, #banner script') === 0, 'hostile data: no img or script');
    const hrefs = await page.$$eval('a', as => as.map(a => a.getAttribute('href') || ''));
    expect(problems, hrefs.every(hr => hr === '#view' || /^(#\/|https?:\/\/)/.test(hr)), `hostile data: only app or http(s) links (${hrefs.join(' ')})`);
    expect(problems, (await page.locator('#view').textContent()).includes('<img src=x'), 'hostile data: shown as text');
    await shot('23-holding-hostile-data', {fullPage: true});
    await page.unroute('**/v1/day/symbols/NVDA');
    await page.unroute('**/v1/status');

    // A slow server (1.5 s a request) still refreshes once a minute: 3 loads in 180 s.
    let n = 0;
    await page.route('**/v1/status', async (route) => {
      n += 1;
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
      await route.continue();
    });
    await go('#/swing', '.hold');
    await page.waitForTimeout(2000);
    n = 0;
    for(let i = 0; i < 6; i++) {
      // eslint-disable-next-line no-await-in-loop
      await page.clock.runFor(30e3);
      // eslint-disable-next-line no-await-in-loop
      await page.waitForTimeout(2000);
    }
    expect(problems, n === 3, `a refresh every 60 s with a slow server: 3 in 180 s, got ${n}`);
    await page.unroute('**/v1/status');
    // The browser logs the failed requests this pass makes on purpose.
    for(let i = problems.length - 1; i >= first; i--) {
      if(/Failed to load resource: (net::ERR_FAILED|the server responded with a status of (500|429))/
        .test(problems[i])) {
        problems.splice(i, 1);
      }
    }
  } catch(err) {
    await page.screenshot({path: path.join(outDir, 'failure.png')}).catch(() => {});
    throw err;
  } finally {
    await context.close();
    await sample.close().catch(() => {});
    fs.rmSync(sample.dirs.root, {recursive: true, force: true});
  }
}

/**
 * @description Pass 7: each agent bought MU a minute ago, after its last run (its next run books the fill), and then the same
 * with a fill from before the last run that is still not booked (a real gap). Booking: the Day and Swing screens say so in a
 * neutral note, not a red "Buys stopped", and MU's row shows its price with cost and P&L "booking…". A real gap: red, as before.
 * @param {Object} browser Browser.
 * @param {Object} env {outDir, problems, shots, fields}.
 * @returns {Promise<void>}
 */
async function passBooking(browser, {outDir, problems, shots, fields}) {
  // overdue: 10:52 ET, the 10:50 run has not finished; the note says the time has passed.
  const overdueAt = NOW.getTime() + 5 * 60e3;
  const states = [
    ['booking', withFreshFills, NOW.getTime()], ['gap', withOldFills, NOW.getTime()], ['overdue', withFreshFills, overdueAt],
  ];
  for(const [state, prepare, at] of states) {
    const alpaca = alpacaWithMu(alpacaWithNvdaBars());
    // eslint-disable-next-line no-await-in-loop
    const sample = await startSample({day: true, prepare, alpaca, now: () => new Date(at)});
    // eslint-disable-next-line no-await-in-loop
    const {context, page} = await phonePage(browser, problems, at + 30e3);
    const {shot, go, signIn} = helpers(page, outDir, shots, problems);
    const textOf = async sel => (await page.locator(sel).count() ? page.locator(sel).first().textContent() : '');
    try {
      /* eslint-disable no-await-in-loop */
      await page.goto(`${sample.base}/`);
      await page.waitForSelector('form.login-form');
      await signIn(TOKEN);
      await page.waitForSelector('.agent');
      await go('#/day', '.sess');
      const buys = await textOf('#view .ok-line');
      const mu = await textOf('#view [data-live-row="day:MU"]');
      if(state === 'booking') {
        expect(problems, buys.includes('Recording new trades: MU (normal; the next run books them by ~10:51)'), `day booking: the note (got "${buys}")`);
        expect(problems, !/Buys stopped/.test(buys), `day booking: buys are not reported stopped (got "${buys}")`);
        expect(problems, await page.locator('#view .ok-line .pill.bad').count() === 0, 'day booking: no red pill');
        expect(problems, /booking…/.test(mu) && /Cost booking…/.test(mu) && /\$101\.50/.test(mu), `day booking: MU's row shows its price, cost and P&L booking… (got "${mu}")`);
        expect(problems, await page.locator('#view .ok-line .why').count() === 0, `day booking: no grey repeat under the note (got "${buys}")`);
        await shot('50-day-booking', {fullPage: true});
      } else if(state === 'overdue') {
        expect(problems, buys.includes('Recording new trades: MU (overdue since ~10:51)'), `day overdue: the note says so (got "${buys}")`);
        expect(problems, await page.locator('#view .ok-line .booking.warn-text').count() === 1, 'day overdue: the note in amber');
        await shot('54-day-booking-overdue');
      } else {
        expect(problems, /Buys stopped/.test(buys), `day gap: buys stopped (got "${buys}")`);
        expect(problems, await page.locator('#view .ok-line .pill.bad').count() === 1, 'day gap: the red pill');
        expect(problems, await page.locator('#view .booking').count() === 0, 'day gap: no booking note');
        expect(problems, mu === '', 'day gap: no row for MU');
        await shot('51-day-fills-gap', {fullPage: true});
      }
      await go('#/swing', '.hold');
      const status = await textOf('#view .ok-line');
      const swMu = await textOf('#view [data-live-row="swing:MU"]');
      if(state === 'booking') {
        expect(problems, status.includes('Recording new trades: MU (normal; the next run books them by ~11:17)'), `swing booking: the note (got "${status}")`);
        expect(problems, !/Buys stopped/.test(status), `swing booking: buys are not reported stopped (got "${status}")`);
        expect(problems, /booking…/.test(swMu) && /Cost booking…/.test(swMu), `swing booking: MU's row (got "${swMu}")`);
        await shot('52-swing-booking', {fullPage: true});
      } else if(state === 'overdue') {
        expect(problems, status.includes('Recording new trades: MU (normal; the next run books them by ~11:17)'), `swing at 10:52: still on time (got "${status}")`);
      } else {
        expect(problems, /Buys stopped: sleeve unknown/.test(status), `swing gap: buys stopped (got "${status}")`);
        expect(problems, await page.locator('#view .booking').count() === 0, 'swing gap: no booking note');
        await shot('53-swing-fills-gap');
      }
      await collectReads(page, fields, problems);
      /* eslint-enable no-await-in-loop */
    } catch(err) {
      // eslint-disable-next-line no-await-in-loop
      await page.screenshot({path: path.join(outDir, 'failure.png')}).catch(() => {});
      throw err;
    } finally {
      // eslint-disable-next-line no-await-in-loop
      await context.close();
      // eslint-disable-next-line no-await-in-loop
      await sample.close().catch(() => {});
      fs.rmSync(sample.dirs.root, {recursive: true, force: true});
    }
  }
}

/**
 * @description Runs the render check.
 * @param {string} outDir Screenshot folder.
 * @returns {Promise<void>}
 */
async function main(outDir) {
  const dir = process.env.PLAYWRIGHT_DIR;
  if(!dir) {
    throw new Error('set PLAYWRIGHT_DIR to a folder with node_modules/playwright (never this repository)');
  }
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const pw = require(path.join(dir, 'node_modules', 'playwright'));
  const engine = process.env.BROWSER || 'webkit';
  fs.mkdirSync(outDir, {recursive: true});
  const env = {outDir, problems: [], shots: [], fields: {}};
  const browser = await pw[engine].launch();
  console.log(`engine: ${engine} ${browser.version()}`);
  try {
    await passAll(browser, env);
    await passUnknown(browser, env);
    await passHalt(browser, env);
    await passProbes(browser, env);
    await passRanges(browser, env, 'day', 'NVDA');
    await passRanges(browser, env, 'swing', 'MSFT');
    await passClosedAndStale(browser, env);
    await passOldTrades(browser, env);
    await passManyHoldings(browser, env);
    await passBooking(browser, env);
  } catch(err) {
    console.error(`PROBLEMS SO FAR:\n${env.problems.join('\n')}`);
    throw err;
  } finally {
    await browser.close();
  }
  const out = Object.fromEntries(Object.entries(env.fields).sort().map(([k, v]) => [k, [...v].sort()]));
  fs.writeFileSync(path.join(outDir, 'fields-read.json'), `${JSON.stringify(out, null, 2)}\n`);
  for(const [ep, list] of Object.entries(out)) {
    for(const f of list) {
      if(!(DECLARED[ep] || []).includes(f)) {
        env.problems.push(`the app reads ${ep} ${f}, which test/web-fields.json does not declare`);
      }
    }
  }
  console.log(env.shots.join('\n'));
  if(env.problems.length) {
    console.error(`PROBLEMS:\n${env.problems.join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log('no console errors, page errors or CSP violations; every field read is declared');
  }
}

if(require.main === module) {
  main(process.argv[2] || path.join(process.cwd(), 'webapp-screens')).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
