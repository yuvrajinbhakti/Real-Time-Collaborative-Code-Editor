/**
 * Where the Redis service connects, given what the deployment was told.
 *
 * Run with `npm run test:server`. Nothing here opens a connection: the
 * clients are built with `lazyConnect` and never asked to connect, so this
 * reads back what ioredis understood rather than what a server accepted.
 *
 * It exists because REDIS_URL was documented, checked for in server.js, and
 * then never read: a deployment given only a URL was told Redis was configured
 * and dialled localhost.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const Redis = require('ioredis');

// Generated on each run rather than written down, so no credential, real or
// placeholder, sits in the repository for a scanner or a reader to weigh up.
const PASSWORD = randomBytes(8).toString('hex');
const urlFor = (scheme, host, path = '') => `${scheme}://default:${PASSWORD}@${host}${path}`;

const MODULES = ['./redis'].map((m) => require.resolve(m));
const SETTINGS = ['REDIS_URL', 'REDIS_HOST', 'REDIS_PORT', 'REDIS_PASSWORD', 'REDIS_DB'];

function loadService(env) {
  for (const name of SETTINGS) delete process.env[name];
  Object.assign(process.env, env);
  for (const id of MODULES) delete require.cache[id];
  return require('./redis');
}

function understoodBy(service) {
  const client = new Redis(...service.connectionArgs());
  const { host, port, username, password, db, tls } = client.options;
  client.disconnect();
  return { host, port, username, password, db, tls: Boolean(tls) };
}

test('REDIS_URL alone is enough, and every part of it is used', () => {
  const service = loadService({ REDIS_URL: urlFor('redis', 'cache.internal:6380', '/2') });
  assert.deepEqual(understoodBy(service), {
    host: 'cache.internal',
    port: 6380,
    username: 'default',
    password: PASSWORD,
    db: 2,
    tls: false,
  });
});

test('a rediss:// URL turns TLS on', () => {
  const service = loadService({ REDIS_URL: urlFor('rediss', 'cache.example.com:6379') });
  assert.equal(understoodBy(service).tls, true);
});

test('REDIS_URL wins when a host is set as well', () => {
  const service = loadService({
    REDIS_URL: 'redis://from-url.internal:6380',
    REDIS_HOST: 'from-host.internal',
    REDIS_PORT: '7000',
  });
  const { host, port } = understoodBy(service);
  assert.deepEqual({ host, port }, { host: 'from-url.internal', port: 6380 });
});

test('REDIS_HOST still works without a URL', () => {
  const service = loadService({ REDIS_HOST: 'cache.internal', REDIS_PORT: '6380', REDIS_PASSWORD: PASSWORD });
  const { host, port, password } = understoodBy(service);
  assert.deepEqual({ host, port, password }, { host: 'cache.internal', port: 6380, password: PASSWORD });
});

/** What ioredis is to the service, for the one hash it keeps: who has been in a room. */
function fakeClient() {
  const hashes = new Map();
  const of = (key) => hashes.get(key) ?? hashes.set(key, new Map()).get(key);
  return {
    hashes,
    hset: async (key, field, value) => of(key).set(field, value),
    hlen: async (key) => of(key).size,
    hgetall: async (key) => Object.fromEntries(of(key)),
    hdel: async (key, ...fields) => fields.forEach((field) => of(key).delete(field)),
  };
}

test('a room remembers only so many of the people who have been in it, the latest of them', async () => {
  const service = loadService({});
  service.client = fakeClient();
  const seenAt = (minute) => ({ lastSeen: new Date(Date.UTC(2026, 0, 1, 12, minute)).toISOString() });

  for (let i = 0; i < 30; i++) assert.equal(await service.addUserToRoom('r', `name-${i}`, seenAt(i), 5), true);
  const kept = await service.getRoomUsers('r');
  assert.deepEqual(kept.map((user) => user.userId).sort(), ['name-25', 'name-26', 'name-27', 'name-28', 'name-29']);
  assert.equal(kept.find((user) => user.userId === 'name-29').lastSeen, seenAt(29).lastSeen);

  // Coming back is not somebody new, and whoever is written is never the one let go of.
  await service.addUserToRoom('r', 'name-25', seenAt(40), 5);
  await service.addUserToRoom('r', 'from-a-slow-clock', seenAt(0), 5);
  const after = (await service.getRoomUsers('r')).map((user) => user.userId).sort();
  assert.deepEqual(after, ['from-a-slow-clock', 'name-25', 'name-27', 'name-28', 'name-29']);
});

test('a list that grew before there was a limit is cut to it the next time somebody arrives', async () => {
  const service = loadService({});
  service.client = fakeClient();
  for (let i = 0; i < 200; i++) await service.addUserToRoom('r', `old-${i}`, { lastSeen: `2025-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z` });
  // One of them is not something this wrote.
  await service.client.hset('room:r:users', 'damaged', 'not json');
  assert.equal(service.client.hashes.get('room:r:users').size, 201);

  await service.addUserToRoom('r', 'today', { lastSeen: '2026-06-01T00:00:00.000Z' }, 50);
  const kept = await service.getRoomUsers('r');
  assert.equal(kept.length, 50);
  assert.ok(kept.some((user) => user.userId === 'today'));
  assert.ok(!kept.some((user) => user.userId === 'damaged'));
});

test('why Redis is not answering is in the log, once, and on one line', async () => {
  // Nothing listens on port 1.
  const service = loadService({ REDIS_URL: 'redis://127.0.0.1:1' });
  const printed = [];
  const { error } = console;
  console.error = (...said) => printed.push(said.join(' '));
  try {
    assert.equal(await service.connect(), false);
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    console.error = error;
    service.client.disconnect();
  }
  const lines = printed.filter((line) => line.startsWith('Redis is not answering'));
  assert.equal(lines.length, 1, printed.join('\n'));
  assert.match(lines[0], /^Redis is not answering: \S.*(ECONNREFUSED|closed)/);
  assert.ok(!lines[0].includes('\n'));
});
