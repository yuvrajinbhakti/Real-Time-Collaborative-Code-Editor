/**
 * The interview layer, end to end: a real HTTP server, real Socket.IO clients.
 *
 * Run with `npm run test:server`. The editing protocol has its own harnesses
 * (`test-convergence.mjs`, `chaos/`); this covers what sits around the text:
 * who is the host, which language the room is in, what question it was put,
 * whose output everybody is looking at, and what the interviewer wrote down
 * where nobody else is.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { io: connect } = require('socket.io-client');

const ACTIONS = require('./src/Actions');
const { LANGUAGES } = require('./src/languages');
const { MAX_QUESTION_PROMPT, MAX_NOTES } = require('./src/limits');
const interviews = require('./interviews');
const notes = require('./notes');
const questions = require('./questions');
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
