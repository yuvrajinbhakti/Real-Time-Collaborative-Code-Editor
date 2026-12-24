/**
 * How many sockets one caller may hold open at once: who is counted as one
 * caller, and that the count comes back down.
 *
 * Run with `npm run test:server`. A real HTTP server and real Socket.IO
 * clients, because what is being checked is what Engine.IO does with a
 * handshake that is refused and a connection that ends.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { io: connect } = require('socket.io-client');
const { callers, addressFor } = require('./socket-callers');

const MOST = 3;

/** A server that trusts `hops` proxies and takes `MOST` sockets from a caller. */
async function start(t, hops) {
  const app = express();
  app.set('trust proxy', hops);
  let asked = null;
  app.get('/ip', (req, res) => res.json({ ip: req.ip }));
  const server = http.createServer(app);
  const limit = callers(addressFor(app), { most: MOST });
  const io = new Server(server, {
    allowRequest: (req, decide) => {
      asked = addressFor(app)(req);
      decide(null, limit.mayOpen(req));
    },
  });
  limit.watch(io);
  await new Promise((resolve) => server.listen(0, resolve));
  const sockets = [];
  t.after(() => {
    for (const socket of sockets) socket.close();
    io.close();
  });
  const base = `http://localhost:${server.address().port}`;

  /** Open a socket, saying it was forwarded for `forwardedFor`; resolves with it, or with why not. */
  const open = (forwardedFor, transports = ['websocket']) =>
    new Promise((resolve, reject) => {
      const socket = connect(base, {
        transports,
        reconnection: false,
        forceNew: true,
        extraHeaders: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
      });
      sockets.push(socket);
      const gaveUp = setTimeout(() => reject(new Error('the server did not answer a handshake')), 5000);
      const answered = (answer) => {
        clearTimeout(gaveUp);
        resolve(answer);
      };
      socket.once('connect', () => answered(socket));
      socket.once('connect_error', (error) => answered({ refused: error.message }));
    });

  return { base, limit, io, open, asked: () => asked };
}

const settled = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));

test('a caller is the address Express would give, behind the proxies it was told to trust', async (t) => {
  const { base, open, asked, limit } = await start(t, 1);
  const forwarded = '203.0.113.7, 198.51.100.9';

  const { ip } = await (await fetch(`${base}/ip`, { headers: { 'x-forwarded-for': forwarded } })).json();
  assert.equal(ip, '198.51.100.9');
  const socket = await open(forwarded);
  assert.ok(socket.connected);
  assert.equal(asked(), ip);
  assert.deepEqual([...limit.counts], [['198.51.100.9', 1]]);
});

test('with no proxy trusted, what a request says it was forwarded for is not believed', async (t) => {
  const { open, limit } = await start(t, 0);
  for (let i = 0; i < MOST; i++) assert.ok((await open(`203.0.113.${i}`)).connected);
  // A different address claimed each time, and still the same caller.
  assert.equal(limit.counts.size, 1);
  assert.equal(typeof (await open('203.0.113.99')).refused, 'string');
});

test('one caller is held to so many sockets, another is not held to the first one’s', async (t) => {
  const { open, limit } = await start(t, 1);
  const mine = [];
  for (let i = 0; i < MOST; i++) mine.push(await open('203.0.113.7'));
  assert.ok(mine.every((socket) => socket.connected));

  const refused = await open('203.0.113.7');
  assert.equal(typeof refused.refused, 'string', 'a socket past the limit was let in');
  // By whichever transport it asks.
  assert.equal(typeof (await open('203.0.113.7', ['polling'])).refused, 'string');
  // Every address in one IPv6 /64 is the same caller.
  for (let i = 0; i < MOST; i++) assert.ok((await open(`2001:db8:0:1::${i + 1}`)).connected);
  assert.equal(typeof (await open('2001:db8:0:1:ffff::9')).refused, 'string');
  // And somebody else altogether is not turned away.
  assert.ok((await open('198.51.100.20')).connected);
  assert.equal(limit.counts.get('203.0.113.7'), MOST);
});

test('a socket that closes is one fewer, and a caller with none is not remembered', async (t) => {
  const { open, limit } = await start(t, 1);
  const mine = [];
  for (let i = 0; i < MOST; i++) mine.push(await open('203.0.113.7'));
  // Refused handshakes leave nothing behind, however many there are.
  for (let i = 0; i < 5; i++) await open('203.0.113.7');
  assert.equal(limit.counts.get('203.0.113.7'), MOST);

  mine[0].close();
  await settled();
  assert.equal(limit.counts.get('203.0.113.7'), MOST - 1);
  assert.ok((await open('203.0.113.7')).connected);

  for (const socket of mine) socket.close();
  await settled();
  assert.equal(limit.counts.get('203.0.113.7'), 1);
});

test('the server ending a connection uncounts it too', async (t) => {
  const { open, limit, io } = await start(t, 1);
  const socket = await open('203.0.113.7');
  await open('203.0.113.7', ['polling']);
  assert.equal(limit.counts.get('203.0.113.7'), 2);
  const gone = new Promise((resolve) => socket.once('disconnect', resolve));
  io.disconnectSockets(true);
  await gone;
  await settled();
  assert.equal(limit.counts.size, 0);
});
