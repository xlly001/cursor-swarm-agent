import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wav': 'audio/wav'
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
};

export class HudGateway {
  constructor({ webRoot, host = '127.0.0.1', m1Port, confirmTimeoutMs = 15000, logger = console }) {
    this.webRoot = resolve(webRoot);
    this.host = host;
    this.m1Port = m1Port;
    this.confirmTimeoutMs = confirmTimeoutMs;
    this.logger = logger;
    this.server = null;
  }

  async start(port = 0) {
    if (this.server) throw new Error('HUD gateway already started');
    const server = createServer((req, res) => this.handleHttp(req, res));
    server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
    this.server = server;
    await new Promise((resolvePromise, reject) => {
      server.once('error', reject);
      server.listen(port, this.host, () => {
        server.off('error', reject);
        resolvePromise();
      });
    });
    const address = server.address();
    this.port = typeof address === 'object' && address ? address.port : port;
    this.url = `http://${this.host}:${this.port}/`;
    return { port: this.port, url: this.url };
  }

  async close() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        server.closeAllConnections?.();
        resolvePromise();
      }, 1500);
      server.close(() => {
        clearTimeout(timer);
        resolvePromise();
      });
      server.closeIdleConnections?.();
    });
  }

  async handleHttp(req, res) {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || `${this.host}:${this.port}`}`);
      if (url.pathname === '/wordspirit-config.json' || url.pathname === '/skydive-config.json') {
        this.sendJson(req, res, 200, {
          live: true,
          wsUrl: `ws://${req.headers.host || `${this.host}:${this.port}`}/ws`,
          httpBase: '/m1',
          input: 'demo.wav',
          pace: 'realtime',
          confirmTimeoutMs: this.confirmTimeoutMs,
          m1: { host: this.host, port: this.m1Port, asr: 'mock', llm: 'mock-llm-1', actuator: 'mock' }
        });
        return;
      }
      if (url.pathname.startsWith('/m1/') || url.pathname === '/m1') {
        this.proxyHttp(req, res, url);
        return;
      }
      if (!['GET', 'HEAD'].includes(req.method || 'GET')) {
        this.sendJson(req, res, 405, { error: 'method_not_allowed' });
        return;
      }
      await this.serveStatic(req, res, url.pathname);
    } catch (err) {
      this.logger.warn?.(`[gateway] ${err.message}`);
      if (!res.headersSent) this.sendJson(req, res, 500, { error: 'gateway_error' });
      else res.destroy();
    }
  }

  sendJson(req, res, status, body) {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': data.length
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  proxyHttp(req, res, url) {
    const target = url.pathname.replace(/^\/m1/, '') || '/';
    const upstream = request({
      host: this.host,
      port: this.m1Port,
      method: req.method,
      path: target + url.search,
      headers: { ...req.headers, host: `${this.host}:${this.m1Port}` }
    }, (upstreamRes) => {
      const headers = { ...upstreamRes.headers, ...SECURITY_HEADERS };
      delete headers.connection;
      res.writeHead(upstreamRes.statusCode || 502, headers);
      upstreamRes.pipe(res);
    });
    upstream.setTimeout(30000, () => upstream.destroy(new Error('upstream timeout')));
    upstream.on('error', (err) => {
      if (!res.headersSent) {
        this.sendJson(req, res, 503, { error: 'm1_unreachable', message: err.message });
      } else res.destroy();
    });
    req.pipe(upstream);
  }

  handleUpgrade(req, socket, head) {
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const upstream = connect(this.m1Port, this.host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  }

  async serveStatic(req, res, pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      this.sendJson(req, res, 400, { error: 'bad_path' });
      return;
    }
    if (decoded.includes('\0')) {
      this.sendJson(req, res, 400, { error: 'bad_path' });
      return;
    }
    const target = decoded === '/' ? '/index.html' : decoded;
    const file = normalize(join(this.webRoot, target));
    if (file !== this.webRoot && !file.startsWith(this.webRoot + sep)) {
      this.sendJson(req, res, 403, { error: 'forbidden' });
      return;
    }
    try {
      const info = await stat(file);
      if (!info.isFile()) throw new Error('not a file');
      const body = await readFile(file);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': MIME[extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Content-Length': body.length
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      this.sendJson(req, res, 404, { error: 'not_found' });
    }
  }
}
