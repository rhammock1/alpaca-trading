/*
 * Render check of the web app with a real browser (not part of `npm run agent:test`: it needs Playwright, which is
 * not a dependency of this repository). It serves the real app in-process on 127.0.0.1 over the recorded fixtures'
 * sample state (both agents, with alerts), signs in with the sample token, and screenshots every screen at 390x844.
 * It fails on any console error, page error or CSP violation, and records every response field the app reads.
 *
 *   PLAYWRIGHT_DIR=<folder with node_modules/playwright> node agentic-trader/test/web-render.js <screenshot dir>
 *
 * The field trace goes to <screenshot dir>/fields-read.json; test/web-fields.test.js checks the declared list
 * (test/web-fields.json) against the fixtures, and this script checks the trace against the declared list.
 */

const fs = require('fs');
const path = require('path');
const {startSample, withAlerts, withDailyLossHalt, TOKEN} = require('./record-server-fixtures');
const {fakeAlpaca, NOW} = require('./server-state-fixture');
const {endpointOf} = require('./web-fields-paths');

const DECLARED = require('./web-fields.json');

/**
 * @description The sample's fake Alpaca, with NVDA bars too (MSFT's, scaled to NVDA's price), so the day holding has a
 * chart.
 * @returns {Object} client
 */
function alpacaWithNvdaBars() {
  const {client} = fakeAlpaca({planted: '', day: true});
  const k = 196.4 / 445;
  const scale = v => Math.round(v * k * 100) / 100;
  return {
    ...client,
    getBars: async (symbols, opts) => {
      if(!symbols.includes('NVDA')) {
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
 * @description A page of a fresh browser context: phone viewport, the sample's clock, the trace, and every console
 * error, page error and CSP violation collected.
 * @param {Object} browser Playwright browser.
 * @param {string[]} problems Collected problems.
 * @returns {Promise<{context: Object, page: Object}>} page
 */
async function phonePage(browser, problems) {
  const context = await browser.newContext({viewport: {width: 390, height: 844}, deviceScaleFactor: 2, colorScheme: 'light'});
  const page = await context.newPage();
  await page.clock.install({time: new Date(NOW.getTime() + 30e3)});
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
 * @returns {{shot: Function, go: Function, signIn: Function}} helpers
 */
function helpers(page, outDir, shots) {
  const shot = async (name, opts = {}) => {
    await page.waitForTimeout(150);
    const file = path.join(outDir, `${name}.png`);
    await page.screenshot({path: file, ...opts});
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
 * @description Pass 1: both agents with alerts; every screen, light and dark, then the server goes away.
 * @param {Object} browser Browser.
 * @param {Object} env {outDir, problems, shots, fields}.
 * @returns {Promise<void>}
 */
async function passAll(browser, {outDir, problems, shots, fields}) {
  const sample = await startSample({day: true, prepare: withAlerts, alpaca: alpacaWithNvdaBars()});
  const {context, page} = await phonePage(browser, problems);
  const {shot, go, signIn} = helpers(page, outDir, shots);
  try {
    await page.goto(`${sample.base}/`);
    await page.waitForSelector('form.login-form');
    await shot('01-login');
    await signIn('not-the-token');
    await page.waitForFunction(() => document.querySelector('.login-msg').textContent.length > 0);
    await shot('02-login-wrong-token');
    await signIn(TOKEN);
    await page.waitForSelector('.agent');
    await shot('03-overview');
    await shot('03-overview-full', {fullPage: true});
    await page.emulateMedia({colorScheme: 'dark'});
    await shot('04-overview-dark');
    await page.emulateMedia({colorScheme: 'light'});
    await go('#/swing', '.hold');
    await shot('05-swing');
    await shot('05-swing-full', {fullPage: true});
    await go('#/day', '.sess');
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
      if(/ERR_CONNECTION_REFUSED|Failed to load resource: net::/.test(problems[i])) {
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
 * @description Pass 2: swing's sleeve unknown and the day trader not started; the screens say why, with dashes.
 * @param {Object} browser Browser.
 * @param {Object} env {outDir, problems, shots, fields}.
 * @returns {Promise<void>}
 */
async function passUnknown(browser, {outDir, problems, shots, fields}) {
  const sample = await startSample({variant: 'unknown'});
  const {context, page} = await phonePage(browser, problems);
  const {shot, go, signIn} = helpers(page, outDir, shots);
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
  const {shot, go, signIn} = helpers(page, outDir, shots);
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
  const {shot, go, signIn} = helpers(page, outDir, shots);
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
      b.name = x;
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
  const {chromium} = require(path.join(dir, 'node_modules', 'playwright'));
  fs.mkdirSync(outDir, {recursive: true});
  const env = {outDir, problems: [], shots: [], fields: {}};
  const browser = await chromium.launch();
  try {
    await passAll(browser, env);
    await passUnknown(browser, env);
    await passHalt(browser, env);
    await passProbes(browser, env);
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
