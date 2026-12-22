/**
 * The interview layer, end to end: a real HTTP server, real Socket.IO clients.
 *
 * Run with `npm run test:server`. The editing protocol has its own harnesses
 * (`test-convergence.mjs`, `chaos/`); this covers what sits around the text:
 * who is the host, which language the room is in, and whose output everybody
 * is looking at.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { io: connect } = require('socket.io-client');

const ACTIONS = require('./src/Actions');
const { LANGUAGES } = require('./src/languages');
const collabSocket = require('./collab-socket');
const interviewRoutes = require('./interview-routes');
const otRooms = require('./ot-rooms');

let server;
let base;
const sockets = [];

test.before(async () => {
  const app = express();
  interviewRoutes.attach(app);
  server = http.createServer(app);
  collabSocket.attach(new Server(server));
  await otRooms.init();
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://localhost:${server.address().port}`;
});

test.after(() => {
  for (const socket of sockets) socket.close();
  server.close();
});

async function createInterview() {
  const response = await fetch(`${base}/api/interviews`, { method: 'POST' });
  const setCookie = response.headers.get('set-cookie');
  const { roomId } = await response.json();
  return { response, roomId, setCookie, cookie: setCookie.split(';')[0] };
}

const once = (socket, event) => new Promise((resolve) => socket.once(event, resolve));
const quiet = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

/** Join a room and resolve with the socket and the JOINED it was sent. */
async function join(roomId, username, headers = {}) {
  const socket = connect(base, { transports: ['websocket'], reconnection: false, extraHeaders: headers });
  sockets.push(socket);
  await once(socket, 'connect');
  const joined = once(socket, ACTIONS.JOINED);
  socket.emit(ACTIONS.JOIN, { roomId, username });
  return { socket, joined: await joined };
}

const roleOf = (joined, socket) => joined.clients.find((c) => c.socketId === socket.id)?.role;

test('creating an interview hands the secret to the browser as a locked-down cookie, and only there', async () => {
  const { response, roomId, setCookie } = await createInterview();

  assert.equal(response.status, 201);
  assert.match(roomId, /^[0-9a-f-]{36}$/);
  for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Expires=']) {
    assert.ok(setCookie.includes(attribute), `the cookie is missing ${attribute}`);
  }
  const secret = setCookie.split(';')[0].split('=')[1];
  assert.ok(!JSON.stringify({ roomId }).includes(secret));
});

test('asking about an interview says whether you are its host', async () => {
  const { roomId, cookie } = await createInterview();

  const asHost = await fetch(`${base}/api/interviews/${roomId}`, { headers: { cookie } });
  assert.deepEqual(await asHost.json(), { roomId, language: 'javascript', role: 'host' });
  assert.ok(asHost.headers.get('set-cookie')?.includes('Expires='), 'the cookie was not renewed');

  const asGuest = await fetch(`${base}/api/interviews/${roomId}`);
  assert.equal((await asGuest.json()).role, 'guest');
  assert.equal(asGuest.headers.get('set-cookie'), null);

  const missing = await fetch(`${base}/api/interviews/3e0d9c1e-5d0b-4c53-9d3b-0f3a1c2b4d5e`);
  assert.equal(missing.status, 404);
});

test('in the room, the creator is the host and everybody else is a guest', async () => {
  const { roomId, cookie } = await createInterview();

  const host = await join(roomId, 'priya', { cookie });
  assert.equal(roleOf(host.joined, host.socket), 'host');

  const seenByHost = once(host.socket, ACTIONS.JOINED);
  const guest = await join(roomId, 'sam');
  assert.equal(roleOf(guest.joined, guest.socket), 'guest');
  assert.equal(roleOf(guest.joined, host.socket), 'host');
  assert.equal(roleOf(await seenByHost, guest.socket), 'guest');
});

test('the cookie does not count when another site opened the connection', async () => {
  const { roomId, cookie } = await createInterview();
  const { socket, joined } = await join(roomId, 'mallory', { cookie, origin: 'https://evil.example' });
  assert.equal(roleOf(joined, socket), 'guest');
});

test('a language change reaches everyone, and whoever joins later', async () => {
  const { roomId } = await createInterview();
  const a = await join(roomId, 'priya');
  const b = await join(roomId, 'sam');
  assert.equal(b.joined.language, 'javascript');

  const heardByA = once(a.socket, ACTIONS.LANGUAGE);
  const heardByB = once(b.socket, ACTIONS.LANGUAGE);
  b.socket.emit(ACTIONS.LANGUAGE, { roomId, language: 'python' });
  assert.deepEqual(await heardByA, { language: 'python', by: 'sam' });
  assert.deepEqual(await heardByB, { language: 'python', by: 'sam' });

  const late = await join(roomId, 'lee');
  assert.equal(late.joined.language, 'python');
});

test('a language nobody offers, or a change from outside the room, is ignored', async () => {
  const { roomId } = await createInterview();
  const inside = await join(roomId, 'priya');
  const outside = await join('some-other-room', 'mallory');

  let heard = 0;
  inside.socket.on(ACTIONS.LANGUAGE, () => heard++);
  inside.socket.emit(ACTIONS.LANGUAGE, { roomId, language: 'cobol' });
  outside.socket.emit(ACTIONS.LANGUAGE, { roomId, language: 'go' });
  await quiet();

  assert.equal(heard, 0);
  assert.equal((await join(roomId, 'lee')).joined.language, 'javascript');
});

test('a run is shown to everyone else, labelled by the server, and kept for late joiners', async () => {
  const { roomId } = await createInterview();
  const a = await join(roomId, 'priya');
  const b = await join(roomId, 'sam');

  const started = once(a.socket, ACTIONS.RUN_STARTED);
  b.socket.emit(ACTIONS.RUN_STARTED, { roomId, by: 'somebody else' });
  assert.deepEqual(await started, { by: 'sam' });

  await quiet(300);
  const result = once(a.socket, ACTIONS.RUN_RESULT);
  b.socket.emit(ACTIONS.RUN_RESULT, {
    roomId,
    result: { language: 'javascript', status: 'ok', output: 'hello\n', durationMs: 12.4, by: 'priya' },
  });
  const seen = await result;
  assert.equal(seen.by, 'sam');
  assert.equal(seen.output, 'hello\n');
  assert.equal(seen.status, 'ok');
  assert.equal(seen.durationMs, 12);
  assert.equal(seen.truncated, false);

  const late = await join(roomId, 'lee');
  assert.equal(late.joined.lastRun.output, 'hello\n');
});

test('run output is cut to a size a room can be sent, and junk is dropped', async () => {
  const { roomId } = await createInterview();
  const a = await join(roomId, 'priya');
  const b = await join(roomId, 'sam');

  const results = [];
  a.socket.on(ACTIONS.RUN_RESULT, (run) => results.push(run));

  for (const junk of [
    undefined,
    { roomId },
    { roomId, result: 'text' },
    { roomId, result: { language: 'cobol', status: 'ok', output: '' } },
    { roomId, result: { language: 'python', status: 'exploded', output: '' } },
    { roomId, result: { language: 'python', status: 'ok', output: { length: 3 } } },
  ]) {
    b.socket.emit(ACTIONS.RUN_RESULT, junk);
    await quiet(300);
  }
  assert.equal(results.length, 0);

  b.socket.emit(ACTIONS.RUN_RESULT, {
    roomId,
    result: { language: 'python', status: 'ok', output: 'x'.repeat(200_000), durationMs: 5 },
  });
  await quiet(300);
  assert.equal(results.length, 1);
  assert.equal(results[0].output.length, 64 * 1024);
  assert.equal(results[0].truncated, true);

  // The browser that ran it cuts the output itself, so by the time it arrives
  // it is short. Its word that something was cut is what everybody else sees.
  for (const [said, shown] of [[true, true], ['yes', false]]) {
    b.socket.emit(ACTIONS.RUN_RESULT, {
      roomId,
      result: { language: 'python', status: 'ok', output: 'short', truncated: said, durationMs: 5 },
    });
    await quiet(300);
    assert.equal(results.at(-1).output, 'short');
    assert.equal(results.at(-1).truncated, shown);
  }
});

test('a room that has emptied reopens with the starter for the language it was left in', async () => {
  const { roomId } = await createInterview();
  const first = await join(roomId, 'priya');

  const opened = once(first.socket, ACTIONS.INIT);
  first.socket.emit(ACTIONS.SYNC, { roomId });
  assert.equal((await opened).document, LANGUAGES.javascript.starter);

  const changed = once(first.socket, ACTIONS.LANGUAGE);
  first.socket.emit(ACTIONS.LANGUAGE, { roomId, language: 'python' });
  await changed;
  first.socket.close();
  await quiet();

  const second = await join(roomId, 'sam');
  const reopened = once(second.socket, ACTIONS.INIT);
  second.socket.emit(ACTIONS.SYNC, { roomId });
  assert.equal((await reopened).document, LANGUAGES.python.starter);
});

test('messages with nothing in them do not take the server down', async () => {
  const { roomId } = await createInterview();
  const { socket } = await join(roomId, 'priya');

  for (const event of Object.values(ACTIONS)) {
    socket.emit(event);
    socket.emit(event, null);
    socket.emit(event, { roomId: { not: 'a string' }, username: 42 });
  }
  await quiet();

  const stillUp = await fetch(`${base}/api/interviews/${roomId}`);
  assert.equal(stillUp.status, 200);
});
