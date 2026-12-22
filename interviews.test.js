/**
 * What an interview is, apart from its document: who created it, and what
 * language it is in.
 *
 * Run with `npm run test:server`. No Redis: the store is a Map with the two
 * methods this module uses, which is enough to check that a restarted process
 * finds what the previous one wrote.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const MODULE = require.resolve('./interviews');

function fresh() {
  delete require.cache[MODULE];
  return require('./interviews');
}

function fakeStore() {
  const data = new Map();
  return {
    data,
    get: async (key) => data.get(key) ?? null,
    setWithExpiration: async (key, value) => {
      data.set(key, value);
      return true;
    },
  };
}

const MINUTE = 60 * 1000;

test('a new interview has an unguessable id, a host secret, and the default language', async () => {
  const interviews = fresh();
  const a = await interviews.create();
  const b = await interviews.create();

  assert.match(a.roomId, /^[0-9a-f-]{36}$/);
  assert.notEqual(a.roomId, b.roomId);
  assert.ok(a.hostSecret.length >= 43, 'fewer than 256 bits of secret');
  assert.notEqual(a.hostSecret, b.hostSecret);
  assert.deepEqual(await interviews.find(a.roomId), { roomId: a.roomId, language: 'javascript' });
});

test('a room nobody created is not an interview', async () => {
  const interviews = fresh();
  assert.equal(await interviews.find('3e0d9c1e-5d0b-4c53-9d3b-0f3a1c2b4d5e'), null);
  assert.equal(await interviews.find('../../etc/passwd'), null);
  assert.equal(await interviews.find(undefined), null);
});

test('only the secret the server issued makes somebody the host', async () => {
  const interviews = fresh();
  const { roomId, hostSecret } = await interviews.create();
  const other = await interviews.create();

  assert.equal(await interviews.isHost(roomId, hostSecret), true);
  assert.equal(await interviews.isHost(roomId, other.hostSecret), false);
  assert.equal(await interviews.isHost(roomId, ''), false);
  assert.equal(await interviews.isHost(roomId, undefined), false);
  assert.equal(await interviews.isHost(roomId, { toString: () => hostSecret }), false);
});

test('the secret itself is never kept, in memory or in the store', async () => {
  const interviews = fresh();
  const store = fakeStore();
  interviews.use(store);
  const { hostSecret } = await interviews.create();

  for (const saved of store.data.values()) {
    assert.ok(!saved.includes(hostSecret), 'the store holds the secret in the clear');
  }
});

test('host status lapses after an hour away, and using it keeps it alive', async () => {
  const interviews = fresh();
  const start = 1_000_000;
  const { roomId, hostSecret } = await interviews.create(start);

  assert.equal(await interviews.isHost(roomId, hostSecret, start + 50 * MINUTE), true);
  // 100 minutes after creation, but only 50 since it was last used.
  assert.equal(await interviews.isHost(roomId, hostSecret, start + 100 * MINUTE), true);
  assert.equal(await interviews.isHost(roomId, hostSecret, start + 161 * MINUTE), false);
  // Lapsed is lapsed: presenting the secret again later does not revive it.
  assert.equal(await interviews.isHost(roomId, hostSecret, start + 162 * MINUTE), false);
});

test('the language changes only to one on the list', async () => {
  const interviews = fresh();
  const { roomId } = await interviews.create();

  assert.equal(await interviews.setLanguage(roomId, 'python'), true);
  assert.equal(await interviews.languageOf(roomId), 'python');

  for (const bad of ['cobol', '', null, 42, '__proto__', 'constructor', ['python']]) {
    assert.equal(await interviews.setLanguage(roomId, bad), false, `accepted ${JSON.stringify(bad)}`);
  }
  assert.equal(await interviews.languageOf(roomId), 'python');
});

test('a room joined without being created still has a language, but is not an interview', async () => {
  const interviews = fresh();
  const roomId = 'e2e-anything';

  assert.equal(await interviews.languageOf(roomId), 'javascript');
  assert.equal(await interviews.setLanguage(roomId, 'go'), true);
  assert.equal(await interviews.languageOf(roomId), 'go');
  assert.equal(await interviews.find(roomId), null);
});

test('with a store, a restarted process finds the interview, its language and its host', async () => {
  const store = fakeStore();
  const before = fresh();
  before.use(store);
  const { roomId, hostSecret } = await before.create();
  await before.setLanguage(roomId, 'python');

  const after = fresh();
  after.use(store);
  assert.deepEqual(await after.find(roomId), { roomId, language: 'python' });
  assert.equal(await after.isHost(roomId, hostSecret), true);
});

test('a damaged record in the store is treated as no record', async () => {
  const interviews = fresh();
  const store = fakeStore();
  interviews.use(store);
  const roomId = '3e0d9c1e-5d0b-4c53-9d3b-0f3a1c2b4d5e';

  for (const junk of ['not json', '{"language":"cobol"}', '{"hostHash":42,"language":"go"}', 'null']) {
    store.data.set(`interview:${roomId}`, junk);
    assert.equal(await interviews.find(roomId), null, `trusted ${junk}`);
  }
});

test('the last run is remembered for whoever joins next', async () => {
  const interviews = fresh();
  const { roomId } = await interviews.create();

  assert.equal(await interviews.lastRunOf(roomId), null);
  await interviews.rememberRun(roomId, { by: 'alice', output: 'hi\n' });
  assert.deepEqual(await interviews.lastRunOf(roomId), { by: 'alice', output: 'hi\n' });
});
