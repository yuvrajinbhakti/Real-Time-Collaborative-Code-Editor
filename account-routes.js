/**
 * Signing in and out, over HTTP.
 *
 * In its own module for the reason `interview-routes.js` gives: there are two
 * servers. Where there are no accounts, every route here but the one that
 * says so answers as an address nothing is at.
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const accounts = require('./accounts');
const hostCookie = require('./host-cookie');
const session = require('./session');
const keptInterviews = require('./kept-interviews');
const interviewRoutes = require('./interview-routes');
const { callerKey } = require('./address-key');

const QUARTER_HOUR_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A caller is an address, or for IPv6 the /64 it is in: see `address-key.js`. */
const limited = (max, message, windowMs = QUARTER_HOUR_MS) =>
  rateLimit({ windowMs, max, standardHeaders: true, legacyHeaders: false, keyGenerator: callerKey, message: message && { message } });

/*
 * Per caller, or for the whole site where the server cannot tell callers
 * apart; see `interview-routes.js`. These stop a loop. What stops one mailbox
 * being sent link after link is counted per mailbox, in `accounts.js`.
 */
const TOO_MANY_LINKS = 'Too many sign-in links asked for. Try again later.';
const asking = limited(30, TOO_MANY_LINKS);
/*
 * And in a day. Thirty every quarter of an hour is 2,880 a day, which is
 * more than the 2,000 links the whole site sends in one (`accounts.js`): one
 * caller, asking for a link for a new address each time, could use up
 * everybody's, and nobody could sign in until the next day. A tenth of the
 * site's is far more than anybody signing in needs, and leaves the other
 * nine for everybody else.
 */
const LINKS_ASKED_A_DAY = 200;
const askingToday = limited(LINKS_ASKED_A_DAY, TOO_MANY_LINKS, DAY_MS);
const finishing = limited(120, 'Too many attempts to sign in. Try again later.');
const deleting = limited(20, 'Too many attempts. Try again later.');
const reading = limited(600, undefined, 60 * 1000);

/*
 * An address or a token, and nothing else, so nothing larger is read. The
 * server's own reader takes far more, and has to be told to leave these
 * alone: see `readsOwnBody`.
 */
const smallBody = express.json({ limit: '4kb' });
// In any case, as Express matches the routes: see the same test in `interview-routes.js`.
const readsOwnBody = (req) => req.method === 'POST' && /^\/api\/sign-in(\/|$)/i.test(req.path);

const NO_ACCOUNTS = 'Signing in is not set up here.';
const NOT_FROM_HERE = 'That request did not come from this site.';
const TRY_LATER = 'That could not be done just now. Try again shortly.';
const LINK_IS_NO_GOOD = 'This link has expired or has already been used. Ask for a new one.';

/** Refuse, and answer false, unless there are accounts and the request came from this site's own pages. */
function mayChange(req, res) {
  if (!accounts.on) {
    res.status(404).json({ message: NO_ACCOUNTS });
    return false;
  }
  // The cookie is SameSite=Strict; this is the same rule for a browser that does not apply it.
  if (!hostCookie.fromThisSite(req.headers)) {
    res.status(403).json({ message: NOT_FROM_HERE });
    return false;
  }
  return true;
}

const failed = (res, what, error) => {
  console.error(`[accounts] ${what} failed:`, error.message);
  res.status(503).json({ message: TRY_LATER });
};

function attach(app) {
  // Who the page is signed in as, and whether signing in is offered at all.
  app.get('/api/account', reading, async (req, res) => {
    try {
      const account = await session.account(req, res);
      res.json({ enabled: accounts.on, account: account ? { email: account.email } : null });
    } catch (error) {
      failed(res, 'reading the account', error);
    }
  });

  app.post('/api/sign-in', asking, askingToday, smallBody, async (req, res) => {
    try {
      if (!mayChange(req, res)) return;
      const email = accounts.address(req.body?.email);
      if (!email) {
        res.status(400).json({ message: 'That is not an email address.' });
        return;
      }
      const token = await accounts.mintLink(email);
      /*
       * Answered now, the same way, whether a link is on its way or the
       * address has had its share: telling the two apart tells anybody who
       * asks that somebody has been signing in with that address. So the mail
       * is not waited for either. How long the answer took, and whether the
       * provider was having a bad minute, would say the same thing.
       */
      res.status(202).json({ minutes: accounts.LINK_MINUTES, atOnce: accounts.LINKS_AT_ONCE });
      if (token) {
        accounts.deliver(email, token).catch((error) => console.error('[accounts] sending a sign-in link failed:', error.message));
      }
    } catch (error) {
      failed(res, 'sending a sign-in link', error);
    }
  });

  /*
   * Whose link this is, without using it. The page shows the address before
   * it offers the button: a link can be sent to somebody it was not made
   * for, and pressing the button would sign them in to the sender's account.
   * It tells the holder of a link nothing the link would not.
   */
  app.post('/api/sign-in/check', finishing, smallBody, async (req, res) => {
    try {
      if (!mayChange(req, res)) return;
      const email = await accounts.linkIsFor(req.body?.token);
      if (!email) {
        res.status(400).json({ message: LINK_IS_NO_GOOD });
        return;
      }
      res.json({ email });
    } catch (error) {
      failed(res, 'checking a sign-in link', error);
    }
  });

  /*
   * The link in the email opens a page, and the page sends what was in the
   * link here, in the body of a POST. So the token is never in an address
   * this server is asked for, which is where logs and proxies keep things,
   * and a mail scanner that fetches every link in a message has not used it.
   */
  app.post('/api/sign-in/finish', finishing, smallBody, async (req, res) => {
    try {
      if (!mayChange(req, res)) return;
      const signedIn = await accounts.signIn(req.body?.token, session.tokenIn(req.headers.cookie));
      if (!signedIn) {
        res.status(400).json({ message: LINK_IS_NO_GOOD });
        return;
      }
      session.begin(res, signedIn.session);
      res.json({ account: { email: signedIn.account.email } });
    } catch (error) {
      failed(res, 'signing in', error);
    }
  });

  app.post('/api/sign-out', reading, async (req, res) => {
    if (!mayChange(req, res)) return;
    // The browser is signed out whatever happens next. Where the database
    // cannot be told, its record of the session lapses within the hour, and
    // the only copy of what would have used it has just been thrown away.
    session.end(res);
    await accounts
      .endSession(session.tokenIn(req.headers.cookie))
      .catch((error) => console.error('[accounts] ending a session failed:', error.message));
    res.status(204).end();
  });

  app.delete('/api/account', deleting, async (req, res) => {
    try {
      if (!mayChange(req, res)) return;
      const account = await accounts.accountOf(session.tokenIn(req.headers.cookie));
      if (!account) {
        res.status(401).json({ message: 'Sign in first.' });
        return;
      }
      // Redis first, then the database, then this process, for the reason
      // `interview-routes.js` gives where it deletes one.
      const kept = await keptInterviews.list(account.id);
      await Promise.all(kept.map(({ roomId }) => interviewRoutes.unstore(roomId)));
      const gone = await accounts.remove(account.id);
      gone.forEach(interviewRoutes.forgetHere);
      // One kept between the list being read and the account going was not in the list.
      await Promise.all(gone.filter((roomId) => !kept.some((one) => one.roomId === roomId)).map(interviewRoutes.unstore)).catch((error) =>
        console.warn('[accounts] an old copy was not deleted:', error.message)
      );
      session.end(res);
      res.status(204).end();
    } catch (error) {
      failed(res, 'deleting an account', error);
    }
  });
}

module.exports = { attach, readsOwnBody, askingToday, LINKS_ASKED_A_DAY };
