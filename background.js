// LayerScope background worker.
//
// One "state" object per page load (document). Per tab we keep:
//   tabs   – the document the tab is showing now (the side panel reads "tab:<id>")
//   stash  – a few recent / prerendered documents, so back-forward cache restores
//            and prerender activations can swap the right data back in
//   pending – main-frame navigations that have not committed yet (keyed by requestId),
//            so a download or a stopped navigation never wipes the current page.

const MAX_DOMAINS = 400;
const STASH_SIZE = 5;
const tabs = new Map();      // tabId -> state
const stash = new Map();     // tabId -> state[]
const pending = new Map();   // requestId -> state
const pendingTls = new Map(); // tabId -> tls result waiting for its document to commit
const saveTimers = new Map();

const ready = chrome.storage.session.get(null).then(all => {
  for (const [k, v] of Object.entries(all)) {
    if (k.startsWith('tab:')) tabs.set(Number(k.slice(4)), v);
    else if (k.startsWith('stash:')) stash.set(Number(k.slice(6)), v || []);
  }
}).catch(() => {});

function setupPanel() {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}
chrome.runtime.onInstalled.addListener(setupPanel);
chrome.runtime.onStartup.addListener(setupPanel);

/* ---------- helpers ---------- */
function hostOf(url) {
  try {
    const u = new URL(url);
    return /^(https?|wss?):$/.test(u.protocol) ? u.hostname : '';
  } catch { return ''; }
}
const isWeb = url => /^https?:/.test(url || '');
const noHash = url => (url || '').split('#')[0];
const sameUrl = (a, b) => noHash(a) === noHash(b);
// The tab's top-level frame. A prerendered page's top frame has a non-zero frameId,
// so the frame type is the reliable signal (frameId 0 is the fallback for older Chrome).
const isTop = d => d.frameType ? d.frameType === 'outermost_frame' : d.frameId === 0;

function blank(tabId, url, requestId) {
  return {
    tabId, url, host: hostOf(url), requestId: requestId || null, documentId: null,
    startedAt: Date.now(), partial: false,
    chain: [], main: null, domains: {}, totalRequests: 0, perf: null, tls: null
  };
}

function save(tabId) {
  clearTimeout(saveTimers.get(tabId));
  saveTimers.set(tabId, setTimeout(() => {
    saveTimers.delete(tabId);
    const data = {};
    if (tabs.has(tabId)) data['tab:' + tabId] = tabs.get(tabId);
    data['stash:' + tabId] = stash.get(tabId) || [];
    chrome.storage.session.set(data).catch(() => {});
  }, 150));
}

function stashOf(tabId) {
  if (!stash.has(tabId)) stash.set(tabId, []);
  return stash.get(tabId);
}
function findStash(tabId, pred) { return (stash.get(tabId) || []).find(pred) || null; }
function unstash(tabId, s) {
  const list = stash.get(tabId);
  if (list) { const i = list.indexOf(s); if (i >= 0) list.splice(i, 1); }
}
function pushStash(tabId, s) {
  if (!s || !isWeb(s.url)) return;
  const list = stashOf(tabId);
  if (!list.includes(s)) list.unshift(s);
  list.length = Math.min(list.length, STASH_SIZE);
}

// Make `s` the document the tab is showing.
function activate(tabId, s) {
  const old = tabs.get(tabId);
  if (old === s) return;
  unstash(tabId, s);
  if (old && old.documentId) pushStash(tabId, old);
  const tls = pendingTls.get(tabId);
  if (tls && sameUrl(tls.url, s.url)) { s.tls = tls; pendingTls.delete(tabId); }
  tabs.set(tabId, s);
  save(tabId);
}

function headersObj(list) {
  const out = {};
  for (const h of list || []) {
    const k = h.name.toLowerCase();
    const v = h.value ?? '';
    out[k] = k in out ? out[k] + ', ' + v : v;
  }
  return out;
}

// Which document's state a sub-resource request belongs to.
function stateFor(d) {
  if (d.type === 'main_frame') {
    return pending.get(d.requestId)
      || [tabs.get(d.tabId), ...(stash.get(d.tabId) || [])].find(s => s && s.requestId === d.requestId)
      || null;
  }
  const cur = tabs.get(d.tabId);
  const top = isTop(d);
  const doc = top ? d.documentId : d.parentDocumentId;
  if (!doc || !cur || !cur.documentId || cur.documentId === doc) return cur || null;
  const st = findStash(d.tabId, s => s.documentId === doc);
  if (st) return st;
  // Leftover request from a page that is gone, or a deeply nested frame.
  return top ? null : cur;
}

function record(d, extra) {
  if (d.tabId < 0) return;
  const host = hostOf(d.url);
  const s = host && stateFor(d);
  if (!s) return;
  let e = s.domains[host];
  if (!e) {
    if (Object.keys(s.domains).length >= MAX_DOMAINS) return;
    e = s.domains[host] = { count: 0, types: {}, ips: [], bytes: 0, cached: 0, errors: 0, blocked: 0 };
  }
  e.count++;
  s.totalRequests++;
  e.types[d.type] = (e.types[d.type] || 0) + 1;
  if (d.ip && !e.ips.includes(d.ip) && e.ips.length < 4) e.ips.push(d.ip);
  if (d.fromCache) e.cached++;
  if (extra) extra(e);
  save(d.tabId);
}

/* ---------- main-frame navigation ---------- */
const MAIN = { urls: ['<all_urls>'], types: ['main_frame'] };

chrome.webRequest.onBeforeRequest.addListener(async d => {
  if (d.tabId < 0) return;
  await ready;
  if (pending.has(d.requestId)) return; // a redirect hop of the same navigation
  for (const [id, p] of pending) if (Date.now() - p.startedAt > 120000) pending.delete(id);
  const s = blank(d.tabId, d.url, d.requestId);
  s.prerender = d.documentLifecycle === 'prerender';
  pending.set(d.requestId, s);
}, MAIN);

chrome.webRequest.onBeforeRedirect.addListener(async d => {
  await ready;
  const s = pending.get(d.requestId);
  if (!s) return;
  s.chain.push({ url: d.url, status: d.statusCode, ip: d.ip || '', to: d.redirectUrl });
  s.url = d.redirectUrl;
  s.host = hostOf(d.redirectUrl);
}, MAIN);

chrome.webRequest.onResponseStarted.addListener(async d => {
  await ready;
  const s = pending.get(d.requestId) || stateFor(d);
  if (!s) return;
  s.url = d.url;
  s.host = hostOf(d.url);
  s.main = {
    url: d.url, status: d.statusCode, statusLine: d.statusLine || '',
    ip: d.ip || '', fromCache: !!d.fromCache, method: d.method,
    headers: headersObj(d.responseHeaders)
  };
  if (!pending.has(d.requestId)) save(d.tabId);
}, MAIN, ['responseHeaders']);

// The document is now in the tab (or in a prerender slot).
chrome.webNavigation.onCommitted.addListener(async d => {
  if (!isTop(d) || d.tabId < 0) return;
  await ready;
  const prerender = d.documentLifecycle === 'prerender';
  const cur = tabs.get(d.tabId);
  if (cur && cur.documentId === d.documentId) return;

  // Exact document first: back-forward cache restore, or a prerendered page being activated.
  let s = findStash(d.tabId, x => x.documentId === d.documentId);
  if (!s) {
    for (const [id, p] of pending) {
      if (p.tabId === d.tabId && sameUrl(p.url, d.url) && !!p.prerender === prerender) { s = p; pending.delete(id); break; }
    }
  }
  if (!s && cur && !cur.documentId && sameUrl(cur.url, d.url)) s = cur;          // created early by content.js
  if (!s) { s = blank(d.tabId, d.url, null); s.partial = isWeb(d.url); }         // request not seen (e.g. served by a service worker)
  s.documentId = d.documentId;

  if (prerender) { pushStash(d.tabId, s); save(d.tabId); }
  else activate(d.tabId, s);
});

/* ---------- every request ---------- */
const ALL = { urls: ['<all_urls>'] };

chrome.webRequest.onCompleted.addListener(async d => {
  await ready;
  // Downloads and 204s finish without ever committing a document: drop them soon after.
  if (d.type === 'main_frame' && pending.has(d.requestId)) {
    setTimeout(() => pending.delete(d.requestId), 5000);
  }
  record(d, e => {
    if (d.fromCache) return;
    const len = (d.responseHeaders || []).find(h => h.name.toLowerCase() === 'content-length');
    const n = len ? parseInt(len.value, 10) : 0;
    if (n > 0) e.bytes += n;
  });
}, ALL, ['responseHeaders']);

chrome.webRequest.onErrorOccurred.addListener(async d => {
  await ready;
  if (d.type === 'main_frame') pending.delete(d.requestId);
  record(d, e => {
    e.errors++;
    if (/BLOCKED_BY_CLIENT/.test(d.error)) e.blocked++;
  });
}, ALL);

/* ---------- tabs ---------- */
function forget(tabId) {
  tabs.delete(tabId);
  stash.delete(tabId);
  pendingTls.delete(tabId);
  clearTimeout(saveTimers.get(tabId));
  chrome.storage.session.remove(['tab:' + tabId, 'stash:' + tabId]).catch(() => {});
}
chrome.tabs.onRemoved.addListener(async tabId => { await ready; forget(tabId); });
chrome.tabs.onReplaced.addListener(async (added, removed) => {
  await ready;
  const s = tabs.get(removed), st = stash.get(removed);
  forget(removed);
  if (s) { s.tabId = added; tabs.set(added, s); }
  if (st) stash.set(added, st);
  save(added);
});

/* ---------- messages ---------- */
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.kind === 'perf' && sender.tab) {
    onPerf(msg.data, sender);
    return false;
  }
  if (msg.kind === 'tls') {
    inspectTls(msg.tabId).then(r => reply({ ok: true, tls: r }), e => reply({ ok: false, error: String(e.message || e) }));
    return true;
  }
  return false;
});

async function onPerf(data, sender) {
  await ready;
  const tabId = sender.tab.id;
  const docId = sender.documentId;
  const active = sender.documentLifecycle !== 'prerender';
  const cur = tabs.get(tabId);
  let s = null;
  if (cur && docId && cur.documentId === docId) s = cur;
  if (!s && docId) s = findStash(tabId, x => x.documentId === docId);
  if (!s && cur && !cur.documentId && sameUrl(cur.url, data.url)) s = cur;
  if (!s) {
    s = blank(tabId, data.url, null);
    s.documentId = docId || null;
    s.partial = true;
  }
  s.perf = data;
  if (active) activate(tabId, s);
  else pushStash(tabId, s);
  save(tabId);
}

/* ---------- TLS via the debugger ---------- */
// Chrome only exposes TLS + certificate details through the DevTools protocol, so this
// attaches the debugger, reloads the page, reads the main document's response, and detaches.
async function inspectTls(tabId) {
  await ready;
  const target = { tabId };
  const t0 = Date.now();
  await chrome.debugger.attach(target, '1.3');
  try {
    const { frameTree } = await chrome.debugger.sendCommand(target, 'Page.getFrameTree');
    const mainFrame = frameTree.frame.id;
    await chrome.debugger.sendCommand(target, 'Network.enable');
    await chrome.debugger.sendCommand(target, 'Network.setCacheDisabled', { cacheDisabled: true });

    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('Timed out waiting for the page to answer.')); }, 20000);
      function onEvent(src, method, params) {
        if (src.tabId !== tabId || method !== 'Network.responseReceived') return;
        if (params.type !== 'Document' || params.frameId !== mainFrame) return;
        cleanup();
        resolve(params.response);
      }
      function onDetach(src) {
        if (src.tabId !== tabId) return;
        cleanup();
        reject(new Error('The debugger was detached before the page answered.'));
      }
      function cleanup() {
        clearTimeout(timer);
        chrome.debugger.onEvent.removeListener(onEvent);
        chrome.debugger.onDetach.removeListener(onDetach);
      }
      chrome.debugger.onEvent.addListener(onEvent);
      chrome.debugger.onDetach.addListener(onDetach);
      chrome.debugger.sendCommand(target, 'Page.reload', { ignoreCache: true })
        .catch(e => { cleanup(); reject(e); });
    });

    const sd = response.securityDetails || null;
    const tls = {
      url: response.url,
      protocol: response.protocol || '',
      remoteIPAddress: response.remoteIPAddress || '',
      remotePort: response.remotePort || 0,
      securityState: response.securityState || '',
      connectionReused: !!response.connectionReused,
      details: sd && {
        protocol: sd.protocol, keyExchange: sd.keyExchange, keyExchangeGroup: sd.keyExchangeGroup,
        cipher: sd.cipher, mac: sd.mac, subjectName: sd.subjectName, sanList: sd.sanList || [],
        issuer: sd.issuer, validFrom: sd.validFrom, validTo: sd.validTo,
        certificateTransparencyCompliance: sd.certificateTransparencyCompliance,
        encryptedClientHello: sd.encryptedClientHello
      },
      capturedAt: Date.now()
    };
    // The reloaded document commits just after its response arrives; attach the result to it.
    pendingTls.set(tabId, tls);
    for (let i = 0; i < 50 && pendingTls.get(tabId) === tls; i++) {
      const cur = tabs.get(tabId);
      if (cur && cur.startedAt >= t0 && sameUrl(cur.url, tls.url)) {
        cur.tls = tls; pendingTls.delete(tabId); save(tabId); break;
      }
      await new Promise(r => setTimeout(r, 100));
    }
    return tls;
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}
