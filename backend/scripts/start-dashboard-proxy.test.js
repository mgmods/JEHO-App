'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const test = require('node:test');
const { startDashboardProxy } = require('./start-dashboard-proxy');

test('public root proxies to JEHO API while /admin serves dashboard and health stays available', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'jeho-dashboard-proxy-'));
  const adminDir = path.join(temp, 'admin');
  fs.mkdirSync(adminDir, { recursive: true });
  fs.writeFileSync(path.join(adminDir, 'index.html'), '<!doctype html><title>JEHO Admin</title>');
  fs.mkdirSync(path.join(adminDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(adminDir, 'assets', 'app.js'), 'window.JEHO_ADMIN = true;');
  const api = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ path: req.url, service: 'jeho-own-api' }));
  });
  await new Promise((resolve, reject) => {
    api.once('error', reject);
    api.listen(0, '127.0.0.1', resolve);
  });
  const apiPort = api.address().port;
  const server = startDashboardProxy({ publicPort: 0, apiPort, publicDir: temp });
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => api.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;

  const root = await fetch(base + '/', { redirect: 'manual' });
  assert.equal(root.status, 200);
  assert.deepEqual(await root.json(), { path: '/', service: 'jeho-own-api' });

  const dashboard = await fetch(base + '/admin/');
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /JEHO Admin/);

  const asset = await fetch(base + '/admin/assets/app.js');
  assert.equal(asset.status, 200);
  assert.match(await asset.text(), /JEHO_ADMIN/);

  const health = await fetch(base + '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', service: 'jeho-dashboard-proxy' });
});
