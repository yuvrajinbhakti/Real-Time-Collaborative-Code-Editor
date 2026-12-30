/**
 * The interviews somebody keeps on their account: what is in the database
 * about each, and nothing about how a room runs.
 *
 * `interviews.js` is the interview while this process knows about it, and
 * `ot-rooms.js` is its text while anybody is in it. This is where both are
 * written for an interview with an owner, so that it is still there after
 * the week Redis keeps things, after a restart with no Redis at all, and
 * from another machine.
 *
 * ## What is sealed
 *
 * The notes, the code and the recording: an opinion of a person, what they
 * wrote, and how they behaved while writing it. Each is encrypted under this
 * server's key before it is written (see `vault.js`), so the database, and
 * every backup and replica of it, holds ciphertext. The language and the
 * question are not about anybody and are kept as they are, which is what lets
 * a list of interviews be drawn without opening any of them.
 *
 * ## How long
 *
 * A year from when it was last changed, and then it is deleted here, by this
 * process, whether or not anybody asks. Its owner can delete it sooner, and
 * deleting an account deletes every interview on it.
 */

const { promisify } = require('node:util');
const zlib = require('node:zlib');
const db = require('./db');
const vault = require('./vault');

/** How many interviews one account may keep. Past it, the oldest have to go before another is kept. */
const MAX_PER_ACCOUNT = 500;
const KEEP_DAYS = 365;

const CODE = 'interview-code';
const RECORDING = 'interview-recording';
/** A recording is at most a few megabytes before it is compressed; this is the most that is unpacked. */
const MAX_RECORDING_BYTES = 32 * 1024 * 1024;
// Off the thread that orders everybody's typing: a long interview is megabytes.
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

/** A question as the `jsonb` column is given it. A bare null is SQL's, and not JSON's. */
const asJson = (question) => (question === null ? null : JSON.stringify(question));
/** When an interview was ended, as its column is given it: `interviews.js` keeps a count of milliseconds, or null. */
const asTime = (endedAt) => (endedAt ? new Date(endedAt) : null);

/**
 * Keep an interview on an account.
 *
 * `fresh` says it has only just been created, and so has no code anywhere
 * to be carried over: see `documentOf`.
 *
 * @param {string} roomId
 * @param {{ownerId: string, language: string, question: object|null, notes: string|null, endedAt?: number|null, fresh?: boolean}} record
 *   `notes` already sealed
 * @returns {Promise<'kept'|'full'|'taken'>} `taken` if it is already somebody's
 */
function add(roomId, { ownerId, language, question, notes, endedAt = null, fresh = false }) {
  return db.transaction(async (client) => {
    // One at a time for an account, so two at once cannot both be the last allowed.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [ownerId]);
    const { rows } = await client.query('SELECT count(*) AS kept FROM interviews WHERE owner_id = $1', [ownerId]);
    if (Number(rows[0].kept) >= MAX_PER_ACCOUNT) return 'full';
    const added = await client.query(
      `INSERT INTO interviews (room_id, owner_id, language, question, notes, revision, ended_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (room_id) DO NOTHING`,
      [roomId, ownerId, language, asJson(question), notes, fresh ? 0 : null, asTime(endedAt)]
    );
    return added.rowCount === 1 ? 'kept' : 'taken';
  });
}

/**
 * What is kept about an interview, or null if nobody keeps it. Throws when
 * the database could not be asked.
 *
 * @returns {Promise<{ownerId: string, language: string, question: object|null, notes: string|null, endedAt: number|null}|null>}
 */
async function load(roomId) {
  const { rows } = await db.query('SELECT owner_id, language, question, notes, ended_at FROM interviews WHERE room_id = $1', [
    roomId,
  ]);
  if (!rows[0]) return null;
  return {
    ownerId: rows[0].owner_id,
    language: rows[0].language,
    question: rows[0].question,
    notes: rows[0].notes,
    endedAt: rows[0].ended_at?.getTime() ?? null,
  };
}

/** Write what has changed about a kept interview. @returns {Promise<boolean>} whether there was one to write to */
async function save(roomId, { ownerId, language, question, notes, endedAt }) {
  const { rowCount } = await db.query(
    `UPDATE interviews SET language = $3, question = $4, notes = $5, ended_at = $6, touched_at = now()
      WHERE room_id = $1 AND owner_id = $2`,
    [roomId, ownerId, language, asJson(question), notes, asTime(endedAt)]
  );
  return rowCount === 1;
}

/**
 * The code of a kept interview as it was last written. Throws when the
 * database could not be asked.
 *
 * Two kinds of nothing, told apart by the revision. `{ document: null }` is
 * an interview with no code written and none to look for: it was created on
 * an account, or has been looked for already (`nothingToCarry`). Plain null
 * is one that was kept after it was begun and has not been written here
 * since, so whatever it had is still wherever it was written before.
 *
 * @returns {Promise<{document: string|null, revision: number}|null>}
 */
async function documentOf(roomId) {
  const { rows } = await db.query('SELECT document, revision FROM interviews WHERE room_id = $1', [roomId]);
  if (!rows[0] || (rows[0].document === null && rows[0].revision === null)) return null;
  if (rows[0].document === null) return { document: null, revision: rows[0].revision };
  const opened = vault.open(rows[0].document, roomId, CODE);
  // There, and not something this server can open. Not the same as nothing
  // kept: the caller would start the room empty and write that over it.
  if (!opened) throw new Error('a kept interview has code that could not be opened');
  return { document: opened.toString('utf8'), revision: rows[0].revision };
}

/**
 * Write the code of a kept interview, unless what is there is later.
 *
 * Two writes a moment apart go out on two connections and can arrive in
 * either order. A revision only ever goes up, so the one that is behind
 * what is already written is dropped here, where it would otherwise be the
 * last word.
 *
 * @returns {Promise<boolean>} whether the database now holds this or something later
 */
async function saveDocument(roomId, { document, revision }) {
  const { rows } = await db.query(
    `WITH written AS (
       UPDATE interviews SET document = $2, revision = $3, touched_at = now()
        WHERE room_id = $1 AND (revision IS NULL OR revision <= $3)
        RETURNING 1
     )
     SELECT EXISTS (SELECT 1 FROM written) OR EXISTS (SELECT 1 FROM interviews WHERE room_id = $1) AS kept`,
    [roomId, vault.seal(document, roomId, CODE), revision]
  );
  return rows[0].kept;
}

/** Note that an interview kept after it was begun has been looked for where it was, and had no code there. */
async function nothingToCarry(roomId) {
  await db.query('UPDATE interviews SET revision = 0 WHERE room_id = $1 AND document IS NULL AND revision IS NULL', [roomId]);
}

/**
 * The recording of a kept interview as `recording.take` handed it over, or
 * null if none was kept. Throws when the database could not be asked, and
 * when there is one that cannot be opened: a caller told "none" would start
 * another and write it over this one.
 */
async function recordingOf(roomId) {
  const { rows } = await db.query('SELECT recording FROM interviews WHERE room_id = $1', [roomId]);
  if (!rows[0]?.recording) return null;
  const opened = vault.open(rows[0].recording, roomId, RECORDING);
  if (!opened) throw new Error('a kept interview has a recording that could not be opened');
  return JSON.parse((await gunzip(opened, { maxOutputLength: MAX_RECORDING_BYTES })).toString('utf8'));
}

/** @returns {Promise<boolean>} whether it was written */
async function saveRecording(roomId, recorded) {
  const packed = await gzip(Buffer.from(JSON.stringify(recorded), 'utf8'));
  const { rowCount } = await db.query('UPDATE interviews SET recording = $2 WHERE room_id = $1', [
    roomId,
    vault.seal(packed, roomId, RECORDING),
  ]);
  return rowCount === 1;
}

/**
 * The interviews an account keeps, newest first.
 *
 * @returns {Promise<{roomId: string, createdAt: Date, touchedAt: Date, language: string, question: object|null}[]>}
 */
async function list(ownerId) {
  const { rows } = await db.query(
    `SELECT room_id, created_at, touched_at, language, question
       FROM interviews WHERE owner_id = $1
      ORDER BY created_at DESC
      LIMIT $2`,
    [ownerId, MAX_PER_ACCOUNT]
  );
  return rows.map((row) => ({
    roomId: row.room_id,
    createdAt: row.created_at,
    touchedAt: row.touched_at,
    language: row.language,
    question: row.question,
  }));
}

/** Stop keeping an interview. Only for its owner. @returns {Promise<boolean>} whether there was one of theirs to remove */
async function remove(roomId, ownerId) {
  const { rowCount } = await db.query('DELETE FROM interviews WHERE room_id = $1 AND owner_id = $2', [roomId, ownerId]);
  return rowCount === 1;
}

/**
 * Delete what has been kept as long as it is kept, and what is kept on an
 * account nobody has signed in to for `ownerIdleDays`, which is about to be
 * deleted itself.
 *
 * @returns {Promise<string[]>} the interviews deleted, for whoever else is holding them
 */
async function tidy(ownerIdleDays) {
  const { rows } = await db.query(
    `DELETE FROM interviews
      WHERE touched_at < now() - make_interval(days => $1)
         OR owner_id IN (SELECT id FROM accounts WHERE signed_in_at < now() - make_interval(days => $2))
      RETURNING room_id`,
    [KEEP_DAYS, ownerIdleDays]
  );
  return rows.map((row) => row.room_id);
}

module.exports = {
  add,
  load,
  save,
  documentOf,
  saveDocument,
  nothingToCarry,
  recordingOf,
  saveRecording,
  list,
  remove,
  tidy,
  MAX_PER_ACCOUNT,
  KEEP_DAYS,
};
