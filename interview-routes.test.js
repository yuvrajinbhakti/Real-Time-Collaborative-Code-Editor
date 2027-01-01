/**
 * The interview routes, as far as they can be asked without a room or a
 * database: who may create an interview, how many, and what the notes route
 * takes for notes.
 *
 * Run with `npm run test:server`. The rest of what these routes do is tested
 * where it needs what it needs: with sockets in `collab-socket.test.js`, and
 * with accounts in `kept-interviews.test.js`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');

const interviews = require('./interviews');
const interviewRoutes = require('./interview-routes');
const questions = require('./questions');

/** A server of its own for each test that counts requests, so that none uses up another's allowance. */
async function serve(t, { behindProxy = false } = {}) {
  const app = express();
  // As a server behind its host's proxy is told: the address is the one it is given.
  if (behindProxy) app.set('trust proxy', true);
  const jsonBody = express.json({ limit: '1mb' });
  app.use((req, res, next) => (interviewRoutes.readsOwnBody(req) ? next() : jsonBody(req, res, next)));
  interviewRoutes.attach(app);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://localhost:${server.address().port}`;
}

test('only this site\'s own page creates an interview: another site\'s request is refused, and leaves nothing behind', async (t) => {
  const base = await serve(t);

  const forged = await fetch(`${base}/api/interviews`, { method: 'POST', headers: { origin: 'https://elsewhere.example' } });
  assert.equal(forged.status, 403);
  assert.deepEqual(forged.headers.getSetCookie(), [], 'a browser was made the host of something');
  assert.equal((await forged.json()).roomId, undefined);

  // From this site's own page, and from something that is not a page at all, as before.
  const own = await fetch(`${base}/api/interviews`, { method: 'POST', headers: { origin: base } });
  assert.equal(own.status, 201);
  assert.equal((await fetch(`${base}/api/interviews`, { method: 'POST' })).status, 201);
});

test('a page is told on its way in that there is a question, and not what it is', async (t) => {
  const base = await serve(t);
  const created = await fetch(`${base}/api/interviews`, { method: 'POST' });
  const { roomId } = await created.json();
  const cookie = created.headers.getSetCookie().map((set) => set.split(';')[0]).join('; ');
  const asked = (headers = {}) => fetch(`${base}/api/interviews/${roomId}`, { headers }).then((response) => response.json());

  assert.equal((await asked()).hasQuestion, false, 'a question nobody chose');

  for (const put of [{ title: 'Reverse a xylophone', prompt: 'In place, and say what it costs.' }, { id: questions.list()[0].id }]) {
    assert.ok(await interviews.setQuestion(roomId, put));
    const { title, prompt } = await interviews.questionOf(roomId);
    for (const [who, headers] of [['guest', {}], ['host', { cookie }]]) {
      const told = await asked(headers);
      assert.equal(told.role, who);
      assert.equal(told.hasQuestion, true, who);
      // Not under any name: the question is for whoever is in the room.
      const all = JSON.stringify(told);
      assert.ok(!all.includes(title) && !all.includes(prompt.slice(0, 20)), `${who} was sent the question: ${all}`);
      assert.deepEqual(Object.keys(told).sort(), ['endedAt', 'hasQuestion', 'kept', 'language', 'role', 'roomId']);
    }
  }

  assert.ok(await interviews.setQuestion(roomId, null));
  assert.equal((await asked()).hasQuestion, false, 'a question that was taken away');
});

test('creating is counted per caller, and for IPv6 a caller is a /64: a new address from the same one is the same caller', async (t) => {
  const base = await serve(t, { behindProxy: true });
  const from = (address) => fetch(`${base}/api/interviews`, { method: 'POST', headers: { 'x-forwarded-for': address } });

  // The whole hour's allowance, each from an address not used before.
  for (let made = 0; made < interviews.CREATED_AN_HOUR; made += 1) {
    assert.equal((await from(`2001:db8:1:2::${(made + 1).toString(16)}`)).status, 201, `refused after ${made}`);
  }
  assert.equal((await from('2001:db8:1:2:ffff:ffff:ffff:ffff')).status, 429);
  // The /64 next door is somebody else, and so is anybody on IPv4.
  assert.equal((await from('2001:db8:1:3::1')).status, 201);
  assert.equal((await from('203.0.113.7')).status, 201);
});

test('a body that is not notes is refused, and is not taken for a request to keep none', async (t) => {
  const base = await serve(t);
  const created = await fetch(`${base}/api/interviews`, { method: 'POST' });
  const { roomId } = await created.json();
  const cookie = created.headers.get('set-cookie').split(';')[0];
  const at = `${base}/api/interviews/${roomId}/notes`;
  const put = (body) => fetch(at, { method: 'PUT', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
  const kept = async () => (await (await fetch(at, { headers: { cookie } })).json()).notes;

  const written = { text: 'Strong on recursion.', ratings: { code: 4 }, verdict: 'yes' };
  assert.equal((await put(written)).status, 204);

  // Notes a level too deep, and notes with something else beside them. Either
  // used to be answered 204, and the first of them emptied what was kept.
  for (const wrong of [{ notes: written }, { ...written, more: 'x' }, { data: {} }]) {
    assert.equal((await put(wrong)).status, 400, JSON.stringify(wrong));
    assert.deepEqual(await kept(), written);
  }

  // Keeping none is still asked for by sending notes with nothing in them.
  assert.equal((await put({})).status, 204);
  assert.deepEqual(await kept(), { text: '', ratings: {}, verdict: null });
});

test('whoever else holds something of an interview is told when it is let go of, and one that fails does not stop the rest', async (t) => {
  const told = [];
  const warn = console.warn;
  console.warn = () => {};
  t.after(() => {
    console.warn = warn;
  });
  interviewRoutes.onForget(() => {
    throw new Error('could not');
  });
  interviewRoutes.onForget((roomId) => told.push(roomId));

  const { roomId } = await interviews.create();
  interviewRoutes.forgetHere(roomId);
  assert.deepEqual(told, [roomId]);
  assert.equal(await interviews.find(roomId), null);
});
