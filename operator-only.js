/**
 * What only whoever runs this may read.
 *
 * `/metrics` and `/health/detailed` were answered to anybody: how many
 * interviews are open, how long each has run and how much is typed in it, how
 * much memory is left, which version of what is running. None of it is a
 * password, and all of it is what somebody choosing when and where to lean
 * on the server would ask for first.
 *
 * So they answer to a token, sent as `Authorization: Bearer <token>`, which
 * is how a Prometheus scraper sends one. The token is the deployment's
 * (METRICS_TOKEN) and there is no other: with none set these addresses are
 * not there at all, which is the safe thing for a setting to mean when it has
 * been forgotten. One too short to be a secret counts as none, for the same
 * reason; the server says so as it starts.
 */

const crypto = require('node:crypto');

/** Shorter than this can be found by trying. */
const SHORTEST_TOKEN = 16;

const usable = (token) => typeof token === 'string' && token.length >= SHORTEST_TOKEN;

// Compared as digests: the same length whatever was sent, which is what a
// comparison that takes the same time for every answer needs, and nothing
// about the token's own length is given away by how long a refusal took.
const digest = (text) => crypto.createHash('sha256').update(text).digest();

/**
 * Middleware that lets a request through only with the token.
 *
 * @param {string|undefined} token what the deployment set, if it set one
 */
function operatorOnly(token) {
  const expected = usable(token) ? digest(token) : null;
  return function forTheOperator(req, res, next) {
    res.set('Cache-Control', 'no-store');
    if (!expected) {
      res.status(404).type('text/plain').send('Not found\n');
      return;
    }
    const sent = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (sent === undefined || !crypto.timingSafeEqual(digest(sent), expected)) {
      res.status(401).set('WWW-Authenticate', 'Bearer').type('text/plain').send('Unauthorized\n');
      return;
    }
    next();
  };
}

module.exports = { operatorOnly, usable, SHORTEST_TOKEN };
