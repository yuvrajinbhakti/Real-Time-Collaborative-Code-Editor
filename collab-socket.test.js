/**
 * The interview layer, end to end: a real HTTP server, real Socket.IO clients.
 *
 * Run with `npm run test:server`. Whether edits merge has its own harnesses
 * (`test-convergence.mjs`, `chaos/`); this covers what sits around the text:
 * who is let into a room and what is refused from outside one, who is the
 * host, which language the room is in, what question it was put, whose output
 * everybody is looking at, what the interviewer wrote down where nobody else
 * is, what is recorded for the interviewer to watch back, and what somebody
 * who drops and comes back is sent.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { io: connect } = require('socket.io-client');

const ACTIONS = require('./src/Actions');
const { LANGUAGES } = require('./src/languages');
const { MAX_QUESTION_PROMPT, MAX_NOTES, MAX_DOCUMENT, MAX_ROOM_PEOPLE, MAX_REMEMBERED } = require('./src/limits');
const interviews = require('./interviews');
const notes = require('./notes');
const questions = require('./questions');
const collabSocket = require('./collab-socket');
const interviewRoutes = require('./interview-routes');
const otRooms = require('./ot-rooms');
const recording = require('./recording');
const { replayOf, markersOf, describe } = require('./src/replay');
const { fakeStore } = require('./fake-store');

let server;
let io;
let base;
const sockets = [];
/** What the stand-in for the compiler service was asked to run. Nothing here leaves the machine. */
const ranElsewhere = [];
const runner = {
  run: async (language, code, caller) => {
    ranElsewhere.push({ language, code, caller });
    return { status: 'ok', output: `ran ${language}\n`, truncated: false, durationMs: 7 };
  },
};

test.before(async () => {
  const app = express();
  interviewRoutes.attach(app);
  server = http.createServer(app);
  io = new Server(server);
  collabSocket.attach(io, { runner, callerOf: (socket) => `address of ${socket.id}` });
  // A room is dropped the moment it empties, as it is with no time to linger:
  // most of what is tested here about an emptied room is what it reopens as.
  await otRooms.init(null, { lingerMs: 0 });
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

/**
 * The next `event` on a socket, or a failure if there is none in `within`.
 * It used to wait for good, so a server that stopped sending something was a
 * run that never ended in place of a test that failed and said which.
 */
const once = (socket, event, within = 5000) =>
  new Promise((resolve, reject) => {
    const heard = (payload) => {
      clearTimeout(gaveUp);
      resolve(payload);
    };
    const gaveUp = setTimeout(() => {
      socket.off(event, heard);
      reject(new Error(`no "${event}" in ${within} ms`));
    }, within);
    socket.once(event, heard);
  });
const quiet = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Which life of its room each socket was last told it has the text of, kept
 * as an editor keeps it: from whatever handed it the text or caught it up.
 */
const epochOf = new WeakMap();

/** A connection that has joined nothing. */
async function stranger(headers = {}) {
  const socket = connect(base, { transports: ['websocket'], reconnection: false, extraHeaders: headers });
  sockets.push(socket);
  for (const event of [ACTIONS.INIT, ACTIONS.MISSED]) socket.on(event, ({ epoch }) => epochOf.set(socket, epoch));
  await once(socket, 'connect');
  return socket;
}

/** Join a room and resolve with the socket and the JOINED it was sent. */
async function join(roomId, username, headers = {}) {
  const socket = await stranger(headers);
  const joined = once(socket, ACTIONS.JOINED);
  socket.emit(ACTIONS.JOIN, { roomId, username });
  return { socket, joined: await joined };
}

/** Ask, as `socket`, for a question to be put to a room; resolves with the server's yes or no. */
const ask = (socket, payload) => socket.emitWithAck(ACTIONS.QUESTION, payload);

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
  assert.deepEqual(await asHost.json(), { roomId, language: 'javascript', endedAt: null, role: 'host', kept: false, hasQuestion: false });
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
  // Whoever was already there is told who came, and as what, and is not sent the room over again.
  const told = await seenByHost;
  assert.deepEqual(
    { socketId: told.socketId, username: told.username, role: told.role },
    { socketId: guest.socket.id, username: 'sam', role: 'guest' }
  );
  assert.equal('clients' in told, false);

  // And a second host, arriving, is said to be one.
  const seenByGuest = once(guest.socket, ACTIONS.JOINED);
  const other = await join(roomId, 'priya again', { cookie });
  assert.equal((await seenByGuest).role, 'host');
  assert.deepEqual(other.joined.clients.map(({ role }) => role).sort(), ['guest', 'host', 'host']);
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
  const outside = await join((await createInterview()).roomId, 'mallory');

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
  // Named by the server, and with the socket too: two people may share a name.
  assert.deepEqual(await started, { by: 'sam', socketId: b.socket.id });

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

test('a language the browser cannot run is run for somebody in the room, and for nobody else', async () => {
  const { roomId } = await createInterview();
  const other = await createInterview();
  const { socket } = await join(roomId, 'sam');
  const outsider = await stranger();
  const run = (from, payload) => from.emitWithAck(ACTIONS.RUN_ELSEWHERE, payload);
  ranElsewhere.length = 0;

  assert.deepEqual(await run(socket, { roomId, language: 'java', code: 'class Main {}' }), { status: 'ok', output: 'ran java\n', truncated: false, durationMs: 7 });
  // Counted against the address the server knows the socket by, whatever the message says.
  assert.deepEqual(ranElsewhere, [{ language: 'java', code: 'class Main {}', caller: `address of ${socket.id}` }]);

  const refused = [
    [outsider, { roomId, language: 'java', code: 'class Main {}' }],
    [socket, { roomId: other.roomId, language: 'java', code: 'class Main {}' }],
    [socket, { roomId: socket.id, language: 'java', code: 'class Main {}' }],
    [socket, { roomId, language: 'javascript', code: '1' }],
    [socket, { roomId, language: 'constructor', code: '1' }],
    [socket, { roomId, language: 'java' }],
    [socket, { roomId, language: 'java', code: ['class Main {}'] }],
    [socket, { roomId, language: 'java', code: 'x'.repeat(MAX_DOCUMENT + 1) }],
    [socket, null],
  ];
  for (const [from, payload] of refused) assert.equal(await run(from, payload), null, JSON.stringify(payload)?.slice(0, 80));
  assert.equal(ranElsewhere.length, 1);

  // As long as a room's text may be is as long as a program may be.
  assert.equal((await run(socket, { roomId, language: 'cpp', code: 'x'.repeat(MAX_DOCUMENT) })).status, 'ok');
});

test('one connection may ask for only so many such runs in a row', async () => {
  const { roomId } = await createInterview();
  const { socket } = await join(roomId, 'sam');
  ranElsewhere.length = 0;

  const answers = await Promise.all(Array.from({ length: 5 }, () => socket.emitWithAck(ACTIONS.RUN_ELSEWHERE, { roomId, language: 'go', code: 'package main' })));

  assert.deepEqual(answers.map((answer) => answer.status), ['ok', 'ok', 'ok', 'error', 'error']);
  assert.match(answers[4].output, /Too many runs/);
  assert.equal(ranElsewhere.length, 3);
});

test('a server that was given nothing to run them with sends no code anywhere, and says so', async () => {
  const app = express();
  const bare = http.createServer(app);
  const bareIo = new Server(bare);
  interviewRoutes.attach(app);
  collabSocket.attach(bareIo);
  await new Promise((resolve) => bare.listen(0, resolve));
  try {
    const address = `http://localhost:${bare.address().port}`;
    const { roomId } = await (await fetch(`${address}/api/interviews`, { method: 'POST' })).json();
    const socket = connect(address, { transports: ['websocket'], reconnection: false });
    sockets.push(socket);
    const joined = once(socket, ACTIONS.JOINED);
    socket.emit(ACTIONS.JOIN, { roomId, username: 'sam' });
    await joined;

    const answer = await socket.emitWithAck(ACTIONS.RUN_ELSEWHERE, { roomId, language: 'java', code: 'class Main {}' });
    assert.deepEqual(answer, { status: 'error', output: 'Running Java is switched off on this server.\n', truncated: false, durationMs: 0 });
    socket.close();
  } finally {
    bareIo.close();
  }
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

test('the host puts a question to the room, and everyone gets it with its starters', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });
  const guest = await join(roomId, 'sam');
  assert.equal(host.joined.question, null);

  const heardByHost = once(host.socket, ACTIONS.QUESTION);
  const heardByGuest = once(guest.socket, ACTIONS.QUESTION);
  assert.equal(await ask(host.socket, { roomId, question: { id: 'merge-intervals' } }), true);

  const told = await heardByGuest;
  assert.deepEqual(told, await heardByHost);
  assert.equal(told.by, 'priya');
  assert.equal(told.socketId, host.socket.id);
  const { topic, ...asPut } = questions.list().find((q) => q.id === 'merge-intervals');
  assert.deepEqual(told.question, asPut);
  assert.ok(topic && Object.keys(told.question.starters).length > 0);

  // Whoever joins later is sent it; those already there are only told who came.
  const toldOfLee = once(guest.socket, ACTIONS.JOINED);
  const late = await join(roomId, 'lee');
  assert.deepEqual(late.joined.question, asPut);
  assert.equal('question' in (await toldOfLee), false);
});

test('nobody but the host of this interview can set, change or remove its question', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });
  const guest = await join(roomId, 'sam');
  const other = await createInterview();
  const hostElsewhere = await join(roomId, 'mallory', { cookie: other.cookie });

  const set = once(host.socket, ACTIONS.QUESTION);
  assert.equal(await ask(host.socket, { roomId, question: { id: 'pair-sum' } }), true);
  await set;

  const heard = [];
  host.socket.on(ACTIONS.QUESTION, (message) => heard.push(message));
  // A role is not something a message can state.
  assert.equal(await ask(guest.socket, { roomId, question: { id: 'lru-cache' }, role: 'host', isHost: true }), false);
  await quiet(300);
  assert.equal(await ask(guest.socket, { roomId, question: null }), false);
  // Being the host of one interview is being nobody in another.
  assert.equal(await ask(hostElsewhere.socket, { roomId, question: { id: 'lru-cache' } }), false);
  // And a host cannot reach into a room it has not joined.
  await quiet(300);
  assert.equal(await ask(host.socket, { roomId: other.roomId, question: { id: 'lru-cache' } }), false);
  await quiet();

  assert.deepEqual(heard, []);
  assert.equal((await join(roomId, 'lee')).joined.question.id, 'pair-sum');
  assert.equal((await join(other.roomId, 'lee')).joined.question, null);
});

test("the host's own question is tidied; one that is not a question changes nothing", async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });

  const set = once(host.socket, ACTIONS.QUESTION);
  const own = { title: '  Reverse  a list ', prompt: 'In place.\r\n', starters: { javascript: 'x' } };
  assert.equal(await ask(host.socket, { roomId, question: own }), true);
  assert.deepEqual((await set).question, { title: 'Reverse a list', prompt: 'In place.' });

  const heard = [];
  host.socket.on(ACTIONS.QUESTION, (message) => heard.push(message));
  const tooLong = { title: 't', prompt: 'x'.repeat(MAX_QUESTION_PROMPT + 1) };
  for (const bad of [{ id: 'no-such-question' }, tooLong, 'pair-sum', undefined]) {
    await quiet(300);
    assert.equal(await ask(host.socket, { roomId, question: bad }), false, `accepted ${JSON.stringify(bad)?.slice(0, 40)}`);
  }
  assert.deepEqual(heard, []);

  // Taking it away is asked for by name, with null, and not by leaving it out.
  await quiet(300);
  const removed = once(host.socket, ACTIONS.QUESTION);
  assert.equal(await ask(host.socket, { roomId, question: null }), true);
  assert.equal((await removed).question, null);
  assert.equal((await join(roomId, 'lee')).joined.question, null);
});

/** Ask, as `socket`, for an interview to be ended or reopened; resolves with the server's yes or no. */
const end = (socket, payload) => socket.emitWithAck(ACTIONS.ENDED, payload);

test('the host ends the interview: everybody is told, and its code, language and question stay as they were until it is reopened', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });
  const started = await open(host.socket, roomId);
  const guest = await join(roomId, 'sam');
  await open(guest.socket, roomId);
  assert.equal(guest.joined.endedAt, null);
  await type(guest.socket, roomId, started.revision, 1, inserting(0, 'answer\n'));
  assert.equal(await ask(host.socket, { roomId, question: { id: 'pair-sum' } }), true);
  const asLeft = otRooms.document(roomId);

  const before = Date.now();
  const told = [once(host.socket, ACTIONS.ENDED), once(guest.socket, ACTIONS.ENDED)];
  assert.equal(await end(host.socket, { roomId, ended: true }), true);
  for (const message of await Promise.all(told)) {
    assert.ok(message.endedAt >= before && message.endedAt <= Date.now(), 'when it ended is the server’s clock');
    assert.deepEqual({ ...message, endedAt: 0 }, { endedAt: 0, language: 'javascript', by: 'priya', socketId: host.socket.id });
  }
  const endedAt = interviews.endedAt(roomId);

  // The edit that was on its way, and anything sent without the page.
  const refused = once(guest.socket, ACTIONS.OT_ERROR);
  guest.socket.emit(ACTIONS.OPERATION, {
    roomId,
    message: { type: 'op', revision: started.revision + 1, seq: 2, op: inserting(0, 'after the bell\n') },
    epoch: epochOf.get(guest.socket),
  });
  assert.equal((await refused).code, 'ended');
  // The host's own typing is no different.
  const hostRefused = once(host.socket, ACTIONS.OT_ERROR);
  host.socket.emit(ACTIONS.OPERATION, {
    roomId,
    message: { type: 'op', revision: started.revision + 1, seq: 1, op: inserting(0, 'tidying up\n') },
    epoch: epochOf.get(host.socket),
  });
  assert.equal((await hostRefused).code, 'ended');
  assert.equal(otRooms.document(roomId), asLeft);

  const heard = [];
  for (const event of [ACTIONS.LANGUAGE, ACTIONS.QUESTION, ACTIONS.OPERATION]) guest.socket.on(event, () => heard.push(event));
  guest.socket.emit(ACTIONS.LANGUAGE, { roomId, language: 'python' });
  await quiet(300);
  assert.equal(await ask(host.socket, { roomId, question: null }), false);
  await quiet();
  assert.deepEqual(heard, []);

  // Whoever arrives now is told, and is handed what the room was left with.
  const late = await join(roomId, 'lee');
  assert.equal(late.joined.endedAt, endedAt);
  assert.equal(late.joined.language, 'javascript');
  assert.equal(late.joined.question.id, 'pair-sum');
  assert.equal((await open(late.socket, roomId)).document, asLeft);
  assert.equal((await (await fetch(`${base}/api/interviews/${roomId}`)).json()).endedAt, endedAt);

  // Ending it twice is ending it once: nobody is told again.
  const again = [];
  guest.socket.on(ACTIONS.ENDED, (message) => again.push(message));
  await quiet(300);
  assert.equal(await end(host.socket, { roomId, ended: true }), true);
  await quiet();
  assert.deepEqual(again, []);
  assert.equal(interviews.endedAt(roomId), endedAt);

  // Running what was written is still everybody's to do.
  const ran = once(host.socket, ACTIONS.RUN_RESULT);
  guest.socket.emit(ACTIONS.RUN_RESULT, { roomId, result: { language: 'javascript', status: 'ok', output: '42\n', durationMs: 3 } });
  assert.equal((await ran).output, '42\n');

  await quiet(300);
  const reopened = once(guest.socket, ACTIONS.ENDED);
  assert.equal(await end(host.socket, { roomId, ended: false }), true);
  assert.deepEqual(await reopened, { endedAt: null, language: 'javascript', by: 'priya', socketId: host.socket.id });
  const fresh = await open(guest.socket, roomId);
  await type(guest.socket, roomId, fresh.revision, 1, inserting(0, 'carrying on\n'));
  assert.ok(otRooms.document(roomId).startsWith('carrying on\n'));
  assert.equal((await join(roomId, 'kim')).joined.endedAt, null);

  const { recording: recorded } = await (await fetch(recordingAt(roomId), { headers: { cookie } })).json();
  const said = markersOf(recorded).map(describe);
  assert.ok(said.indexOf('priya ended the interview') > said.indexOf('priya set the question: Pair with a target sum'));
  assert.ok(said.indexOf('priya reopened the interview') > said.indexOf('priya ended the interview'));
  assert.equal(recorded.events.some((event) => event.text === 'after the bell\n' || event.text === 'tidying up\n'), false);
});

test('nobody but the host of this interview can end or reopen it, and only with a yes or a no', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });
  const guest = await join(roomId, 'sam');
  const other = await createInterview();
  const hostElsewhere = await join(roomId, 'mallory', { cookie: other.cookie });
  const fromAnotherSite = await join(roomId, 'eve', { cookie, origin: 'https://elsewhere.example' });

  const heard = [];
  guest.socket.on(ACTIONS.ENDED, (message) => heard.push(message));
  // A role is not something a message can state.
  assert.equal(await end(guest.socket, { roomId, ended: true, role: 'host', isHost: true }), false);
  assert.equal(await end(hostElsewhere.socket, { roomId, ended: true }), false);
  assert.equal(await end(fromAnotherSite.socket, { roomId, ended: true }), false);
  // A host cannot reach into a room it has not joined.
  assert.equal(await end(host.socket, { roomId: other.roomId, ended: true }), false);
  for (const junk of [undefined, null, 1, 'true', { ended: true }]) {
    await quiet(300);
    assert.equal(await end(host.socket, { roomId, ended: junk }), false, `took ${JSON.stringify(junk)} for an answer`);
  }
  await quiet();
  assert.deepEqual(heard, []);
  assert.equal(interviews.endedAt(roomId), null);
  assert.equal(interviews.endedAt(other.roomId), null);

  // Nor reopen one the host has ended.
  await quiet(300);
  const told = once(guest.socket, ACTIONS.ENDED);
  assert.equal(await end(host.socket, { roomId, ended: true }), true);
  await told;
  heard.length = 0;
  assert.equal(await end(guest.socket, { roomId, ended: false }), false);
  await quiet();
  assert.deepEqual(heard, []);
  assert.notEqual(interviews.endedAt(roomId), null);
});

test('ending and reopening too fast is refused, so a room cannot be flickered', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });

  assert.equal(await end(host.socket, { roomId, ended: true }), true);
  assert.equal(await end(host.socket, { roomId, ended: false }), false);
  assert.notEqual(interviews.endedAt(roomId), null);
});

test('asking again too soon is refused, so the question cannot be flickered', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });

  const answers = await Promise.all([
    ask(host.socket, { roomId, question: { id: 'pair-sum' } }),
    ask(host.socket, { roomId, question: { id: 'lru-cache' } }),
  ]);
  assert.deepEqual(answers, [true, false]);
  assert.equal((await join(roomId, 'lee')).joined.question.id, 'pair-sum');
});

test('only the host is shown the bank', async () => {
  const { roomId, cookie } = await createInterview();
  const url = `${base}/api/interviews/${roomId}/questions`;

  const asHost = await fetch(url, { headers: { cookie } });
  assert.equal(asHost.status, 200);
  assert.equal(asHost.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await asHost.json()).questions, questions.list());

  const other = await createInterview();
  for (const headers of [{}, { cookie: other.cookie }, { cookie: cookie.replace(/=.*/, '=guess') }]) {
    const refused = await fetch(url, { headers });
    assert.equal(refused.status, 403);
    assert.equal('questions' in (await refused.json()), false);
  }

  const unknown = await fetch(`${base}/api/interviews/3e0d9c1e-5d0b-4c53-9d3b-0f3a1c2b4d5e/questions`, { headers: { cookie } });
  assert.equal(unknown.status, 404);
});

test("a room that has emptied reopens with the question's starter for its language", async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });

  const set = once(host.socket, ACTIONS.QUESTION);
  await ask(host.socket, { roomId, question: { id: 'pair-sum' } });
  const { question } = await set;
  const changed = once(host.socket, ACTIONS.LANGUAGE);
  host.socket.emit(ACTIONS.LANGUAGE, { roomId, language: 'python' });
  await changed;
  host.socket.close();
  await quiet();

  const next = await join(roomId, 'sam');
  const opened = once(next.socket, ACTIONS.INIT);
  next.socket.emit(ACTIONS.SYNC, { roomId });
  assert.equal((await opened).document, question.starters.python);
  assert.notEqual(question.starters.python, LANGUAGES.python.starter);
});

const notesAt = (roomId) => `${base}/api/interviews/${roomId}/notes`;
const putNotes = (roomId, body, headers = {}) =>
  fetch(notesAt(roomId), {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

test('the host keeps notes, and gets back what was kept', async () => {
  const { roomId, cookie } = await createInterview();
  const written = { text: 'Reached for a hash map at once.\r\nNo tests.', ratings: { code: 3, testing: 1 }, verdict: 'no' };

  const empty = await fetch(notesAt(roomId), { headers: { cookie } });
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await empty.json(), { notes: { text: '', ratings: {}, verdict: null } });

  const saved = await putNotes(roomId, written, { cookie });
  assert.equal(saved.status, 204);
  assert.ok(saved.headers.get('set-cookie').includes('HttpOnly'), 'saving counts as use and renews the cookie');

  const read = await (await fetch(notesAt(roomId), { headers: { cookie } })).json();
  assert.deepEqual(read, { notes: { ...written, text: 'Reached for a hash map at once.\nNo tests.' } });

  // What the server holds between requests is ciphertext.
  const held = await interviews.sealedNotesOf(roomId);
  for (const word of ['hash map', 'No tests', 'testing']) assert.ok(!held.includes(word));

  assert.equal((await putNotes(roomId, { text: '', ratings: {}, verdict: null }, { cookie })).status, 204);
  assert.equal(await interviews.sealedNotesOf(roomId), null);
});

test('nobody but the host of this interview can read or write its notes', async () => {
  const { roomId, cookie } = await createInterview();
  const other = await createInterview();
  const guess = { cookie: cookie.replace(/=.*/, '=guess') };
  assert.equal((await putNotes(roomId, { text: 'Mine.' }, { cookie })).status, 204);

  for (const headers of [{}, { cookie: other.cookie }, guess]) {
    const read = await fetch(notesAt(roomId), { headers });
    assert.equal(read.status, 403);
    assert.equal('notes' in (await read.json()), false);

    const write = await putNotes(roomId, { text: 'Overwritten.' }, headers);
    assert.equal(write.status, 403);
  }
  // A request another site caused is refused even with the right cookie on it.
  assert.equal((await putNotes(roomId, { text: 'Overwritten.' }, { cookie, origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await putNotes(roomId, { text: 'Mine, still.' }, { cookie, origin: base })).status, 204);

  const read = await (await fetch(notesAt(roomId), { headers: { cookie } })).json();
  assert.equal(read.notes.text, 'Mine, still.');

  const unknown = '3e0d9c1e-5d0b-4c53-9d3b-0f3a1c2b4d5e';
  assert.equal((await fetch(notesAt(unknown), { headers: { cookie } })).status, 404);
  assert.equal((await putNotes(unknown, { text: 'x' }, { cookie })).status, 404);
});

test('what is not notes is refused, and what was there stays', async () => {
  const { roomId, cookie } = await createInterview();
  const kept = async () => (await (await fetch(notesAt(roomId), { headers: { cookie } })).json()).notes.text;
  assert.equal((await putNotes(roomId, { text: 'Kept.' }, { cookie })).status, 204);

  const refused = [
    [{ text: 'x'.repeat(MAX_NOTES + 1) }, 400],
    [{ ratings: { 'no-such-criterion': 3 } }, 400],
    [{ ratings: { code: 9 } }, 400],
    [{ verdict: 'maybe' }, 400],
    ['{"text": "unfinished', 400],
    ['"just a string"', 400],
    [{ text: 'x'.repeat(70 * 1024) }, 413],
  ];
  for (const [body, status] of refused) {
    const response = await putNotes(roomId, body, { cookie });
    assert.equal(response.status, status, JSON.stringify(body).slice(0, 50));
    assert.equal(typeof (await response.json()).message, 'string');
  }
  assert.equal(await kept(), 'Kept.');

  // A body nothing reads would otherwise look like empty notes, and empty
  // notes are a request to keep none.
  const unread = [
    { 'content-type': 'text/plain' },
    { 'content-type': 'application/x-www-form-urlencoded' },
  ];
  for (const headers of unread) {
    const response = await putNotes(roomId, 'text=', { cookie, ...headers });
    assert.equal(response.status, 415, headers['content-type']);
  }
  const noBody = await fetch(notesAt(roomId), { method: 'PUT', headers: { cookie } });
  assert.equal(noBody.status, 415);
  assert.equal(await kept(), 'Kept.');
});

test('who is asking is settled before anything they sent is read', async () => {
  const { roomId } = await createInterview();

  for (const body of ['{"text": "unfinished', { text: 'x'.repeat(70 * 1024) }, { verdict: 'maybe' }]) {
    assert.equal((await putNotes(roomId, body)).status, 403);
  }
});

test('notes that are kept but will not open are an error, not an empty page to write over', async () => {
  const { roomId, cookie } = await createInterview();
  const other = await createInterview();
  const foreign = notes.seal(notes.clean({ text: 'Sealed for somebody else.' }), 'another-secret', other.roomId);
  assert.equal(await interviews.keepSealedNotes(roomId, foreign), true);

  const read = await fetch(notesAt(roomId), { headers: { cookie } });
  assert.equal(read.status, 500);
  assert.equal('notes' in (await read.json()), false);
  assert.equal(await interviews.sealedNotesOf(roomId), foreign);
});

test('notes never reach the room', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });
  const guest = await join(roomId, 'sam');
  const heard = [];
  guest.socket.onAny((event, ...payload) => heard.push(JSON.stringify([event, payload])));

  assert.equal((await putNotes(roomId, { text: 'Would not hire: zebra-crossing.', verdict: 'strong-no' }, { cookie })).status, 204);
  host.socket.emit(ACTIONS.LANGUAGE, { roomId, language: 'python' });
  const late = await join(roomId, 'lee');
  await quiet();

  const everything = JSON.stringify([heard, late.joined, await (await fetch(`${base}/api/interviews/${roomId}`)).json()]);
  for (const word of ['zebra', 'strong-no', 'notes']) assert.ok(!everything.includes(word), `the room was sent "${word}"`);
  assert.ok(heard.length > 0);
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

const recordingAt = (roomId) => `${base}/api/interviews/${roomId}/recording`;

/** Ask for the room's text, as the editor does once it is ready for it. */
function open(socket, roomId) {
  const init = once(socket, ACTIONS.INIT);
  socket.emit(ACTIONS.SYNC, { roomId });
  return init;
}

/** Make one edit, and resolve when the server has taken it. */
function type(socket, roomId, revision, seq, op) {
  const taken = once(socket, ACTIONS.ACK);
  socket.emit(ACTIONS.OPERATION, { roomId, message: { type: 'op', revision, seq, op }, epoch: epochOf.get(socket) });
  return taken;
}

// The library's own constructors, as a browser's editor uses them.
let inserting;
let deleting;
test.before(async () => {
  ({ insert: inserting, remove: deleting } = await import('ot-core'));
});
const playedToTheEnd = (recorded) => replayOf(recorded).frameAt(recorded.events.length).text;

test('the host can watch back how the code was written and what the browsers reported', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });
  const started = await open(host.socket, roomId);
  const guest = await join(roomId, 'sam');
  await open(guest.socket, roomId);

  await type(guest.socket, roomId, started.revision, 1, inserting(0, 'answer 😀\n'));
  await type(guest.socket, roomId, started.revision + 1, 2, deleting(0, 2));
  // A resend of an edit already taken changes nothing, and is not recorded twice.
  await type(guest.socket, roomId, started.revision + 1, 2, deleting(0, 2));
  await type(host.socket, roomId, started.revision + 2, 1, inserting(0, '// '));

  guest.socket.emit(ACTIONS.PASTE, { roomId, chars: 240 });
  guest.socket.emit(ACTIONS.ATTENTION, { roomId, away: true });
  await quiet(300);
  guest.socket.emit(ACTIONS.ATTENTION, { roomId, away: false });
  // The interviewer is not the one being watched.
  host.socket.emit(ACTIONS.ATTENTION, { roomId, away: true });
  await quiet();

  const before = Date.now();
  const response = await fetch(recordingAt(roomId), { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { recording: recorded } = await response.json();

  assert.equal(recorded.base, started.document);
  assert.equal(recorded.full, false);
  assert.deepEqual(
    recorded.events.map(({ kind, by }) => [kind, by]),
    [
      ['joined', 'priya'],
      ['joined', 'sam'],
      ['insert', 'sam'],
      ['delete', 'sam'],
      ['insert', 'priya'],
      ['paste', 'sam'],
      ['away', 'sam'],
      ['back', 'sam'],
    ]
  );
  // Played with the code the browser plays it with, it is the room's text.
  assert.equal(playedToTheEnd(recorded), otRooms.document(roomId));
  assert.equal(playedToTheEnd(recorded), `// swer 😀\n${started.document}`);

  // Every time is the server's, in order, and inside the interview.
  const times = recorded.events.map((event) => event.at);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.ok(times[0] >= recorded.startedAt && times.at(-1) <= before && recorded.until >= times.at(-1));
  const away = markersOf(recorded).find((marker) => marker.kind === 'away');
  assert.ok(away.ms >= 250 && away.ms < 2000 && away.open === false, JSON.stringify(away));
});

test('nobody but the host of this interview can read its recording', async () => {
  const { roomId, cookie } = await createInterview();
  const other = await createInterview();
  const host = await join(roomId, 'priya', { cookie });
  await open(host.socket, roomId);
  await type(host.socket, roomId, 0, 1, inserting(0, 'only the interviewer sees how this was typed'));

  for (const headers of [{}, { cookie: other.cookie }, { cookie: `${cookie.split('=')[0]}=guess` }]) {
    const response = await fetch(recordingAt(roomId), { headers });
    assert.equal(response.status, 403);
    assert.equal(JSON.stringify(await response.json()).includes('only the interviewer'), false);
  }
  assert.equal((await fetch(recordingAt('3e0d9c1e-5d0b-4c53-9d3b-0f3a1c2b4d5e'), { headers: { cookie } })).status, 404);

  // Being refused did not use up the host's turn; reading it does.
  assert.equal((await fetch(recordingAt(roomId), { headers: { cookie } })).status, 200);
  assert.equal((await fetch(recordingAt(roomId), { headers: { cookie } })).status, 429);

  // An interview nothing has happened in has no recording, which is not an error.
  const untouched = await fetch(recordingAt(other.roomId), { headers: { cookie: other.cookie } });
  assert.deepEqual(await untouched.json(), { recording: null, dropped: false });
});

test('what a browser reports is checked for shape and for who says it, and timed by the server', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });
  await open(host.socket, roomId);
  const guest = await join(roomId, 'sam');
  await open(guest.socket, roomId);
  const outsider = await join((await createInterview()).roomId, 'mallory');

  // Not in the room, so not believed about it.
  outsider.socket.emit(ACTIONS.PASTE, { roomId, chars: 5 });
  outsider.socket.emit(ACTIONS.ATTENTION, { roomId, away: true });

  for (const chars of ['many', -1, 0, 1.5, null, undefined, Number.MAX_SAFE_INTEGER + 2, { valueOf: () => 5 }]) {
    guest.socket.emit(ACTIONS.PASTE, { roomId, chars });
  }
  guest.socket.emit(ACTIONS.PASTE);
  // Coming back without having left, and leaving in words rather than a yes or no.
  guest.socket.emit(ACTIONS.ATTENTION, { roomId, away: false });
  guest.socket.emit(ACTIONS.ATTENTION, { roomId, away: 'yes' });
  guest.socket.emit(ACTIONS.ATTENTION, { roomId });
  await quiet();

  // A number nobody could have pasted is cut down; a time, a name and a kind
  // in the message are not the message's to give.
  guest.socket.emit(ACTIONS.PASTE, { roomId, chars: 10 ** 12, at: 5, by: 'priya', kind: 'joined' });
  guest.socket.emit(ACTIONS.ATTENTION, { roomId, away: true, at: 5, by: 'priya' });
  await quiet(300);
  // Said again, it is still one time away.
  guest.socket.emit(ACTIONS.ATTENTION, { roomId, away: true });
  // Faster than a person pastes: the second is dropped.
  guest.socket.emit(ACTIONS.PASTE, { roomId, chars: 7 });
  guest.socket.emit(ACTIONS.PASTE, { roomId, chars: 8 });
  await quiet();

  const { recording: recorded } = await (await fetch(recordingAt(roomId), { headers: { cookie } })).json();
  const reported = recorded.events.filter(({ kind }) => kind !== 'joined');
  assert.deepEqual(
    reported.map(({ at, who, ...rest }) => rest),
    [
      { kind: 'paste', by: 'sam', chars: 10 * 1000 * 1000 },
      { kind: 'away', by: 'sam' },
      { kind: 'paste', by: 'sam', chars: 7 },
    ]
  );
  assert.ok(reported.every(({ at }) => at >= recorded.startedAt));
  // Each carries the connection it came through, which is the server's to say and one number for one socket.
  const [hostJoined, guestJoined] = recorded.events.filter(({ kind }) => kind === 'joined');
  assert.ok(Number.isInteger(guestJoined.who) && guestJoined.who !== hostJoined.who);
  assert.ok(reported.every(({ who }) => who === guestJoined.who));
});

test('leaving is recorded, and a room that empties and reopens is played on from what it reopened with', async () => {
  const { roomId, cookie } = await createInterview();
  const first = await join(roomId, 'sam');
  const started = await open(first.socket, roomId);
  await type(first.socket, roomId, started.revision, 1, inserting(0, 'typed before everybody left\n'));
  first.socket.emit(ACTIONS.ATTENTION, { roomId, away: true });
  await quiet();
  first.socket.close();
  await quiet();

  // No store in this test, so the room comes back as its starter.
  const second = await join(roomId, 'sam');
  const reopened = await open(second.socket, roomId);
  assert.equal(reopened.document, started.document);
  await type(second.socket, roomId, reopened.revision, 1, inserting(0, 'typed after\n'));

  const { recording: recorded } = await (await fetch(recordingAt(roomId), { headers: { cookie } })).json();
  assert.deepEqual(
    recorded.events.map(({ kind }) => kind),
    ['joined', 'insert', 'away', 'left', 'joined', 'snapshot', 'insert']
  );
  assert.equal(replayOf(recorded).frameAt(2).text, `typed before everybody left\n${started.document}`);
  assert.equal(playedToTheEnd(recorded), `typed after\n${started.document}`);
  assert.equal(playedToTheEnd(recorded), otRooms.document(roomId));
  // Whoever left the room is not still away from it.
  assert.equal(markersOf(recorded).find((marker) => marker.kind === 'away').open, false);
});

test('arriving is recorded once, however many times the text is asked for', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });
  await open(host.socket, roomId);

  const guest = await join(roomId, 'sam');
  await open(guest.socket, roomId);
  // Asking again, as after an edit was refused, is not arriving again.
  await open(guest.socket, roomId);
  await open(host.socket, roomId);
  guest.socket.close();
  await quiet();

  const { recording: recorded } = await (await fetch(recordingAt(roomId), { headers: { cookie } })).json();
  assert.deepEqual(
    recorded.events.map(({ kind, by }) => [kind, by]),
    [
      ['joined', 'priya'],
      ['joined', 'sam'],
      ['left', 'sam'],
    ]
  );
});

test('somebody handed the room’s text again counts their edits from one again, and they are taken', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });
  await open(host.socket, roomId);
  const guest = await join(roomId, 'sam');
  const started = await open(guest.socket, roomId);
  await type(guest.socket, roomId, started.revision, 1, inserting(0, 'one\n'));
  await type(guest.socket, roomId, started.revision + 1, 2, inserting(0, 'two\n'));

  // As a browser's editor does after an edit of its was refused: it takes
  // the text again and starts a new count. Taken for the first two sent
  // twice, what it typed next was acknowledged and never put in the room.
  const fresh = await open(guest.socket, roomId);
  const reached = once(host.socket, ACTIONS.OPERATION);
  const taken = await type(guest.socket, roomId, fresh.revision, 1, inserting(0, 'three\n'));
  assert.equal(taken.revision, fresh.revision + 1);
  assert.equal((await reached).revision, fresh.revision + 1);
  assert.ok(otRooms.document(roomId).startsWith('three\ntwo\none\n'));

  // The same edit sent twice without asking in between is still made once.
  await type(guest.socket, roomId, fresh.revision, 1, inserting(0, 'three\n'));
  assert.ok(otRooms.document(roomId).startsWith('three\ntwo\none\n'));
});

const openRooms = () => otRooms.stats().map((room) => room.roomId);

test('a room nobody created cannot be joined, opened or written to', async () => {
  const socket = await stranger();
  const before = openRooms();

  // Its own id is a room Socket.IO has it in from the start, which is not joining one.
  for (const roomId of ['a-room-that-was-never-created', socket.id, { not: 'a string' }, 'x'.repeat(200000)]) {
    if (typeof roomId === 'string' && roomId.length < 1000) {
      assert.deepEqual(await socket.emitWithAck(ACTIONS.JOIN, { roomId, username: 'sam' }), { gone: true });
    }
    const refused = once(socket, ACTIONS.OT_ERROR);
    socket.emit(ACTIONS.SYNC, { roomId });
    assert.equal((await refused).code, 'not-in-room');

    const refusedAgain = once(socket, ACTIONS.OT_ERROR);
    socket.emit(ACTIONS.RESYNC, { roomId, revision: 0 });
    assert.equal((await refusedAgain).code, 'not-in-room');

    socket.emit(ACTIONS.LANGUAGE, { roomId, language: 'python' });
    socket.emit(ACTIONS.PASTE, { roomId, chars: 5 });
  }
  await quiet();

  assert.deepEqual(openRooms(), before);
  assert.deepEqual(recording.read(socket.id), { recording: null, dropped: false });
});

test('asking for the text straight after asking to join is answered, and before is refused', async () => {
  const { roomId } = await createInterview();

  const early = await stranger();
  const refused = once(early, ACTIONS.OT_ERROR);
  early.emit(ACTIONS.SYNC, { roomId });
  assert.equal((await refused).code, 'not-in-room');

  // One after the other with nothing awaited, as a client with no page around it does.
  const prompt = await stranger();
  const opened = once(prompt, ACTIONS.INIT);
  prompt.emit(ACTIONS.JOIN, { roomId, username: 'sam' });
  prompt.emit(ACTIONS.SYNC, { roomId });
  assert.equal((await opened).document, LANGUAGES.javascript.starter);
});

test('somebody who drops and comes back is sent what they missed, and is in the room again', async () => {
  const { roomId } = await createInterview();
  const stayed = await join(roomId, 'priya');
  const started = await open(stayed.socket, roomId);
  const dropped = await join(roomId, 'sam');
  await open(dropped.socket, roomId);
  dropped.socket.close();
  await quiet();

  await type(stayed.socket, roomId, started.revision, 1, inserting(0, 'while sam was away\n'));
  stayed.socket.emit(ACTIONS.CURSOR, { roomId, selection: { anchor: 3, head: 3 }, revision: started.revision + 1 });

  const back = await join(roomId, 'sam');
  const caughtUp = once(back.socket, ACTIONS.MISSED);
  back.socket.emit(ACTIONS.RESYNC, { roomId, revision: started.revision, epoch: started.epoch });
  const { missed, revision, cursors, epoch } = await caughtUp;
  assert.equal(epoch, started.epoch);
  assert.deepEqual(missed.map(({ op }) => op.content), ['while sam was away\n']);
  assert.equal(revision, started.revision + 1);
  assert.deepEqual(cursors.map(({ socketId, selection }) => [socketId, selection]), [[stayed.socket.id, { anchor: 3, head: 3 }]]);

  // Everybody else leaves. The room used to go with them, under the one who was caught up.
  stayed.socket.close();
  await quiet();
  const answer = await type(back.socket, roomId, revision, 1, inserting(0, 'still here\n'));
  assert.equal(answer.type, 'ack');
  assert.equal(otRooms.document(roomId), `still here\nwhile sam was away\n${started.document}`);
});

test('a room is kept for a while after the last person leaves it, and not for good', async (t) => {
  await otRooms.init(null, { lingerMs: 400 });
  t.after(() => otRooms.init(null, { lingerMs: 0 }));

  const { roomId } = await createInterview();
  const alone = await join(roomId, 'sam');
  const started = await open(alone.socket, roomId);
  await type(alone.socket, roomId, started.revision, 1, inserting(0, 'typed before the network dropped\n'));
  alone.socket.close();
  await quiet();

  // Back within the time: nothing was missed, and nothing was lost.
  const back = await join(roomId, 'sam');
  const caughtUp = once(back.socket, ACTIONS.MISSED);
  back.socket.emit(ACTIONS.RESYNC, { roomId, revision: started.revision + 1, epoch: started.epoch });
  assert.deepEqual((await caughtUp).missed, []);
  assert.equal(otRooms.document(roomId), `typed before the network dropped\n${started.document}`);
  back.socket.close();
  await quiet(700);

  // Nobody came back. With no store behind it, the room is its starter again;
  // and asking to be caught up on a room that is not open is answered with it.
  assert.equal(openRooms().includes(roomId), false);
  const late = await join(roomId, 'sam');
  const reopened = once(late.socket, ACTIONS.INIT);
  late.socket.emit(ACTIONS.RESYNC, { roomId, revision: started.revision + 1, epoch: started.epoch });
  assert.equal((await reopened).document, started.document);
});

test('somebody passing through an empty room does not keep it alive', async (t) => {
  await otRooms.init(null, { lingerMs: 500 });
  t.after(() => otRooms.init(null, { lingerMs: 0 }));

  const { roomId } = await createInterview();
  const first = await join(roomId, 'sam');
  await open(first.socket, roomId);
  first.socket.close();
  await quiet(250);

  // Joins and goes without ever asking for the text, half-way through the time the room has left.
  const passing = await join(roomId, 'lee');
  passing.socket.close();
  await quiet(400);

  assert.equal(openRooms().includes(roomId), false);
});

test('joining answers whoever asked, each time, and keeps nothing once it has', async () => {
  const { roomId } = await createInterview();
  const socket = await stranger();

  assert.deepEqual(await socket.emitWithAck(ACTIONS.JOIN, { roomId, username: 'sam' }), { joined: true });
  assert.deepEqual(await socket.emitWithAck(ACTIONS.JOIN, { roomId, username: '' }), { refused: true });
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(await socket.emitWithAck(ACTIONS.JOIN, { roomId: `made-up-${i}`, username: 'sam' }), { gone: true });
  }
  const serverSide = [...io.sockets.sockets.values()].find((s) => s.id === socket.id);
  assert.equal(serverSide.data.joining.size, 0);
});

test('one connection can only do so much, however fast it asks', async () => {
  const { roomId } = await createInterview();
  const { socket } = await join(roomId, 'sam');
  const started = await open(socket, roomId);
  const watcher = await join(roomId, 'priya');
  await open(watcher.socket, roomId);

  const count = (target, event, into, key) => target.on(event, (payload) => (into[key ?? payload.code ?? event] = (into[key ?? payload.code ?? event] ?? 0) + 1));
  const got = {};
  count(socket, ACTIONS.ACK, got, 'answered');
  count(socket, ACTIONS.OT_ERROR, got);
  count(socket, ACTIONS.INIT, got, 'text');
  count(watcher.socket, ACTIONS.CURSOR, got, 'cursors');

  // Edits that are not edits: each is answered, and each still comes out of the allowance.
  for (let i = 0; i < 320; i++) socket.emit(ACTIONS.OPERATION, { roomId, message: {}, epoch: started.epoch });
  await quiet(300);
  assert.ok(got.answered >= 299 && got.answered <= 320, `${got.answered} answered`);
  assert.equal(got.answered + got['too-fast'], 320);
  assert.equal(otRooms.document(roomId), started.document);

  got['too-fast'] = 0;
  for (let i = 0; i < 15; i++) socket.emit(ACTIONS.SYNC, { roomId });
  await quiet(300);
  // One was spent opening the room above.
  assert.ok(got.text >= 9 && got.text <= 10, `${got.text} sent the text`);
  assert.equal(got.text + got['too-fast'], 15);

  for (let i = 0; i < 200; i++) socket.emit(ACTIONS.CURSOR, { roomId, selection: { anchor: 0, head: 0 }, revision: 0 });
  await quiet(300);
  assert.ok(got.cursors >= 120 && got.cursors <= 150, `${got.cursors} cursors passed on`);

  const asker = await stranger();
  const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => asker.emitWithAck(ACTIONS.JOIN, { roomId: `made-up-${i}`, username: 'sam' })));
  assert.ok(answers.filter((answer) => answer.gone).length <= 31);
  assert.ok(answers.some((answer) => answer.failed));
});

test('the code in a room cannot be made longer than a room’s may be', async () => {
  const { roomId } = await createInterview();
  const { socket } = await join(roomId, 'sam');
  const started = await open(socket, roomId);
  const room = MAX_DOCUMENT - started.document.length;

  const refused = once(socket, ACTIONS.OT_ERROR);
  socket.emit(ACTIONS.OPERATION, {
    roomId,
    message: { type: 'op', revision: started.revision, seq: 1, op: inserting(0, 'x'.repeat(room + 1)) },
    epoch: started.epoch,
  });
  assert.match((await refused).reason, /as long as it may be/);
  assert.equal(otRooms.document(roomId), started.document);

  // Up to the limit is taken.
  const answer = await type(socket, roomId, started.revision, 1, inserting(0, 'x'.repeat(room)));
  assert.equal(answer.type, 'ack');
  assert.equal(otRooms.document(roomId).length, MAX_DOCUMENT);
});

/** Run the rest of this test with a store, and put things back as the other tests expect. */
async function withStore(t) {
  const store = fakeStore();
  interviews.use(store);
  await otRooms.init(store, { lingerMs: 0 });
  t.after(() => {
    interviews.use(null);
    return otRooms.init(null, { lingerMs: 0 });
  });
  return store;
}

test('a room that cannot be read back is not opened empty over what was saved', async (t) => {
  const store = await withStore(t);
  const { roomId } = await createInterview();
  const first = await join(roomId, 'sam');
  const started = await open(first.socket, roomId);
  await type(first.socket, roomId, started.revision, 1, inserting(0, '// kept\n'));
  first.socket.close();
  await quiet();
  const saved = store.data.get(`ot:doc:${roomId}`);
  assert.ok(JSON.parse(saved).document.startsWith('// kept\n'));

  store.down = true;
  const back = await join(roomId, 'sam');
  const refused = once(back.socket, ACTIONS.OT_ERROR);
  back.socket.emit(ACTIONS.SYNC, { roomId });
  assert.equal((await refused).reason, 'could not open the room');
  assert.equal(otRooms.document(roomId), '');
  assert.equal(store.data.get(`ot:doc:${roomId}`), saved);

  store.down = false;
  assert.ok((await open(back.socket, roomId)).document.startsWith('// kept\n'));
});

test('while interviews cannot be looked up, nobody is told theirs is gone', async (t) => {
  const store = await withStore(t);
  // An id of the shape a created interview has, and not in this process's memory.
  const roomId = '3e0d9c1e-5d0b-4c53-9d3b-0f3a1c2b4d5e';
  const asker = await stranger();

  store.down = true;
  assert.deepEqual(await asker.emitWithAck(ACTIONS.JOIN, { roomId, username: 'sam' }), { failed: true });
  assert.equal((await fetch(`${base}/api/interviews/${roomId}`)).status, 500);

  store.down = false;
  assert.deepEqual(await asker.emitWithAck(ACTIONS.JOIN, { roomId, username: 'sam' }), { gone: true });
  assert.equal((await fetch(`${base}/api/interviews/${roomId}`)).status, 404);
});

test('every open room can be written at once, without waiting for its turn', async (t) => {
  const store = await withStore(t);
  const typed = [];
  for (const name of ['sam', 'priya']) {
    const { roomId } = await createInterview();
    const { socket } = await join(roomId, name);
    const started = await open(socket, roomId);
    await type(socket, roomId, started.revision, 1, inserting(0, `// ${name}\n`));
    typed.push({ roomId, text: `// ${name}\n` });
  }
  for (const { roomId } of typed) assert.equal(store.data.has(`ot:doc:${roomId}`), false, 'already written');

  assert.ok((await otRooms.saveAll()) >= 2);
  for (const { roomId, text } of typed) {
    assert.ok(JSON.parse(store.data.get(`ot:doc:${roomId}`)).document.startsWith(text));
  }
});

test('a cursor is passed on as a cursor and nothing else, and only from inside the room', async () => {
  const { roomId } = await createInterview();
  const watcher = await join(roomId, 'priya');
  await open(watcher.socket, roomId);
  const mover = await join(roomId, 'sam');
  await open(mover.socket, roomId);
  const outsider = await join((await createInterview()).roomId, 'mallory');

  const seen = [];
  watcher.socket.on(ACTIONS.CURSOR, (cursor) => seen.push(cursor));
  outsider.socket.emit(ACTIONS.CURSOR, { roomId, selection: { anchor: 1, head: 1 }, revision: 0 });
  for (const junk of [
    { selection: 'here', revision: 0 },
    { selection: { anchor: -1, head: 0 }, revision: 0 },
    { selection: { anchor: 0, head: 1.5 }, revision: 0 },
    { selection: { anchor: 0, head: 0 }, revision: 'now' },
    { selection: { anchor: 0, head: 0 } },
  ]) {
    mover.socket.emit(ACTIONS.CURSOR, { roomId, ...junk });
  }
  mover.socket.emit(ACTIONS.CURSOR, {
    roomId,
    selection: { anchor: 2, head: 4, html: '<img src=x>' },
    revision: 0,
    username: 'priya',
    extra: 'x'.repeat(1000),
  });
  await quiet();

  assert.deepEqual(seen, [
    { socketId: mover.socket.id, selection: { anchor: 2, head: 4 }, revision: 0, username: 'sam' },
  ]);
});

test('away and back in quick succession are both recorded, in that order', async () => {
  const { roomId, cookie } = await createInterview();
  const guest = await join(roomId, 'sam');
  await open(guest.socket, roomId);

  // A glance at another window: back before the server would take a second report.
  guest.socket.emit(ACTIONS.ATTENTION, { roomId, away: true });
  guest.socket.emit(ACTIONS.ATTENTION, { roomId, away: false });
  await quiet(500);
  // And a flicker that ends where it began is nothing.
  guest.socket.emit(ACTIONS.ATTENTION, { roomId, away: true });
  guest.socket.emit(ACTIONS.ATTENTION, { roomId, away: false });
  guest.socket.emit(ACTIONS.ATTENTION, { roomId, away: true });
  await quiet(500);

  const { recording: recorded } = await (await fetch(recordingAt(roomId), { headers: { cookie } })).json();
  assert.deepEqual(
    recorded.events.map(({ kind }) => kind),
    ['joined', 'away', 'back', 'away']
  );
  const [first, second] = markersOf(recorded).filter((marker) => marker.kind === 'away');
  assert.equal(first.open, false);
  assert.equal(second.open, true);
});

test('two people who gave the same name are told apart by their connections', async () => {
  const { roomId, cookie } = await createInterview();
  const one = await join(roomId, 'sam');
  await open(one.socket, roomId);
  const other = await join(roomId, 'sam');
  await open(other.socket, roomId);

  one.socket.emit(ACTIONS.ATTENTION, { roomId, away: true });
  await quiet();
  // The other "sam" leaving is not the first one coming back.
  other.socket.close();
  await quiet();

  const { recording: recorded } = await (await fetch(recordingAt(roomId), { headers: { cookie } })).json();
  assert.deepEqual(
    recorded.events.map(({ kind, by }) => [kind, by]),
    [
      ['joined', 'sam'],
      ['joined', 'sam'],
      ['away', 'sam'],
      ['left', 'sam'],
    ]
  );
  const [joinedOne, joinedOther, away, left] = recorded.events;
  assert.notEqual(joinedOne.who, joinedOther.who);
  assert.deepEqual([away.who, left.who], [joinedOne.who, joinedOther.who]);
  assert.equal(markersOf(recorded).find((marker) => marker.kind === 'away').open, true);
});

test('an edit from a connection that is not in the room is refused', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });
  const started = await open(host.socket, roomId);
  // In some other room, under the interviewer's name.
  const outsider = await join((await createInterview()).roomId, 'priya');

  const refused = once(outsider.socket, ACTIONS.OT_ERROR);
  outsider.socket.emit(ACTIONS.OPERATION, {
    roomId,
    message: { type: 'op', revision: started.revision, seq: 1, op: inserting(0, 'from outside\n') },
  });
  assert.equal((await refused).code, 'not-in-room');
  assert.equal(otRooms.document(roomId), started.document);

  const { recording: recorded } = await (await fetch(recordingAt(roomId), { headers: { cookie } })).json();
  assert.equal(recorded.events.some(({ kind }) => kind === 'insert'), false);
});

test('a starter is not pointed out as a block of text, and nothing a browser sends makes other text one', async () => {
  const { roomId, cookie } = await createInterview();
  const host = await join(roomId, 'priya', { cookie });
  const started = await open(host.socket, roomId);
  const guest = await join(roomId, 'sam');
  await open(guest.socket, roomId);
  const pasted = 'x'.repeat(200);

  // Changing the language swaps the starter in, as an edit like any other.
  const changed = once(host.socket, ACTIONS.LANGUAGE);
  guest.socket.emit(ACTIONS.LANGUAGE, { roomId, language: 'python' });
  await changed;
  await type(guest.socket, roomId, started.revision, 1, inserting(0, LANGUAGES.python.starter));
  // The same message just before something else is no cover for it.
  await quiet(300);
  const again = once(host.socket, ACTIONS.LANGUAGE);
  guest.socket.emit(ACTIONS.LANGUAGE, { roomId, language: 'javascript' });
  await again;
  await type(guest.socket, roomId, started.revision + 1, 2, inserting(0, pasted));

  // The interviewer's question brings starters of its own.
  const fromBank = questions.list().find(({ id }) => id === 'merge-intervals');
  assert.equal(await ask(host.socket, { roomId, question: { id: fromBank.id } }), true);
  await type(host.socket, roomId, started.revision + 2, 1, inserting(0, fromBank.starters.javascript));

  const { recording: recorded } = await (await fetch(recordingAt(roomId), { headers: { cookie } })).json();
  assert.deepEqual(
    recorded.events.filter(({ kind }) => kind === 'insert').map(({ text, starter }) => [text.length, starter]),
    [
      [LANGUAGES.python.starter.length, true],
      [pasted.length, undefined],
      [fromBank.starters.javascript.length, true],
    ]
  );
  assert.deepEqual(
    markersOf(recorded)
      .filter(({ kind }) => kind === 'bulk' || kind === 'paste')
      .map(({ kind, by, chars }) => [kind, by, chars]),
    [['bulk', 'sam', 200]]
  );
});

test('an edit the room would not take is counted as refused, not as a duplicate', async () => {
  const metrics = require('./services/metrics');
  metrics.init();
  const counted = async (outcome) => {
    const line = (await metrics.text()).split('\n').find((l) => l.startsWith('collab_operations_total') && l.includes(`outcome="${outcome}"`));
    return line ? Number(line.split(' ').pop()) : 0;
  };
  const { roomId } = await createInterview();
  const { socket } = await join(roomId, 'sam');
  const started = await open(socket, roomId);
  const before = { rejected: await counted('rejected'), duplicate: await counted('duplicate') };

  // Written against a revision the room has not reached.
  const answer = await type(socket, roomId, started.revision + 50, 1, inserting(0, 'x'));
  assert.equal(answer.type, 'error');
  assert.equal(otRooms.document(roomId), started.document);

  assert.equal(await counted('rejected'), before.rejected + 1);
  assert.equal(await counted('duplicate'), before.duplicate);
});

test('an edit goes to the room, into its history and to whoever is caught up as an edit and nothing else', async () => {
  const { roomId } = await createInterview();
  const author = await join(roomId, 'sam');
  const started = await open(author.socket, roomId);
  const watcher = await join(roomId, 'priya');
  await open(watcher.socket, roomId);

  // A valid edit that deletes nothing, with a great deal more in it than an edit has.
  const heard = once(watcher.socket, ACTIONS.OPERATION);
  const taken = once(author.socket, ACTIONS.ACK);
  author.socket.emit(ACTIONS.OPERATION, {
    roomId,
    epoch: started.epoch,
    message: {
      type: 'op',
      revision: started.revision,
      seq: 1,
      op: { ...deleting(0, 0), cargo: 'x'.repeat(100000) },
      alsoCargo: 'y'.repeat(100000),
    },
  });
  const passedOn = await heard;
  assert.equal((await taken).type, 'ack');
  assert.deepEqual(Object.keys(passedOn.op).sort(), ['content', 'length', 'position', 'type']);
  assert.ok(JSON.stringify(passedOn).length < 500, 'what the room was sent carries more than the edit');

  const back = await join(roomId, 'lee');
  const caughtUp = once(back.socket, ACTIONS.MISSED);
  back.socket.emit(ACTIONS.RESYNC, { roomId, revision: started.revision, epoch: started.epoch });
  const { missed } = await caughtUp;
  assert.equal(missed.length, 1);
  assert.ok(JSON.stringify(missed).length < 500, 'what the room remembers carries more than the edit');
});

test('what a room remembers of its edits is bounded by how much text was in them, not only by how many', async () => {
  const { roomId } = await createInterview();
  const { socket } = await join(roomId, 'sam');
  const started = await open(socket, roomId);
  const block = 'x'.repeat(40000);
  const edits = 60;

  for (let i = 0; i < edits; i += 2) {
    assert.equal((await type(socket, roomId, started.revision + i, i + 1, inserting(0, block))).type, 'ack');
    assert.equal((await type(socket, roomId, started.revision + i + 1, i + 2, deleting(0, block.length))).type, 'ack');
  }
  const { history, revision } = otRooms.stats().find((room) => room.roomId === roomId);
  assert.equal(revision, started.revision + edits);
  assert.ok(history < edits, `all ${history} edits are still held`);
  // Every other one of them is the block going in.
  assert.ok(Math.floor(history / 2) * block.length <= otRooms.RETAIN_CHARS, `${history} edits held`);
  assert.equal(otRooms.document(roomId), started.document);

  // Whoever is further behind than that is given the text, as they are past the other limit.
  const behind = await join(roomId, 'priya');
  const given = once(behind.socket, ACTIONS.INIT);
  behind.socket.emit(ACTIONS.RESYNC, { roomId, revision: started.revision, epoch: started.epoch });
  assert.equal((await given).revision, revision);
});

test('an edit with a carriage return in it is refused, and the room is as it was', async () => {
  const { roomId } = await createInterview();
  const { socket } = await join(roomId, 'sam');
  const started = await open(socket, roomId);
  const watcher = await join(roomId, 'priya');
  await open(watcher.socket, roomId);
  const passedOn = [];
  watcher.socket.on(ACTIONS.OPERATION, (edit) => passedOn.push(edit));

  for (const text of ['one\r\ntwo', '\r', 'old mac\rline']) {
    const refused = once(socket, ACTIONS.OT_ERROR);
    socket.emit(ACTIONS.OPERATION, {
      roomId,
      epoch: started.epoch,
      message: { type: 'op', revision: started.revision, seq: 1, op: inserting(0, text) },
    });
    assert.equal((await refused).code, 'carriage-return');
  }
  await quiet();
  assert.deepEqual(passedOn, []);
  assert.equal(otRooms.document(roomId), started.document);

  // And the same line ended the way an editor ends one is an edit like any other.
  assert.equal((await type(socket, roomId, started.revision, 1, inserting(0, 'one\ntwo'))).type, 'ack');
});

test('an edit that does not say which life of the room it was written to is not applied', async () => {
  const { roomId } = await createInterview();
  const { socket } = await join(roomId, 'sam');
  const started = await open(socket, roomId);
  assert.equal(typeof started.epoch, 'string');
  assert.ok(started.epoch.length >= 16);
  const watcher = await join(roomId, 'priya');
  // The same life of the room, so the same word for it.
  assert.equal((await open(watcher.socket, roomId)).epoch, started.epoch);
  const passedOn = [];
  watcher.socket.on(ACTIONS.OPERATION, (edit) => passedOn.push(edit));

  for (const epoch of [undefined, null, '', 'some-other-life', 0, { toString: () => started.epoch }, [started.epoch]]) {
    const refused = once(socket, ACTIONS.OT_ERROR);
    socket.emit(ACTIONS.OPERATION, {
      roomId,
      message: { type: 'op', revision: started.revision, seq: 1, op: inserting(0, 'not applied') },
      ...(epoch !== undefined && { epoch }),
    });
    const { code, reason } = await refused;
    assert.equal(code, 'wrong-epoch');
    assert.equal(typeof reason, 'string');
  }
  await quiet();
  assert.deepEqual(passedOn, []);
  assert.equal(otRooms.document(roomId), started.document);
});

test('a room let go of and opened again is not the room it was, whatever its revision says', async () => {
  const { roomId } = await createInterview();
  const first = await join(roomId, 'sam');
  const started = await open(first.socket, roomId);
  await type(first.socket, roomId, started.revision, 1, inserting(0, 'gone with the room\n'));
  first.socket.close();
  await quiet();

  // Opened again from its starter, and one edit later it is at the revision the first one reached.
  const second = await join(roomId, 'priya');
  const reopened = await open(second.socket, roomId);
  assert.notEqual(reopened.epoch, started.epoch);
  await type(second.socket, roomId, reopened.revision, 1, inserting(0, 'a different line\n'));
  const now = otRooms.snapshot(roomId);
  assert.equal(now.revision, started.revision + 1);

  // Somebody who was in the first one comes back at that revision. They
  // used to be told they had missed nothing, with other text on their screen.
  const back = await join(roomId, 'sam');
  const given = once(back.socket, ACTIONS.INIT);
  back.socket.emit(ACTIONS.RESYNC, { roomId, revision: started.revision + 1, epoch: started.epoch });
  const init = await given;
  assert.equal(init.document, now.document);
  assert.equal(init.epoch, reopened.epoch);

  // And what they were holding for the old room is refused by the new one.
  const refused = once(back.socket, ACTIONS.OT_ERROR);
  back.socket.emit(ACTIONS.OPERATION, {
    roomId,
    epoch: started.epoch,
    message: { type: 'op', revision: started.revision + 1, seq: 1, op: deleting(0, 5) },
  });
  assert.equal((await refused).code, 'wrong-epoch');
  assert.equal(otRooms.document(roomId), now.document);

  // Asking to be caught up without saying which room it has is answered the same way.
  const unsaid = once(back.socket, ACTIONS.INIT);
  back.socket.emit(ACTIONS.RESYNC, { roomId, revision: now.revision });
  assert.equal((await unsaid).epoch, reopened.epoch);
});

test('a room takes so many people and no more, and says so to the next', async () => {
  const { roomId } = await createInterview();
  const inside = await Promise.all(Array.from({ length: MAX_ROOM_PEOPLE }, (_, i) => join(roomId, `guest ${i}`)));
  // Arriving together, so whichever of them was let in last saw all of them.
  assert.equal(Math.max(...inside.map(({ joined }) => joined.clients.length)), MAX_ROOM_PEOPLE);

  const late = await stranger();
  const told = [];
  for (const { socket } of inside.slice(0, 3)) socket.on(ACTIONS.JOINED, (joined) => told.push(joined));
  const answer = await late.emitWithAck(ACTIONS.JOIN, { roomId, username: 'one too many' });
  assert.equal(answer.full, true);
  assert.match(answer.reason, new RegExp(String(MAX_ROOM_PEOPLE)));
  // Not in it by another door: no text, and nobody was told they had arrived.
  const refused = once(late, ACTIONS.OT_ERROR);
  late.emit(ACTIONS.SYNC, { roomId });
  assert.equal((await refused).code, 'not-in-room');
  assert.deepEqual(told, []);

  // Several at once are all refused: none of them is the last one in.
  const more = await Promise.all(Array.from({ length: 5 }, () => stranger()));
  const answers = await Promise.all(more.map((socket) => socket.emitWithAck(ACTIONS.JOIN, { roomId, username: 'late' })));
  assert.deepEqual(answers.map((each) => each.full), [true, true, true, true, true]);

  // Somebody already in it, asking again, is not one more.
  assert.deepEqual(await inside[0].socket.emitWithAck(ACTIONS.JOIN, { roomId, username: 'guest 0' }), { joined: true });

  // And when one of them goes, there is room for one.
  inside[1].socket.close();
  await quiet();
  assert.deepEqual(await late.emitWithAck(ACTIONS.JOIN, { roomId, username: 'one too many' }), { joined: true });
  assert.equal((await more[0].emitWithAck(ACTIONS.JOIN, { roomId, username: 'late' })).full, true);
});

test('the number a recording knows a connection by is not one a restarted server would give out again', async () => {
  const { roomId, cookie } = await createInterview();
  const people = [];
  for (const name of ['sam', 'priya', 'lee']) {
    const { socket } = await join(roomId, name);
    await open(socket, roomId);
    people.push(socket);
  }
  const { recording: recorded } = await (await fetch(recordingAt(roomId), { headers: { cookie } })).json();
  const numbers = recorded.events.filter(({ kind }) => kind === 'joined').map(({ who }) => who);

  assert.equal(new Set(numbers).size, 3);
  for (const who of numbers) {
    // Counted up from one by each process, the second server's first
    // arrival was the first server's first arrival to anybody watching back.
    assert.ok(Number.isSafeInteger(who) && who >= 2 ** 32, `${who} is a number a counter would reach`);
  }
});

test('where a cursor is, as kept for whoever arrives next, is a cursor and nothing else', async () => {
  const { roomId } = await createInterview();
  const mover = await join(roomId, 'sam');
  await open(mover.socket, roomId);
  mover.socket.emit(ACTIONS.CURSOR, {
    roomId,
    selection: { anchor: 1, head: 2, cargo: 'x'.repeat(50000) },
    revision: 0,
    username: 'priya',
    cargo: 'y'.repeat(50000),
  });
  await quiet();

  const arriving = await join(roomId, 'lee');
  const { cursors } = await open(arriving.socket, roomId);
  assert.deepEqual(cursors, [{ socketId: mover.socket.id, selection: { anchor: 1, head: 2 }, revision: 0, username: 'sam' }]);

  // The module on its own, handed something no caller here would hand it.
  otRooms.cursor(roomId, mover.socket.id, { selection: { anchor: 3, head: 3, cargo: 'x' }, revision: 1, username: 'sam', cargo: 'y' });
  otRooms.cursor(roomId, mover.socket.id, { selection: { anchor: 'here', head: 3 }, revision: 1 });
  const again = once(arriving.socket, ACTIONS.MISSED);
  arriving.socket.emit(ACTIONS.RESYNC, { roomId, revision: 0, epoch: epochOf.get(arriving.socket) });
  assert.deepEqual((await again).cursors, [{ socketId: mover.socket.id, selection: { anchor: 3, head: 3 }, revision: 1, username: 'sam' }]);
});

test('who has been in a room is a list with an end to it', async (t) => {
  const store = await withStore(t);
  const { roomId } = await createInterview();
  const keeper = await join(roomId, 'the host');
  await open(keeper.socket, roomId);

  for (let i = 0; i < MAX_REMEMBERED + 15; i++) {
    const { socket } = await join(roomId, `passing through ${i}`);
    await open(socket, roomId);
    socket.close();
  }
  await quiet();

  const kept = store.users.get(roomId);
  assert.ok(kept.size <= MAX_REMEMBERED, `${kept.size} names are kept`);
  assert.ok(kept.has(`passing through ${MAX_REMEMBERED + 14}`), 'the latest to arrive was not kept');
});

test('a write that fails is tried again without waiting for the next edit, and not for ever', async (t) => {
  const store = fakeStore();
  let writes = 0;
  const write = store.setWithExpiration;
  store.setWithExpiration = function counted(...args) {
    if (String(args[0]).startsWith('ot:doc:')) writes += 1;
    return write.apply(this, args);
  };
  interviews.use(store);
  await otRooms.init(store, { lingerMs: 0, saveRetryMs: [100, 100, 100] });
  t.after(() => {
    interviews.use(null);
    return otRooms.init(null, { lingerMs: 0 });
  });

  const { roomId } = await createInterview();
  const { socket } = await join(roomId, 'sam');
  const started = await open(socket, roomId);
  store.down = true;
  await type(socket, roomId, started.revision, 1, inserting(0, '// the last line anybody typed\n'));

  // The write a moment after the edit fails, and so do the three after it. Then it stops asking.
  await quiet(2800);
  assert.equal(writes, 4);
  await quiet(300);
  assert.equal(writes, 4);
  assert.equal(store.data.has(`ot:doc:${roomId}`), false);

  // The next edit starts over, and this time the store comes back between tries.
  await type(socket, roomId, started.revision + 1, 2, inserting(0, '// and one more\n'));
  await quiet(2150);
  assert.ok(writes > 4, 'the write after the edit has not been tried');
  store.down = false;
  await quiet(300);
  assert.ok(JSON.parse(store.data.get(`ot:doc:${roomId}`)).document.startsWith('// and one more\n// the last line'));
  // Written, so nothing more is owed.
  const settled = writes;
  await quiet(250);
  assert.equal(writes, settled);
});
