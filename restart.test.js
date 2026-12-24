/**
 * Being stopped, and being started again.
 *
 * Run with `npm run test:server`. This is the real server as a child process,
 * told to stop the way a deploy tells it, with a real Redis beside it: what
 * is being checked is what is in the store afterwards and what the next
 * process makes of it, and a stand-in for either would be checking itself.
 *
 * The tests that need Redis are skipped where `redis-server` is not
 * installed. Nothing is left running, and nothing is written outside a
 * temporary directory that is removed at the end.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { io: connect } = require('socket.io-client');

const ACTIONS = require('./src/Actions');

const hasRedis = spawnSync('redis-server', ['--version']).status === 0;
const needsRedis = { skip: hasRedis ? false : 'redis-server is not installed' };

const running = [];
const scratch = mkdtempSync(path.join(os.tmpdir(), 'restart-test-'));

test.after(() => {
  for (const child of running) child.kill('SIGKILL');
  rmSync(scratch, { recursive: true, force: true });
});

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const once = (emitter, event) => new Promise((resolve) => emitter.once(event, resolve));

/** How long something is given to say it has started. */
const START_PATIENCE_MS = 20 * 1000;

/** Start something, and resolve once it has printed `ready`. */
async function start(command, args, env, ready, cwd = __dirname) {
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env } });
  running.push(child);
  let printed = '';
  const exited = once(child, 'exit');
  await new Promise((resolve, reject) => {
    const read = (chunk) => {
      printed += chunk;
      if (printed.includes(ready)) resolve();
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    const gaveUp = (why) => reject(new Error(`${command} ${why} before it was ready:\n${printed}`));
    exited.then((code) => gaveUp(`ended with ${code}`));
    setTimeout(() => gaveUp('said nothing'), START_PATIENCE_MS).unref();
  });
  return { child, exited, printed: () => printed };
}

const startRedis = (port) =>
  start('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no', '--dir', scratch], {}, 'Ready to accept connections');

async function startServer(env = {}, cwd = __dirname) {
  const port = await freePort();
  const settings = { PORT: String(port), NODE_ENV: 'test', REDIS_URL: '', REDIS_HOST: '', ...env };
  const server = await start(process.execPath, [path.join(__dirname, 'server.js')], settings, 'Server running on port', cwd);
  return { ...server, base: `http://localhost:${port}` };
}

/** Tell a process to stop, as a deploy does, and resolve with how it ended. */
async function stop({ child, exited }) {
  const asked = Date.now();
  child.kill('SIGTERM');
  return { code: await exited, took: Date.now() - asked };
}

async function createInterview(base) {
  const response = await fetch(`${base}/api/interviews`, { method: 'POST' });
  return (await response.json()).roomId;
}

/** Join a room, and resolve with the socket and the text it was sent. */
async function enter(base, roomId, username) {
  const socket = connect(base, { transports: ['websocket'], reconnection: false });
  await once(socket, 'connect');
  assert.deepEqual(await socket.emitWithAck(ACTIONS.JOIN, { roomId, username }), { joined: true });
  const sent = once(socket, ACTIONS.INIT);
  socket.emit(ACTIONS.SYNC, { roomId });
  return { socket, ...(await sent) };
}

async function type(socket, roomId, revision, text) {
  const { insert } = await import('ot-core');
  const taken = once(socket, ACTIONS.ACK);
  socket.emit(ACTIONS.OPERATION, { roomId, message: { type: 'op', revision, seq: 1, op: insert(0, text) } });
  return taken;
}

test('the reviews that anybody could read are not served any more', async () => {
  const server = await startServer();
  const roomId = await createInterview(server.base);
  const json = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };

  for (const [path, options] of [
    [`/api/ai-review/session`, json],
    [`/api/ai-review/analysis-123/comment`, json],
    [`/api/ai-review/notify`, json],
  ]) {
    assert.equal((await fetch(server.base + path, options)).status, 404, path);
  }
  // What is left of these is the page, as for any address that is not the
  // API's; or, where the page has not been built, which is how CI runs
  // this, nothing at all. Either way it is not a review.
  for (const path of [`/api/ai-review/analysis-123`, `/api/ai-review/room/${roomId}`]) {
    const response = await fetch(server.base + path);
    const isThePage = !(response.headers.get('content-type') ?? '').includes('json');
    assert.ok(isThePage || response.status === 404, path);
  }
  const { data } = await (await fetch(`${server.base}/api/ai-review/status`)).json();
  assert.deepEqual(Object.keys(data).sort(), ['enabled', 'model', 'provider']);
  await stop(server);
});

test('notes are read by the notes route, however the address is spelled', async () => {
  const server = await startServer();
  const roomId = await createInterview(server.base);
  // Not JSON, and from nobody: the answer is about who is asking, not about the body.
  const put = (address) =>
    fetch(server.base + address, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"notes": ' });
  const expected = await put(`/api/interviews/${roomId}/notes`);
  assert.equal(expected.status, 403);

  for (const address of [`/API/interviews/${roomId}/notes`, `/api/Interviews/${roomId}/Notes`, `/api/interviews/${roomId}/notes/`]) {
    const response = await put(address);
    assert.equal(response.status, 403, `${address} was read by the wrong reader`);
    assert.deepEqual(await response.json(), await expected.clone().json());
  }
  await stop(server);
});

test('a request that cannot be read is refused, and not copied into the log', async () => {
  // Not NODE_ENV=test: that alone stops Express printing an error it was not handed a handler for.
  const home = mkdtempSync(path.join(scratch, 'quiet-'));
  const server = await startServer({ NODE_ENV: 'development' }, home);

  const unread = await fetch(`${server.base}/api/ai-review/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"roomId": "a-room", "code": "candidate_secret_code',
  });
  assert.equal(unread.status, 400);
  assert.deepEqual(await unread.json(), { success: false, message: 'That request could not be read.' });

  // An address that cannot be decoded is the other error made out of what was sent.
  const undecodable = await fetch(`${server.base}/api/interviews/%E0%A4%A`);
  assert.equal(undecodable.status, 400);

  await stop(server);
  assert.ok(!server.printed().includes('candidate_secret_code'), server.printed());
  assert.ok(!server.printed().includes('%E0%A4%A'), server.printed());
  assert.ok(!/\n\s+at /.test(server.printed()), `a stack was printed:\n${server.printed()}`);
});

test('a .env file is read before anything that is set up from it', async () => {
  // Started in a directory of its own, so the file read is this one and not a developer's.
  const home = mkdtempSync(path.join(scratch, 'env-'));
  writeFileSync(path.join(home, '.env'), 'GEMINI_API_KEY=not-a-real-key\nGEMINI_MODEL=named-in-the-file\n');
  // Left out, not blanked: a variable that is set, even to nothing, is not replaced from the file.
  const unset = { GEMINI_API_KEY: undefined, GEMINI_MODEL: undefined, OPENAI_API_KEY: undefined, AI_PROVIDER: undefined };
  const server = await startServer(unset, home);

  const status = await (await fetch(`${server.base}/api/ai-review/status`)).json();
  assert.deepEqual(status.data, { enabled: true, provider: 'gemini', model: 'named-in-the-file' });
  await stop(server);
});

test('told to stop, the server stops, with people still connected', async () => {
  const server = await startServer();
  const roomId = await createInterview(server.base);
  const { socket } = await enter(server.base, roomId, 'sam');
  const dropped = once(socket, 'disconnect');

  const { code, took } = await stop(server);
  assert.equal(code, 0, server.printed());
  assert.ok(took < 3000, `took ${took} ms`);
  await dropped;
});

test('what was typed a moment before a restart is there after it', needsRedis, async () => {
  const redisPort = await freePort();
  await startRedis(redisPort);
  const REDIS_URL = `redis://127.0.0.1:${redisPort}`;

  const before = await startServer({ REDIS_URL });
  const roomId = await createInterview(before.base);
  const first = await enter(before.base, roomId, 'sam');
  await type(first.socket, roomId, first.revision, '// typed just now\n');
  // No pause: a room is otherwise written a couple of seconds after an edit.
  const { code } = await stop(before);
  assert.equal(code, 0, before.printed());
  assert.match(before.printed(), /1 open room\(s\) saved/);

  const after = await startServer({ REDIS_URL });
  assert.equal((await fetch(`${after.base}/api/interviews/${roomId}`)).status, 200);
  const second = await enter(after.base, roomId, 'sam');
  assert.ok(second.document.startsWith('// typed just now\n'), second.document);
  second.socket.close();
  await stop(after);

  // The room's id is the way into it, and is not in what was logged.
  assert.match(after.printed(), /room [0-9a-f]{8} restored at revision 1/);
  for (const printed of [before.printed(), after.printed()]) {
    assert.ok(!printed.includes(roomId), 'a room id was logged');
  }

  // And the store holds the room and who was in it, with nothing kept under anybody's name.
  const Redis = require('ioredis');
  const store = new Redis(REDIS_URL);
  const keys = await store.keys('*');
  store.disconnect();
  assert.ok(keys.includes(`ot:doc:${roomId}`), keys.join(' '));
  assert.deepEqual(keys.filter((key) => key.startsWith('user:')), []);
});

test('a store that is down when the server starts is used once it is up', needsRedis, async () => {
  const redisPort = await freePort();
  const REDIS_URL = `redis://127.0.0.1:${redisPort}`;

  // Something to find: an interview made while the store was there.
  const redis = await startRedis(redisPort);
  const first = await startServer({ REDIS_URL });
  const roomId = await createInterview(first.base);
  await stop(first);
  redis.child.kill('SIGTERM');
  await redis.exited;

  const server = await startServer({ REDIS_URL });
  assert.match(server.printed(), /not answering yet/);
  // Not "there is no such interview": nobody can say that yet.
  assert.equal((await fetch(`${server.base}/api/interviews/${roomId}`)).status, 500);

  // The same port, and nothing on disk: the interview is gone with the old
  // Redis, and what matters is that the server can ask again and be answered.
  await startRedis(redisPort);
  let status = 0;
  for (let tries = 0; tries < 40 && status !== 404; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    status = (await fetch(`${server.base}/api/interviews/${roomId}`)).status;
  }
  assert.equal(status, 404);

  // And written to: an interview made now is there for the next process.
  const made = await createInterview(server.base);
  await stop(server);
  const next = await startServer({ REDIS_URL });
  assert.equal((await fetch(`${next.base}/api/interviews/${made}`)).status, 200);
  await stop(next);
});
