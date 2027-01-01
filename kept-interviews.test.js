/**
 * Interviews kept on an account, end to end: a real HTTP server, real
 * Socket.IO clients and a real Postgres.
 *
 * Run with `npm run test:server`. Skipped where there is no Postgres to run
 * against; see `test-postgres.js`. What is covered is what having an owner
 * changes: who the host is, where the notes, the code and the recording are
 * written and under what, and how an interview and an account are deleted.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { Server } = require('socket.io');
const { io: connect } = require('socket.io-client');

const ACTIONS = require('./src/Actions');
const accounts = require('./accounts');
const accountRoutes = require('./account-routes');
const collabSocket = require('./collab-socket');
const db = require('./db');
const interviews = require('./interviews');
const interviewRoutes = require('./interview-routes');
const kept = require('./kept-interviews');
const keptRecordings = require('./kept-recordings');
const notes = require('./notes');
const otRooms = require('./ot-rooms');
const otStore = require('./ot-store');
const questions = require('./questions');
const recording = require('./recording');
const vault = require('./vault');
const { fakeStore } = require('./fake-store');
const { needsPostgres, startDatabase } = require('./test-postgres');

const scratch = mkdtempSync(path.join(os.tmpdir(), 'kept-interviews-test-'));
const outbox = path.join(scratch, 'outbox');
const DATA_KEY = crypto.randomBytes(32).toString('base64');
let database = null;
let server = null;
let base = '';
const sockets = [];

const env = (more = {}) => ({
  DATABASE_URL: database.url,
  PUBLIC_URL: 'https://interviews.example',
  MAIL_OUTBOX: outbox,
  NODE_ENV: 'test',
  DATA_KEY,
  ...more,
});

const json = (method, address, body, headers = {}) =>
  fetch(base + address, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

// A file is there a moment before its text is: one with nothing in it yet is not a message yet.
const mailed = () =>
  existsSync(outbox) ? readdirSync(outbox).sort().filter((file) => statSync(path.join(outbox, file)).size > 0) : [];
const quiet = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
const once = (socket, event) => new Promise((resolve) => socket.once(event, resolve));

/** Sign in as `email` and resolve to the Cookie header that says so. */
async function signIn(email) {
  const already = mailed().length;
  assert.equal((await json('POST', '/api/sign-in', { email })).status, 202);
  for (let waited = 0; waited < 200 && mailed().length <= already; waited += 1) await quiet(10);
  assert.equal(mailed().length, already + 1, `${email} was sent a link (an address gets ${accounts.LINKS_AT_ONCE} at once)`);
  const token = JSON.parse(readFileSync(path.join(outbox, mailed().at(-1)), 'utf8')).text.match(/#token=([A-Za-z0-9_-]+)/)[1];
  const finished = await json('POST', '/api/sign-in/finish', { token });
  assert.equal(finished.status, 200);
  return finished.headers.getSetCookie().find((cookie) => cookie.startsWith('__Host-ivs=')).split(';')[0];
}

/** Create an interview as whoever `cookie` says, or as nobody. */
async function create(cookie) {
  const response = await fetch(`${base}/api/interviews`, { method: 'POST', headers: cookie ? { cookie } : {} });
  assert.equal(response.status, 201);
  const hostCookie = response.headers.getSetCookie().find((set) => !set.startsWith('__Host-ivs='));
  return { roomId: (await response.json()).roomId, hostCookie: hostCookie?.split(';')[0] ?? null };
}

const about = async (roomId, cookie) => (await fetch(`${base}/api/interviews/${roomId}`, { headers: cookie ? { cookie } : {} })).json();
const notesAt = (roomId) => `/api/interviews/${roomId}/notes`;
const readNotes = (roomId, cookie) => fetch(base + notesAt(roomId), { headers: cookie ? { cookie } : {} });
const row = async (roomId) => (await db.query('SELECT * FROM interviews WHERE room_id = $1', [roomId])).rows[0];

/**
 * Which life of a room each socket was last told it is in. Every edit says
 * which, and one that does not, or names another, is refused: kept here as
 * an editor keeps it, from whatever handed it the text.
 */
const epochOf = new WeakMap();

async function join(roomId, username, cookie) {
  const socket = connect(base, { transports: ['websocket'], reconnection: false, extraHeaders: cookie ? { cookie } : {} });
  sockets.push(socket);
  for (const event of [ACTIONS.INIT, ACTIONS.MISSED]) socket.on(event, ({ epoch }) => epochOf.set(socket, epoch));
  await once(socket, 'connect');
  const joined = once(socket, ACTIONS.JOINED);
  socket.emit(ACTIONS.JOIN, { roomId, username });
  return { socket, joined: await joined };
}

const roleOf = (joined, socket) => joined.clients.find((client) => client.socketId === socket.id)?.role;

function open(socket, roomId) {
  const init = once(socket, ACTIONS.INIT);
  socket.emit(ACTIONS.SYNC, { roomId });
  return init;
}

function type(socket, roomId, revision, seq, op) {
  const taken = once(socket, ACTIONS.ACK);
  socket.emit(ACTIONS.OPERATION, { roomId, message: { type: 'op', revision, seq, op }, epoch: epochOf.get(socket) });
  return taken;
}

const accountId = async (email) => (await db.query('SELECT id FROM accounts WHERE email = $1', [email])).rows[0].id;

/**
 * Run `body` with a stand-in for Redis wired in, as a deployment that has
 * REDIS_URL has one. The rest of this file runs without, as one that has
 * only a database does.
 */
async function withStore(body) {
  const store = fakeStore();
  interviews.use(store);
  otStore.use(store);
  try {
    await body(store);
  } finally {
    interviews.use(null);
    otStore.use(null);
  }
}

let inserting;
let removing;

test.before(async () => {
  ({ insert: inserting, remove: removing } = await import('ot-core'));
  if (needsPostgres.skip) return;
  database = await startDatabase();
  await accounts.start(env(), { forgotten: interviewRoutes.forgetHere });
  interviews.keepOn(kept);

  const app = express();
  const jsonBody = express.json({ limit: '1mb' });
  app.use((req, res, next) => (interviewRoutes.readsOwnBody(req) || accountRoutes.readsOwnBody(req) ? next() : jsonBody(req, res, next)));
  interviewRoutes.attach(app);
  accountRoutes.attach(app);
  server = http.createServer(app);
  collabSocket.attach(new Server(server));
  // A room is dropped the moment it empties, so that reopening one reads it
  // back from where it was written.
  await otRooms.init(null, { lingerMs: 0 });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://localhost:${server.address().port}`;
});

test.after(async () => {
  for (const socket of sockets) socket.close();
  server?.close();
  server?.closeAllConnections();
  interviews.keepOn(null);
  await accounts.stop();
  await database?.stop();
  rmSync(scratch, { recursive: true, force: true });
});

test('whoever is signed in when they create an interview is its host, from any browser, with no secret in a cookie', needsPostgres, async () => {
  const ada = await signIn('ada@example.com');
  const { roomId, hostCookie } = await create(ada);
  assert.equal(hostCookie, null, 'there is no browser secret to hand out');

  assert.deepEqual(await about(roomId, ada), { roomId, language: 'javascript', endedAt: null, role: 'host', kept: true, hasQuestion: false });
  // Another machine: a new session for the same account, and nothing else.
  const elsewhere = await signIn('ada@example.com');
  assert.equal((await about(roomId, elsewhere)).role, 'host');
  assert.deepEqual(await about(roomId), { roomId, language: 'javascript', endedAt: null, role: 'guest', kept: true, hasQuestion: false });
  const grace = await signIn('grace@example.com');
  assert.equal((await about(roomId, grace)).role, 'guest');

  const host = await join(roomId, 'ada', elsewhere);
  assert.equal(roleOf(host.joined, host.socket), 'host');
  const guest = await join(roomId, 'sam');
  assert.equal(roleOf(guest.joined, guest.socket), 'guest');
  const other = await join(roomId, 'grace', grace);
  assert.equal(roleOf(other.joined, other.socket), 'guest');

  // Signed out, the session that was the host is nobody: on a page, and on
  // the socket it opened while it was somebody.
  const question = { id: questions.list()[0].id };
  assert.equal(await host.socket.emitWithAck(ACTIONS.QUESTION, { roomId, question }), true);
  await quiet(400);
  await json('POST', '/api/sign-out', {}, { cookie: elsewhere });
  assert.equal((await about(roomId, elsewhere)).role, 'guest');
  assert.equal(await host.socket.emitWithAck(ACTIONS.QUESTION, { roomId, question: null }), false);
  assert.deepEqual((await row(roomId)).question, question, 'and what it tried to change is as it was');

  // Another site, with the browser's cookie attached to its request, keeps nothing on the account:
  // it is refused, where it used to be given an interview that nobody kept.
  const mine = async () => (await (await fetch(`${base}/api/interviews`, { headers: { cookie: ada } })).json()).interviews.length;
  const before = await mine();
  const forged = await fetch(`${base}/api/interviews`, { method: 'POST', headers: { cookie: ada, origin: 'https://elsewhere.example' } });
  assert.equal(forged.status, 403);
  assert.equal((await forged.json()).roomId, undefined);
  assert.equal(await mine(), before);
});

test('the notes, the code and the recording of a kept interview are in the database, sealed, and come back from it', needsPostgres, async () => {
  const ada = await signIn('hopper@example.com');
  const { roomId } = await create(ada);
  const written = { text: 'Talked through the edge cases first.', ratings: { code: 4 }, verdict: 'yes' };
  assert.equal((await json('PUT', notesAt(roomId), written, { cookie: ada })).status, 204);

  const host = await join(roomId, 'ada', ada);
  const started = await open(host.socket, roomId);
  await type(host.socket, roomId, started.revision, 1, inserting(0, 'const answer = 42; // kept\n'));
  host.socket.emit(ACTIONS.PASTE, { roomId, chars: 300 });
  await quiet();
  host.socket.close();
  await quiet(400);

  const stored = await row(roomId);
  for (const column of ['notes', 'document', 'recording']) {
    assert.match(stored[column], /^v1\./, `${column} is sealed`);
    for (const plain of ['edge cases', 'answer = 42', 'kept']) assert.ok(!stored[column].includes(plain), `${column} holds no plain text`);
  }
  assert.ok(stored.revision > started.revision);
  // Each is sealed for what it is: one cannot be passed off as another.
  assert.equal(vault.open(stored.notes, roomId, 'interview-code'), null);
  assert.equal(vault.open(stored.document, roomId, 'interview-recording'), null);
  // And for the interview it belongs to.
  assert.equal(vault.open(stored.document, crypto.randomUUID(), 'interview-code'), null);

  // Nothing of it is left in this process: the room went when it emptied, and the recording once it was written.
  await keptRecordings.saveAll({ holdMs: 0 });
  assert.equal(otRooms.snapshot(roomId), null);
  assert.equal(recording.has(roomId), false);

  // A process that has only just started, as far as the interview goes.
  delete require.cache[require.resolve('./interviews')];
  const restarted = require('./interviews');
  restarted.keepOn(kept);
  try {
    assert.deepEqual(await restarted.find(roomId), { roomId, language: 'javascript', endedAt: null });
    assert.equal(await restarted.ownerOf(roomId), (await db.query(`SELECT id FROM accounts WHERE email = 'hopper@example.com'`)).rows[0].id);
  } finally {
    // The rooms write through whichever copy was wired last.
    interviews.keepOn(kept);
  }

  // From another machine, later.
  const later = await signIn('hopper@example.com');
  assert.deepEqual(await (await readNotes(roomId, later)).json(), { notes: written });
  const back = await join(roomId, 'ada', later);
  const reopened = await open(back.socket, roomId);
  assert.ok(reopened.document.startsWith('const answer = 42; // kept\n'), 'the code came back from the database');
  assert.equal(reopened.revision, stored.revision);

  const watched = await (await fetch(`${base}/api/interviews/${roomId}/recording`, { headers: { cookie: later } })).json();
  const kinds = watched.recording.events.map((event) => event.kind);
  // One recording carried on, and not a second begun over the first.
  assert.deepEqual(kinds, ['joined', 'insert', 'paste', 'left', 'joined']);
  assert.equal(watched.recording.events[1].text, 'const answer = 42; // kept\n');
  assert.equal(watched.recording.restarted, false);

  // Nobody else reads any of it.
  const grace = await signIn('outsider@example.com');
  for (const cookie of [grace, undefined]) {
    assert.equal((await readNotes(roomId, cookie)).status, 403);
    assert.equal((await fetch(`${base}/api/interviews/${roomId}/recording`, { headers: cookie ? { cookie } : {} })).status, 403);
    assert.equal((await json('PUT', notesAt(roomId), written, cookie ? { cookie } : {})).status, 403);
  }
  back.socket.close();
  await quiet();
});

test('an interview begun without signing in is kept by its host signing in, and the browser secret is then nothing', needsPostgres, async () => {
  const { roomId, hostCookie } = await create();
  assert.ok(hostCookie);
  assert.equal((await about(roomId, hostCookie)).kept, false);
  const written = { text: 'Written before signing in.', ratings: {}, verdict: null };
  assert.equal((await json('PUT', notesAt(roomId), written, { cookie: hostCookie })).status, 204);

  const host = await join(roomId, 'priya', hostCookie);
  const started = await open(host.socket, roomId);
  await type(host.socket, roomId, started.revision, 1, inserting(0, '# before\n'));

  const keep = (headers) => json('POST', `/api/interviews/${roomId}/keep`, {}, headers);
  const priya = await signIn('priya@example.com');
  // Each of the two things alone is not enough, and neither is another site with both.
  assert.equal((await keep({ cookie: hostCookie })).status, 401);
  assert.equal((await keep({ cookie: priya })).status, 403);
  assert.equal((await keep({})).status, 403);
  assert.equal((await keep({ cookie: `${hostCookie}; ${priya}`, origin: 'https://elsewhere.example' })).status, 403);
  assert.equal(await row(roomId), undefined);

  const done = await keep({ cookie: `${hostCookie}; ${priya}` });
  assert.equal(done.status, 204);
  assert.ok(done.headers.getSetCookie().some((set) => set.startsWith(`${hostCookie.split('=')[0]}=;`)), 'the browser is told to drop the secret');
  await quiet();

  assert.deepEqual(await about(roomId, priya), { roomId, language: 'javascript', endedAt: null, role: 'host', kept: true, hasQuestion: false });
  assert.equal((await about(roomId, hostCookie)).role, 'guest', 'the secret no longer makes anybody the host');
  assert.equal((await readNotes(roomId, hostCookie)).status, 403);
  // What was written under the browser's secret is read under the account.
  assert.deepEqual(await (await readNotes(roomId, priya)).json(), { notes: written });

  const stored = await row(roomId);
  assert.ok(vault.open(stored.document, roomId, 'interview-code').toString().startsWith('# before\n'), 'the open room was written across');
  assert.match(stored.recording, /^v1\./);

  // Again is nothing; somebody else cannot take it.
  assert.equal((await keep({ cookie: priya })).status, 204);
  assert.equal((await keep({ cookie: await signIn('rival@example.com') })).status, 403);
  host.socket.close();
  await quiet();
});

test('that a kept interview has ended is in the database, comes back from it, and is carried over by one kept afterwards', needsPostgres, async () => {
  const end = (socket, roomId, ended) => socket.emitWithAck(ACTIONS.ENDED, { roomId, ended });
  const ada = await signIn('lovelace@example.com');
  const { roomId } = await create(ada);
  const host = await join(roomId, 'ada', ada);
  const started = await open(host.socket, roomId);
  assert.equal((await row(roomId)).ended_at, null);

  // The host is the account, and nobody else, as for everything else.
  const guest = await join(roomId, 'sam');
  assert.equal(await end(guest.socket, roomId, true), false);
  assert.equal(await end(host.socket, roomId, true), true);
  const endedAt = interviews.endedAt(roomId);
  assert.equal((await row(roomId)).ended_at.getTime(), endedAt);

  const refused = once(host.socket, ACTIONS.OT_ERROR);
  host.socket.emit(ACTIONS.OPERATION, {
    roomId,
    message: { type: 'op', revision: started.revision, seq: 1, op: inserting(0, 'late\n') },
    epoch: epochOf.get(host.socket),
  });
  assert.equal((await refused).code, 'ended');

  // A process that has only just started, as far as the interview goes.
  delete require.cache[require.resolve('./interviews')];
  const restarted = require('./interviews');
  restarted.keepOn(kept);
  try {
    assert.equal((await restarted.find(roomId)).endedAt, endedAt);
    assert.equal(await restarted.setLanguage(roomId, 'python'), false);
  } finally {
    interviews.keepOn(kept);
  }

  await quiet(300);
  assert.equal(await end(host.socket, roomId, false), true);
  assert.equal((await row(roomId)).ended_at, null);
  host.socket.close();
  guest.socket.close();

  // Ended in a browser that was not signed in, and kept after.
  const begun = await create();
  const browser = await join(begun.roomId, 'priya', begun.hostCookie);
  assert.equal(await end(browser.socket, begun.roomId, true), true);
  const whenEnded = interviews.endedAt(begun.roomId);
  const priya = await signIn('priya.ended@example.com');
  assert.equal((await json('POST', `/api/interviews/${begun.roomId}/keep`, {}, { cookie: `${begun.hostCookie}; ${priya}` })).status, 204);
  assert.equal((await row(begun.roomId)).ended_at.getTime(), whenEnded);
  assert.equal((await about(begun.roomId, priya)).endedAt, whenEnded);
  browser.socket.close();
  await quiet();
});

test('an account lists its own interviews, and deletes them, and nobody else can do either', needsPostgres, async () => {
  const linus = await signIn('linus@example.com');
  assert.equal((await fetch(`${base}/api/interviews`)).status, 401);
  assert.deepEqual((await (await fetch(`${base}/api/interviews`, { headers: { cookie: linus } })).json()).interviews, []);

  const first = await create(linus);
  const second = await create(linus);
  const listed = await (await fetch(`${base}/api/interviews`, { headers: { cookie: linus } })).json();
  assert.deepEqual(listed.interviews.map((interview) => interview.roomId), [second.roomId, first.roomId], 'newest first');
  assert.deepEqual(Object.keys(listed.interviews[0]).sort(), ['createdAt', 'language', 'question', 'roomId', 'touchedAt']);
  assert.equal(listed.keptForDays, kept.KEEP_DAYS);

  const grace = await signIn('neighbour@example.com');
  const theirs = (await (await fetch(`${base}/api/interviews`, { headers: { cookie: grace } })).json()).interviews.map((interview) => interview.roomId);
  assert.ok(!theirs.includes(first.roomId) && !theirs.includes(second.roomId));

  const remove = (roomId, headers) => fetch(`${base}/api/interviews/${roomId}`, { method: 'DELETE', headers });
  assert.equal((await remove(first.roomId, {})).status, 401);
  // Somebody else's is answered as one that is not there, like one that is not.
  assert.equal((await remove(first.roomId, { cookie: grace })).status, 404);
  assert.equal((await remove(crypto.randomUUID(), { cookie: linus })).status, 404);
  assert.equal((await remove(first.roomId, { cookie: linus, origin: 'https://elsewhere.example' })).status, 403);

  // Somebody being in it does not keep it: they are put out.
  const guest = await join(first.roomId, 'sam');
  await open(guest.socket, first.roomId);
  const putOut = once(guest.socket, 'disconnect');

  assert.equal((await remove(first.roomId, { cookie: linus })).status, 204);
  await putOut;
  assert.equal(otRooms.snapshot(first.roomId), null);
  assert.equal(await row(first.roomId), undefined);
  assert.equal((await fetch(`${base}/api/interviews/${first.roomId}`)).status, 404);
  assert.equal(recording.has(first.roomId), false);
  assert.equal((await remove(first.roomId, { cookie: linus })).status, 404, 'once');
  // The link to it opens nothing, for a socket as for a page.
  const late = connect(base, { transports: ['websocket'], reconnection: false });
  sockets.push(late);
  await once(late, 'connect');
  assert.deepEqual(await late.emitWithAck(ACTIONS.JOIN, { roomId: first.roomId, username: 'sam' }), { gone: true });

  assert.ok(await row(second.roomId), 'the other one is untouched');
});

test('deleting an account deletes every interview on it, here and in the database', needsPostgres, async () => {
  const cookie = await signIn('leaving@example.com');
  const { roomId } = await create(cookie);
  await json('PUT', notesAt(roomId), { text: 'To be forgotten.', ratings: {}, verdict: null }, { cookie });

  const guest = await join(roomId, 'sam');
  await open(guest.socket, roomId);
  const putOut = once(guest.socket, 'disconnect');

  assert.equal((await fetch(`${base}/api/account`, { method: 'DELETE', headers: { cookie } })).status, 204);
  await putOut;
  assert.equal(await row(roomId), undefined);
  assert.equal((await fetch(`${base}/api/interviews/${roomId}`)).status, 404);
  assert.equal(await interviews.sealedNotesOf(roomId), null);
  assert.equal(recording.has(roomId), false);
});

test('an account keeps only so many interviews, and is told when it is full', needsPostgres, async () => {
  const cookie = await signIn('busy@example.com');
  const { rows } = await db.query(`SELECT id FROM accounts WHERE email = 'busy@example.com'`);
  await db.query(
    `INSERT INTO interviews (room_id, owner_id, language) SELECT gen_random_uuid(), $1, 'javascript' FROM generate_series(1, $2)`,
    [rows[0].id, kept.MAX_PER_ACCOUNT]
  );
  const refused = await fetch(`${base}/api/interviews`, { method: 'POST', headers: { cookie } });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).message, /as many interviews as it can/);

  // One begun without signing in cannot be added to it either, and stays as it was.
  const { roomId, hostCookie } = await create();
  const full = await json('POST', `/api/interviews/${roomId}/keep`, {}, { cookie: `${hostCookie}; ${cookie}` });
  assert.equal(full.status, 409);
  assert.equal((await about(roomId, hostCookie)).role, 'host');
});

test('the key can be changed: what the old one sealed still opens, and is sealed under the new one when next saved', needsPostgres, async () => {
  const cookie = await signIn('rotating@example.com');
  const { roomId } = await create(cookie);
  const written = { text: 'Sealed under the first key.', ratings: {}, verdict: null };
  await json('PUT', notesAt(roomId), written, { cookie });
  const before = (await row(roomId)).notes;
  const first = await join(roomId, 'ada', cookie);
  const started = await open(first.socket, roomId);
  await type(first.socket, roomId, started.revision, 1, inserting(0, '// under the first key\n'));
  first.socket.close();
  await quiet(400);
  const codeBefore = (await row(roomId)).document;

  const next = crypto.randomBytes(32).toString('base64');
  try {
    vault.use({ DATA_KEY: next, DATA_KEY_OLD: DATA_KEY });
    assert.deepEqual(await (await readNotes(roomId, cookie)).json(), { notes: written });
    await json('PUT', notesAt(roomId), { ...written, text: 'Saved again.' }, { cookie });
    const after = (await row(roomId)).notes;
    assert.notEqual(after, before);
    // The code too: it opens, and is sealed under the new key when the room is next written.
    const second = await join(roomId, 'ada', cookie);
    const reopened = await open(second.socket, roomId);
    assert.ok(reopened.document.startsWith('// under the first key\n'));
    await type(second.socket, roomId, reopened.revision, 1, inserting(0, '// and the second\n'));
    second.socket.close();
    await quiet(400);
    const codeAfter = (await row(roomId)).document;

    // With the old key gone, what was saved again still opens, and what was not does not.
    vault.use({ DATA_KEY: next });
    assert.equal((await (await readNotes(roomId, cookie)).json()).notes.text, 'Saved again.');
    assert.ok(vault.open(after, roomId, 'interview-notes'));
    assert.equal(vault.open(before, roomId, 'interview-notes'), null);
    assert.ok(vault.open(codeAfter, roomId, 'interview-code').toString().startsWith('// and the second\n'));
    assert.equal(vault.open(codeBefore, roomId, 'interview-code'), null);
  } finally {
    vault.use({ DATA_KEY });
  }
});

test('notes that could not be written to the database are not reported as saved', needsPostgres, async () => {
  const cookie = await signIn('unlucky@example.com');
  const { roomId } = await create(cookie);
  const first = { text: 'Written while all was well.', ratings: {}, verdict: null };
  await json('PUT', notesAt(roomId), first, { cookie });

  await db.query('ALTER TABLE interviews RENAME COLUMN notes TO notes_away');
  try {
    const failed = await json('PUT', notesAt(roomId), { ...first, text: 'Written into nothing.' }, { cookie });
    assert.equal(failed.status, 500);
    assert.ok(!(await failed.text()).includes('notes_away'), 'what went wrong is not passed on');
  } finally {
    await db.query('ALTER TABLE interviews RENAME COLUMN notes_away TO notes');
  }
  assert.equal(vault.open((await row(roomId)).notes, roomId, 'interview-notes') !== null, true);
});

test('what is kept is deleted a year after it was last changed', needsPostgres, async () => {
  const cookie = await signIn('old@example.com');
  const stale = await create(cookie);
  const fresh = await create(cookie);
  await db.query('UPDATE interviews SET touched_at = now() - make_interval(days => $2) WHERE room_id = $1', [stale.roomId, kept.KEEP_DAYS + 1]);
  await db.query('UPDATE interviews SET touched_at = now() - make_interval(days => $2) WHERE room_id = $1', [fresh.roomId, kept.KEEP_DAYS - 1]);
  // And what is on an account nobody has signed in to for two, however lately somebody typed in it.
  const theirs = await create(await signIn('idle@example.com'));
  await db.query(`UPDATE accounts SET signed_in_at = now() - make_interval(days => $1) WHERE email = 'idle@example.com'`, [accounts.ACCOUNT_DAYS + 1]);
  assert.ok(await interviews.find(stale.roomId), 'held by this process, until it is told');

  assert.deepEqual((await accounts.tidy()).sort(), [stale.roomId, theirs.roomId].sort());
  assert.equal(await row(stale.roomId), undefined);
  assert.equal(await row(theirs.roomId), undefined);
  assert.ok(await row(fresh.roomId));
  // This process has let go of them as well: neither is an interview to anybody who has the link.
  assert.equal(await interviews.find(stale.roomId), null);
  assert.equal(await interviews.find(theirs.roomId), null);
  assert.ok(await interviews.find(fresh.roomId));
});

test('a kept room somebody has emptied opens empty, and not as one that cannot be read', needsPostgres, async () => {
  const cookie = await signIn('emptier@example.com');
  const { roomId } = await create(cookie);
  const host = await join(roomId, 'ada', cookie);
  const started = await open(host.socket, roomId);
  const all = [...started.document].length;
  assert.ok(all > 0, 'it opens with a starter in it');
  await type(host.socket, roomId, started.revision, 1, removing(0, all));
  host.socket.close();
  await quiet(400);

  const stored = await row(roomId);
  assert.equal(vault.open(stored.document, roomId, 'interview-code').toString(), '');
  const back = await join(roomId, 'ada', cookie);
  const reopened = await open(back.socket, roomId);
  assert.equal(reopened.document, '', 'as it was left, and not with the starter put back');
  assert.equal(reopened.revision, stored.revision);
  back.socket.close();
  await quiet();
});

test('a recording is written one write at a time, held while one is owed, and let go of only once it has been left alone', needsPostgres, async () => {
  const cookie = await signIn('recorder@example.com');
  const { roomId } = await create(cookie);
  const host = await join(roomId, 'ada', cookie);
  const started = await open(host.socket, roomId);
  await type(host.socket, roomId, started.revision, 1, inserting(0, 'one\n'));
  host.socket.close();
  await quiet(400);
  assert.equal(recording.unsaved(roomId), false, 'written as its only person left');

  // The minute's tick, straight after: written and empty, and only just used.
  await keptRecordings.saveAll();
  assert.equal(recording.has(roomId), true);
  await keptRecordings.saveAll({ holdMs: 0 });
  assert.equal(recording.has(roomId), false);
  // Brought back for a room that is on its way to being opened. A tick in
  // that moment used to let go of it, and the room then began another over it.
  await keptRecordings.restore(roomId);
  await keptRecordings.saveAll();
  assert.equal(recording.has(roomId), true);

  const back = await join(roomId, 'ada', cookie);
  const reopened = await open(back.socket, roomId);
  await type(back.socket, roomId, reopened.revision, 1, inserting(0, 'two\n'));
  await db.query('ALTER TABLE interviews RENAME COLUMN recording TO recording_away');
  try {
    back.socket.close();
    await quiet(400);
    assert.equal(recording.unsaved(roomId), true, 'a write that failed is still owed');
    const tried = await Promise.allSettled([keptRecordings.save(roomId), keptRecordings.save(roomId)]);
    assert.deepEqual(tried.map(({ status }) => status), ['rejected', 'rejected']);
    await keptRecordings.saveAll({ holdMs: 0 });
    assert.equal(recording.has(roomId), true, 'and what is owed is not let go of');
  } finally {
    await db.query('ALTER TABLE interviews RENAME COLUMN recording_away TO recording');
  }

  // Three at once, as a process that is stopping has: each waits for the one before, and the last word is the latest.
  assert.deepEqual(await Promise.all([keptRecordings.save(roomId), keptRecordings.save(roomId), keptRecordings.saveAll({ holdMs: 0 })]), [true, true, 1]);
  assert.equal(recording.has(roomId), false);
  const stored = await kept.recordingOf(roomId);
  assert.deepEqual(stored.events.filter((event) => event.kind === 'insert').map((event) => event.text), ['one\n', 'two\n']);
});

test('a kept recording there is no room to hold is left as it is kept, and not begun again over itself', needsPostgres, async () => {
  const cookie = await signIn('crowded@example.com');
  const { roomId } = await create(cookie);
  const host = await join(roomId, 'ada', cookie);
  const started = await open(host.socket, roomId);
  await type(host.socket, roomId, started.revision, 1, inserting(0, 'one\n'));
  host.socket.close();
  await quiet(400);
  await keptRecordings.saveAll({ holdMs: 0 });
  assert.equal(recording.has(roomId), false, 'written, and let go of');
  const kept1 = await kept.recordingOf(roomId);

  // All that recordings may take but a little, held by rooms with somebody in
  // them, which are never dropped to make room. What is left is a little less
  // than the kept one needs, and enough for one begun now from the room's text.
  const now = Date.now();
  const crowd = [];
  for (let size = recording.MAX_TOTAL_COST - (kept1.cost - 1); size > 0; size -= recording.MAX_COST) {
    const made = await interviews.create(now);
    await otRooms.join(made.roomId, `crowd-${crowd.length}`, 'somebody');
    recording.resume(made.roomId, { document: 'x'.repeat(Math.min(size, recording.MAX_COST)), revision: 0 }, now);
    assert.equal(recording.has(made.roomId), true);
    crowd.push(made.roomId);
  }

  try {
    assert.equal(await keptRecordings.restore(roomId), false);
    const back = await join(roomId, 'ada', cookie);
    const reopened = await open(back.socket, roomId);
    assert.equal(recording.has(roomId), false, 'nothing is begun in its place');
    await type(back.socket, roomId, reopened.revision, 1, inserting(0, 'two\n'));
    back.socket.close();
    await quiet(400);
    await keptRecordings.saveAll({ holdMs: 0 });
    assert.deepEqual(await kept.recordingOf(roomId), kept1, 'what was kept is what is kept');
  } finally {
    for (const [index, crowded] of crowd.entries()) {
      otRooms.leave(crowded, `crowd-${index}`);
      recording.forget(crowded);
    }
  }

  // With room again, it is carried on from where it was.
  assert.equal(await keptRecordings.restore(roomId), true);
  assert.equal(recording.has(roomId), true);
});

test('notes saved while an interview is being kept are kept with it, and notes sealed for the browser are refused once it is', needsPostgres, async () => {
  const { roomId, hostCookie } = await create();
  const secret = hostCookie.split('=')[1];
  const cookie = await signIn('racer@example.com');
  const ownerId = await accountId('racer@example.com');
  const older = { text: 'Written before.', ratings: {}, verdict: null };
  const newer = { text: 'Typed while it was being kept.', ratings: { code: 3 }, verdict: null };
  const reseal = (sealed) => {
    if (sealed === null) return null;
    const opened = notes.open(sealed, secret, roomId);
    return opened ? notes.seal(opened, vault.current, roomId) : undefined;
  };
  const inDatabase = async () => notes.open((await row(roomId)).notes, vault.current, roomId);

  assert.equal(await interviews.keepSealedNotes(roomId, notes.seal(older, secret, roomId)), true);
  const keeping = interviews.keep(roomId, ownerId, reseal);
  // Lands while the database is being written, when the interview is still the browser's.
  assert.equal(await interviews.keepSealedNotes(roomId, notes.seal(newer, secret, roomId)), true);
  assert.equal(await keeping, 'kept');
  assert.deepEqual(await inDatabase(), newer, 'the later notes, sealed for the account');

  // Lands after, sealed under what opens nothing any more: kept would mean kept and never read.
  const late = { ...newer, text: 'Sealed for the browser, too late.' };
  await assert.rejects(interviews.keepSealedNotes(roomId, notes.seal(late, secret, roomId)), { code: interviews.HOST_CHANGED });
  assert.deepEqual(await inDatabase(), newer);

  // The page that sends both, as the one that pressed the button does, has them saved for the account.
  assert.equal((await json('PUT', notesAt(roomId), late, { cookie: `${hostCookie}; ${cookie}` })).status, 204);
  assert.deepEqual(await (await readNotes(roomId, cookie)).json(), { notes: late });
  // The same, with the database failing just as it is brought up to date: said to have failed, and put right by asking again.
  const unlucky = await create();
  const theirSecret = unlucky.hostCookie.split('=')[1];
  const again = (sealed) => (sealed === null ? null : notes.seal(notes.open(sealed, theirSecret, unlucky.roomId), vault.current, unlucky.roomId));
  const stored = async () => notes.open((await row(unlucky.roomId)).notes, vault.current, unlucky.roomId);
  await interviews.keepSealedNotes(unlucky.roomId, notes.seal(older, theirSecret, unlucky.roomId));
  const working = kept.save;
  kept.save = async () => {
    throw new Error('the database is not answering');
  };
  try {
    const failing = interviews.keep(unlucky.roomId, ownerId, again);
    await interviews.keepSealedNotes(unlucky.roomId, notes.seal(newer, theirSecret, unlucky.roomId));
    await assert.rejects(failing, /brought up to date/);
  } finally {
    kept.save = working;
  }
  assert.deepEqual(await stored(), older, 'the database is behind');
  assert.equal(await interviews.keep(unlucky.roomId, ownerId, again), 'kept');
  assert.deepEqual(await stored(), newer, 'and caught up by asking again');

  // Asked for twice at once, as a button pressed twice asks: kept, and once.
  const twice = await create();
  const none = () => null;
  assert.deepEqual(await Promise.all([interviews.keep(twice.roomId, ownerId, none), interviews.keep(twice.roomId, ownerId, none)]), ['kept', 'kept']);
  assert.equal((await row(twice.roomId)).owner_id, ownerId);
  assert.equal(await interviews.keep(twice.roomId, await accountId('ada@example.com'), none), 'refused', 'and nobody else\'s after that');
});

test('the code of an interview kept after it was begun is carried over from Redis, and keeping is not said to be done until it is', needsPostgres, async () => {
  await withStore(async (store) => {
    const { roomId, hostCookie } = await create();
    const host = await join(roomId, 'sam', hostCookie);
    const started = await open(host.socket, roomId);
    await type(host.socket, roomId, started.revision, 1, inserting(0, '# written to redis\n'));
    host.socket.close();
    await quiet(400);
    assert.ok(store.data.has(`ot:doc:${roomId}`) && store.data.has(`interview:${roomId}`));

    const cookie = await signIn('carrier@example.com');
    const keep = () => json('POST', `/api/interviews/${roomId}/keep`, {}, { cookie: `${hostCookie}; ${cookie}` });
    await db.query('ALTER TABLE interviews RENAME COLUMN document TO document_away');
    let failed;
    try {
      failed = await keep();
    } finally {
      await db.query('ALTER TABLE interviews RENAME COLUMN document_away TO document');
    }
    assert.equal(failed.status, 500, 'not "kept", while its code is only where it lapses in a week');
    assert.equal((await about(roomId, cookie)).role, 'host', 'though it is theirs');
    assert.equal((await row(roomId)).document, null);

    // Asking again is what puts it right.
    assert.equal((await keep()).status, 204);
    assert.ok(vault.open((await row(roomId)).document, roomId, 'interview-code').toString().startsWith('# written to redis\n'));
    assert.equal(store.data.has(`interview:${roomId}`), false, 'the record of it as nobody\'s is gone');

    // From here Redis is not asked about it: out of reach, the room still opens, from the database.
    store.down = true;
    const back = await join(roomId, 'sam', cookie);
    const reopened = await open(back.socket, roomId);
    assert.ok(reopened.document.startsWith('# written to redis\n'));
    back.socket.close();
    await quiet(400);

    // Nor about one created on the account, which Redis has never heard of.
    const born = await create(cookie);
    const reads = store.reads;
    const first = await join(born.roomId, 'sam', cookie);
    const fresh = await open(first.socket, born.roomId);
    assert.ok(fresh.document.length > 0 && fresh.revision === 0, 'it opens with its starter');
    assert.equal(store.reads, reads);
    first.socket.close();
    await quiet(400);
    store.down = false;

    // One kept after it was begun, with nothing written anywhere, is looked for in Redis once and not again.
    const bare = await create();
    assert.equal((await json('POST', `/api/interviews/${bare.roomId}/keep`, {}, { cookie: `${bare.hostCookie}; ${cookie}` })).status, 204);
    assert.equal(store.reads, reads + 1);
    assert.equal((await row(bare.roomId)).revision, 0);
    const second = await join(bare.roomId, 'sam', cookie);
    await open(second.socket, bare.roomId);
    assert.equal(store.reads, reads + 1);
    second.socket.close();
    await quiet(400);
  });
});

test('code written out of order is not the last word: what is behind what the database holds is dropped', needsPostgres, async () => {
  const { roomId } = await create(await signIn('orderly@example.com'));
  const held = async () => vault.open((await row(roomId)).document, roomId, 'interview-code').toString();

  assert.equal(await kept.saveDocument(roomId, { document: 'later', revision: 5 }), true);
  // Sent first and arrived second, as two writes on two connections can.
  assert.equal(await kept.saveDocument(roomId, { document: 'earlier', revision: 3 }), true, 'kept, in that something at least as late is');
  assert.equal(await held(), 'later');
  assert.equal((await row(roomId)).revision, 5);
  assert.equal(await kept.saveDocument(roomId, { document: 'later still', revision: 5 }), true);
  assert.equal(await held(), 'later still');
  assert.equal(await kept.saveDocument(crypto.randomUUID(), { document: 'nobody\'s', revision: 1 }), false, 'and nothing is kept of what nobody keeps');
});

test('deleting an interview is not done at all if a copy of it cannot be deleted, and when it is done nothing is written for it again', needsPostgres, async () => {
  await withStore(async (store) => {
    const { roomId, hostCookie } = await create();
    const host = await join(roomId, 'sam', hostCookie);
    const started = await open(host.socket, roomId);
    await type(host.socket, roomId, started.revision, 1, inserting(0, '# to be deleted\n'));
    host.socket.close();
    await quiet(400);
    const cookie = await signIn('deleter@example.com');
    assert.equal((await json('POST', `/api/interviews/${roomId}/keep`, {}, { cookie: `${hostCookie}; ${cookie}` })).status, 204);
    const inStore = () => [...store.data.keys()].filter((key) => key.includes(roomId));
    assert.deepEqual(inStore(), [`ot:doc:${roomId}`], 'the copy Redis has from before it was kept');

    const guest = await join(roomId, 'guest');
    const opened = await open(guest.socket, roomId);
    const putOut = once(guest.socket, 'disconnect');
    const remove = () => fetch(`${base}/api/interviews/${roomId}`, { method: 'DELETE', headers: { cookie } });

    store.down = true;
    assert.equal((await remove()).status, 500);
    assert.ok(await row(roomId), 'still kept, to be deleted when it can be deleted everywhere');
    assert.equal(guest.socket.connected, true);
    store.down = false;

    // Typed a moment before, and so owed a write when the room is taken away.
    await type(guest.socket, roomId, opened.revision, 1, inserting(0, '# too late\n'));
    assert.equal((await remove()).status, 204);
    await putOut;
    await quiet(400);
    assert.equal(await row(roomId), undefined);
    assert.deepEqual(inStore(), []);
    assert.equal(otRooms.snapshot(roomId), null);
    assert.equal(recording.has(roomId), false);
    assert.equal((await fetch(`${base}/api/interviews/${roomId}`)).status, 404);
  });
});

test('a question with something in it that is not text is kept without it', needsPostgres, async () => {
  const cookie = await signIn('asker@example.com');
  const { roomId } = await create(cookie);
  // A NUL, and half of a pair: a browser can send both, and the database takes neither.
  assert.ok(await interviews.setQuestion(roomId, { title: 'Two\u0000 sum', prompt: 'Find \ud83dthem. 😀' }));
  assert.deepEqual((await row(roomId)).question, { title: 'Two sum', prompt: 'Find them. 😀' });
});
