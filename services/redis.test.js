/**
 * Where the Redis service connects, given what the deployment was told.
 *
 * Run with `npm run test:services`. Nothing here opens a connection: the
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

const MODULES = ['./redis', '../config/environment'].map((m) => require.resolve(m));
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
