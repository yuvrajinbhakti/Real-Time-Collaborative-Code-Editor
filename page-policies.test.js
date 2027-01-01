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

test('an address that is a file\'s is that file or nothing, and never the page in its place', async (t) => {
  const build = mkdtempSync(path.join(os.tmpdir(), 'build-'));
  mkdirSync(path.join(build, 'static'), { recursive: true });
  const PAGE = '<!doctype html><title>the page</title>';
  writeFileSync(path.join(build, 'index.html'), PAGE);
  writeFileSync(path.join(build, 'llms.txt'), '# What this is\n');

  const app = express();
  pagePolicies.attach(app);
  pagePolicies.serveBuild(app, build);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => {
    server.close();
    rmSync(build, { recursive: true, force: true });
  });
  const get = (address) => fetch(`http://localhost:${server.address().port}${address}`);

  const there = await get('/llms.txt');
  assert.equal(there.status, 200);
  assert.match(there.headers.get('content-type'), /^text\/plain/);
  assert.equal(await there.text(), '# What this is\n');

  // What a program goes looking for, and used to be told it had found: the page, as a 200.
  for (const address of ['/.well-known/ard.json', '/.well-known/ai-catalog.json', '/.well-known/', '/.WELL-KNOWN/x', '/sitemap.xml', '/ads.txt', '/interview/some-room/extra.json', '/favicon.ico', '/llms.txt/', '/nothing.txt//']) {
    const response = await get(address);
    assert.equal(response.status, 404, address);
    assert.equal(await response.text(), '', `${address} was answered with something`);
  }

  // A page's address is still the page, whatever the page then makes of it.
  for (const address of ['/', '/interview/0b9f6c0e-8a59-4c4e-9d0b-6a2c4f1f1a11', '/sign-in', '/interviews', '/editor/an-old-room', '/nothing-here', '/interview/x?file=a.txt']) {
    const response = await get(address);
    assert.equal(response.status, 200, address);
    assert.equal(await response.text(), PAGE, address);
  }
});

/** A request with its address sent exactly as written: `fetch` would tidy it first. */
const raw = (port, address, headers = {}) =>
  new Promise((resolve, reject) => {
    http
      .get({ port, path: address, headers }, (response) => {
        let body = '';
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
      })
      .on('error', reject);
  });

test('the page a program runs in is walled in however it is asked for', async (t) => {
  const FRAME = '<!doctype html><title>where programs run</title>';
  const build = mkdtempSync(path.join(os.tmpdir(), 'build-'));
  mkdirSync(path.join(build, 'static'), { recursive: true });
  writeFileSync(path.join(build, 'index.html'), '<!doctype html><title>the page</title>');
  writeFileSync(path.join(build, 'run-frame.html'), FRAME);

  const app = express();
  pagePolicies.attach(app);
  pagePolicies.serveBuild(app, build);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => {
    server.close();
    rmSync(build, { recursive: true, force: true });
  });
  const { port } = server.address();

  const plain = await raw(port, '/run-frame.html');
  assert.equal(plain.body, FRAME);
  assert.match(plain.headers['content-security-policy'], /sandbox allow-scripts/);
  assert.match(plain.headers['content-security-policy'], /connect-src 'none'/);

  // Other spellings of the same file. Which of them reach it depends on the
  // file system; any that does must bring the same wall with it.
  for (const address of ['//run-frame.html', '/RUN-FRAME.HTML', '/Run-Frame.html', '/./run-frame.html', '/static/../run-frame.html', '/run-frame.html?x=1', '/%72un-frame.html']) {
    const response = await raw(port, address);
    const policy = response.headers['content-security-policy'];
    if (response.body === FRAME) assert.match(policy, /sandbox allow-scripts/, `${address} is the frame, without its wall`);
    else assert.match(policy, /frame-ancestors 'none'/, `${address} is not the frame, and has no policy`);
  }
});

test('every answer says what it is, and nothing about what made it', async (t) => {
  const build = mkdtempSync(path.join(os.tmpdir(), 'build-'));
  mkdirSync(path.join(build, 'static'), { recursive: true });
  writeFileSync(path.join(build, 'index.html'), '<!doctype html><title>the page</title>');

  const app = express();
  app.set('trust proxy', 1);
  pagePolicies.attach(app);
  app.get('/api/anything', (req, res) => res.json({ kept: 'by the server' }));
  pagePolicies.serveBuild(app, build);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => {
    server.close();
    rmSync(build, { recursive: true, force: true });
  });
  const { port } = server.address();

  for (const address of ['/', '/api/anything', '/static/missing.js', '/interview/some-room']) {
    const { headers } = await raw(port, address);
    assert.equal(headers['x-content-type-options'], 'nosniff', address);
    assert.equal(headers['referrer-policy'], 'no-referrer', address);
    assert.equal(headers['x-powered-by'], undefined, address);
    assert.equal(headers['strict-transport-security'], undefined, `${address} over plain http`);
  }

  // What the API says is the server's to keep, not a browser's or a proxy's.
  assert.equal((await raw(port, '/api/anything')).headers['cache-control'], 'no-store');
  assert.equal((await raw(port, '/API/anything')).headers['cache-control'], 'no-store');
  assert.notEqual((await raw(port, '/')).headers['cache-control'], 'no-store');

  // Reached over https, as the proxy in front reports it: from then on, only over https.
  const secure = await raw(port, '/', { 'x-forwarded-proto': 'https' });
  assert.match(secure.headers['strict-transport-security'], /^max-age=\d{8,}$/);

  // With no proxy trusted, that header is only something a caller typed.
  const alone = express();
  pagePolicies.attach(alone);
  alone.use((req, res) => res.end('ok'));
  const direct = http.createServer(alone);
  await new Promise((resolve) => direct.listen(0, resolve));
  t.after(() => direct.close());
  const claimed = await raw(direct.address().port, '/', { 'x-forwarded-proto': 'https' });
  assert.equal(claimed.headers['strict-transport-security'], undefined);
});
