// Pure helpers used by the side panel (no chrome.* calls, so they can be tested in Node).

const AIRPORTS = {
  BOM: 'Mumbai', DEL: 'Delhi', MAA: 'Chennai', BLR: 'Bengaluru', HYD: 'Hyderabad', CCU: 'Kolkata',
  AMD: 'Ahmedabad', COK: 'Kochi', PNQ: 'Pune', SIN: 'Singapore', KUL: 'Kuala Lumpur', BKK: 'Bangkok',
  HKG: 'Hong Kong', NRT: 'Tokyo', HND: 'Tokyo', KIX: 'Osaka', ICN: 'Seoul', TPE: 'Taipei',
  SYD: 'Sydney', MEL: 'Melbourne', AKL: 'Auckland', DXB: 'Dubai', DOH: 'Doha', JNB: 'Johannesburg',
  CPT: 'Cape Town', LHR: 'London', LON: 'London', MAN: 'Manchester', DUB: 'Dublin', FRA: 'Frankfurt',
  MUC: 'Munich', AMS: 'Amsterdam', CDG: 'Paris', PAR: 'Paris', MAD: 'Madrid', MXP: 'Milan',
  MIL: 'Milan', ZRH: 'Zurich', VIE: 'Vienna', ARN: 'Stockholm', CPH: 'Copenhagen', WAW: 'Warsaw',
  IST: 'Istanbul', IAD: 'Washington DC', DCA: 'Washington DC', JFK: 'New York', EWR: 'Newark',
  NYC: 'New York', BOS: 'Boston', ORD: 'Chicago', ATL: 'Atlanta', MIA: 'Miami', DFW: 'Dallas',
  IAH: 'Houston', DEN: 'Denver', PHX: 'Phoenix', LAX: 'Los Angeles', SFO: 'San Francisco',
  SJC: 'San Jose', SEA: 'Seattle', YYZ: 'Toronto', YVR: 'Vancouver', YUL: 'Montreal',
  GRU: 'São Paulo', GIG: 'Rio de Janeiro', EZE: 'Buenos Aires', SCL: 'Santiago', BOG: 'Bogotá',
  LIM: 'Lima', MEX: 'Mexico City', CMB: 'Colombo', KTM: 'Kathmandu', DAC: 'Dhaka', KHI: 'Karachi',
  CGK: 'Jakarta', MNL: 'Manila', SGN: 'Ho Chi Minh City', HAN: 'Hanoi', CAI: 'Cairo', LOS: 'Lagos', NBO: 'Nairobi'
};

function popName(code) {
  if (!code) return '';
  const c = code.slice(0, 3).toUpperCase();
  return AIRPORTS[c] ? `${code.toUpperCase()} · ${AIRPORTS[c]}` : code.toUpperCase();
}

// Works out which CDN / edge network answered, from the response headers.
// Returns a list because one site can sit behind more than one (e.g. Cloudflare in front of Vercel).
function detectEdge(h) {
  h = h || {};
  const has = k => h[k] != null;
  const srv = (h['server'] || '').toLowerCase();
  const via = (h['via'] || '').toLowerCase();
  const out = [];
  const add = (provider, evidence, pop, cache) => out.push({ provider, evidence, pop: pop || '', cache: cache || '' });

  if (has('cf-ray') || srv === 'cloudflare') {
    const pop = (h['cf-ray'] || '').split('-').pop();
    add('Cloudflare', has('cf-ray') ? 'cf-ray' : 'server', pop && pop.length === 3 ? pop : '', h['cf-cache-status']);
  }
  if (has('x-amz-cf-id') || has('x-amz-cf-pop') || via.includes('cloudfront')) {
    add('Amazon CloudFront', has('x-amz-cf-pop') ? 'x-amz-cf-pop' : has('x-amz-cf-id') ? 'x-amz-cf-id' : 'via',
      (h['x-amz-cf-pop'] || '').slice(0, 3), h['x-cache']);
  }
  if (has('x-fastly-request-id') || srv.includes('fastly') || /cache-[a-z]{3}/.test(h['x-served-by'] || '')) {
    const m = /cache-[a-z]+\d*-([A-Z]{3})/.exec(h['x-served-by'] || '');
    add('Fastly', has('x-fastly-request-id') ? 'x-fastly-request-id' : has('x-served-by') ? 'x-served-by' : 'server',
      m ? m[1] : '', h['x-cache']);
  }
  if (has('akamai-grn') || has('x-akamai-transformed') || has('akamai-cache-status') || has('x-akamai-request-id') || srv.includes('akamai')) {
    add('Akamai', ['akamai-grn', 'x-akamai-transformed', 'akamai-cache-status', 'x-akamai-request-id'].find(has) || 'server',
      '', h['akamai-cache-status'] || h['x-cache']);
  }
  if (has('x-vercel-id') || srv === 'vercel') {
    add('Vercel', has('x-vercel-id') ? 'x-vercel-id' : 'server', (h['x-vercel-id'] || '').split('::')[0].replace(/\d+$/, ''), h['x-vercel-cache']);
  }
  if (has('x-nf-request-id') || srv.includes('netlify')) add('Netlify', has('x-nf-request-id') ? 'x-nf-request-id' : 'server', '', h['cache-status']);
  if (has('x-azure-ref') || has('x-fd-int-roxy-purgeid')) add('Azure Front Door', 'x-azure-ref', '', h['x-cache']);
  if (srv.startsWith('bunnycdn') || has('cdn-pullzone')) {
    const m = /bunnycdn-([a-z]+)\d*/i.exec(h['server'] || '');
    add('Bunny CDN', has('cdn-pullzone') ? 'cdn-pullzone' : 'server', m ? m[1] : '', h['cdn-cache']);
  }
  if (has('x-iinfo') || (h['x-cdn'] || '').toLowerCase().includes('imperva')) add('Imperva', has('x-iinfo') ? 'x-iinfo' : 'x-cdn', '', '');
  if (has('x-sucuri-id')) add('Sucuri', 'x-sucuri-id', '', h['x-sucuri-cache']);
  if (srv.includes('keycdn')) add('KeyCDN', 'server', '', h['x-cache']);
  if (/^(gws|esf|gse|sffe|google frontend)$/.test(srv)) add('Google Front End', 'server', '', '');

  if (!out.length && (has('x-cache') || via)) {
    add('Unnamed cache / proxy', has('x-cache') ? 'x-cache' : 'via', '', h['x-cache']);
  }
  return out;
}

// Rough "registrable domain" (example.co.uk, google.com) to tell first from third parties.
const TWO_PART_SUFFIX = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au', 'co.in', 'net.in', 'org.in',
  'gov.in', 'ac.in', 'co.jp', 'ne.jp', 'or.jp', 'com.br', 'com.cn', 'com.sg', 'com.my', 'co.nz',
  'co.za', 'com.mx', 'com.tr', 'co.kr', 'com.hk', 'com.tw', 'co.id', 'com.ng', 'com.pk', 'com.bd'
]);
function regDomain(host) {
  if (!host) return '';
  if (/^[\d.]+$/.test(host) || host.includes(':')) return host;
  const p = host.split('.');
  if (p.length <= 2) return host;
  return TWO_PART_SUFFIX.has(p.slice(-2).join('.')) ? p.slice(-3).join('.') : p.slice(-2).join('.');
}

const CATEGORY_DOMAINS = [
  ['fonts', ['fonts.googleapis.com', 'fonts.gstatic.com', 'typekit.net', 'fontawesome.com', 'fonts.net']],
  ['ads', ['doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'adnxs.com', 'criteo.com',
    'criteo.net', 'taboola.com', 'outbrain.com', 'amazon-adsystem.com', 'adsrvr.org', 'pubmatic.com',
    'rubiconproject.com', 'openx.net', 'moatads.com', 'scorecardresearch.com', 'quantserve.com',
    'media.net', 'adform.net', 'yieldmo.com', 'smartadserver.com', 'casalemedia.com', 'teads.tv',
    'ads-twitter.com', 'ads.linkedin.com', 'demandbase.com', 'company-target.com']],
  ['analytics', ['google-analytics.com', 'googletagmanager.com', 'analytics.google.com', 'segment.io',
    'segment.com', 'mixpanel.com', 'hotjar.com', 'hotjar.io', 'clarity.ms', 'amplitude.com',
    'heapanalytics.com', 'fullstory.com', 'nr-data.net', 'newrelic.com', 'datadoghq.com', 'sentry.io',
    'bugsnag.com', 'mouseflow.com', 'plausible.io', 'statcounter.com', 'cloudflareinsights.com',
    'bat.bing.com', 'branch.io', 'appsflyer.com', 'clevertap-prod.com', 'webengage.com', 'moengage.com',
    'marketo.net', 'mktoresp.com', 'hubspot.com', 'hs-analytics.net', 'rlcdn.com']],
  ['social', ['facebook.com', 'facebook.net', 'fbcdn.net', 'instagram.com', 'twitter.com', 'x.com',
    'twimg.com', 't.co', 'linkedin.com', 'licdn.com', 'pinterest.com', 'pinimg.com', 'tiktok.com',
    'snapchat.com', 'sc-static.net', 'reddit.com', 'redditstatic.com', 'youtube.com', 'ytimg.com',
    'youtube-nocookie.com', 'whatsapp.net', 'whatsapp.com']],
  ['cdn', ['jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com', 'cloudfront.net', 'akamaihd.net',
    'akamaized.net', 'fastly.net', 'azureedge.net', 'b-cdn.net', 'gstatic.com', 'googleapis.com',
    'cloudinary.com', 'imgix.net', 'cdn.shopify.com', 'jquery.com', 'bootstrapcdn.com']]
];
function categorize(host) {
  for (const [cat, list] of CATEGORY_DOMAINS) {
    if (list.some(d => host === d || host.endsWith('.' + d))) return cat;
  }
  if (/^(cdn|static|assets|img|images|media)\d*[.-]/.test(host)) return 'cdn';
  return 'other';
}

const PROTO_LABEL = { 'h2': 'HTTP/2', 'h3': 'HTTP/3 (QUIC)', 'http/1.1': 'HTTP/1.1', 'http/1.0': 'HTTP/1.0', 'h2c': 'HTTP/2 (clear)' };
function protoLabel(p) { return p ? (PROTO_LABEL[p.toLowerCase()] || p) : ''; }

if (typeof module !== 'undefined') module.exports = { detectEdge, regDomain, categorize, popName, protoLabel };
