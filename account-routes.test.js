/**
 * Signing in and out as a browser does it: over HTTP, with a cookie.
 *
 * Run with `npm run test:server`. The routes are the real ones on a real
 * listener, with a real Postgres behind them where there is one.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const accounts = require('./accounts');
const accountRoutes = require('./account-routes');
const db = require('./db');
const pagePolicies = require('./page-policies');
const { needsPostgres, startDatabase } = require('./test-postgres');

const scratch = mkdtempSync(path.join(os.tmpdir(), 'account-routes-test-'));
const outbox = path.join(scratch, 'outbox');
let database = null;
let server = null;
let base = '';

const env = () => ({
  DATABASE_URL: database.url,
  PUBLIC_URL: 'https://interviews.example',
  MAIL_OUTBOX: outbox,
  NODE_ENV: 'test',
  DATA_KEY: crypto.randomBytes(32).toString('base64'),
});

// A file is there a moment before its text is: one with nothing in it yet is not a message yet.
const mailed = () =>
  existsSync(outbox) ? readdirSync(outbox).sort().filter((file) => statSync(path.join(outbox, file)).size > 0) : [];

/**
 * The token in the next message after the `already` there were. Waited for:
 * the answer to asking for a link does not wait for the mail.
 */
async function tokenAfter(already) {
  for (let waited = 0; waited < 200 && mailed().length <= already; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  const files = mailed();
  assert.equal(files.length, already + 1, 'one message was sent');
  return JSON.parse(readFileSync(path.join(outbox, files.at(-1)), 'utf8')).text.match(/#token=([A-Za-z0-9_-]+)/)[1];
}

/** Ask for a link as the page does and resolve to the token that was mailed. */
async function askFor(email) {
  const already = mailed().length;
  const asked = await post('/api/sign-in', { email });
  assert.equal(asked.status, 202);
  return { asked, token: await tokenAfter(already) };
}

const post = (address, body, headers = {}) =>
  fetch(base + address, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** The session cookie a response set, as a browser would send it back, with what was said about it. */
function cookieFrom(response) {
  const set = response.headers.getSetCookie().find((cookie) => cookie.startsWith('__Host-ivs='));
  return set ? { header: set.split(';')[0], attributes: set } : null;
}

/** Sign in as `email` and resolve to the Cookie header that says so. */
async function signIn(email, headers = {}) {
  const { token } = await askFor(email);
  const finished = await post('/api/sign-in/finish', { token }, headers);
  assert.equal(finished.status, 200);
  return cookieFrom(finished).header;
}

const whoAmI = async (cookie) => (await fetch(`${base}/api/account`, { headers: cookie ? { cookie } : {} })).json();

test.before(async () => {
  const app = express();
  pagePolicies.attach(app);
  // As `server.js` has it: one reader for everything, told which requests to leave alone.
  const jsonBody = express.json({ limit: '1mb' });
  app.use((req, res, next) => (accountRoutes.readsOwnBody(req) ? next() : jsonBody(req, res, next)));
  accountRoutes.attach(app);
  pagePolicies.serveBuild(app, path.join(scratch, 'no-build'));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  if (!needsPostgres.skip) database = await startDatabase();
});

test.after(async () => {
  server.close();
  server.closeAllConnections();
  await accounts.stop();
  await database?.stop();
  rmSync(scratch, { recursive: true, force: true });
});

test('where there are no accounts, the page is told so and nothing else answers', async () => {
  assert.deepEqual(await whoAmI(), { enabled: false, account: null });
  for (const [method, address] of [['POST', '/api/sign-in'], ['POST', '/api/sign-in/check'], ['POST', '/api/sign-in/finish'], ['POST', '/api/sign-out'], ['DELETE', '/api/account']]) {
    const response = await fetch(base + address, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
    assert.equal(response.status, 404, address);
  }
});

test('a link from the email signs a browser in, with a cookie the page cannot read', needsPostgres, async () => {
  await accounts.start(env());
  assert.deepEqual(await whoAmI(), { enabled: true, account: null });

  const { asked, token } = await askFor('Ada@Example.com');
  assert.deepEqual(await asked.json(), { minutes: accounts.LINK_MINUTES, atOnce: accounts.LINKS_AT_ONCE });
  assert.equal(cookieFrom(asked), null, 'asking for a link signs nobody in');

  // The page asks whose link it is before it offers to use it, and asking uses nothing.
  for (let asks = 0; asks < 2; asks += 1) {
    const checked = await post('/api/sign-in/check', { token });
    assert.equal(checked.status, 200);
    assert.deepEqual(await checked.json(), { email: 'ada@example.com' });
    assert.equal(cookieFrom(checked), null, 'looking signs nobody in');
  }
  assert.equal((await post('/api/sign-in/check', { token: 'x'.repeat(43) })).status, 400);

  const finished = await post('/api/sign-in/finish', { token });
  assert.equal(finished.status, 200);
  assert.deepEqual(await finished.json(), { account: { email: 'ada@example.com' } });
  assert.equal(finished.headers.get('cache-control'), 'no-store');

  const cookie = cookieFrom(finished);
  for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Expires=']) {
    assert.ok(cookie.attributes.includes(attribute), attribute);
  }
  // What `__Host-` in its name requires of it, or a browser throws it away.
  assert.ok(!/domain=/i.test(cookie.attributes));
  // The token in the cookie is not the one from the email, and neither is in any reply.
  assert.ok(!cookie.header.includes(token));

  assert.deepEqual(await whoAmI(cookie.header), { enabled: true, account: { email: 'ada@example.com' } });
  // Being asked sends the cookie again, so the browser's copy lasts as long as the server's.
  const again = await fetch(`${base}/api/account`, { headers: { cookie: cookie.header } });
  assert.equal(cookieFrom(again).header, cookie.header);

  const reused = await post('/api/sign-in/finish', { token });
  assert.equal(reused.status, 400);
  assert.equal(cookieFrom(reused), null);
  assert.equal((await post('/api/sign-in/check', { token })).status, 400, 'used, it is nobody\'s');
});

test('signing out ends the session on the server, not only in the browser', needsPostgres, async () => {
  const cookie = await signIn('out@example.com');
  const out = await post('/api/sign-out', {}, { cookie });
  assert.equal(out.status, 204);
  assert.match(out.headers.getSetCookie().join(), /__Host-ivs=;/);
  // The cookie as it was, kept by somebody: it is nobody's now.
  assert.deepEqual(await whoAmI(cookie), { enabled: true, account: null });
});

test('signing in never carries on a session that was there before', needsPostgres, async () => {
  const first = await signIn('first@example.com');
  const second = await signIn('second@example.com', { cookie: first });
  assert.notEqual(second, first);
  assert.deepEqual((await whoAmI(second)).account, { email: 'second@example.com' });
  assert.equal((await whoAmI(first)).account, null, 'the earlier session was ended');
});

test('what is not an address is refused, and an address that has had its links is answered the same as one that has not', needsPostgres, async () => {
  for (const email of ['', 'nobody', 'a@b', null, ['a@b.example'], { $ne: '' }]) {
    assert.equal((await post('/api/sign-in', { email })).status, 400, JSON.stringify(email));
  }
  const answers = [];
  for (let asked = 0; asked < accounts.LINKS_AT_ONCE + 2; asked += 1) {
    const response = await post('/api/sign-in', { email: 'many@example.com' });
    answers.push(`${response.status} ${await response.text()}`);
  }
  assert.equal(new Set(answers).size, 1, answers.join(' | '));
  assert.equal((await db.query(`SELECT count(*) FROM sign_in_links WHERE email = 'many@example.com'`)).rows[0].count, String(accounts.LINKS_AT_ONCE));
});

test('one caller is sent only so many links in a day, far fewer than the site sends, however many addresses it asks for', async (t) => {
  // The site's own count is 2,000 a day (`accounts.js`). Thirty every quarter
  // of an hour, which is all that held one caller back, is 2,880.
  assert.ok(accountRoutes.LINKS_ASKED_A_DAY * 5 <= 2000);

  // The limit itself, on a server of its own, told to believe the address it
  // is given as one behind its host's proxy is. It cannot be reached through
  // the route in a test: the quarter-hour limit in front of it is reached first.
  const app = express();
  app.set('trust proxy', true);
  let reached = 0;
  app.post('/asked', accountRoutes.askingToday, (req, res) => {
    reached += 1;
    res.status(202).end();
  });
  const counting = http.createServer(app);
  await new Promise((resolve) => counting.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    counting.close();
    counting.closeAllConnections();
  });
  const from = (address) => fetch(`http://127.0.0.1:${counting.address().port}/asked`, { method: 'POST', headers: { 'x-forwarded-for': address } });

  // A new address in the same /64 each time is the same caller.
  for (let asked = 0; asked < accountRoutes.LINKS_ASKED_A_DAY; asked += 1) {
    assert.equal((await from(`2001:db8:9:9::${(asked + 1).toString(16)}`)).status, 202, `refused after ${asked}`);
  }
  const over = await from('2001:db8:9:9:ffff::1');
  assert.equal(over.status, 429);
  assert.match((await over.json()).message, /Too many sign-in links/);
  assert.equal(reached, accountRoutes.LINKS_ASKED_A_DAY);
  // Somebody else is not held to it.
  assert.equal((await from('2001:db8:9:a::1')).status, 202);
  assert.equal((await from('203.0.113.9')).status, 202);
});

test('asking for a link is held to the day\'s limit as well as the quarter hour\'s', needsPostgres, async () => {
  // Each limit says in the reply how many it allows, and the last one to be
  // asked is the one whose figure is left there: the day's, behind the other.
  const { asked } = await askFor('counted@example.com');
  assert.equal(asked.headers.get('ratelimit-limit'), String(accountRoutes.LINKS_ASKED_A_DAY));
});

test('another site cannot sign anybody in or out, or delete their account', needsPostgres, async () => {
  const cookie = await signIn('target@example.com');
  const elsewhere = { origin: 'https://elsewhere.example', cookie };

  assert.equal((await post('/api/sign-in', { email: 'target@example.com' }, elsewhere)).status, 403);
  assert.equal((await post('/api/sign-in/finish', { token: 'x'.repeat(43) }, elsewhere)).status, 403);
  assert.equal((await post('/api/sign-in/check', { token: 'x'.repeat(43) }, elsewhere)).status, 403);
  assert.equal((await post('/api/sign-out', {}, elsewhere)).status, 403);
  assert.equal((await fetch(`${base}/api/account`, { method: 'DELETE', headers: elsewhere })).status, 403);
  assert.deepEqual((await whoAmI(cookie)).account, { email: 'target@example.com' });
});

test('an account is deleted by whoever is signed in to it, and by nobody else', needsPostgres, async () => {
  assert.equal((await fetch(`${base}/api/account`, { method: 'DELETE' })).status, 401);

  const cookie = await signIn('gone@example.com');
  const deleted = await fetch(`${base}/api/account`, { method: 'DELETE', headers: { cookie } });
  assert.equal(deleted.status, 204);
  // Told once to drop the cookie, and not also to keep it.
  assert.deepEqual(deleted.headers.getSetCookie().map((set) => set.split(';')[0]), ['__Host-ivs=']);
  assert.equal((await whoAmI(cookie)).account, null);
  assert.equal((await db.query(`SELECT count(*) FROM accounts WHERE email = 'gone@example.com'`)).rows[0].count, '0');
});

test('the requests whose bodies this reads for itself are told apart as Express tells routes apart', () => {
  const post = (path) => accountRoutes.readsOwnBody({ method: 'POST', path });
  for (const path of ['/api/sign-in', '/api/sign-in/', '/api/sign-in/finish', '/API/Sign-In/Finish', '/api/SIGN-IN/check']) {
    assert.equal(post(path), true, path);
  }
  for (const path of ['/api/sign-out', '/api/sign-inside', '/api/account', '/x/api/sign-in']) assert.equal(post(path), false, path);
  assert.equal(accountRoutes.readsOwnBody({ method: 'GET', path: '/api/sign-in' }), false);
});

test('a body that cannot be read, or is too large, is refused without a stack', needsPostgres, async () => {
  const broken = await fetch(`${base}/api/sign-in`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email": ' });
  assert.equal(broken.status, 400);
  assert.deepEqual(await broken.json(), { success: false, message: 'That request could not be read.' });
  const large = await post('/api/sign-in', { email: `${'a'.repeat(8000)}@example.com` });
  assert.equal(large.status, 413);
  assert.deepEqual(await large.json(), { success: false, message: 'That request is too large.' });
});

test('mail that cannot be sent is answered like mail that was, and its link is taken back', needsPostgres, async () => {
  await accounts.stop();
  // A file where the outbox directory would be: nothing can be written into it.
  const blocked = path.join(scratch, 'blocked');
  writeFileSync(blocked, '');
  await accounts.start({ ...env(), MAIL_OUTBOX: path.join(blocked, 'outbox') });
  const links = async () => Number((await db.query(`SELECT count(*) FROM sign_in_links WHERE email = 'unsent@example.com'`)).rows[0].count);

  const asked = await post('/api/sign-in', { email: 'unsent@example.com' });
  assert.equal(asked.status, 202);
  assert.deepEqual(await asked.json(), { minutes: accounts.LINK_MINUTES, atOnce: accounts.LINKS_AT_ONCE });
  for (let waited = 0; waited < 200 && (await links()) > 0; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await links(), 0);

  await accounts.stop();
  await accounts.start(env());
});

test('when the database cannot be asked, the page is told to try again and not that nobody is signed in', needsPostgres, async () => {
  const cookie = await signIn('outage@example.com');
  await db.close();
  const response = await fetch(`${base}/api/account`, { headers: { cookie } });
  assert.equal(response.status, 503);
  assert.equal(cookieFrom(response), null);

  // Signing out is still signing out, as far as this browser goes.
  const out = await post('/api/sign-out', {}, { cookie });
  assert.equal(out.status, 204);
  assert.match(out.headers.getSetCookie().join(), /__Host-ivs=;/);
});
