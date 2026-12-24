/**
 * Accounts, against a real Postgres: links that work once, sessions that
 * end, and what is and is not written down.
 *
 * Run with `npm run test:server`. Skipped where there is no Postgres to run
 * against; see `test-postgres.js`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const accounts = require('./accounts');
const db = require('./db');
const mailer = require('./mailer');
const { needsPostgres, startDatabase } = require('./test-postgres');

const scratch = mkdtempSync(path.join(os.tmpdir(), 'accounts-test-'));
const outbox = path.join(scratch, 'outbox');
let database = null;

const DATA_KEY = crypto.randomBytes(32).toString('base64');
const env = () => ({ DATABASE_URL: database.url, PUBLIC_URL: 'https://interviews.example', MAIL_OUTBOX: outbox, NODE_ENV: 'test', DATA_KEY });

/** Every message sent so far, oldest first. */
const sent = () =>
  (existsSync(outbox) ? readdirSync(outbox) : [])
    .sort()
    .map((file) => JSON.parse(readFileSync(path.join(outbox, file), 'utf8')));

const tokenIn = (message) => message.text.match(/#token=([A-Za-z0-9_-]+)/)[1];

/** Ask for a link and return the token in the message that was sent. */
async function linkFor(email) {
  const before = sent().length;
  await accounts.sendLink(email);
  const messages = sent();
  assert.equal(messages.length, before + 1, 'one message was sent');
  return tokenIn(messages.at(-1));
}

test.before(async () => {
  if (needsPostgres.skip) return;
  database = await startDatabase();
});

test.after(async () => {
  await accounts.stop();
  await database?.stop();
  rmSync(scratch, { recursive: true, force: true });
});

test('the database is connected to encrypted and checked, whatever its address says', () => {
  const remote = db.settings('postgres://u:p@db.example.com:5432/app?sslmode=disable&sslrootcert=/nowhere');
  assert.deepEqual(remote.ssl, { rejectUnauthorized: true });
  assert.ok(!remote.connectionString.includes('sslmode'));
  assert.ok(!remote.connectionString.includes('sslrootcert'));
  // What the client makes of it, and not only what it was handed.
  const ConnectionParameters = require('pg/lib/connection-parameters');
  assert.deepEqual(new ConnectionParameters(remote).ssl, { rejectUnauthorized: true });

  assert.deepEqual(db.settings('postgres://u:p@db.example.com/app', 'PEM').ssl, { rejectUnauthorized: true, ca: 'PEM' });
  for (const local of ['postgres://u@localhost/app', 'postgres://u@127.0.0.1:5433/app', 'postgres://u@[::1]/app']) {
    assert.equal(db.settings(local).ssl, false, local);
  }
  assert.throws(() => db.settings('mysql://u@localhost/app'), /not a postgres/);
});

test('the address of the database cannot say to connect somewhere else, and is not repeated when it is wrong', () => {
  const ConnectionParameters = require('pg/lib/connection-parameters');
  // Read as local, so not encrypted. So local is where it has to go.
  const sly = db.settings('postgres://u:p@localhost:5432/app?host=db.elsewhere.example&port=6000&hostaddr=10.0.0.1');
  assert.equal(sly.ssl, false);
  const reached = new ConnectionParameters(sly);
  assert.equal(reached.host, 'localhost');
  assert.equal(reached.port, 5432);
  assert.ok(!sly.connectionString.includes('elsewhere'));

  // What a provider asks for is kept.
  assert.ok(db.settings('postgres://u:p@db.example.com/app?options=endpoint%3Dx&application_name=iv').connectionString.includes('options=endpoint%3Dx'));

  // A password with a character that needed escaping: `URL` throws with the whole address on the error.
  for (const wrong of ['postgres://u:pa ss/word#1@[db/app', 'not an address']) {
    try {
      db.settings(wrong);
      assert.fail('it was taken');
    } catch (error) {
      assert.match(error.message, /DATABASE_URL is not/);
      assert.ok(!JSON.stringify({ ...error, message: error.message, stack: error.stack }).includes('pa ss'), 'the address is not on the error');
    }
  }
});

test('a statement the database does not answer is given up on', () => {
  const settings = db.settings('postgres://u@localhost/app');
  assert.ok(settings.statement_timeout > 0);
  assert.ok(settings.query_timeout > settings.statement_timeout);
  assert.equal(settings.keepAlive, true);
});

test('an address is kept one way, and what is not an address is refused', () => {
  assert.equal(accounts.address('  Ada@Example.COM '), 'ada@example.com');
  for (const not of ['', 'ada', 'ada@', '@example.com', 'ada@example', 'a b@example.com', 'ada@exa mple.com', 'ada@example.com\nBcc: x@y.zz', 'a@b.com,c@d.com', '<a@b.com>', null, 42, `${'a'.repeat(250)}@b.com`]) {
    assert.equal(accounts.address(not), null, String(not));
  }
  // Characters that make two spellings of one mailbox, or that the database will not store.
  for (const not of ['a\u0000b@example.com', 'ａda@example.com', 'ada@ｅxample.com', 'ad\u00e0@example.com', 'ada@ex\u0007ample.com']) {
    assert.equal(accounts.address(not), null, JSON.stringify(not));
  }
});

test('without a database there are no accounts, and with one, everything else has to be there', async () => {
  assert.equal(await accounts.start({}), false);
  assert.equal(accounts.on, false);
  assert.equal(await accounts.accountOf('x'.repeat(43)), null);

  // Each of these is refused before the database is asked for anything.
  const url = 'postgres://nobody@127.0.0.1:1/none';
  await assert.rejects(accounts.start({ DATABASE_URL: url, PUBLIC_URL: 'https://a.example' }), /RESEND_API_KEY/);
  await assert.rejects(accounts.start({ DATABASE_URL: url, PUBLIC_URL: 'https://a.example', RESEND_API_KEY: 'k' }), /MAIL_FROM/);
  await assert.rejects(
    accounts.start({ DATABASE_URL: url, PUBLIC_URL: 'https://a.example', RESEND_API_KEY: 'k', MAIL_FROM: 'a@b.example\nBcc: c@d.example' }),
    /MAIL_FROM/
  );
  // Whatever NODE_ENV says or does not say, mail that really goes out needs to be told where the site is.
  for (const NODE_ENV of ['production', undefined, 'development']) {
    await assert.rejects(accounts.start({ DATABASE_URL: url, NODE_ENV, RESEND_API_KEY: 'k', MAIL_FROM: 'a@b.example', DATA_KEY }), /PUBLIC_URL/);
  }
  const sending = { DATABASE_URL: url, PUBLIC_URL: 'https://a.example', RESEND_API_KEY: 'k', MAIL_FROM: 'a@b.example' };
  await assert.rejects(accounts.start(sending), /DATA_KEY/);
  await assert.rejects(accounts.start({ ...sending, DATA_KEY: 'too-short' }), /DATA_KEY has to be 32 random bytes/);
  await assert.rejects(accounts.start({ ...sending, DATA_KEY, DATA_KEY_OLD: `${DATA_KEY},nope` }), /DATA_KEY_OLD/);
  // Links written to a directory are for a laptop. A deployment is where NODE_ENV gets left unset, so unset is not enough.
  for (const NODE_ENV of ['production', undefined, 'staging']) {
    await assert.rejects(
      accounts.start({ DATABASE_URL: url, NODE_ENV, PUBLIC_URL: 'https://a.example', MAIL_OUTBOX: outbox, DATA_KEY }),
      /only for NODE_ENV=development or test/
    );
  }
  await assert.rejects(accounts.start({ DATABASE_URL: url, PUBLIC_URL: 'http://a.example', MAIL_OUTBOX: outbox }), /https/);
  assert.equal(accounts.on, false);

  // Told how, it says how, and both spellings of a sender are taken.
  assert.match(mailer.configure({ RESEND_API_KEY: 'k', MAIL_FROM: 'Interviews <hello@a.example>' }).how, /Resend/);
  assert.match(mailer.configure({ RESEND_API_KEY: 'k', MAIL_FROM: 'hello@a.example' }).how, /Resend/);
});

test('mail goes to the provider as one message to one address, and what goes wrong is said without it', async (t) => {
  const { send } = mailer.configure({ RESEND_API_KEY: 'key-for-test', MAIL_FROM: 'Interviews <hello@a.example>' });
  const message = { to: 'ada@example.com', subject: 'Your sign-in link', text: 'plain', html: '<p>marked up</p>' };
  const calls = [];
  let answer = () => new Response('{}', { status: 200 });
  t.mock.method(global, 'fetch', async (address, options) => {
    calls.push({ address, options });
    return answer();
  });

  await send(message);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].address, 'https://api.resend.com/emails');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer key-for-test');
  assert.deepEqual(JSON.parse(calls[0].options.body), { from: 'Interviews <hello@a.example>', ...message, to: ['ada@example.com'] });
  assert.ok(calls[0].options.signal, 'it does not wait for ever');

  const saidOf = async () => {
    try {
      await send(message);
    } catch (error) {
      return `${error.message} ${error.stack} ${JSON.stringify(error)}`;
    }
    return assert.fail('it was sent');
  };
  // The provider's reply repeats the address; a failure to reach it may carry the request.
  answer = () => new Response(JSON.stringify({ message: 'ada@example.com is not allowed' }), { status: 422 });
  const refused = await saidOf();
  assert.match(refused, /answered 422/);
  answer = () => {
    throw Object.assign(new TypeError('fetch failed for ada@example.com with key-for-test'), { name: 'TypeError' });
  };
  const unreachable = await saidOf();
  assert.match(unreachable, /could not be reached/);
  for (const said of [refused, unreachable]) {
    assert.ok(!said.includes('ada@example.com'), said);
    assert.ok(!said.includes('key-for-test'), said);
  }
});

test('a link signs in once, to one account, and only its hash is kept', needsPostgres, async () => {
  assert.equal(await accounts.start(env()), true);
  // Starting twice makes the tables once.
  await accounts.stop();
  assert.equal(await accounts.start(env()), true);

  const token = await linkFor('ada@example.com');
  const message = sent().at(-1);
  assert.equal(message.to, 'ada@example.com');
  assert.ok(message.text.includes(`https://interviews.example/sign-in#token=${token}`));

  const kept = await db.query('SELECT * FROM sign_in_links');
  assert.equal(kept.rowCount, 1);
  assert.ok(!JSON.stringify(kept.rows).includes(token), 'the token itself is not in the table');
  assert.equal(kept.rows[0].token_hash.length, 32);
  // Fifteen minutes, by the database's clock, and not a second more.
  const { rows: lasting } = await db.query('SELECT extract(epoch FROM expires_at - created_at) AS seconds FROM sign_in_links');
  assert.equal(Number(lasting[0].seconds), accounts.LINK_MINUTES * 60);

  // Looking at whose it is does not use it.
  assert.equal(await accounts.linkIsFor(token), 'ada@example.com');
  assert.equal(await accounts.linkIsFor(token), 'ada@example.com');
  assert.equal(await accounts.linkIsFor('x'.repeat(43)), null);

  const account = await accounts.redeemLink(token);
  assert.equal(await accounts.linkIsFor(token), null, 'used, it is nobody\'s');
  assert.equal(account.email, 'ada@example.com');
  assert.equal(await accounts.redeemLink(token), null, 'a second use');

  // The same person, however they type their address, is the same account.
  const again = await accounts.redeemLink(await linkFor(accounts.address('ADA@example.com')));
  assert.equal(again.id, account.id);
  assert.equal((await db.query('SELECT count(*) FROM accounts')).rows[0].count, '1');
});

test('a link that is late, made up, or older than the one that was used does not work', needsPostgres, async () => {
  const late = await linkFor('late@example.com');
  await db.query(`UPDATE sign_in_links SET expires_at = now() - interval '1 second' WHERE email = 'late@example.com'`);
  assert.equal(await accounts.redeemLink(late), null);

  for (const madeUp of ['', 'short', 'x'.repeat(43), 'x'.repeat(44), null, undefined, 7, { token: late }]) {
    assert.equal(await accounts.redeemLink(madeUp), null);
  }

  const first = await linkFor('two@example.com');
  const second = await linkFor('two@example.com');
  assert.ok(await accounts.redeemLink(second));
  assert.equal(await accounts.redeemLink(first), null, 'the earlier link went when the later one was used');

  // Nobody whose link did not work has an account.
  assert.equal((await db.query(`SELECT count(*) FROM accounts WHERE email = 'late@example.com'`)).rows[0].count, '0');
});

test('the same link offered twice at once works once', needsPostgres, async () => {
  const token = await linkFor('race@example.com');
  const results = await Promise.all(Array.from({ length: 8 }, () => accounts.redeemLink(token)));
  assert.equal(results.filter(Boolean).length, 1);
});

test('two links for one address used at the same moment: one works, and neither waits on the other', needsPostgres, async () => {
  for (let round = 0; round < 6; round += 1) {
    const email = `pair${round}@example.com`;
    const first = await linkFor(email);
    const second = await linkFor(email);
    const began = Date.now();
    const results = await Promise.all([accounts.redeemLink(first), accounts.redeemLink(second)]);
    assert.equal(results.filter(Boolean).length, 1, `round ${round}`);
    // A deadlock is noticed by the database after a second, and one of the two is then failed.
    assert.ok(Date.now() - began < 900, `round ${round} took ${Date.now() - began} ms`);
  }
});

test('signing in is the link, the old session and the new one together, or none of them', needsPostgres, async () => {
  const email = 'whole@example.com';
  const earlier = await accounts.signIn(await linkFor(email));
  assert.deepEqual(await accounts.accountOf(earlier.session), earlier.account);

  const later = await accounts.signIn(await linkFor(email), earlier.session);
  assert.equal(later.account.id, earlier.account.id);
  assert.notEqual(later.session, earlier.session);
  assert.equal(await accounts.accountOf(earlier.session), null, 'the session it arrived with was ended');
  assert.ok(await accounts.accountOf(later.session));

  assert.equal(await accounts.signIn('x'.repeat(43), later.session), null);
  assert.ok(await accounts.accountOf(later.session), 'a link that does not work ends nothing');

  // The session cannot be begun: the link is still good afterwards.
  const token = await linkFor(email);
  await db.query('ALTER TABLE sessions RENAME TO sessions_away');
  try {
    await assert.rejects(accounts.signIn(token));
  } finally {
    await db.query('ALTER TABLE sessions_away RENAME TO sessions');
  }
  assert.equal(await accounts.linkIsFor(token), email, 'the link was not spent on a sign-in that did not happen');
  assert.ok(await accounts.signIn(token));
});

test('spellings of one mailbox share its count of links', needsPostgres, async () => {
  const before = sent().length;
  for (const spelling of ['tagged@example.com', 'tagged+1@example.com', 'tag.ged+two@example.com', 't.a.g.g.e.d@example.com', 'TAGGED+3@example.com']) {
    await accounts.sendLink(accounts.address(spelling));
  }
  assert.equal(sent().length - before, accounts.LINKS_AT_ONCE);
  // Each went to the address that was asked for, as it was typed.
  assert.deepEqual(sent().slice(before).map((message) => message.to), ['tagged@example.com', 'tagged+1@example.com', 'tag.ged+two@example.com']);
  // The same name at another domain is somebody else.
  await linkFor('tagged@elsewhere.example');
});

test('an address is sent only so many links, and is not told when it has had them', needsPostgres, async () => {
  const before = sent().length;
  // All at once, so the count has to hold against requests that overlap.
  await Promise.all(Array.from({ length: accounts.LINKS_AT_ONCE + 4 }, () => accounts.sendLink('flood@example.com')));
  assert.equal(sent().length - before, accounts.LINKS_AT_ONCE);

  // Another address is not held up by it.
  await linkFor('other@example.com');

  // Once those have aged out of the window, the day's count is what holds.
  await db.query(`UPDATE sign_in_links SET created_at = created_at - interval '1 hour' WHERE email = 'flood@example.com'`);
  const sentBefore = sent().length;
  for (let asked = 0; asked < accounts.LINKS_A_DAY; asked += 1) {
    await accounts.sendLink('flood@example.com');
    await db.query(`UPDATE sign_in_links SET created_at = created_at - interval '1 hour' WHERE email = 'flood@example.com'`);
  }
  assert.equal(sent().length - sentBefore, accounts.LINKS_A_DAY - accounts.LINKS_AT_ONCE);
});

test('a link that could not be sent is not left behind, or counted', needsPostgres, async () => {
  await accounts.stop();
  // A file where the outbox directory would be: nothing can be written into it.
  const blocked = path.join(scratch, 'blocked');
  writeFileSync(blocked, '');
  await accounts.start({ ...env(), MAIL_OUTBOX: path.join(blocked, 'outbox') });
  await assert.rejects(accounts.sendLink('unlucky@example.com'));
  assert.equal((await db.query(`SELECT count(*) FROM sign_in_links WHERE email = 'unlucky@example.com'`)).rows[0].count, '0');
  await accounts.stop();
  await accounts.start(env());
});

test('a session ends when it is left, when it is old, and when it is ended', needsPostgres, async () => {
  const account = await accounts.redeemLink(await linkFor('session@example.com'));
  const token = await accounts.startSession(account.id);
  assert.deepEqual(await accounts.accountOf(token), { id: account.id, email: 'session@example.com' });

  const kept = await db.query('SELECT token_hash FROM sessions WHERE account_id = $1', [account.id]);
  assert.ok(!kept.rows.some((row) => row.token_hash.toString('base64url') === token), 'only a hash is kept');

  // Using it is what keeps it: nearly an hour idle, used, and another fifty minutes on.
  const idle = (minutes) => db.query(`UPDATE sessions SET seen_at = now() - make_interval(mins => $1) WHERE account_id = $2`, [minutes, account.id]);
  await idle(accounts.SESSION_IDLE_MINUTES - 1);
  assert.ok(await accounts.accountOf(token));
  const { rows } = await db.query('SELECT now() - seen_at < interval \'5 seconds\' AS fresh FROM sessions WHERE account_id = $1', [account.id]);
  assert.equal(rows[0].fresh, true, 'being asked about counted as use');

  await idle(accounts.SESSION_IDLE_MINUTES + 1);
  assert.equal(await accounts.accountOf(token), null, 'left for over an hour');
  // And it does not come back by being asked about again.
  assert.equal(await accounts.accountOf(token), null);

  const old = await accounts.startSession(account.id);
  await db.query(`UPDATE sessions SET created_at = now() - make_interval(hours => $1) WHERE seen_at > now() - interval '1 minute' AND account_id = $2`, [
    accounts.SESSION_HOURS + 1,
    account.id,
  ]);
  assert.equal(await accounts.accountOf(old), null, 'in use, and a day old');

  const ended = await accounts.startSession(account.id);
  assert.ok(await accounts.accountOf(ended));
  await accounts.endSession(ended);
  assert.equal(await accounts.accountOf(ended), null);

  for (const madeUp of ['', 'x'.repeat(43), undefined, null, 9]) assert.equal(await accounts.accountOf(madeUp), null);

  await accounts.tidy();
  assert.equal((await db.query('SELECT count(*) FROM sessions WHERE account_id = $1', [account.id])).rows[0].count, '0');
});

test('an account nobody has signed in to for two years is deleted', needsPostgres, async () => {
  const idle = await accounts.redeemLink(await linkFor('idle@example.com'));
  const recent = await accounts.redeemLink(await linkFor('recent@example.com'));
  await db.query('UPDATE accounts SET signed_in_at = now() - make_interval(days => $1) WHERE id = $2', [accounts.ACCOUNT_DAYS + 1, idle.id]);
  await db.query('UPDATE accounts SET signed_in_at = now() - make_interval(days => $1) WHERE id = $2', [accounts.ACCOUNT_DAYS - 1, recent.id]);
  await accounts.tidy();
  const { rows } = await db.query('SELECT email FROM accounts WHERE id = ANY($1)', [[idle.id, recent.id]]);
  assert.deepEqual(rows, [{ email: 'recent@example.com' }]);
});

test('removing an account removes its sessions and any link on its way', needsPostgres, async () => {
  const account = await accounts.redeemLink(await linkFor('leaving@example.com'));
  const token = await accounts.startSession(account.id);
  await linkFor('leaving@example.com');

  await accounts.remove(account.id);
  assert.equal(await accounts.accountOf(token), null);
  for (const table of ['accounts', 'sign_in_links']) {
    assert.equal((await db.query(`SELECT count(*) FROM ${table} WHERE email = 'leaving@example.com'`)).rows[0].count, '0', table);
  }
  assert.equal((await db.query('SELECT count(*) FROM sessions WHERE account_id = $1', [account.id])).rows[0].count, '0');
});

test('what is old is tidied away soon after starting, and not only an hour later', needsPostgres, async () => {
  const account = await accounts.redeemLink(await linkFor('restarted@example.com'));
  await accounts.startSession(account.id);
  await db.query(`UPDATE sessions SET created_at = now() - make_interval(hours => $1) WHERE account_id = $2`, [accounts.SESSION_HOURS + 1, account.id]);
  const sessions = async () => Number((await db.query('SELECT count(*) FROM sessions WHERE account_id = $1', [account.id])).rows[0].count);
  assert.equal(await sessions(), 1);

  // As a host that restarts this process more often than hourly does, over and over.
  await accounts.stop();
  const started = Date.now();
  assert.equal(await accounts.start(env(), { tidySoonMs: 50 }), true);
  // Starting did not wait for it.
  assert.equal(await sessions(), 1);
  assert.ok(Date.now() - started < 5000);
  for (let waited = 0; waited < 300 && (await sessions()) > 0; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await sessions(), 0);
});

test('tidying that fails soon after starting is said, and stops nothing', needsPostgres, async (t) => {
  const warned = [];
  const warn = console.warn;
  console.warn = (...said) => warned.push(said.join(' '));
  t.after(() => {
    console.warn = warn;
  });
  await accounts.stop();
  assert.equal(await accounts.start(env(), { tidySoonMs: 20 }), true);
  // The table it would begin with is not there when it runs.
  await db.query('ALTER TABLE sign_in_links RENAME TO sign_in_links_away');
  for (let waited = 0; waited < 300 && warned.length === 0; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await db.query('ALTER TABLE sign_in_links_away RENAME TO sign_in_links');
  assert.match(warned.join('\n'), /tidying failed/);
  // And the site is as it was.
  assert.ok(await accounts.redeemLink(await linkFor('after-a-failure@example.com')));
});

test('a connection a transaction failed on is closed, and not handed to whoever asks next', needsPostgres, async () => {
  const backend = async (client) => (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const open = async (pid) => Number((await db.query('SELECT count(*) FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0].count);

  // One that worked goes back to be used again.
  const worked = await db.transaction(backend);
  assert.equal(await open(worked), 1);

  let failedOn;
  await assert.rejects(
    db.transaction(async (client) => {
      failedOn = await backend(client);
      throw new Error('part of the way through');
    }),
    /part of the way through/
  );
  // Closing takes the server a moment to notice.
  for (let waited = 0; waited < 300 && (await open(failedOn)) > 0; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await open(failedOn), 0, 'the connection is still open, in whatever state the failure left it');

  // And the next transaction is none the worse for it.
  assert.ok(await db.transaction(backend));
});
