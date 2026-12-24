/**
 * A real Postgres for the tests that need one, and an empty database in it
 * for each file that asks.
 *
 * TEST_DATABASE_URL names a server to use, which is how CI provides one.
 * Without it, one is started from the `initdb` and `postgres` on this
 * machine, in a temporary directory, listening only on this machine, and
 * stopped and removed afterwards. Where there is neither, the tests that
 * need a database are skipped, as the ones that need Redis are.
 */

const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('pg');

const installed = ['initdb', 'postgres'].every((command) => spawnSync(command, ['--version']).status === 0);
const available = Boolean(process.env.TEST_DATABASE_URL) || installed;
const needsPostgres = { skip: available ? false : 'no Postgres: set TEST_DATABASE_URL or install it' };

const START_PATIENCE_MS = 30 * 1000;

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

/** Start a server of our own. Resolves to its address and how to stop it. */
async function ownServer() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'pg-test-'));
  const made = spawnSync('initdb', ['-D', directory, '-U', 'test', '--auth=trust', '-E', 'UTF8', '--no-sync']);
  if (made.status !== 0) throw new Error(`initdb failed: ${made.stderr}`);

  const port = await freePort();
  const server = spawn('postgres', [
    '-D', directory,
    '-p', String(port),
    '-c', 'listen_addresses=127.0.0.1',
    // No socket file: the path to a temporary directory is too long for one on macOS.
    '-c', 'unix_socket_directories=',
    '-c', 'fsync=off',
  ]);
  await new Promise((resolve, reject) => {
    const late = setTimeout(() => reject(new Error('postgres did not start in time')), START_PATIENCE_MS);
    let printed = '';
    server.stderr.on('data', (chunk) => {
      printed += chunk;
      if (printed.includes('ready to accept connections')) {
        clearTimeout(late);
        resolve();
      }
    });
    server.once('exit', (code) => reject(new Error(`postgres exited with ${code}: ${printed}`)));
  });

  return {
    url: `postgres://test@127.0.0.1:${port}/postgres`,
    async stop() {
      const gone = new Promise((resolve) => server.once('exit', resolve));
      // Told to stop at once, without waiting for anybody to disconnect.
      server.kill('SIGQUIT');
      await gone;
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

/**
 * An empty database.
 *
 * @returns {Promise<{url: string, stop: () => Promise<void>}>}
 */
async function startDatabase() {
  const server = process.env.TEST_DATABASE_URL ? { url: process.env.TEST_DATABASE_URL, stop: async () => {} } : await ownServer();
  const name = `test_${crypto.randomBytes(6).toString('hex')}`;
  const asAdmin = async (statement) => {
    const client = new Client({ connectionString: server.url });
    await client.connect();
    try {
      await client.query(statement);
    } finally {
      await client.end();
    }
  };
  await asAdmin(`CREATE DATABASE ${name}`);
  const address = new URL(server.url);
  address.pathname = `/${name}`;
  return {
    url: address.toString(),
    async stop() {
      await asAdmin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
      await server.stop();
    },
  };
}

module.exports = { needsPostgres, startDatabase };
