/**
 * The cookie that says a browser is signed in, and whose account it is.
 *
 * The same kind of cookie as the one that makes a browser a host, for the
 * same reasons (see `host-cookie.js`): the page cannot read it, no other
 * site can cause it to be sent, and it is only ever sent encrypted. It
 * expires in the browser an hour after it was last used, as the session does
 * on the server, and is sent again with a new expiry each time it is. The
 * day a session may last in all is the server's to enforce; the cookie does
 * not know when it began.
 *
 * `__Host-` in the name is an instruction to the browser: take this cookie
 * only from this host, over an encrypted connection, for every path. Without
 * it, another site under the same parent domain could set a cookie of the
 * same name for this one, and sign a visitor in to an account of its choosing.
 */

const accounts = require('./accounts');
const hostCookie = require('./host-cookie');

const NAME = '__Host-ivs';

const WHERE = { httpOnly: true, secure: true, sameSite: 'strict', path: '/' };

/** The session token in a Cookie header, or undefined. */
const tokenIn = (header) => hostCookie.valueOf(header, NAME);

/** Sign this browser in: `token` is what `accounts.startSession` returned. */
function begin(res, token) {
  res.cookie(NAME, token, { ...WHERE, expires: new Date(Date.now() + accounts.SESSION_IDLE_MINUTES * 60 * 1000) });
}

function end(res) {
  res.clearCookie(NAME, WHERE);
}

/**
 * The account this request is signed in to, or null.
 *
 * Throws when the database could not be asked. "Not signed in" would be the
 * wrong answer to give then: the page would show somebody their interviews
 * are gone.
 *
 * @returns {Promise<{id: string, email: string}|null>}
 */
async function account(req, res) {
  if (!accounts.on) return null;
  const token = tokenIn(req.headers.cookie);
  const found = await accounts.accountOf(token);
  if (found) begin(res, token);
  return found;
}

/**
 * The same for a socket, which has only the headers it connected with and
 * nowhere to send a cookie back to. Only for a connection this site's own
 * pages made.
 */
async function accountOfHandshake(headers) {
  if (!accounts.on || !hostCookie.fromThisSite(headers)) return null;
  return accounts.accountOf(tokenIn(headers.cookie));
}

module.exports = { NAME, tokenIn, begin, end, account, accountOfHandshake };
