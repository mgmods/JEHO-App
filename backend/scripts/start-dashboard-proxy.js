'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

function sendText(res, status, message) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(message),
  });
  res.end(message);
}

function safeAdminFile(publicDir, requestPath) {
  let pathname;
  try {
    pathname = decodeURIComponent(String(requestPath || '/').split('?')[0]);
  } catch {
    return null;
  }
  if (pathname === '/admin' || pathname === '/admin/') {
    return { file: path.join(publicDir, 'admin', 'index.html'), htmlFallback: true };
  }
  if (!pathname.startsWith('/admin/')) return null;
  const relative = pathname.slice('/admin/'.length);
  const root = path.resolve(publicDir, 'admin');
  const file = path.resolve(root, relative);
  if (file !== root && !file.startsWith(root + path.sep)) return null;
  return { file, htmlFallback: !path.extname(relative) };
}

function serveAdmin(req, res, publicDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const target = safeAdminFile(publicDir, req.url);
  if (!target) return false;

  const fallback = path.join(publicDir, 'admin', 'index.html');
  const requested = target.file;
  const tryFile = (file, isFallback) => {
    fs.stat(file, (statError, stat) => {
      if (statError || !stat.isFile()) {
        if (!isFallback && target.htmlFallback) return tryFile(fallback, true);
        return sendText(res, 404, 'Dashboard asset not found');
      }
      const ext = path.extname(file).toLowerCase();
      const headers = {
        'content-type': MIME[ext] || 'application/octet-stream',
        'content-length': stat.size,
        'x-content-type-options': 'nosniff',
        'cache-control': ext === '.html'
          ? 'no-store, no-cache, must-revalidate, max-age=0'
          : (file.includes(path.sep + 'assets' + path.sep)
              ? 'public, max-age=31536000, immutable'
              : 'no-store'),
      };
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(file);
      stream.on('error', () => {
        if (!res.headersSent) sendText(res, 500, 'Dashboard file read failed');
        else res.destroy();
      });
      stream.pipe(res);
    });
  };
  tryFile(requested, false);
  return true;
}

function startDashboardProxy({ publicPort, apiPort, publicDir }) {
  const root = path.resolve(publicDir);
  const server = http.createServer((req, res) => {
    const requestPath = String(req.url || '/').split('?')[0];

    // The public Cumin domain is the dashboard entry point. Keep the root URL
    // useful after deployments instead of forwarding it to Nest's API 404.
    if ((req.method === 'GET' || req.method === 'HEAD') && requestPath === '/') {
      res.writeHead(302, {
        location: '/admin/',
        'cache-control': 'no-store',
        'content-length': '0',
      });
      return res.end();
    }

    // Lightweight platform probe: confirms the public listener and bundled
    // dashboard entry point are available without depending on DB/API startup.
    if ((req.method === 'GET' || req.method === 'HEAD') && requestPath === '/healthz') {
      const dashboardIndex = path.join(root, 'admin', 'index.html');
      fs.access(dashboardIndex, fs.constants.R_OK, (error) => {
        if (error) return sendText(res, 503, 'Dashboard bundle unavailable');
        const body = JSON.stringify({ status: 'ok', service: 'jeho-dashboard-proxy' });
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(body),
        });
        res.end(req.method === 'HEAD' ? undefined : body);
      });
      return;
    }

    if (serveAdmin(req, res, root)) return;

    const headers = { ...req.headers, host: `127.0.0.1:${apiPort}` };
    headers['x-forwarded-host'] = req.headers['x-forwarded-host'] || req.headers.host || '';
    headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'https';
    headers['x-forwarded-for'] = [
      req.headers['x-forwarded-for'],
      req.socket.remoteAddress,
    ].filter(Boolean).join(', ');

    const upstream = http.request({
      hostname: '127.0.0.1',
      port: apiPort,
      method: req.method,
      path: req.url,
      headers,
    }, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    });
    upstream.on('error', () => {
      sendText(res, 503, 'JEHO API is starting; dashboard files remain available. Please retry shortly.');
    });
    req.pipe(upstream);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    const upstreamSocket = net.connect(apiPort, '127.0.0.1');
    upstreamSocket.on('connect', () => {
      const lines = [
        `${req.method} ${req.url} HTTP/${req.httpVersion}`,
        ...Object.entries(req.headers).map(([key, value]) => `${key}: ${value}`),
        '',
        '',
      ];
      upstreamSocket.write(lines.join('\r\n'));
      if (head && head.length) upstreamSocket.write(head);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });
    upstreamSocket.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    });
    clientSocket.on('error', () => upstreamSocket.destroy());
  });

  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  server.listen(publicPort, '0.0.0.0');
  return server;
}

module.exports = { startDashboardProxy };
