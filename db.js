/**
 * The database: where an account is kept, and what is kept on one.
 *
 * Redis is where a room lives while it is in use, and it forgets in a week.
 * An account cannot be kept like that. Somebody who signed in last month is
 * owed the same account this month, and the interviews on it.
 *
 * Optional, as Redis is: with no DATABASE_URL there are no accounts, and the
 * site is what it was before there were any. Unlike Redis, once it is asked
 * for it has to be there when the process starts. The tables are made then,
 * and a site that offers to sign people in and cannot is worse than one that
 * does not offer.
 *
 * ## The connection
 *
 * Encrypted, and to a server that proves who it is, unless the database is on
 * this machine. What the address says about that (`sslmode` and its
 * relatives) is not what decides: `sslmode=require` in a URL reads as "this
 * is safe" and, depending on the client and the year, has meant "encrypt, and
 * believe whoever answers". DATABASE_CA is for a provider whose certificate
 * is signed by its own authority. There is no setting that turns the check
 * off.
 *
 * The address also does not get to say where to connect other than in the
 * place an address says it: the client would take `?host=` and `?port=` from
 * it over the host that was checked here, so those are taken out too.
 */

const { Pool } = require('pg');

/** Two processes starting at once take turns making the tables. Any number, as long as it is this one. */
const MIGRATION_LOCK = 7307401;

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Whether a host name, as `URL` gives it, is this machine. */
const isLocal = (hostname) => LOCAL.has(hostname);

/** What the address may say after its `?`. Everything else there is dropped. */
const PARAMETERS_KEPT = new Set(['application_name', 'options']);
/** No statement here is slow. One that is has met a database that stopped answering. */
const STATEMENT_MS = 10 * 1000;

/**
 * Each entry is applied once, in order, and never edited afterwards: a
 * database that has had the first three is given the fourth. A change to the
 * tables is a new entry at the end.
 */
const MIGRATIONS = [
  `
  CREATE TABLE accounts (
    id uuid PRIMARY KEY,
    -- As typed, lower-cased. Nothing here says whose it is but the address itself.
    email text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    signed_in_at timestamptz NOT NULL DEFAULT now()
  );

  -- A link is kept for a day, used or not: how many an address has been
  -- sent is counted from these rows. counted_as is the mailbox the address
  -- reaches, as near as can be told, so that two spellings of one are one.
  CREATE TABLE sign_in_links (
    token_hash bytea PRIMARY KEY,
    email text NOT NULL,
    counted_as text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    used_at timestamptz
  );
  CREATE INDEX sign_in_links_by_email ON sign_in_links (email);
  CREATE INDEX sign_in_links_counted ON sign_in_links (counted_as, created_at);
  CREATE INDEX sign_in_links_by_age ON sign_in_links (created_at);

  CREATE TABLE sessions (
    token_hash bytea PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    seen_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX sessions_by_account ON sessions (account_id);
  `,
  `
  -- An interview somebody keeps; see kept-interviews.js. notes, document and
  -- recording are sealed before they are written here.
  CREATE TABLE interviews (
    room_id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    touched_at timestamptz NOT NULL DEFAULT now(),
    language text NOT NULL,
    question jsonb,
    notes text,
    document text,
    revision integer,
    recording text
  );
  CREATE INDEX interviews_by_owner ON interviews (owner_id, created_at DESC);
  CREATE INDEX interviews_by_age ON interviews (touched_at);
  `,
  `
  -- When its host ended it, or null; see interviews.js. Not about anybody,
  -- so kept as it is.
  ALTER TABLE interviews ADD COLUMN ended_at timestamptz;
  `,
];

let pool = null;

/**
 * How to connect to the database at `url`.
 *
 * @param {string} url
 * @param {string} [ca]  the provider's own certificate authority, as PEM text
 */
function settings(url, ca) {
  let address;
  try {
    address = new URL(url);
  } catch {
    // Said afresh: the error `URL` throws carries the whole address, password included.
    throw new Error('DATABASE_URL is not an address');
  }
  if (!['postgres:', 'postgresql:'].includes(address.protocol)) {
    throw new Error('DATABASE_URL is not a postgres:// address');
  }
  // Taken out, because the client lets what the address says replace what is
  // set here; see the note on the connection, above.
  for (const parameter of [...address.searchParams.keys()]) {
    if (!PARAMETERS_KEPT.has(parameter)) address.searchParams.delete(parameter);
  }
  return {
    connectionString: address.toString(),
    ssl: isLocal(address.hostname) ? false : { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
    // A handful: every query here is one row by its key.
    max: 5,
    connectionTimeoutMillis: 10 * 1000,
    idleTimeoutMillis: 30 * 1000,
    // The server gives up on a statement, and then this end gives up on the server.
    statement_timeout: STATEMENT_MS,
    query_timeout: STATEMENT_MS + 5 * 1000,
    keepAlive: true,
  };
}

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_version (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())'
    );
    const { rows } = await client.query('SELECT coalesce(max(version), 0) AS reached FROM schema_version');
    for (let version = rows[0].reached; version < MIGRATIONS.length; version += 1) {
      await client.query('BEGIN');
      try {
        await client.query(MIGRATIONS[version]);
        await client.query('INSERT INTO schema_version (version) VALUES ($1)', [version + 1]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => {});
    client.release();
  }
}

/**
 * Connect, and bring the tables up to date. Throws if either cannot be done.
 *
 * @param {string} url
 * @param {{ca?: string}} [options]
 */
async function connect(url, { ca } = {}) {
  if (pool) await close();
  pool = new Pool(settings(url, ca));
  // A connection that drops while nobody is using it reports here, and with
  // nothing listening that ends the process. The next query gets a new one.
  pool.on('error', (error) => console.warn('[db] an idle connection was lost:', error.code ?? error.name));
  try {
    await migrate();
  } catch (error) {
    await close();
    throw error;
  }
}

/** One statement. Throws when the database could not be asked: who is told what is the caller's business. */
function query(text, values) {
  if (!pool) throw new Error('the database is not connected');
  return pool.query(text, values);
}

/**
 * Several statements that happen together or not at all.
 *
 * @param {(client: import('pg').PoolClient) => Promise<T>} work
 * @returns {Promise<T>}
 * @template T
 */
async function transaction(work) {
  if (!pool) throw new Error('the database is not connected');
  const client = await pool.connect();
  let failed = null;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    failed = error;
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    // Given an error, the pool closes this connection and does not hand it
    // out again. After a failure there is no knowing what state it is in: a
    // statement given up on here may still be running there, and the
    // ROLLBACK queued behind it may never have been sent. Put back as it
    // was, the next thing to use it would run inside a transaction nobody
    // ends, be told it was done, and be undone when the connection closed.
    // A new connection costs a few milliseconds, once, after a failure.
    client.release(failed ?? undefined);
  }
}

async function close() {
  const closing = pool;
  pool = null;
  if (closing) await closing.end();
}

module.exports = {
  connect,
  query,
  transaction,
  close,
  settings,
  isLocal,
};
