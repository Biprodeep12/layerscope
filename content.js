// Runs in the page. Reads the browser's own timing data for the page load
// (DNS, TCP, TLS, request, response) and sends it to the background worker.
(() => {
  const NAV_FIELDS = [
    'type', 'nextHopProtocol', 'startTime', 'redirectStart', 'redirectEnd', 'redirectCount',
    'workerStart', 'fetchStart', 'domainLookupStart', 'domainLookupEnd', 'connectStart',
    'secureConnectionStart', 'connectEnd', 'requestStart', 'responseStart', 'responseEnd',
    'domInteractive', 'domContentLoadedEventEnd', 'loadEventEnd', 'transferSize',
    'encodedBodySize', 'decodedBodySize', 'activationStart'
  ];

  function collect() {
    const nav = performance.getEntriesByType('navigation')[0];
    let navData = null;
    if (nav) {
      navData = {};
      for (const f of NAV_FIELDS) if (typeof nav[f] !== 'undefined') navData[f] = nav[f];
      navData.serverTiming = (nav.serverTiming || []).map(t => ({
        name: t.name, duration: t.duration, description: t.description
      }));
    }

    // Per-host protocol (h2 / h3 / http/1.1) and transfer size of sub-resources.
    const origins = {};
    for (const r of performance.getEntriesByType('resource')) {
      let host;
      try { host = new URL(r.name).hostname; } catch { continue; }
      const o = origins[host] || (origins[host] = { count: 0, protocols: [], transfer: 0 });
      o.count++;
      if (r.nextHopProtocol && !o.protocols.includes(r.nextHopProtocol)) o.protocols.push(r.nextHopProtocol);
      o.transfer += r.transferSize || 0;
    }
    if (navData && navData.nextHopProtocol) {
      const o = origins[location.hostname] || (origins[location.hostname] = { count: 0, protocols: [], transfer: 0 });
      if (!o.protocols.includes(navData.nextHopProtocol)) o.protocols.push(navData.nextHopProtocol);
    }

    const c = navigator.connection;
    try {
      chrome.runtime.sendMessage({
        kind: 'perf',
        data: {
          url: location.href,
          nav: navData,
          origins,
          connection: c ? { effectiveType: c.effectiveType, rtt: c.rtt, downlink: c.downlink, saveData: c.saveData } : null,
          at: Date.now()
        }
      }).catch(() => {});
    } catch { /* extension was reloaded; this page's script is orphaned */ }
  }

  function afterLoad() {
    setTimeout(collect, 0);      // loadEventEnd is set once the load handlers finish
    setTimeout(collect, 4000);   // pick up late resources
  }

  if (document.readyState === 'complete') afterLoad();
  else addEventListener('load', afterLoad, { once: true });

  // Restored from the back-forward cache: tell the worker this document is showing again.
  addEventListener('pageshow', e => { if (e.persisted) collect(); });
  // A prerendered page became the visible page.
  document.addEventListener('prerenderingchange', () => collect(), { once: true });
})();
