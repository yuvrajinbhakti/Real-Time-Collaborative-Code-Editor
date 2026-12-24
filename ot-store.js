/**
 * Making a room outlive the people in it.
 *
 * Until now a room's document lived only in memory: the last person leaves, the
 * `Server` is dropped, and the text goes with it. Restart the process and every
 * open room resets. That was the same lifetime the old implementation had, so
 * nothing regressed — but it is a real limitation once the merging actually
 * works, because the thing being lost is now everybody's reconciled work rather
 * than whoever's copy happened to win.
 *
 * ## Why this is a separate file, and optional
 *
 * Persistence is the one part of this that can fail for reasons that have
 * nothing to do with editing: Redis is unreachable, credentials rotate, the free
 * tier is asleep. None of that should stop two people who are already typing.
 * So a failed save is logged and forgotten, and the sidebar's list of who has
 * been here answers empty rather than throwing. `load` is the one that
 * throws, and says why where it is defined.
 *
 * With no `REDIS_HOST`/`REDIS_URL` this is inert and a room lasts as long as
 * the process does: turning it on is a deployment decision, not a code change.
 *
 * The room of an interview somebody keeps on their account is the exception
 * to all of that. It is written to the database, with or without Redis: see
 * `keepIn`.
 *
 * ## What is stored, and what is deliberately not
 *
 * The document and the revision it is at. Not the history — a restored room
 * starts with an empty one, and `Server` sets `baseRevision` to the revision it
 * resumed at, so a client reconnecting from further back is told to rejoin
 * instead of being silently rebased against operations nobody has. Storing
 * history would make that window larger, not smaller, and the failure it
 * prevents is exactly the one this library refuses to paper over.
 *
 * Not cursors either. Presence is ephemeral by construction; a caret belonging
 * to somebody who left the building is noise.
 */

const { createHash } = require('node:crypto');
const { said } = require('./log-line');
const { MAX_REMEMBERED } = require('./src/limits');

const KEY = (roomId) => `ot:doc:${roomId}`;

/**
 * What a log calls a room. The room's id is the way into it, so the id
 * itself is not written down: this tells two rooms apart in a log and opens
 * neither.
 */
const tag = (roomId) => createHash('sha256').update(String(roomId)).digest('hex').slice(0, 8);

/**
 * How long a saved room survives without being touched.
 *
 * Seven days. Long enough that coming back to a room on Monday works, short
 * enough that a demo does not accumulate every room anybody ever opened. Each
 * save renews it, so an active room never expires.
 */
const TTL_SECONDS = 7 * 24 * 60 * 60;

let redis = null;
let enabled = false;
/**
 * Where the code of an interview kept on an account is written, in place of
 * Redis: `{ owns, gone, documentOf, saveDocument, nothingToCarry }`, or null
 * where there are no accounts. See `interviews.keepOn`.
 */
let kept = null;

/**
 * Wire this to a Redis service. Safe to skip entirely.
 *
 * @param {object|null} service  the `services/redis` singleton, or null
 */
function use(service) {
  redis = service ?? null;
  enabled = Boolean(service);
}

/** Wire this to where kept interviews are written. Safe to skip entirely. */
function keepIn(service) {
  kept = service ?? null;
}

/**
 * The saved state of a room, or null if there is none. Throws when the store
 * could not be asked.
 *
 * A room kept on an account is written to the database and not to Redis,
 * from the moment it is kept, and once it has been written there Redis is
 * not asked about it again. Until then Redis may hold what the room was
 * before it was kept, and that is the room: it is read, and written to the
 * database before it is returned, so that it is carried over the first time
 * anything asks and not left where it lapses in a week. That it was looked
 * for is noted even when there was none, so that Redis is asked once at
 * most; and a room created on an account, which Redis has never heard of,
 * is not asked about at all.
 *
 * @returns {Promise<{ document: string, revision: number } | null>}
 */
async function load(roomId) {
  if (!kept?.owns(roomId)) return loadFromRedis(roomId);
  const mine = await kept.documentOf(roomId);
  if (mine) return mine.document === null ? null : mine;
  const before = await loadFromRedis(roomId);
  if (before && !(await kept.saveDocument(roomId, before))) throw new Error('the code of a kept interview could not be carried over');
  // Not worth failing to open a room over: unnoted, it is looked for again.
  if (!before) await kept.nothingToCarry(roomId).catch((error) => console.warn('[ot-store] a note was not made:', said(error)));
  return before;
}

/**
 * What Redis holds of a room, or null if there is none. Throws when it could
 * not be asked.
 *
 * Those two used to be one answer, on the reasoning that opening a blank room
 * during an outage beat refusing to open it. It does not: the blank room is
 * saved a moment later, over the code that was there, and what was an outage
 * is then a loss nobody can undo. So a room that cannot be read is not
 * opened, the editor says it cannot reach the room and tries again, and the
 * saved text is still there when the store is.
 *
 * A record that is there and is not a document is still null. There is no
 * text in it to protect.
 *
 * @returns {Promise<{ document: string, revision: number } | null>}
 */
async function loadFromRedis(roomId) {
  if (!enabled) return null;
  const raw = await redis.read(KEY(roomId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.document !== 'string') return null;
    if (!Number.isInteger(parsed?.revision) || parsed.revision < 0) return null;
    return { document: parsed.document, revision: parsed.revision };
  } catch (error) {
    // Not the parser's message: it quotes what it could not read, which is somebody's code.
    console.warn(`[ot-store] a saved room could not be understood (${error.name})`);
    return null;
  }
}

/**
 * @returns {Promise<boolean>}  whether it was actually written
 */
async function save(roomId, { document, revision }) {
  // Deleted, perhaps with somebody still in it. It is written nowhere again.
  if (kept?.gone(roomId)) return false;
  if (kept?.owns(roomId)) {
    try {
      return await kept.saveDocument(roomId, { document, revision });
    } catch (error) {
      console.warn(`[ot-store] keeping failed for room ${tag(roomId)}:`, said(error));
      return false;
    }
  }
  if (!enabled) return false;
  try {
    const value = JSON.stringify({ document, revision, at: new Date().toISOString() });
    return await redis.setWithExpiration(KEY(roomId), value, TTL_SECONDS);
  } catch (error) {
    console.warn(`[ot-store] save failed for room ${tag(roomId)}:`, said(error));
    return false;
  }
}

/**
 * Delete what Redis holds of a room: its text, and who has been in it. For an
 * interview its owner has deleted. What is in the database is not this
 * module's to delete. Throws when Redis could not be asked to.
 */
async function forget(roomId) {
  if (!enabled) return;
  await redis.forget?.([KEY(roomId), `room:${roomId}:users`]);
}

/** Whether this room is written anywhere that outlasts the process. */
const keeps = (roomId) => enabled || Boolean(kept?.owns(roomId));

/* ------------------------------------------------------- who has been here */

/**
 * Record that somebody used this room.
 *
 * Keyed by username, which is the whole difference from the version this
 * replaces. That one inserted `{ username, roomId }` into a Mongo collection
 * with a unique index on `username`, so the second time anyone reused a name the
 * insert threw — caught and logged, so it silently recorded nothing. A hash
 * field is idempotent: joining again updates the timestamp.
 *
 * Fire-and-forget. Nobody is waiting on this and a failure means one missing
 * line in a sidebar.
 *
 * And no more than MAX_REMEMBERED of them. A name is whatever somebody typed
 * on the way in, and anybody can come in again under another: the list grew
 * by one for each, with nothing to stop it, and all of it was read back and
 * sorted every time anybody opened the room. Past the limit, whoever was
 * here longest ago is forgotten first.
 */
function recordParticipant(roomId, username) {
  if (!enabled || kept?.gone(roomId)) return;
  Promise.resolve()
    .then(() => redis.addUserToRoom(roomId, username, { lastSeen: new Date().toISOString() }, MAX_REMEMBERED))
    .then(() => redis.client?.expire?.(`room:${roomId}:users`, TTL_SECONDS))
    .catch((error) => console.warn(`[ot-store] participant record failed:`, said(error)));
}

/**
 * Everyone who has used this room, most recent first.
 *
 * Read on join and sent to the client, which is the point — the record it
 * replaces was never read by anything.
 *
 * @returns {Promise<{ username: string, lastSeen: string }[]>}
 */
async function participants(roomId) {
  if (!enabled) return [];
  try {
    const users = await redis.getRoomUsers(roomId);
    return users
      .map((u) => ({ username: u.userId, lastSeen: u.lastSeen ?? null }))
      .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)))
      .slice(0, 20);
  } catch (error) {
    console.warn(`[ot-store] participants failed for room ${tag(roomId)}:`, said(error));
    return [];
  }
}

module.exports = {
  use,
  keepIn,
  load,
  save,
  forget,
  recordParticipant,
  participants,
  keeps,
  KEY,
  tag,
  TTL_SECONDS,
};
