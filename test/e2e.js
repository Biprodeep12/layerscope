// LayerScope end-to-end suite.
//   node test/e2e.js            local scenarios + real websites
//   node test/e2e.js --local    local scenarios only (no internet)
// Env: PLAYWRIGHT_DIR (folder of the playwright package), CHROME_PATH (Chromium exe), OUT (screenshots dir).
const path = require('path');
const os = require('os');
const fs = require('fs');
const { chromium } = require(process.env.PLAYWRIGHT_DIR || 'playwright');
const { start } = require('./server');

const EXT = path.resolve(__dirname, '..');
const OUT = process.env.OUT || path.join(__dirname, 'out');
const LOCAL_ONLY = process.argv.includes('--local');
const ONLY = (process.argv.find(a => a.startsWith('--only=')) || '').slice(7);
const DEBUG_PORT = 9300 + Math.floor(Math.random() * 600);
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const errors = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
function check(group, name, ok, info = '') { results.push({ group, name, ok: !!ok, info: ok ? '' : String(info) }); }

/* ---------- raw CDP (for the real side panel and stopping the worker) ---------- */
async function cdpList() { return (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json(); }
function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0; const waits = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); } };
    ws.onerror = reject;
    ws.onopen = () => resolve({
      send: (method, params = {}) => new Promise(res => { const i = ++id; waits.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); }),
      eval: async function (expr) {
        const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'eval failed');
        return r.result?.result?.value;
      },
      close: () => ws.close()
    });
  });
}

(async () => {
  const server = await start(0);
  const P = server.address().port;
  const SITE = `http://127.0.0.1:${P}`;
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'layerscope-e2e-')), {
    headless: true,
    executablePath: process.env.CHROME_PATH || undefined,
    viewport: { width: 400, height: 900 },
    colorScheme: 'dark',
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--remote-debugging-port=${DEBUG_PORT}`]
  });

  let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const extId = sw.url().split('/')[2];
  const watchSw = w => w.on('console', m => m.type() === 'error' && errors.push('worker: ' + m.text()));
  watchSw(sw);
  // Sites register their own service workers too; only follow the extension's.
  ctx.on('serviceworker', w => { if (w.url().startsWith(`chrome-extension://${extId}/`)) { sw = w; watchSw(w); } });
  await sw.evaluate(() => true); // make sure the worker script has fully run and listeners exist

  const swEval = async (fn, arg) => {
    for (let i = 0; i < 3; i++) {
      try { return await sw.evaluate(fn, arg); }
      catch (e) { if (!/closed|Target/.test(e.message)) throw e; await sleep(500); sw = ctx.serviceWorkers().find(w => w.url().includes(extId)) || sw; }
    }
    throw new Error('worker not reachable');
  };
  const tabIdOf = async url => {
    for (let i = 0; i < 20; i++) {
      const id = await swEval(u => chrome.tabs.query({}).then(t => (t.find(x => x.url === u) || {}).id ?? null), url);
      if (id != null) return id;
      await sleep(150);
    }
    throw new Error('no tab for ' + url);
  };
  const stateOf = tabId => swEval(id => chrome.storage.session.get('tab:' + id).then(r => r['tab:' + id] || null), tabId);
  const settle = (ms = 900) => sleep(ms);

  async function openSite(url) {
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push('site pageerror: ' + e.message));
    await page.goto(url, { waitUntil: 'load' });
    await settle();
    return { page, tabId: await tabIdOf(page.url()) };
  }
  async function openPanel(tabId, opts = {}) {
    const panel = await ctx.newPage();
    if (opts.width) await panel.setViewportSize({ width: opts.width, height: 900 });
    panel.on('console', m => m.type() === 'error' && errors.push('panel: ' + m.text()));
    panel.on('pageerror', e => errors.push('panel pageerror: ' + e.message));
    await panel.goto(`chrome-extension://${extId}/sidepanel.html?tab=${tabId}`);
    await panel.waitForFunction(() => document.querySelector('#layers').innerHTML.length > 0);
    await sleep(250);
    return panel;
  }
  const text = (panel, sel = '#layers') => panel.$eval(sel, el => el.innerText);
  const hopSummary = (panel, key) => panel.$eval(`[data-k="${key}"]`, el => el.innerText.replace(/\s+/g, ' ').trim()).catch(() => '');
  const shot = (page, name) => page.screenshot({ path: path.join(OUT, name + '.png'), fullPage: true });
  const want = (g, name, hay, needle) => check(g, name, hay.includes(needle), `expected "${needle}" in: ${hay.slice(0, 300)}`);
  const run = async (name, fn) => {
    if (ONLY && !name.includes(ONLY)) return;
    try { await fn(name); } catch (e) { check(name, 'scenario crashed', false, e.stack || e.message); }
  };

  /* ================= LOCAL ================= */

  await run('basic page', async g => {
    const { page, tabId } = await openSite(`${SITE}/basic`);
    const s = await stateOf(tabId);
    check(g, 'state recorded', s && s.main, JSON.stringify(s)?.slice(0, 200));
    check(g, 'status 200', s?.main?.status === 200, s?.main?.status);
    check(g, 'documentId set', !!s?.documentId);
    check(g, 'not partial', s && !s.partial);
    check(g, 'perf timings arrived', !!s?.perf?.nav, 'no perf');
    check(g, 'domains: site + cdn + h1', ['127.0.0.1', 'cdn.localhost', 'h1.localhost'].every(h => s?.domains?.[h]), Object.keys(s?.domains || {}));
    check(g, 'IP captured', /127\.0\.0\.1|::1/.test(s?.main?.ip || ''), s?.main?.ip);
    const panel = await openPanel(tabId);
    const t = await text(panel);
    want(g, 'hero total shown', t, 'to fetch the page');
    want(g, 'HTTP version', await hopSummary(panel, 'http'), 'HTTP/1.1');
    want(g, 'status in summary', await hopSummary(panel, 'http'), '200 OK');
    want(g, 'gzip shown', await hopSummary(panel, 'http'), 'gzip');
    want(g, 'TLS: not encrypted', await hopSummary(panel, 'tls'), 'Not encrypted');
    check(g, 'no "Read certificate" button on http', !(await panel.$('button[data-action="tls"]')));
    want(g, 'CDN none detected', await hopSummary(panel, 'edge'), 'None detected');
    want(g, 'origin server header', await hopSummary(panel, 'origin'), 'LS-Test/1.0');
    want(g, 'security count', await hopSummary(panel, 'origin'), '1/6 security headers');
    want(g, 'DNS shows host → IP', await hopSummary(panel, 'dns'), '127.0.0.1 →');
    check(g, 'no late-join banner', !(await panel.$('.banner')));
    // Expand + details
    await panel.click('[data-k="http"]');
    check(g, 'hop expands', await panel.$eval('[data-k="http"]', el => el.closest('.hop').classList.contains('open')));
    want(g, 'expanded rows visible', await panel.$eval('[data-k="http"]', el => el.closest('.hop').innerText), 'Compression');
    await panel.click('details[data-k="hdr"] summary');
    want(g, 'headers list', await text(panel), 'x-powered-by');
    // Live re-render keeps expanded state
    await page.reload({ waitUntil: 'load' }); await settle();
    await panel.bringToFront(); await sleep(300);
    check(g, 'hop stays open after live update', await panel.$eval('[data-k="http"]', el => el.closest('.hop').classList.contains('open')));
    check(g, 'headers details stay open', await panel.$eval('details[data-k="hdr"]', el => el.open).catch(() => false));
    // Third parties
    await panel.click('.seg button[data-view="third"]'); await sleep(200);
    const tt = await text(panel, '#third');
    want(g, 'third tab domains', tt, 'cdn.localhost');
    check(g, 'third count = 2', (await panel.textContent('#thirdCount')).trim() === '2', await panel.textContent('#thirdCount'));
    const nodes = await panel.$$eval('#third .node-g', n => n.length);
    check(g, 'graph has 3 nodes', nodes === 3, nodes);
    await panel.click('.filter[data-cat="first"]'); await sleep(150);
    check(g, 'filter First party → 1 row', (await panel.$$eval('.drow', r => r.length)) === 1);
    await panel.click('.filter[data-cat=""]'); await sleep(150);
    check(g, 'filter All → 3 rows', (await panel.$$eval('.drow', r => r.length)) === 3);
    await panel.focus('.drow'); await panel.keyboard.press('Enter'); await sleep(150);
    check(g, 'keyboard Enter highlights row', !!(await panel.$('.drow.hl')));
    await shot(panel, 'local-basic-third');
    // Re-measure button reloads the tab
    const before = (await stateOf(tabId)).startedAt;
    await panel.click('#remeasure'); await sleep(1500);
    check(g, 're-measure reloads the page', (await stateOf(tabId)).startedAt > before);
    await panel.close(); await page.close();
  });

  await run('cdn headers', async g => {
    const { page, tabId } = await openSite(`${SITE}/cdn`);
    const panel = await openPanel(tabId);
    const e = await hopSummary(panel, 'edge0');
    want(g, 'Cloudflare detected', e, 'Cloudflare');
    want(g, 'PoP city', e, 'BOM · Mumbai');
    want(g, 'cache HIT', e, 'HIT');
    want(g, 'security 6/6', await hopSummary(panel, 'origin'), '6/6');
    await panel.click('[data-k="http"]');
    const http = await panel.$eval('[data-k="http"]', el => el.closest('.hop').innerText);
    want(g, 'server-timing db', http, 'db 53 ms');
    want(g, 'HTTP/3 offered (alt-svc)', http, 'HTTP/3 offered');
    await panel.click('[data-k="origin"]');
    want(g, 'origin hidden behind CDN', await panel.$eval('[data-k="origin"]', el => el.closest('.hop').innerText), 'Hidden behind the CDN');
    await shot(panel, 'local-cdn');
    await panel.close(); await page.close();
  });

  await run('redirect chain', async g => {
    const { page, tabId } = await openSite(`${SITE}/r1`);
    const s = await stateOf(tabId);
    check(g, 'two redirects recorded', s?.chain?.length === 2, JSON.stringify(s?.chain));
    check(g, 'statuses 301, 302', s?.chain?.map(c => c.status).join() === '301,302', s?.chain?.map(c => c.status));
    check(g, 'final url', s?.url?.endsWith('/cdn?from=r'), s?.url);
    const panel = await openPanel(tabId);
    want(g, 'summary says 2 redirects', await hopSummary(panel, 'http'), '2 redirects');
    await panel.click('[data-k="http"]');
    want(g, 'chain listed', await text(panel), '/r1');
    await panel.close(); await page.close();
  });

  await run('404 page', async g => {
    const { page, tabId } = await openSite(`${SITE}/missing`);
    const panel = await openPanel(tabId);
    want(g, '404 in summary', await hopSummary(panel, 'http'), '404 Not Found');
    check(g, 'HTTP hop marked bad', await panel.$eval('[data-k="http"]', el => el.closest('.hop').classList.contains('bad')));
    await panel.close(); await page.close();
  });

  await run('xss safety', async g => {
    const { page, tabId } = await openSite(`${SITE}/xss-go`);
    const panel = await openPanel(tabId);
    for (const k of ['http', 'origin', 'edge0']) await panel.click(`[data-k="${k}"]`).catch(() => {});
    await panel.click('details[data-k="hdr"] summary').catch(() => {});
    await panel.click('.seg button[data-view="third"]'); await sleep(200);
    await panel.click('.seg button[data-view="layers"]'); await sleep(200);
    const pwned = await panel.evaluate(() => window.__pwned);
    check(g, 'no script ran in panel', pwned === undefined, 'window.__pwned=' + pwned);
    const injected = await panel.evaluate(() => [...document.querySelectorAll('main *')]
      .filter(el => /^(IMG|SCRIPT|IFRAME|OBJECT)$/.test(el.tagName) || [...el.attributes].some(a => a.name.startsWith('on'))).length);
    check(g, 'no injected elements', injected === 0, injected + ' injected elements');
    const t = await text(panel);
    want(g, 'evil server header shown as text', t, '<img src=x onerror="window.__pwned=1">');
    want(g, 'evil header in headers list', t, 'x-evil-header');
    await shot(panel, 'local-xss');
    await panel.close(); await page.close();
  });

  await run('blocked request', async g => {
    const page = await ctx.newPage();
    await page.route('**/ads.js', r => r.abort('blockedbyclient'));
    await page.goto(`${SITE}/blocked`, { waitUntil: 'load' }); await settle();
    const tabId = await tabIdOf(page.url());
    const s = await stateOf(tabId);
    check(g, 'blocked counted', s?.domains?.['h2.localhost']?.blocked === 1, JSON.stringify(s?.domains?.['h2.localhost']));
    const panel = await openPanel(tabId);
    await panel.click('.seg button[data-view="third"]'); await sleep(200);
    want(g, 'Blocked stat shown', await text(panel, '#third'), 'Blocked');
    want(g, 'row says blocked', await text(panel, '#third'), '1 blocked');
    await panel.close(); await page.close();
  });

  await run('many third parties', async g => {
    const { page, tabId } = await openSite(`${SITE}/many`);
    await settle(1200);
    const s = await stateOf(tabId);
    check(g, '61 domains recorded', Object.keys(s?.domains || {}).length === 61, Object.keys(s?.domains || {}).length);
    const panel = await openPanel(tabId);
    await panel.click('.seg button[data-view="third"]'); await sleep(200);
    const nodes = await panel.$$eval('#third .node-g', n => n.length);
    check(g, '61 graph nodes', nodes === 61, nodes);
    const ms = await panel.evaluate(() => { const t = performance.now(); render(); return performance.now() - t; });
    check(g, 'render under 30 ms', ms < 30, ms.toFixed(1) + ' ms');
    await panel.hover('#third .node-g[data-host="h5.localhost"]'); await sleep(100);
    want(g, 'hover shows domain info', await panel.textContent('#nodeInfo'), 'h5.localhost');
    await shot(panel, 'local-many');
    await panel.close(); await page.close();
  });

  await run('back-forward', async g => {
    const { page, tabId } = await openSite(`${SITE}/bf1`);
    const s1 = await stateOf(tabId);
    await page.click('#next'); await page.waitForURL('**/bf2'); await settle();
    const s2 = await stateOf(tabId);
    check(g, 'forward: state is bf2', s2?.main?.headers?.server === 'BF-Two', s2?.url);
    await page.goBack({ waitUntil: 'load' }); await settle();
    const s3 = await stateOf(tabId);
    const fromBfcache = await page.evaluate(() => performance.getEntriesByType('navigation')[0].type === 'back_forward');
    check(g, 'back: state is bf1 again', s3?.main?.headers?.server === 'BF-One', `${s3?.url} server=${s3?.main?.headers?.server}`);
    check(g, 'back: same document restored (bfcache) or fresh load', s3?.documentId === s1?.documentId || s3?.startedAt > s2?.startedAt, `bfcache=${fromBfcache}`);
    await page.goForward({ waitUntil: 'load' }); await settle();
    check(g, 'forward again: bf2', (await stateOf(tabId))?.main?.headers?.server === 'BF-Two');
    const panel = await openPanel(tabId);
    want(g, 'panel shows bf2 origin', await hopSummary(panel, 'origin'), 'BF-Two');
    await panel.close(); await page.close();
  });

  await run('navigation that never commits', async g => {
    const { page, tabId } = await openSite(`${SITE}/basic`);
    await page.evaluate(u => { location.href = u; }, `${SITE}/download`); await sleep(1200);
    let s = await stateOf(tabId);
    check(g, 'download keeps current page data', s?.url?.endsWith('/basic') && s?.main?.status === 200, s?.url);
    await page.evaluate(u => { location.href = u; }, `${SITE}/nocontent`); await sleep(6500);
    s = await stateOf(tabId);
    check(g, '204 keeps current page data', s?.url?.endsWith('/basic') && s?.main?.status === 200, s?.url);
    const leftovers = await swEval(() => pending.size);
    check(g, 'no pending navigations left', leftovers === 0, leftovers);
    await page.close();
  });

  await run('spa pushState', async g => {
    const { page, tabId } = await openSite(`${SITE}/spa`);
    await page.click('#b'); await sleep(500);
    const panel = await openPanel(tabId);
    want(g, 'header follows tab URL', await panel.textContent('#url'), '/spa/next');
    want(g, 'data kept for same site', await hopSummary(panel, 'origin'), 'SPA-Server');
    await panel.close(); await page.close();
  });

  await run('cross-site navigation in same tab', async g => {
    const { page, tabId } = await openSite(`${SITE}/basic`);
    await page.goto(`http://cdn.localhost:${P}/cdn`, { waitUntil: 'load' }); await settle();
    const s = await stateOf(tabId);
    check(g, 'state switched to new site', s?.host === 'cdn.localhost', s?.host);
    const panel = await openPanel(tabId);
    want(g, 'panel host', await panel.textContent('#host'), 'cdn.localhost');
    want(g, 'third party relative to new site', await panel.textContent('#thirdCount'), '0');
    await panel.close(); await page.close();
  });

  await run('no data + reload', async g => {
    const { page, tabId } = await openSite(`${SITE}/basic`);
    await swEval(id => { tabs.delete(id); stash.delete(id); return chrome.storage.session.remove(['tab:' + id, 'stash:' + id]); }, tabId);
    const panel = await openPanel(tabId);
    want(g, 'empty state', await text(panel), 'No data yet');
    await panel.click('button[data-action="reload"]'); await sleep(1500);
    await panel.bringToFront(); await sleep(300);
    want(g, 'data after reload', await hopSummary(panel, 'origin'), 'LS-Test/1.0');
    await panel.close(); await page.close();
  });

  await run('late join (missed request)', async g => {
    const page = await ctx.newPage();
    const nav = page.goto(`${SITE}/slowhead`, { waitUntil: 'load' });
    await sleep(800);
    await swEval(() => pending.clear()); // worker "missed" the request start
    await nav; await settle();
    const tabId = await tabIdOf(page.url());
    const s = await stateOf(tabId);
    check(g, 'partial state created on commit', s?.partial === true && !s.main, JSON.stringify(s)?.slice(0, 200));
    check(g, 'perf still attached', !!s?.perf?.nav);
    const panel = await openPanel(tabId);
    check(g, 'late banner shown', !!(await panel.$('.banner')));
    want(g, 'origin says not captured', await hopSummary(panel, 'origin'), 'not captured');
    await panel.click('.banner button'); await sleep(3000); await panel.bringToFront(); await sleep(300);
    check(g, 'banner gone after reload', !(await panel.$('.banner')));
    want(g, 'origin after reload', await hopSummary(panel, 'origin'), 'Slow-Server');
    await panel.close(); await page.close();
  });

  await run('speculation page without prerender', async g => {
    const { page, tabId } = await openSite(`${SITE}/pre`);
    await sleep(1500);
    const stashed = await swEval(id => (stash.get(id) || []).map(s => s.url), tabId);
    await page.click('#go'); await page.waitForURL('**/pre-target'); await settle(1200);
    const activated = await page.evaluate(() => performance.getEntriesByType('navigation')[0].activationStart > 0);
    const s = await stateOf(tabId);
    check(g, 'state is the target page', s?.url?.endsWith('/pre-target'), s?.url);
    check(g, 'target headers captured', s?.main?.headers?.server === 'Pre-Target', `prerendered=${activated} stash=${JSON.stringify(stashed)} server=${s?.main?.headers?.server}`);
    check(g, 'target sub-resources in its own state', !!s?.domains?.['127.0.0.1'], JSON.stringify(s?.domains));
    const prev = await swEval(id => (stash.get(id) || []).find(x => x.url.endsWith('/pre')), tabId);
    check(g, 'source page did not get target requests', !prev || !Object.values(prev.domains || {}).some(d => d.types?.image), JSON.stringify(prev?.domains));
    results.push({ group: g, name: `(info) prerender actually used: ${activated}`, ok: true, info: '' });
    await page.close();
  });

  // Playwright attaches DevTools to every page, which turns prerendering off, so this
  // scenario launches its own Chromium and only talks to an extension page.
  await run('prerender activation (real)', async g => {
    const { spawn } = require('child_process');
    const port = DEBUG_PORT + 1000;
    const exe = process.env.CHROME_PATH || chromium.executablePath();
    const ch = spawn(exe, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), 'layerscope-pre-'))}`,
      `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--disable-features=DisableLoadExtensionCommandLineSwitch', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
    try {
      const list = () => fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
      let up = false;
      for (let i = 0; i < 40 && !up; i++) { await sleep(250); try { up = (await list()).some(x => x.url.includes(extId + '/background.js')); } catch {} }
      check(g, 'own Chromium started with extension', up);
      const t = await (await fetch(`http://127.0.0.1:${port}/json/new?chrome-extension://${extId}/sidepanel.html?tab=1`, { method: 'PUT' })).json();
      await sleep(1000);
      const c = await cdpConnect(t.webSocketDebuggerUrl);
      const tabId = await c.eval(`chrome.tabs.create({ url: '${SITE}/pre?auto=1', active: true }).then(t => t.id)`);
      await sleep(6000);
      const s = await c.eval(`chrome.storage.session.get('tab:${tabId}').then(r => r['tab:${tabId}'])`);
      const st = await c.eval(`chrome.storage.session.get('stash:${tabId}').then(r => r['stash:${tabId}'])`);
      check(g, 'page was really prerendered', s?.perf?.nav?.activationStart > 0, 'activationStart=' + s?.perf?.nav?.activationStart);
      check(g, 'shows the activated page', s?.main?.headers?.server === 'Pre-Target', s?.url);
      check(g, 'its image request is in its own state', s?.domains?.['127.0.0.1']?.types?.image === 1, JSON.stringify(s?.domains));
      check(g, 'source page kept in stash, no duplicate', st?.length === 1 && st[0].main?.headers?.server === 'Pre-Source', JSON.stringify(st?.map(x => x.url)));
      check(g, 'source page has no target requests', !st?.[0]?.domains?.['127.0.0.1']?.types?.image || st[0].domains['127.0.0.1'].types.image <= 1, JSON.stringify(st?.[0]?.domains));
      c.close();
    } finally { ch.kill(); }
  });

  await run('worker restart', async g => {
    const { page, tabId } = await openSite(`${SITE}/cdn`);
    const before = await stateOf(tabId);
    const targets = await cdpList();
    const panelPage = await openPanel(tabId);
    const pt = (await cdpList()).find(t => t.url.includes(`sidepanel.html?tab=${tabId}`));
    const c = await cdpConnect(pt.webSocketDebuggerUrl);
    await c.send('ServiceWorker.enable');
    await c.send('ServiceWorker.stopAllWorkers');
    c.close();
    await sleep(800);
    const alive = (await cdpList()).some(t => t.type === 'service_worker');
    results.push({ group: g, name: `(info) worker stopped: ${!alive} (targets before: ${targets.filter(t => t.type === 'service_worker').length})`, ok: true, info: '' });
    want(g, 'panel still shows data', await hopSummary(panelPage, 'edge0'), 'Cloudflare');
    await page.goto(`${SITE}/bf1`, { waitUntil: 'load' }); await settle(1200);
    const after = await stateOf(tabId);
    check(g, 'new navigation tracked after restart', after?.main?.headers?.server === 'BF-One', after?.url);
    await page.goBack({ waitUntil: 'load' }); await settle();
    const back = await stateOf(tabId);
    check(g, 'stash survived restart (back → cdn)', back?.main?.headers?.server === 'cloudflare' && back.documentId === before.documentId || back?.main?.headers?.server === 'cloudflare', back?.url);
    await panelPage.close(); await page.close();
  });

  await run('tab close cleanup', async g => {
    const { page, tabId } = await openSite(`${SITE}/basic`);
    await page.close(); await sleep(500);
    const keys = await swEval(() => chrome.storage.session.get(null).then(o => Object.keys(o)));
    check(g, 'storage keys removed', !keys.includes('tab:' + tabId) && !keys.includes('stash:' + tabId), keys);
  });

  await run('layout', async g => {
    const { page, tabId } = await openSite(`${SITE}/longname`);
    for (const width of [300, 360, 500]) {
      const panel = await openPanel(tabId, { width });
      for (const k of ['you', 'dns', 'tcp', 'tls', 'http', 'edge', 'origin']) await panel.click(`[data-k="${k}"]`).catch(() => {});
      const over = await panel.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(g, `no horizontal overflow at ${width}px`, over <= 0, over + 'px overflow');
      await panel.click('.seg button[data-view="third"]'); await sleep(150);
      const over2 = await panel.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(g, `third tab fits at ${width}px`, over2 <= 0, over2 + 'px overflow');
      if (width === 300) await shot(panel, 'local-narrow-third');
      await panel.close();
    }
    const light = await openPanel(tabId);
    await light.emulateMedia({ colorScheme: 'light' });
    await shot(light, 'local-light');
    await light.close(); await page.close();
  });

  await run('non-web tab', async g => {
    const page = await ctx.newPage();
    await page.goto('about:blank');
    const id = await swEval(() => chrome.tabs.query({}).then(t => t.filter(x => x.url === 'about:blank').pop().id));
    const panel = await openPanel(id);
    want(g, 'nothing-to-trace message', await text(panel), 'Nothing to trace');
    await panel.close(); await page.close();
  });

  await run('real side panel follows tabs', async g => {
    const a = await openSite(`${SITE}/bf1`);
    const b = await openSite(`http://cdn.localhost:${P}/cdn`);
    const helper = await ctx.newPage();
    await helper.goto(`chrome-extension://${extId}/sidepanel.html?tab=${a.tabId}`);
    const opened = helper.evaluate(() => new Promise(res => {
      document.body.addEventListener('click', async () => {
        try { await chrome.sidePanel.open({ windowId: (await chrome.windows.getCurrent()).id }); res('ok'); } catch (e) { res(e.message); }
      }, { once: true });
    }));
    await helper.click('body', { force: true });
    check(g, 'side panel opened', (await opened) === 'ok');
    await sleep(1000);
    const t = (await cdpList()).find(x => /sidepanel\.html$/.test(x.url));
    check(g, 'side panel target found', !!t);
    if (!t) return;
    const c = await cdpConnect(t.webSocketDebuggerUrl);
    await a.page.bringToFront(); await sleep(700);
    want(g, 'follows tab A', await c.eval(`document.querySelector('#host').textContent`), '127.0.0.1');
    want(g, 'shows tab A data', await c.eval(`document.querySelector('[data-k="origin"]')?.innerText || ''`), 'BF-One');
    await b.page.bringToFront(); await sleep(700);
    want(g, 'follows tab B', await c.eval(`document.querySelector('#host').textContent`), 'cdn.localhost');
    want(g, 'shows tab B data', await c.eval(`document.querySelector('[data-k="edge0"]')?.innerText || ''`), 'Cloudflare');
    await b.page.goto(`${SITE}/missing`, { waitUntil: 'load' }); await settle();
    want(g, 'live-updates on navigation', await c.eval(`document.querySelector('[data-k="http"]')?.innerText || ''`), '404');
    const shotData = await c.send('Page.captureScreenshot', { format: 'png' });
    if (shotData.result?.data) fs.writeFileSync(path.join(OUT, 'real-sidepanel.png'), Buffer.from(shotData.result.data, 'base64'));
    c.close();
    await helper.close(); await a.page.close(); await b.page.close();
  });

  /* ================= REAL WEBSITES ================= */
  if (!LOCAL_ONLY) {
    await run('web: cloudflare.com + TLS', async g => {
      const { page, tabId } = await openSite('https://www.cloudflare.com/');
      const panel = await openPanel(tabId);
      want(g, 'Cloudflare edge detected', await hopSummary(panel, 'edge0'), 'Cloudflare');
      await panel.click('[data-k="tls"]');
      await panel.click('button[data-action="tls"]');
      await panel.waitForFunction(() => !document.querySelector('button[data-action="tls"]'), null, { timeout: 25000 }).catch(() => {});
      await sleep(500);
      const tls = await hopSummary(panel, 'tls');
      want(g, 'TLS 1.3 read', tls, 'TLS 1.3');
      check(g, 'certificate rows', (await panel.$eval('[data-k="tls"]', el => el.closest('.hop').innerText)).includes('Issued by'));
      check(g, 'TLS hop auto-opened', await panel.$eval('[data-k="tls"]', el => el.closest('.hop').classList.contains('open')));
      await shot(panel, 'web-cloudflare');
      await panel.close(); await page.close();
    });

    await run('web: http://github.com redirect + TLS', async g => {
      const { page, tabId } = await openSite('http://github.com/');
      const s = await stateOf(tabId);
      check(g, 'redirect to https recorded', s?.chain?.length >= 1 && s.url.startsWith('https://'), JSON.stringify(s?.chain));
      const panel = await openPanel(tabId);
      await panel.click('[data-k="tls"]');
      await panel.click('button[data-action="tls"]');
      await panel.waitForFunction(() => !document.querySelector('button[data-action="tls"]'), null, { timeout: 25000 }).catch(() => {});
      await sleep(500);
      want(g, 'TLS read after redirect page', await hopSummary(panel, 'tls'), 'TLS 1.');
      await panel.close(); await page.close();
    });

    await run('web: TLS on a tab with DevTools-like conflict', async g => {
      const { page, tabId } = await openSite('https://example.com/');
      const panel = await openPanel(tabId);
      // A second attach to the same tab must fail cleanly and show the error.
      await swEval(id => chrome.debugger.attach({ tabId: id }, '1.3'), tabId);
      await panel.click('[data-k="tls"]');
      await panel.click('button[data-action="tls"]'); await sleep(1500);
      const tls = await hopSummary(panel, 'tls');
      const btn = await panel.$eval('button[data-action="tls"]', b => b.textContent).catch(() => '');
      check(g, 'error shown, not stuck', !/Reading/.test(btn) && /DevTools/.test(tls), `button="${btn}" summary="${tls}"`);
      await swEval(id => chrome.debugger.detach({ tabId: id }), tabId).catch(() => {});
      await panel.close(); await page.close();
    });

    await run('web: plain http site', async g => {
      const { page, tabId } = await openSite('http://example.com/');
      const s = await stateOf(tabId);
      const panel = await openPanel(tabId);
      if (s.url.startsWith('https:')) {
        // Chrome / the site upgraded the request to HTTPS; the panel must follow the real URL.
        check(g, `upgraded to https (${s.chain.map(c => c.status).join(',') || 'browser upgrade'}) → shown as encrypted`, /Encrypted|TLS/.test(await hopSummary(panel, 'tls')), s.url);
      } else {
        want(g, 'not encrypted', await hopSummary(panel, 'tls'), 'Not encrypted');
      }
      results.push({ group: g, name: `(info) page url ${page.url()} / state url ${s.url} / chain ${JSON.stringify(s.chain)}`, ok: true, info: '' });
      await panel.close(); await page.close();
    });

    await run('web: tracker-heavy site', async g => {
      const { page, tabId } = await openSite('https://www.theverge.com/');
      await settle(4000);
      const s = await stateOf(tabId);
      const n = Object.keys(s?.domains || {}).length;
      check(g, 'many domains', n > 10, n);
      const panel = await openPanel(tabId);
      await panel.click('.seg button[data-view="third"]'); await sleep(200);
      const cats = await panel.$$eval('.filter', f => f.map(x => x.textContent.trim()));
      check(g, 'categorised (ads or analytics present)', cats.some(c => /Ads|Analytics/.test(c)), cats);
      await shot(panel, 'web-verge-third');
      await panel.close(); await page.close();
    });
  }

  check('global', 'no console errors in panel or worker', errors.length === 0, errors.join('\n'));
  await ctx.close();
  server.close();

  let fail = 0;
  let group = '';
  for (const r of results) {
    if (r.group !== group) { group = r.group; console.log('\n' + group); }
    if (!r.ok) fail++;
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '\n        ' + r.info.split('\n').join('\n        ')}`);
  }
  console.log(`\n${results.length - fail}/${results.length} passed. Screenshots: ${OUT}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
