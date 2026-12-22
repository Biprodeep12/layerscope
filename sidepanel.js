/* global detectEdge, regDomain, categorize, popName, protoLabel */
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ?tab=<id> pins the panel to one tab (handy for testing in a normal tab).
const pinnedTab = Number(new URLSearchParams(location.search).get('tab')) || null;

let winId = null, tabId = null, tabUrl = '', state = null, view = 'layers';
let tlsBusy = false, tlsError = '', hlHost = '', catFilter = '';
const openHops = new Set();

init();

async function init() {
  winId = (await chrome.windows.getCurrent()).id;
  if (pinnedTab) await switchTab(pinnedTab);
  else {
    const [t] = await chrome.tabs.query({ active: true, windowId: winId });
    if (t) await switchTab(t.id);
    chrome.tabs.onActivated.addListener(i => { if (i.windowId === winId) switchTab(i.tabId); });
  }
  chrome.tabs.onUpdated.addListener((id, ch, tab) => {
    if (id !== tabId) return;
    if (tab.url) tabUrl = tab.url;
    if (ch.url || ch.status) schedule();
  });
  chrome.storage.onChanged.addListener((ch, area) => {
    const k = 'tab:' + tabId;
    if (area === 'session' && ch[k]) { state = ch[k].newValue || null; schedule(); }
  });
  document.querySelectorAll('.seg button').forEach(b => b.onclick = () => { view = b.dataset.view; schedule(); });
  $('#remeasure').onclick = remeasure;
  document.body.addEventListener('click', onClick);
  document.body.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role="button"][data-action]')) { e.preventDefault(); e.target.click(); }
  });
  $('#third').addEventListener('mouseover', onHover);
}

async function switchTab(id) {
  tabId = id; tlsError = ''; hlHost = ''; catFilter = '';
  try { tabUrl = (await chrome.tabs.get(id)).url || ''; } catch { tabUrl = ''; }
  const k = 'tab:' + id;
  state = (await chrome.storage.session.get(k))[k] || null;
  schedule();
}

function remeasure() { if (tabId != null) { tlsError = ''; chrome.tabs.reload(tabId, { bypassCache: true }); } }

let raf = 0;
function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }

function onClick(e) {
  const a = e.target.closest('[data-action]');
  if (!a) return;
  e.preventDefault();
  const act = a.dataset.action;
  if (act === 'open') chrome.tabs.create({ url: a.dataset.url, active: true });
  if (act === 'reload') remeasure();
  if (act === 'tls') fetchTls();
  if (act === 'toggle') {
    const k = a.dataset.k;
    openHops.has(k) ? openHops.delete(k) : openHops.add(k);
    a.closest('.hop').classList.toggle('open', openHops.has(k));
  }
  if (act === 'host') { hlHost = hlHost === a.dataset.host ? '' : a.dataset.host; schedule(); }
  if (act === 'cat') { catFilter = catFilter === a.dataset.cat ? '' : a.dataset.cat; schedule(); }
}

function onHover(e) {
  const n = e.target.closest('[data-host]');
  const st = usableState();
  if (!n || !st || !$('#nodeInfo')) return;
  const d = st.domains[n.dataset.host];
  if (d) $('#nodeInfo').innerHTML = `<b>${esc(n.dataset.host)}</b> · ${domainMeta(n.dataset.host, d)}`;
}

async function fetchTls() {
  if (tlsBusy || tabId == null) return;
  tlsBusy = true; tlsError = ''; schedule();
  const r = await chrome.runtime.sendMessage({ kind: 'tls', tabId }).catch(e => ({ ok: false, error: String(e.message || e) }));
  tlsBusy = false;
  if (!r || !r.ok) tlsError = friendlyTlsError((r && r.error) || '');
  else openHops.add('tls');
  schedule();
}

function friendlyTlsError(msg) {
  if (/already attached/i.test(msg)) return 'DevTools (or another debugger) is open on this tab. Close it and try again.';
  if (/Cannot access|cannot attach|chrome:\/\/|webstore/i.test(msg)) return 'Chrome does not allow reading this page.';
  if (/Timed out/i.test(msg)) return 'The page took too long to answer. Try again.';
  if (/detached/i.test(msg)) return 'Reading was cancelled (the debugging bar was closed).';
  return msg || 'Could not read TLS details.';
}

/* ---------- formatting ---------- */
function ms(v) {
  if (v == null || isNaN(v)) return '—';
  if (v < 1) return v > 0 ? '<1 ms' : '0 ms';
  return v < 1000 ? Math.round(v) + ' ms' : (v / 1000).toFixed(2) + ' s';
}
function bytes(n) {
  if (!n) return '0 B';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}
function ipVersion(ip) { return !ip ? '' : ip.includes(':') ? 'IPv6' : 'IPv4'; }
function cleanIp(ip) { return (ip || '').replace(/^\[|\]$/g, ''); }
function shortIp(ip) { return ip.length > 22 ? ip.slice(0, 20) + '…' : ip; }
function linkBtn(label, url) { return `<button class="link-btn" data-action="open" data-url="${esc(url)}" title="${esc(url)}">${esc(label)} ↗</button>`; }
function rows(list) {
  const r = list.filter(x => x && x[1] !== '' && x[1] != null);
  return r.length ? `<dl class="rows">${r.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>` : '';
}
const CHEV = '<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>';

// One stop on the path. summary = one muted line; body = details shown when expanded.
function hop({ key, color, name, summary, metric, body, tone }) {
  const dim = !metric || metric === '—' || metric === '0 ms';
  return `<li class="hop ${openHops.has(key) ? 'open' : ''} ${tone || ''}" style="--c:var(--${color})">
    <button class="hop-head" data-action="toggle" data-k="${key}">
      <span class="node"></span>
      <span class="hop-text"><span class="hop-name">${esc(name)}</span><span class="hop-sum">${esc(summary || '')}</span></span>
      <span class="hop-metric ${dim ? 'dim' : ''}">${esc(metric || '')}</span>${CHEV}
    </button>
    <div class="hop-body">${body || ''}</div></li>`;
}

function timings(n) {
  if (!n) return null;
  const seg = (a, b) => (a > 0 && b >= a ? b - a : 0);
  const secure = n.secureConnectionStart > 0 ? n.secureConnectionStart : 0;
  return {
    redirect: seg(n.redirectStart, n.redirectEnd),
    dns: seg(n.domainLookupStart, n.domainLookupEnd),
    tcp: seg(n.connectStart, secure || n.connectEnd),
    tls: secure ? seg(secure, n.connectEnd) : 0,
    wait: seg(n.requestStart, n.responseStart),
    download: seg(n.responseStart, n.responseEnd),
    reused: n.connectStart === n.connectEnd,
    fromCache: n.transferSize === 0 && n.decodedBodySize > 0,
    secure
  };
}

/* ---------- render ---------- */
function render() {
  document.querySelectorAll('.seg button').forEach(b => b.classList.toggle('on', b.dataset.view === view));
  $('#layers').hidden = view !== 'layers';
  $('#third').hidden = view !== 'third';

  const st = usableState();
  const url = tabUrl || state?.url || '';
  let host = '';
  try { host = new URL(url).hostname; } catch {}
  $('#host').textContent = host || 'LayerScope';
  $('#url').textContent = url || '';
  $('#thirdCount').textContent = st ? thirdRows(st).filter(r => !r.first).length : '';

  const target = view === 'layers' ? $('#layers') : $('#third');
  const openDetails = [...target.querySelectorAll('details[open]')].map(d => d.dataset.k);

  if (!/^https?:/.test(url)) {
    target.innerHTML = `<div class="empty"><div class="empty-title">Nothing to trace here</div>Open a website to see the path to it.</div>`;
    return;
  }
  if (!st) {
    target.innerHTML = `<div class="empty"><div class="empty-title">No data yet</div>This page loaded before LayerScope was watching.<br>
      <button class="btn" data-action="reload">Reload page</button></div>`;
    return;
  }
  target.innerHTML = view === 'layers' ? layersHtml(st) : thirdHtml(st);
  for (const k of openDetails) target.querySelector(`details[data-k="${k}"]`)?.setAttribute('open', '');
}

// The stored state, unless it belongs to a different site than the tab shows now.
function usableState() {
  if (!state) return null;
  if (!tabUrl) return state;
  try { return new URL(tabUrl).origin === new URL(state.url).origin ? state : null; } catch { return null; }
}

function layersHtml(s) {
  const n = s.perf?.nav || null;
  const t = timings(n);
  const h = s.main?.headers || {};
  const tls = s.tls && s.tls.url && sameDoc(s.tls.url, s.url) ? s.tls : null;
  const ip = cleanIp(tls?.remoteIPAddress || s.main?.ip || '');
  const proto = n?.nextHopProtocol || '';
  const isH3 = proto === 'h3';
  const isHttps = /^https:/.test(s.url);
  const edges = detectEdge(h);
  const hops = [];

  // You
  const brands = navigator.userAgentData?.brands || [];
  const ua = brands.find(b => !/not.*brand|chromium/i.test(b.brand)) || brands.find(b => !/not.*brand/i.test(b.brand)) || brands[0];
  const browser = ua ? `${ua.brand} ${ua.version}` : 'Browser';
  const conn = s.perf?.connection;
  const netLine = conn ? `${(conn.effectiveType || '').toUpperCase()} · ~${conn.rtt} ms RTT` : '';
  hops.push(hop({
    key: 'you', color: 'you', name: 'You', summary: [browser, netLine].filter(Boolean).join(' · '),
    body: rows([
      ['Browser', esc(browser)],
      ['Network', conn ? esc(`${(conn.effectiveType || '').toUpperCase()} · ~${conn.rtt} ms RTT · ${conn.downlink} Mbps`) + ' <span class="pill">estimate</span>' : ''],
      ['Navigation', n ? esc(n.activationStart > 0 ? 'pre-loaded by the browser' : n.type.replace('_', ' / ')) : ''],
      ['Service worker', n ? (n.workerStart > 0 ? 'Yes' : 'No') : '']
    ]) + (s.perf ? '' : `<div class="note">Waiting for the page to finish loading…</div>`)
  }));

  // DNS
  hops.push(hop({
    key: 'dns', color: 'dns', name: 'DNS',
    summary: ip ? `${s.host} → ${shortIp(ip)}` : s.host,
    metric: t ? (t.dns > 0 ? ms(t.dns) : 'cached') : '',
    body: rows([
      ['Name', `<span class="mono">${esc(s.host)}</span>`],
      ['Address', ip ? `<span class="mono">${esc(ip)}</span> <span class="pill">${ipVersion(ip)}</span>` : ''],
      ['Lookup', t ? (t.dns > 0 ? ms(t.dns) : 'Skipped: the answer was cached or the connection reused') : '']
    ]) + `<div class="actions">${ip ? linkBtn('Who owns this IP', 'https://ipinfo.io/' + encodeURIComponent(ip)) : ''}${linkBtn('DNS records', 'https://dns.google/query?name=' + encodeURIComponent(s.host) + '&rr_type=ANY')}</div>`
  }));

  // Transport
  const port = tls?.remotePort || portOf(s.url);
  hops.push(hop({
    key: 'tcp', color: 'tcp', name: isH3 ? 'QUIC' : 'TCP',
    summary: `Port ${port} · ${t?.reused ? 'reused connection' : isH3 ? 'over UDP' : 'new connection'}`,
    metric: t ? (t.reused ? 'reused' : ms(t.tcp)) : '',
    body: rows([
      ['Port', esc(port)],
      ['Transport', isH3 ? 'QUIC over UDP. Transport and TLS 1.3 handshakes are combined.' : 'TCP'],
      ['Handshake', t ? (t.reused ? 'None: an open connection was reused' : ms(t.tcp)) : '']
    ]) + (t?.reused ? `<div class="note">For a fresh handshake, close other tabs on this site or flush sockets at chrome://net-internals/#sockets, then re-measure.</div>` : '')
  }));

  // TLS
  if (!isHttps) {
    hops.push(hop({ key: 'tls', color: 'tls', name: 'TLS', summary: 'Not encrypted', metric: 'none', tone: 'bad',
      body: `<div class="note bad">Plain HTTP. Anyone on the network path can read or change this page.</div>` }));
  } else {
    const d = tls?.details;
    let body = '', summary = 'Encrypted · open to read the certificate', tone = '';
    if (d) {
      const days = d.validTo ? Math.round((d.validTo * 1000 - Date.now()) / 86400000) : null;
      summary = `${tlsName(d.protocol)} · ${d.issuer}${days != null ? ` · ${days} days left` : ''}`;
      if (days != null && days < 15) tone = 'warn';
      body = rows([
        ['Version', esc(tlsName(d.protocol))],
        ['Cipher', `<span class="mono">${esc(d.cipher)}${d.mac ? ' / ' + esc(d.mac) : ''}</span>`],
        ['Key exchange', esc(d.keyExchangeGroup || d.keyExchange)],
        ['Certificate', `<span class="mono">${esc(d.subjectName)}</span>`],
        ['Issued by', esc(d.issuer)],
        ['Expires', d.validTo ? esc(new Date(d.validTo * 1000).toLocaleDateString()) + ` <span class="pill ${days < 15 ? 'warn' : ''}">${days} days</span>` : ''],
        ['Covers', d.sanList.length ? `<span class="mono">${esc(d.sanList.slice(0, 4).join(', '))}${d.sanList.length > 4 ? ` +${d.sanList.length - 4}` : ''}</span>` : ''],
        ['CT', esc(d.certificateTransparencyCompliance)],
        ['ECH', d.encryptedClientHello ? 'Yes' : '']
      ]);
    } else {
      body = rows([['Handshake', t ? (t.secure ? ms(t.tls) : isH3 ? 'Part of the QUIC handshake' : t.reused ? 'Reused connection' : '—') : '']])
        + `<div class="note">Version, cipher and certificate are only available through Chrome's debugger. Reading them reloads the page and shows a debugging bar for a moment.</div>
          <div class="actions"><button class="btn" data-action="tls" ${tlsBusy ? 'disabled' : ''}>${tlsBusy ? 'Reading…' : 'Read certificate'}</button></div>`;
    }
    if (tlsError) { body += `<div class="note bad">${esc(tlsError)}</div>`; tone = 'bad'; summary = tlsError; }
    hops.push(hop({ key: 'tls', color: 'tls', name: 'TLS', summary, tone, metric: t ? (t.secure ? ms(t.tls) : '—') : '', body }));
  }

  // HTTP
  const redirects = s.chain || [];
  const st = Array.isArray(n?.serverTiming) ? n.serverTiming : [];
  const enc = h['content-encoding'];
  const status = s.main ? (s.main.statusLine.replace(/^HTTP\/[\d.]+\s*/, '') || String(s.main.status)) : '';
  hops.push(hop({
    key: 'http', color: 'http', name: 'HTTP',
    summary: [protoLabel(proto), status, n && !t.fromCache ? bytes(n.transferSize) + (enc ? ' ' + enc : '') : '', redirects.length ? `${redirects.length} redirect${redirects.length > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · '),
    tone: s.main && s.main.status >= 400 ? 'bad' : '',
    metric: t ? ms(t.wait) : '',
    body: rows([
      ['Version', esc(protoLabel(proto))],
      ['Status', esc(status)],
      ['Redirects', redirects.length ? `<ol class="chain">${redirects.map(r => `<li><span class="pill">${esc(r.status)}</span><span class="mono">${esc(r.url)}</span></li>`).join('')}</ol>` : ''],
      ['Server time', t ? ms(t.wait) + ' <span class="muted">request → first byte</span>' : ''],
      ['Download', t ? ms(t.download) : ''],
      ['Size', n ? (t.fromCache ? `From cache · ${bytes(n.decodedBodySize)}` : `${bytes(n.transferSize)} → ${bytes(n.decodedBodySize)}`) : ''],
      ['Compression', enc ? esc(enc) : (s.main ? 'none' : '')],
      ['Cache-Control', esc(h['cache-control'] || '')],
      ['HTTP/3 offered', h['alt-svc'] ? (/h3/.test(h['alt-svc']) ? 'Yes' : 'No') : ''],
      ['Server-Timing', st.length ? st.map(x => `<span class="pill">${esc(x.name)}${x.duration ? ' ' + esc(Math.round(x.duration)) + ' ms' : ''}</span>`).join('') : '']
    ]) + headersHtml(h)
  }));

  // CDN / Edge
  if (edges.length) {
    edges.forEach((e, i) => hops.push(hop({
      key: 'edge' + i, color: 'edge', name: e.provider,
      summary: ['CDN edge', e.pop ? popName(e.pop) : '', e.cache].filter(Boolean).join(' · '),
      metric: e.pop ? e.pop.toUpperCase() : '',
      body: rows([
        ['Location', e.pop ? esc(popName(e.pop)) : 'Not shown in headers'],
        ['Cache', e.cache ? `<span class="pill ${/hit/i.test(e.cache) ? 'on' : ''}">${esc(e.cache)}</span>` : ''],
        ['Age', h['age'] ? esc(h['age']) + ' s' : ''],
        ['Detected by', `<span class="mono">${esc(e.evidence)}</span>`]
      ])
    })));
  } else if (!s.main) {
    hops.push(hop({ key: 'edge', color: 'edge', name: 'CDN', summary: 'Headers not captured · reload to see', metric: '',
      body: `<div class="note">LayerScope missed this page's response headers. <button class="link-btn" data-action="reload">Reload</button> to capture them.</div>` }));
  } else {
    hops.push(hop({ key: 'edge', color: 'edge', name: 'CDN', summary: 'None detected', metric: '',
      body: `<div class="note">No CDN or proxy headers. The page likely comes straight from the origin, or the CDN hides itself.</div>` }));
  }

  // Origin
  const secHeaders = [
    ['HSTS', 'strict-transport-security'], ['CSP', 'content-security-policy'], ['X-Frame', 'x-frame-options'],
    ['nosniff', 'x-content-type-options'], ['Referrer', 'referrer-policy'], ['Permissions', 'permissions-policy']
  ];
  const secCount = secHeaders.filter(([, k]) => h[k]).length;
  const behindCdn = edges.length && edges[0].provider !== 'Unnamed cache / proxy';
  hops.push(hop({
    key: 'origin', color: 'origin', name: 'Origin',
    summary: s.main ? [h['server'] || 'Server not disclosed', `${secCount}/6 security headers`].join(' · ') : 'Headers not captured · reload to see',
    body: rows([
      ['Software', esc(h['server'] || 'Not disclosed')],
      ['Powered by', esc(h['x-powered-by'] || '')],
      ['Via', esc(h['via'] || '')],
      ['Address', behindCdn ? 'Hidden behind the CDN' : (ip ? `<span class="mono">${esc(ip)}</span>` : '')],
      ['Security', s.main ? secHeaders.map(([label, k]) => `<span class="pill ${h[k] ? 'on' : 'off'}" title="${esc(k)}">${label}</span>`).join('') : '']
    ])
  }));

  const late = !s.main ? `<div class="banner">LayerScope joined after this page started loading, so some layers are missing. <button class="link-btn" data-action="reload">Reload to capture everything</button></div>` : '';
  return heroHtml(n, t, proto) + late + `<div class="section-label">Path</div><ol class="path">${hops.join('')}</ol>`;
}

function heroHtml(n, t, proto) {
  if (!n || !t) {
    return `<section class="hero"><div class="hero-num"><span class="big">—</span></div><div class="hero-label">Measuring…</div><div class="bar"></div></section>`;
  }
  const total = Math.max(n.responseEnd, 1);
  const segs = [
    ['redirect', 'Redirect', n.redirectStart, n.redirectEnd],
    ['dns', 'DNS', n.domainLookupStart, n.domainLookupEnd],
    ['tcp', proto === 'h3' ? 'QUIC' : 'TCP', n.connectStart, t.secure || n.connectEnd],
    ['tls', 'TLS', t.secure, t.secure ? n.connectEnd : 0],
    ['wait', 'Server', n.requestStart, n.responseStart],
    ['download', 'Download', n.responseStart, n.responseEnd]
  ].filter(([, , a, b]) => a > 0 && b > a);
  const bar = segs.map(([k, , a, b]) => `<span style="background:var(--${k});left:${(a / total * 100).toFixed(2)}%;width:${((b - a) / total * 100).toFixed(2)}%"></span>`).join('');
  const legend = segs.map(([k, label, a, b]) => `<span><i style="background:var(--${k})"></i>${label} <b>${ms(b - a)}</b></span>`).join('');
  const [num, unit] = ms(n.responseEnd).split(' ');
  const stat = (label, v) => `<div class="stat"><span>${label}</span><b>${v > 0 ? ms(v) : '—'}</b></div>`;
  return `<section class="hero">
    <div class="hero-num"><span class="big">${esc(num)}</span><span class="unit">${esc(unit)}</span></div>
    <div class="hero-label">${n.activationStart > 0
      ? `fetched ahead of time (pre-loaded), shown instantly when you clicked`
      : `to fetch the page${proto ? ' over ' + esc(protoLabel(proto)) : ''}`}</div>
    <div class="bar">${bar}</div>
    <div class="legend">${legend || '<span>Served from cache, no network</span>'}</div>
    <div class="stats">${stat('First byte', n.responseStart)}${stat('DOM ready', n.domContentLoadedEventEnd)}${stat('Loaded', n.loadEventEnd)}</div>
  </section>`;
}

function headersHtml(h) {
  const keys = Object.keys(h).sort();
  if (!keys.length) return '';
  return `<details data-k="hdr"><summary>Response headers (${keys.length})</summary><div class="headers">${keys.map(k => `<div><span>${esc(k)}:</span> ${esc(h[k])}</div>`).join('')}</div></details>`;
}

function tlsName(p) { return p === 'QUIC' ? 'TLS 1.3 (QUIC)' : p; }
function portOf(url) { try { const u = new URL(url); return u.port || (u.protocol === 'https:' ? '443' : '80'); } catch { return ''; } }
function sameDoc(a, b) { try { const x = new URL(a), y = new URL(b); return x.origin === y.origin && x.pathname === y.pathname; } catch { return false; } }

/* ---------- third parties ---------- */
const CAT_LABEL = { first: 'First party', analytics: 'Analytics', ads: 'Ads', social: 'Social', fonts: 'Fonts', cdn: 'CDN', other: 'Other' };

function thirdRows(s) {
  const site = regDomain(s.host);
  return Object.entries(s.domains || {}).map(([host, d]) => {
    const first = regDomain(host) === site;
    return { host, d, first, cat: first ? 'first' : categorize(host) };
  }).sort((a, b) => b.d.count - a.d.count);
}

function domainMeta(host, d) {
  const types = Object.entries(d.types).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k.replace('xmlhttprequest', 'xhr').replace('_', ' ')).join(', ');
  const protos = state?.perf?.origins?.[host]?.protocols?.map(protoLabel).join(', ');
  return [esc(types), protos ? esc(protos) : '', d.ips[0] ? esc(shortIp(d.ips[0])) : '', d.bytes ? bytes(d.bytes) : '',
    d.blocked ? `<span class="blocked">${d.blocked} blocked</span>` : ''].filter(Boolean).join(' · ');
}

function thirdHtml(s) {
  const list = thirdRows(s);
  if (!list.length) return `<div class="empty"><div class="empty-title">No requests yet</div>Waiting for the page to load.</div>`;
  const firsts = list.filter(r => r.first), thirds = list.filter(r => !r.first);
  const blocked = list.reduce((a, r) => a + r.d.blocked, 0);
  const catCounts = {};
  for (const r of list) catCounts[r.cat] = (catCounts[r.cat] || 0) + 1;
  const shown = catFilter ? list.filter(r => r.cat === catFilter) : list;

  const stat = (label, v, cls = '') => `<div class="stat"><span>${label}</span><b class="${cls}">${v}</b></div>`;
  return `<div class="stats" style="margin-top:0">${stat('Domains', list.length)}${stat('Third-party', thirds.length)}${blocked ? stat('Blocked', blocked, 'blocked') : stat('Requests', s.totalRequests)}</div>
    ${thirds.length
      ? `<div class="graph">${graphSvg(s, firsts, thirds)}<div id="nodeInfo">Hover a dot to see the domain</div></div>`
      : `<div class="empty" style="padding:28px 12px"><div class="empty-title">No third parties</div>This page only talks to its own site.</div>`}
    <div class="filters">
      <button class="filter ${!catFilter ? 'on' : ''}" data-action="cat" data-cat="">All <b>${list.length}</b></button>
      ${Object.keys(CAT_LABEL).filter(k => catCounts[k]).map(k => `<button class="filter ${catFilter === k ? 'on' : ''}" data-action="cat" data-cat="${k}"><i style="background:var(--${k})"></i>${CAT_LABEL[k]} <b>${catCounts[k]}</b></button>`).join('')}
    </div>
    <div class="dlist">${shown.map(r => `<div class="drow ${hlHost === r.host ? 'hl' : ''}" style="--c:var(--${r.cat})" data-action="host" data-host="${esc(r.host)}" role="button" tabindex="0">
      <span class="dot"></span><span class="dn" title="${esc(r.host)}">${esc(r.host)}</span><span class="dc">${r.d.count}</span>
      <span class="d2">${domainMeta(r.host, r.d)}</span></div>`).join('')}</div>`;
}

function graphSvg(s, firsts, thirds) {
  const C = 200;
  const order = ['analytics', 'ads', 'social', 'fonts', 'cdn', 'other'];
  const t = [...thirds].sort((a, b) => order.indexOf(a.cat) - order.indexOf(b.cat) || b.d.count - a.d.count);
  const place = (list, r, offset = 0) => list.forEach((n, i) => {
    const a = offset + (i / list.length) * Math.PI * 2 - Math.PI / 2;
    n.x = C + r * Math.cos(a); n.y = C + r * Math.sin(a); n.a = a;
  });
  place(firsts, firsts.length > 1 ? 70 : 0);
  if (t.length > 40) {
    place(t.filter((_, i) => i % 2 === 0), 132);
    place(t.filter((_, i) => i % 2 === 1), 170, Math.PI / t.length);
  } else place(t, 150);

  const rad = n => Math.min(14, 3 + Math.sqrt(n.d.count) * 1.4);
  const all = [...firsts, ...t];
  const faded = n => (catFilter && n.cat !== catFilter) || (hlHost && n.host !== hlHost && !catFilter);
  const lines = all.map(n => `<line x1="${C}" y1="${C}" x2="${n.x.toFixed(1)}" y2="${n.y.toFixed(1)}" stroke="var(--${n.cat})" stroke-opacity="${hlHost === n.host ? 0.8 : faded(n) ? 0.04 : 0.18}" stroke-width="${hlHost === n.host ? 1.5 : 1}"/>`).join('');
  const nodes = all.map(n => `<g class="node-g ${hlHost === n.host ? 'hl' : ''} ${faded(n) ? 'fade' : ''}" data-host="${esc(n.host)}" data-action="host"><circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="${rad(n).toFixed(1)}" fill="var(--${n.cat})"/><title>${esc(n.host)} (${n.d.count})</title></g>`).join('');
  const labelSet = (catFilter ? t.filter(n => n.cat === catFilter) : t).slice().sort((a, b) => b.d.count - a.d.count).slice(0, 6);
  const labels = labelSet.map(n => {
    const r = rad(n) + 5, right = Math.cos(n.a) >= 0;
    const label = n.host.length > 22 ? '…' + n.host.slice(-21) : n.host;
    return `<text x="${(n.x + Math.cos(n.a) * r).toFixed(1)}" y="${(n.y + Math.sin(n.a) * r + 3).toFixed(1)}" text-anchor="${right ? 'start' : 'end'}">${esc(label)}</text>`;
  }).join('');
  const site = regDomain(s.host);
  return `<svg viewBox="-80 -6 560 412" role="img" aria-label="Domains this page connects to">
    <circle cx="${C}" cy="${C}" r="150" fill="none" stroke="var(--rail)" stroke-dasharray="2 5"/>
    ${lines}
    <circle cx="${C}" cy="${C}" r="16" fill="var(--surface)" stroke="var(--first)" stroke-width="1.5"/>
    ${nodes}${labels}
    <text class="center-label" x="${C}" y="${C + 32}" text-anchor="middle">${esc(site.length > 26 ? site.slice(0, 25) + '…' : site)}</text></svg>`;
}
