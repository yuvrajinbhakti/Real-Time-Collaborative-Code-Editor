/**
 * How many sockets one caller may hold open at once.
 *
 * Everything a socket may do is rationed, and every ration is the socket's
 * own: so many edits, so many joins, each begun again by connecting again.
 * Nothing counted the sockets. One program could open thousands, each with a
 * full allowance, and an edit to a full document costs the server half a
 * millisecond: thirty of them typing as fast as they are allowed is all the
 * processor there is.
 *
 * A caller is an address, as `address-key.js` reads one, and the address is
 * the one Express would give for the request: the browser's, behind however
 * many proxies the deployment says to trust, and not the proxy's, which is
 * everybody's.
 *
 * Counted when Engine.IO has a connection and uncounted when it closes,
 * whatever the transport and however it ended. Not when the handshake is
 * allowed: one that is allowed and then fails for a reason of its own would
 * be counted and never uncounted, and a caller's allowance would leak away.
 * Asked at the handshake all the same, so that a caller with too many is
 * turned away before it costs a connection.
 */

const express = require('express');
const { addressKey } = require('./address-key');
const { MAX_SOCKETS_PER_CALLER } = require('./src/limits');

// Express's own reading of whose request it is, which goes by the `trust
// proxy` the app was given. Borrowed, so there is one such reading and not
// two that agree until the setting changes.
const ipAsExpressReadsIt = Object.getOwnPropertyDescriptor(express.request, 'ip').get;

/**
 * The address a handshake came from, as `req.ip` would have it for a
 * request to `app`. A handshake is a plain request that Express never saw.
 *
 * @param {import('express').Express} app
 * @returns {(req: import('http').IncomingMessage) => string|undefined}
 */
const addressFor = (app) => (req) => ipAsExpressReadsIt.call(Object.create(req, { app: { value: app } }));

/**
 * @param {(req: import('http').IncomingMessage) => unknown} addressOf
 * @param {{most?: number, believed?: () => boolean}} [options] `believed` says
 *   whether a caller is, for now, somebody: see proxy-hops.js. While it is
 *   not, sockets are counted as ever and nobody is turned away for the count.
 */
function callers(addressOf, { most = MAX_SOCKETS_PER_CALLER, believed = () => true } = {}) {
  /** caller -> how many sockets it has open. Only callers that have any. */
  const open = new Map();
  const callerOf = (req) => addressKey(addressOf(req));

  /** Whether whoever sent this handshake may have one more socket. */
  const mayOpen = (req) => !believed() || (open.get(callerOf(req)) ?? 0) < most;

  /** Count the sockets of this Socket.IO server from here on. */
  function watch(io) {
    io.engine.on('connection', (connection) => {
      const caller = callerOf(connection.request);
      const now = (open.get(caller) ?? 0) + 1;
      open.set(caller, now);
      connection.once('close', () => {
        const left = open.get(caller) - 1;
        if (left > 0) open.set(caller, left);
        else open.delete(caller);
      });
      // Several handshakes allowed in the same moment, each before the others were counted.
      if (now > most && believed()) connection.close();
    });
  }

  return { mayOpen, watch, callerOf, counts: open };
}

module.exports = { callers, addressFor };
