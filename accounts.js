/**
 * Accounts: who somebody is from one visit to the next.
 *
 * Until now "the interviewer" meant "the browser that created this
 * interview", for an hour. That is still how it works for anybody who does
 * not sign in. An account is for the person who wants it to be them and not
 * their browser: the same interviews tomorrow, on another machine.
 *
 * ## Signing in
 *
 * By a link sent to an email address, and nothing else. There is no password
 * to choose, reuse, leak or reset; whoever can read the mailbox can sign in,
 * which is what a password reset comes to anyway.
 *
 * A link works once, for fifteen minutes. It is 32 random bytes; only its
 * SHA-256 is kept, so a copy of the table signs nobody in. Using one link
 * retires any others sent to that address. An account is made the first time
 * a link is used, so an address somebody merely typed is an account for
 * nobody.
 *
 * How many links an address may be sent is counted here, per mailbox, and
 * not left to a limit on requests: the form that sends them is open to
 * anybody, and without a count it is a way to fill a stranger's inbox. Per
 * mailbox and not per spelling, because `a+1@` and `a+2@` are one inbox.
 * There is a count for the whole site as well, which is what bounds the mail
 * sent under this site's name by somebody with a great many addresses to
 * ask from and to.
 *
 * ## Staying signed in
 *
 * A session is the same kind of thing as a link: random, kept as a hash,
 * carried in a cookie the page cannot read. It ends an hour after it was
 * last used, or a day after it began, whichever comes first, and signing out
 * removes it here and not only from the browser. Every sign-in is a new one.
 *
 * ## How long an account lasts
 *
 * Two years from the last time it was signed in to. Then it is deleted, with
 * everything kept on it, whether or not anybody asks.
 *
 * The clock for all of it is the database's, so two processes, or one whose
 * clock is wrong, agree on what has expired.
 */

const crypto = require('node:crypto');
const db = require('./db');
const mailer = require('./mailer');
const vault = require('./vault');
const keptInterviews = require('./kept-interviews');

const LINK_MINUTES = 15;
/** How many links one address may be sent in the time one lasts, and in a day. */
const LINKS_AT_ONCE = 3;
const LINKS_A_DAY = 10;
/** And how many the whole site sends in a day, to anybody. */
const LINKS_A_DAY_FOR_EVERYBODY = 2000;

const ACCOUNT_DAYS = 730;

const SESSION_IDLE_MINUTES = 60;
const SESSION_HOURS = 24;
/** A session's "last used" is written at most this often; it matters to the nearest hour. */
const SEEN_WRITE_SECONDS = 60;

const TIDY_EVERY_MS = 60 * 60 * 1000;
/**
 * And once soon after starting. A host that restarts this process more often
 * than hourly, on every deploy or after every idle spell, would otherwise
 * never reach the first of the hourly ones, and nothing would ever be
 * deleted for being old. Not at once: starting is when everything else is
 * also asking the database for something.
 */
const TIDY_SOON_MS = 30 * 1000;

/** The longest address the standards allow. */
const MAX_EMAIL = 254;
const EMAIL = /^[^\s@<>"',;:\\()[\]]+@[^\s@<>"',;:\\()[\]]+\.[^\s@.<>"',;:\\()[\]]{2,}$/;
/**
 * Plain letters, digits and punctuation only. An address with other
 * characters in it can be a real one, and is refused all the same: two that
 * look different and are delivered to one place are two counts for one inbox.
 */
const PLAIN = /^[\x21-\x7e]+$/;
/** 32 bytes in base64url. Anything else was not issued here and is not looked up. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Set by `start`: where the site is, and how it sends mail. Null while there are no accounts. */
let running = null;
let tidying = null;
let tidyingSoon = null;

const digest = (token) => crypto.createHash('sha256').update(token).digest();
const newToken = () => crypto.randomBytes(32).toString('base64url');
const isToken = (value) => typeof value === 'string' && TOKEN.test(value);

/** An email address as it is kept, or null if `input` is not one. */
function address(input) {
  if (typeof input !== 'string') return null;
  const email = input.trim().toLowerCase();
  return email.length <= MAX_EMAIL && PLAIN.test(email) && EMAIL.test(email) ? email : null;
}

/**
 * The mailbox an address is counted as: without what follows a `+`, and
 * without dots, which is how the same inbox is commonly spelt many ways.
 * Where a provider does treat those as different people, they share a count,
 * which costs them a wait and nothing else. Only ever counted, never mailed.
 */
function countedAs(email) {
  const at = email.lastIndexOf('@');
  const name = email.slice(0, at);
  return `${name.split('+')[0].replaceAll('.', '') || name}@${email.slice(at + 1)}`;
}

/**
 * Where this site is, for the link in the email.
 *
 * Told, never read from a request: the Host header is the visitor's to
 * write, and a link built from it is a link to wherever they like, sent
 * under this site's name.
 */
function siteOf(env) {
  const stated = env.PUBLIC_URL ?? env.RENDER_EXTERNAL_URL;
  if (!stated) {
    // Guessed only where the mail goes to a directory, which is nobody's
    // production. What NODE_ENV says is not asked: it is easily left unset.
    if (!env.MAIL_OUTBOX) throw new Error('PUBLIC_URL is not set, so a sign-in link has nowhere to point');
    return `http://localhost:${env.PORT ?? 5000}`;
  }
  let site;
  try {
    site = new URL(stated);
  } catch {
    throw new Error('PUBLIC_URL is not an address');
  }
  if (site.protocol !== 'https:' && !(site.protocol === 'http:' && db.isLocal(site.hostname))) {
    throw new Error('PUBLIC_URL has to be https');
  }
  return site.origin;
}

/**
 * Turn accounts on, if this deployment asks for them.
 *
 * Asking is setting DATABASE_URL. Everything else accounts need is then
 * required, and what is missing is said by name and stops the process: the
 * alternative is a sign-in form that takes an address and sends nothing.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{forgotten?: (roomId: string) => void, tidySoonMs?: number}} [options]
 *   `forgotten` is told of each interview deleted here for being kept as
 *   long as one is, so that a process still holding it lets go. `tidySoonMs`
 *   is how long after starting the first tidying is; the tests do not wait.
 * @returns {Promise<boolean>} whether there are accounts
 */
async function start(env = process.env, { forgotten = () => {}, tidySoonMs = TIDY_SOON_MS } = {}) {
  if (!env.DATABASE_URL) return false;
  const site = siteOf(env);
  const mail = mailer.configure(env);
  vault.use(env);
  await db.connect(env.DATABASE_URL, { ca: env.DATABASE_CA });
  // Started again without being stopped: the timers of the time before are not left running.
  clearInterval(tidying);
  clearTimeout(tidyingSoon);
  running = { site, mail, forgotten };
  // Never awaited, and never thrown from: tidying that fails is tried again
  // in an hour, and is no reason for the site not to start.
  const tidyQuietly = () => tidy().catch((error) => console.warn('[accounts] tidying failed:', error.message));
  tidying = setInterval(tidyQuietly, TIDY_EVERY_MS);
  tidyingSoon = setTimeout(tidyQuietly, tidySoonMs);
  // Not a reason to keep the process alive.
  tidying.unref();
  tidyingSoon.unref();
  console.log(`👤 Accounts: on (sign-in links are ${mail.how})`);
  return true;
}

async function stop() {
  clearInterval(tidying);
  clearTimeout(tidyingSoon);
  tidying = null;
  tidyingSoon = null;
  running = null;
  vault.forget();
  await db.close();
}

/**
 * A new link for this address, or null if it has been sent as many as it may
 * be. Whoever asked is not to be told which: see `account-routes.js`.
 *
 * @param {string} email  as `address` returned it
 * @returns {Promise<string|null>} the token, which is kept nowhere but in the link
 */
function mintLink(email) {
  const mailbox = countedAs(email);
  return db.transaction(async (client) => {
    // One request at a time for a mailbox, so two at once cannot both be the last allowed.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [mailbox]);
    const { rows } = await client.query(
      `SELECT count(*) FILTER (WHERE counted_as = $1 AND created_at > now() - make_interval(mins => $2)) AS lately,
              count(*) FILTER (WHERE counted_as = $1) AS today,
              count(*) AS everybody
         FROM sign_in_links
        WHERE created_at > now() - interval '1 day'`,
      [mailbox, LINK_MINUTES]
    );
    if (Number(rows[0].everybody) >= LINKS_A_DAY_FOR_EVERYBODY) {
      console.warn('[accounts] the site has sent as many sign-in links as it may in a day');
      return null;
    }
    if (Number(rows[0].lately) >= LINKS_AT_ONCE || Number(rows[0].today) >= LINKS_A_DAY) return null;

    const token = newToken();
    await client.query(
      `INSERT INTO sign_in_links (token_hash, email, counted_as, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
      [digest(token), email, mailbox, LINK_MINUTES]
    );
    return token;
  });
}

/**
 * Send this address a link to sign in with, and wait until it has gone.
 * Resolves the same way whether one was sent or the address has had its
 * share. Throws when the mail could not be sent.
 *
 * @param {string} email  as `address` returned it
 */
async function sendLink(email) {
  const token = await mintLink(email);
  if (token) await deliver(email, token);
}

/**
 * Mail a link that `mintLink` made. Throws when it could not be sent, having
 * taken the link back.
 */
async function deliver(email, token) {
  const link = `${running.site}/sign-in#token=${token}`;
  const host = new URL(running.site).host;
  try {
    await running.mail.send({
      to: email,
      subject: `Your sign-in link for ${host}`,
      // The link and nothing else: no name, no interview, nothing that is
      // worth reading to somebody who should not have this message.
      text: [
        `Open this link to sign in to ${host}. It works once, and for ${LINK_MINUTES} minutes.`,
        '',
        link,
        '',
        'If you did not ask for it, ignore this message. Nobody can sign in without the link.',
      ].join('\n'),
      html: [
        `<p>Open this link to sign in to ${host}. It works once, and for ${LINK_MINUTES} minutes.</p>`,
        `<p><a href="${link}">Sign in</a></p>`,
        '<p>If you did not ask for it, ignore this message. Nobody can sign in without the link.</p>',
      ].join('\n'),
    });
  } catch (error) {
    // Not sent, so not counted against the address, and not left to be used.
    await db.query('DELETE FROM sign_in_links WHERE token_hash = $1', [digest(token)]).catch(() => {});
    throw error;
  }
}

/**
 * The address a link would sign in, without using it, or null if the link is
 * not one that works. For showing somebody whose link they are about to use:
 * a link is a thing that can be sent to the wrong person on purpose.
 *
 * @returns {Promise<string|null>}
 */
async function linkIsFor(token) {
  if (!running || !isToken(token)) return null;
  const { rows } = await db.query(
    'SELECT email FROM sign_in_links WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()',
    [digest(token)]
  );
  return rows[0]?.email ?? null;
}

/** `redeemLink`, inside a transaction somebody else began. */
async function redeem(client, token) {
  const link = await client.query('SELECT email FROM sign_in_links WHERE token_hash = $1', [digest(token)]);
  if (link.rowCount === 0) return null;
  const { email } = link.rows[0];
  // One at a time for an address. Two links for it used at once would each
  // mark their own and then wait for the other's, for ever.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 2))', [email]);
  // Used and checked in one statement, so the same link offered twice at once works once.
  const used = await client.query(
    `UPDATE sign_in_links SET used_at = now()
      WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
    [digest(token)]
  );
  if (used.rowCount === 0) return null;
  await client.query('UPDATE sign_in_links SET used_at = now() WHERE email = $1 AND used_at IS NULL', [email]);
  const { rows } = await client.query(
    `INSERT INTO accounts (id, email) VALUES ($1, $2)
     ON CONFLICT (email) DO UPDATE SET signed_in_at = now()
     RETURNING id, email`,
    [crypto.randomUUID(), email]
  );
  return rows[0];
}

/**
 * Use a link. The account it signs in, made now if this is its first time,
 * or null if the link is not one that works: never issued, used, or expired.
 *
 * @returns {Promise<{id: string, email: string}|null>}
 */
async function redeemLink(token) {
  if (!isToken(token)) return null;
  return db.transaction((client) => redeem(client, token));
}

/**
 * Sign in with a link: use it, end the session the browser had, begin a new
 * one. All of it or none, so a link is never spent on a sign-in that did not
 * happen.
 *
 * @param {string} token
 * @param {string} [replacing]  the session token the browser arrived with, if any
 * @returns {Promise<{account: {id: string, email: string}, session: string}|null>}
 */
async function signIn(token, replacing) {
  if (!isToken(token)) return null;
  return db.transaction(async (client) => {
    const account = await redeem(client, token);
    if (!account) return null;
    // Whatever session this browser had is over: a sign-in never carries on an earlier one.
    if (isToken(replacing)) await client.query('DELETE FROM sessions WHERE token_hash = $1', [digest(replacing)]);
    return { account, session: await startSession(account.id, client) };
  });
}

/** Begin a session for an account. @returns {Promise<string>} the token for its cookie */
async function startSession(accountId, client = db) {
  const token = newToken();
  await client.query('INSERT INTO sessions (token_hash, account_id) VALUES ($1, $2)', [digest(token), accountId]);
  return token;
}

/**
 * Whose session this is, or null if it is nobody's: never begun, ended, or
 * left too long. Asking counts as using it.
 *
 * @returns {Promise<{id: string, email: string}|null>}
 */
async function accountOf(token) {
  if (!running || !isToken(token)) return null;
  const { rows } = await db.query(
    `WITH live AS (
       SELECT s.token_hash, s.seen_at, a.id, a.email
         FROM sessions s JOIN accounts a ON a.id = s.account_id
        WHERE s.token_hash = $1
          AND s.seen_at > now() - make_interval(mins => $2)
          AND s.created_at > now() - make_interval(hours => $3)
     ), seen AS (
       UPDATE sessions SET seen_at = now()
        WHERE token_hash IN (SELECT token_hash FROM live WHERE seen_at < now() - make_interval(secs => $4))
     )
     SELECT id, email FROM live`,
    [digest(token), SESSION_IDLE_MINUTES, SESSION_HOURS, SEEN_WRITE_SECONDS]
  );
  return rows[0] ?? null;
}

/** End a session. Whatever the token was, it is not one afterwards. */
async function endSession(token) {
  if (!running || !isToken(token)) return;
  await db.query('DELETE FROM sessions WHERE token_hash = $1', [digest(token)]);
}

/**
 * Remove an account, its sessions, what it keeps, and any link on its way to it.
 *
 * @returns {Promise<string[]>} the interviews that went with it, for whoever else is holding them
 */
function remove(accountId) {
  return db.transaction(async (client) => {
    // Held first, so that no interview can be added to the account while its are being counted out.
    await client.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
    const kept = await client.query('DELETE FROM interviews WHERE owner_id = $1 RETURNING room_id', [accountId]);
    const { rows } = await client.query('DELETE FROM accounts WHERE id = $1 RETURNING email', [accountId]);
    if (rows[0]) await client.query('DELETE FROM sign_in_links WHERE email = $1', [rows[0].email]);
    return kept.rows.map((row) => row.room_id);
  });
}

/**
 * Delete what has expired. Nothing depends on this having run: what is
 * expired is refused where it is read.
 *
 * @returns {Promise<string[]>} the interviews deleted, which `start` was told who to tell about
 */
async function tidy() {
  await db.query(`DELETE FROM sign_in_links WHERE created_at < now() - interval '1 day'`);
  await db.query(
    `DELETE FROM sessions
      WHERE seen_at < now() - make_interval(mins => $1) OR created_at < now() - make_interval(hours => $2)`,
    [SESSION_IDLE_MINUTES, SESSION_HOURS]
  );
  // Before the accounts, whose interviews would otherwise go with them unnamed.
  const gone = await keptInterviews.tidy(ACCOUNT_DAYS);
  // Told now, and not after the next statement: if that one fails, these are deleted all the same.
  gone.forEach((roomId) => running?.forgotten(roomId));
  await db.query('DELETE FROM accounts WHERE signed_in_at < now() - make_interval(days => $1)', [ACCOUNT_DAYS]);
  return gone;
}

module.exports = {
  start,
  stop,
  address,
  mintLink,
  deliver,
  sendLink,
  linkIsFor,
  redeemLink,
  signIn,
  startSession,
  accountOf,
  endSession,
  remove,
  tidy,
  LINK_MINUTES,
  LINKS_AT_ONCE,
  LINKS_A_DAY,
  SESSION_IDLE_MINUTES,
  SESSION_HOURS,
  ACCOUNT_DAYS,
  get on() {
    return running !== null;
  },
};
