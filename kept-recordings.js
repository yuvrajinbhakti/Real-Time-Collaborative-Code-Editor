/**
 * The recording of an interview that is kept on an account, kept with it.
 *
 * `recording.js` holds a recording in this process and nowhere else, which
 * for an interview nobody keeps is the whole of the arrangement: it is gone
 * when the process is. One that somebody keeps is written to the database as
 * well, sealed, and read back when the interview is opened or watched again.
 *
 * ## When it is written
 *
 * Whenever somebody leaves, which covers the end of every interview that
 * ends. Once a minute while anything has changed, which is what a process
 * that dies mid-interview loses at most. And before this process stops.
 *
 * ## When it is let go of
 *
 * Once it has been written, nobody is in the room, and it has been left
 * alone for a few minutes. It is megabytes, it is in the database, and the
 * interviews somebody keeps are otherwise held here for as long as the
 * process runs. The few minutes are for the room that is on its way to
 * being opened: its recording is brought back a moment before anybody is
 * counted as in it, and one let go of in that moment would be begun again
 * from nothing and written over the one that was kept.
 *
 * ## One write at a time
 *
 * For each interview, and each waits for the one before. Two at once can
 * land in either order, and the older landing second is a recording that has
 * lost its ending. It is also how anything knows a write is still under way:
 * a recording is not let go of during one, because a write that fails has to
 * be able to say so to something, and a process that is stopping waits for
 * them all.
 */

const interviews = require('./interviews');
const kept = require('./kept-interviews');
const otRooms = require('./ot-rooms');
const recording = require('./recording');
const { said } = require('./log-line');

const SAVE_EVERY_MS = 60 * 1000;
const HOLD_MS = 5 * 60 * 1000;

let saving = null;
/** roomId -> the last write asked for that has not finished. */
const writing = new Map();

async function write(roomId) {
  if (!(await interviews.ownerOf(roomId))) return false;
  // Nothing since the write this one waited for, so that one was this one.
  if (!recording.unsaved(roomId)) return recording.has(roomId);
  const taken = recording.take(roomId);
  if (!taken) return false;
  try {
    // False when the interview was deleted while this was on its way.
    return await kept.saveRecording(roomId, taken);
  } catch (error) {
    // Dropped in the meantime, to make room for others: what was taken is
    // then the only copy there is, and it is held again to be tried again.
    if (!recording.has(roomId) && !interviews.isGone(roomId)) recording.restore(roomId, taken);
    recording.untake(roomId);
    throw error;
  }
}

/**
 * Write the recording of a kept interview, if there is one to write.
 *
 * @returns {Promise<boolean>} whether it is now in the database as it stands
 */
function save(roomId) {
  // Asked first and without waiting: this is called for every room anybody
  // leaves, and most have no recording that is anybody's to keep.
  if (!recording.has(roomId)) return Promise.resolve(false);
  const next = () => write(roomId);
  const mine = (writing.get(roomId) ?? Promise.resolve()).then(next, next);
  writing.set(roomId, mine);
  const done = () => {
    if (writing.get(roomId) === mine) writing.delete(roomId);
  };
  mine.then(done, done);
  return mine;
}

/** Whether a recording is written, and nobody has been near it for `holdMs`. */
const settled = (roomId, holdMs) =>
  !writing.has(roomId) && !recording.unsaved(roomId) && !otRooms.occupied(roomId) && recording.idleFor(roomId) >= holdMs;

/**
 * Write every recording that has changed, wait for the writes already under
 * way, and let go of the ones that are written and have been left alone.
 *
 * @param {{holdMs?: number}} [options]  how long left alone; the tests do not wait
 * @returns {Promise<number>} how many were written
 */
async function saveAll({ holdMs = HOLD_MS } = {}) {
  let written = 0;
  for (const roomId of recording.rooms()) {
    try {
      if (!(await interviews.ownerOf(roomId))) continue;
      if ((recording.unsaved(roomId) || writing.has(roomId)) && (await save(roomId))) written += 1;
      // Asked last, and with nothing awaited since: something may have been
      // recorded, or another write begun, while that one was on its way.
      if (settled(roomId, holdMs)) recording.forget(roomId);
    } catch (error) {
      console.warn('[recording] a recording was not written, and will be tried again:', said(error));
    }
  }
  return written;
}

/**
 * Hold the recording of a kept interview again, if this process is not
 * holding one. Throws when there is one and it could not be read, so that
 * nothing is started in its place.
 *
 * @returns {Promise<boolean>} false when there is one kept and no room to
 *   hold it. Nothing is to be started in its place then either: a recording
 *   begun now would be written over the one that is kept.
 */
async function restore(roomId) {
  // Held already, and about to be used: not to be let go of in the moment before it is.
  recording.touch(roomId);
  if (recording.has(roomId) || !(await interviews.ownerOf(roomId))) return true;
  const stored = await kept.recordingOf(roomId);
  // None kept yet, or deleted while it was being read.
  if (!stored || interviews.isGone(roomId)) return true;
  // Held by now, if another asker brought it back while this one was reading.
  return recording.restore(roomId, stored) || recording.has(roomId);
}

function start() {
  // What this module knows and `recording.js` cannot: see `inUseWhen` there.
  // Whether somebody is in the room it asks for itself, and never lets go of
  // one while they are.
  recording.inUseWhen((roomId) => writing.has(roomId));
  if (saving) return;
  saving = setInterval(() => saveAll().catch((error) => console.warn('[recording] saving failed:', said(error))), SAVE_EVERY_MS);
  // Not a reason to keep the process alive.
  saving.unref();
}

function stop() {
  clearInterval(saving);
  saving = null;
}

module.exports = { save, saveAll, restore, start, stop };
