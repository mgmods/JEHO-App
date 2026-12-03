'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { startDashboardProxy } = require('./start-dashboard-proxy');

test('public dashboard proxy redirects root, serves dashboard, and reports health', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'jeho-dashboard-proxy-'));
  const adminDir = path.join(temp, 'admin');
  fs.mkdirSync(adminDir, { recursive: true });
  fs.writeFileSync(path.join(adminDir, 'index.html'), '<!doctype html><title>JEHO Admin</title>');
  fs.mkdirSync(path.join(adminDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(adminDir, 'assets', 'app.js'), 'window.JEHO_ADMIN = true;');
  const server = startDashboardProxy({ publicPort: 0, apiPort: 1, publicDir: temp });
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;

  const root = await fetch(base + '/', { redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/admin/');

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
