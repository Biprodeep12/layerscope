// Local test site for the LayerScope E2E suite.
// Hosts: 127.0.0.1 (the "site"), cdn.localhost and h<N>.localhost (other parties).
// Chrome resolves *.localhost to loopback, so no hosts-file changes are needed.
const http = require('http');
const zlib = require('zlib');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const SECURITY = {
  'strict-transport-security': 'max-age=31536000',
  'content-security-policy': "default-src * 'unsafe-inline' 'unsafe-eval' data:",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=()'
};

function start(port = 0) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const P = server.address().port;
      const host = (req.headers.host || '').split(':')[0];
      const html = (body, headers = {}, status = 200) => {
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'max-age=0', ...headers });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>${u.pathname}</title></head><body>${body}</body></html>`);
      };

      // Static bits served on any host.
      if (u.pathname.endsWith('.png')) { res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length, 'cache-control': 'no-store' }); return res.end(PNG); }
      if (u.pathname.endsWith('.js')) { const b = 'void 0;'; res.writeHead(200, { 'content-type': 'text/javascript', 'content-length': b.length, 'cache-control': 'no-store' }); return res.end(b); }
      if (u.pathname === '/favicon.ico') { res.writeHead(404); return res.end(); }

      switch (u.pathname) {
        case '/basic': {
          const body = `<h1>basic</h1><script src="/app.js"></script>
            <img src="http://cdn.localhost:${P}/img.png"><script src="http://h1.localhost:${P}/lib.js"></script>`;
          const gz = zlib.gzipSync(`<!doctype html><html><head><meta charset="utf-8"><title>basic</title></head><body>${body}</body></html>`);
          res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': gz.length,
            server: 'LS-Test/1.0', 'x-content-type-options': 'nosniff', 'x-powered-by': 'node-test' });
          return res.end(gz);
        }
        case '/cdn':
          return html('<h1>cdn</h1>', {
            server: 'cloudflare', 'cf-ray': '8f00aa11bb22cc33-BOM', 'cf-cache-status': 'HIT', age: '42',
            'server-timing': 'db;dur=53;desc="primary", edge;dur=4', 'alt-svc': 'h3=":443"; ma=86400', ...SECURITY
          });
        case '/r1': res.writeHead(301, { location: '/r2' }); return res.end();
        case '/r2': res.writeHead(302, { location: '/cdn?from=r' }); return res.end();
        case '/missing': return html('<h1>404</h1>', { server: 'LS-Test/1.0' }, 404);
        case '/xss-go': res.writeHead(302, { location: '/xss?q=%22%3E%3Cimg%20src%3Dx%20onerror%3Dwindow.__pwned%3D9%3E' }); return res.end();
        case '/xss':
          return html('<h1>xss</h1>', {
            server: '<img src=x onerror="window.__pwned=1">',
            'x-powered-by': '"><svg onload="window.__pwned=2">',
            'server-timing': 'evil;dur=1;desc="<img src=x onerror=window.__pwned=3>"',
            'cf-ray': '<b>x</b>-BOM',
            'cache-control': '<script>window.__pwned=4</script>',
            'x-evil-header': '</div><img src=x onerror="window.__pwned=5">'
          });
        case '/blocked':
          return html(`<h1>blocked</h1><script src="http://h2.localhost:${P}/ads.js"></script><img src="/ok.png">`, { server: 'LS-Test/1.0' });
        case '/many':
          return html('<h1>many</h1>' + Array.from({ length: 60 }, (_, i) => `<img src="http://h${i + 1}.localhost:${P}/i.png">`).join(''), { server: 'LS-Test/1.0' });
        case '/bf1': return html(`<h1>bf1</h1><a id="next" href="/bf2">next</a>`, { server: 'BF-One' });
        case '/bf2': return html('<h1>bf2</h1>', { server: 'BF-Two' });
        case '/download': res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="x.bin"' }); return res.end('x');
        case '/nocontent': res.writeHead(204); return res.end();
        case '/slowhead': return setTimeout(() => html('<h1>slow</h1>', { server: 'Slow-Server' }), 2000);
        case '/pre':
          return html(`<h1>pre</h1><a id="go" href="/pre-target">go</a>
            <script type="speculationrules">{"prerender":[{"source":"list","urls":["/pre-target"]}]}</script>
            ${u.searchParams.has('auto') ? `<script>setTimeout(() => { location.href = '/pre-target'; }, 2500)</script>` : ''}`, { server: 'Pre-Source' });
        case '/pre-target': return html('<h1>pre-target</h1><img src="/pre.png">', { server: 'Pre-Target' });
        case '/spa': return html(`<h1>spa</h1><button id="b" onclick="history.pushState({}, '', '/spa/next')">go</button>`, { server: 'SPA-Server' });
        case '/longname':
          return html('<h1>long</h1>', { server: 'A-very-long-server-name-'.repeat(6) });
        default:
          return html(`<h1>${host} ${u.pathname}</h1>`, { server: 'LS-Test/1.0' });
      }
    });
    server.listen(port, '::', () => resolve(server));
  });
}

module.exports = { start };
if (require.main === module) start(8787).then(s => console.log('test site on http://127.0.0.1:' + s.address().port));
