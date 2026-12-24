/**
 * How the built page is served.
 *
 * Run with `npm run test:server`. A directory made here stands in for the
 * build, so this needs no build to have been made.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pagePolicies = require('./page-policies');

test('hashed files may be kept for good, the page is asked for each time, and a missing file is missing', async (t) => {
  const build = mkdtempSync(path.join(os.tmpdir(), 'build-'));
  mkdirSync(path.join(build, 'static', 'js'), { recursive: true });
  writeFileSync(path.join(build, 'static', 'js', 'main.abc123.js'), 'console.log(1);');
  writeFileSync(path.join(build, 'index.html'), '<!doctype html><title>the page</title>');
  writeFileSync(path.join(build, 'run-frame.js'), '// no hash in this name');

  const app = express();
  pagePolicies.attach(app);
  pagePolicies.serveBuild(app, build);
  // What both servers end with: any other address is the page.
  app.use((req, res) => res.sendFile(path.join(build, 'index.html')));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => {
    server.close();
    rmSync(build, { recursive: true, force: true });
  });
  const get = (address) => fetch(`http://localhost:${server.address().port}${address}`);

  const hashed = await get('/static/js/main.abc123.js');
  assert.equal(hashed.status, 200);
  assert.equal(hashed.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.ok(hashed.headers.get('content-security-policy'), 'a file was sent with no policy');

  for (const address of ['/', '/interview/some-room', '/run-frame.js']) {
    const response = await get(address);
    assert.equal(response.status, 200, address);
    assert.ok(!/immutable|max-age=[1-9]/.test(response.headers.get('cache-control') ?? ''), `${address} may be kept`);
  }

  const missing = await get('/static/js/main.lastweek.js');
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), '', 'the page was sent in place of a script');
});
