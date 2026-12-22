# LayerScope

A Chrome / Edge extension that shows the layers between you and the website you're on: DNS, TCP or QUIC, TLS, HTTP, the CDN edge and the origin server. It also lists every third party the page talks to.

<p>
  <img src="docs/path.png" width="360" alt="Path view: DNS, QUIC, TLS certificate, HTTP, Cloudflare edge and origin for cloudflare.com">
  <img src="docs/third-parties.png" width="360" alt="Third parties view: ring graph and categorised domain list for theverge.com">
</p>

## What it shows

**Path**: one stop per layer, each with its timing:

| Layer | Details |
| --- | --- |
| You | Browser, Chrome's network estimate, navigation type, service worker |
| DNS | Hostname → IP (v4/v6), lookup time, links to IP owner and DNS records |
| TCP / QUIC | Port, handshake time, reused vs new connection |
| TLS | Version, cipher, key exchange, certificate, issuer, expiry, names covered (opt-in, see below) |
| HTTP | Protocol (1.1 / 2 / 3), status, redirect chain, server time, size and compression, caching, Server-Timing, all response headers |
| CDN / Edge | Provider (Cloudflare, CloudFront, Fastly, Akamai, Vercel, Netlify, Azure, Bunny, …), edge city, cache HIT/MISS |
| Origin | Server software, and which security headers are set (HSTS, CSP, X-Frame-Options, …) |

**Third parties**: a ring graph and list of every domain the page contacted, colour-coded as first party, ads, analytics, social, fonts, CDN or other. You can filter by category. It also shows request counts, protocol, IP and size, and requests your ad blocker stopped.

The panel follows the active tab and updates live as the page loads. It handles redirects, back/forward cache, pre-rendered pages, downloads, and single-page apps.

## Install

1. Clone or download this repo.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** and pick the repo folder.
4. Click the LayerScope icon to open the side panel, then reload any tab that was already open.

### About the permissions

- `webRequest`, `webNavigation`, `tabs` and `<all_urls>`: see each page's requests and response headers.
- `debugger`: used only when you click **Read certificate**. Chrome gives extensions TLS and certificate details only through its debugger, so LayerScope attaches for a moment, reloads the page, reads the details and detaches. Chrome shows a "started debugging this browser" bar while this happens.

Everything stays on your machine. Nothing is sent anywhere unless you click the "Who owns this IP" or "DNS records" links, which open ipinfo.io and dns.google in a new tab.

## Limits

- If an open connection is reused, the DNS, TCP and TLS times show 0. To see a fresh handshake, close other tabs on the site or flush sockets at `chrome://net-internals/#sockets`.
- CDN detection is based on response headers, so a CDN that hides its headers won't be detected.
- There's no traceroute (router hops) yet. That needs a small native helper program and is planned.

## Tests

`test/e2e.js` is an end-to-end suite using Playwright. It loads the extension into Chromium and checks two things:

- **A local test site** (`test/server.js`): redirect chains, 404s, CDN headers, blocked requests, 60+ third parties, back/forward, downloads, pre-rendering, a worker restart, and pages that try to inject HTML through headers. It also checks the layout from 300 to 500 px wide.
- **Real sites**: TLS reads, redirects and tracker-heavy pages. It also drives the real side panel as you switch tabs.

```sh
npm i -D playwright && npx playwright install chromium
node test/e2e.js            # everything
node test/e2e.js --local    # no internet needed
node test/e2e.js --only=xss # one scenario by name
```

Optional env vars: `PLAYWRIGHT_DIR` (path to an existing playwright install), `CHROME_PATH` (Chromium binary), `OUT` (screenshot folder, default `test/out`).
