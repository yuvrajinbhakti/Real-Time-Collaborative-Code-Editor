/**
 * The cookie that makes a browser the host of an interview.
 *
 * One per interview, named after it, holding the secret `interviews.create()`
 * minted. Both the HTTP routes and the socket handshake read it, so the name
 * and the parsing live here rather than in either.
 *
 * HttpOnly, because nothing in the page needs to read it and a script that
 * could read it could become the host. SameSite=Strict, so no other site can
 * cause it to be sent, including on a WebSocket handshake. Secure always:
 * browsers accept that on http://localhost, so development needs no exception.
 */

const { HOST_IDLE_MS } = require('./interviews');

const name = (roomId) => `ivh_${roomId}`;

function options() {
  return {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: '/',
    expires: new Date(Date.now() + HOST_IDLE_MS),
  };
}

/**
 * Have the browser drop the cookie, in place of anything this response was
 * going to set it to: two Set-Cookie headers for one name leave it to the
 * browser which wins.
 */
function clear(res, roomId) {
  const mine = `${name(roomId)}=`;
  const others = [].concat(res.getHeader('Set-Cookie') ?? []).filter((cookie) => !String(cookie).startsWith(mine));
  if (others.length > 0) res.setHeader('Set-Cookie', others);
  else res.removeHeader('Set-Cookie');
  const { expires, ...where } = options();
  res.clearCookie(name(roomId), where);
}

/** What the cookie called `wanted` holds in a Cookie header, or undefined. */
function valueOf(header, wanted) {
  if (typeof header !== 'string') return undefined;
  for (const pair of header.split(';')) {
    const at = pair.indexOf('=');
    if (at !== -1 && pair.slice(0, at).trim() === wanted) return pair.slice(at + 1).trim();
  }
  return undefined;
}

/** The host secret for `roomId` in a Cookie header, or undefined. */
const read = (header, roomId) => (typeof roomId === 'string' ? valueOf(header, name(roomId)) : undefined);

/**
 * Whether a request or handshake with these headers was made by this site's
 * own pages.
 *
 * SameSite=Strict already keeps the cookie off requests another site causes.
 * This is the same rule enforced here as well, for the browser that does not
 * apply it. No Origin header at all is something a browser's own navigation
 * sends and a script on another site cannot arrange, so it passes.
 */
function fromThisSite({ origin, host }) {
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

module.exports = { name, options, clear, read, valueOf, fromThisSite };
