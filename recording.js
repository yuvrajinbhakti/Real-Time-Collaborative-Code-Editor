/**
 * How an interview's code came to be written, kept so the interviewer can
 * watch it back.
 *
 * `ot-rooms.js` keeps the text as it is now and forgets how it got there: its
 * history is the last few hundred operations, there to rebase a late edit and
 * for nothing else. This keeps the other thing, from the first keystroke: the
 * text a room opened with, every edit after it in the order the server put
 * them, and beside those the things a browser reported about itself, such as
 * a paste or the page being left.
 *
 * ## What it is evidence of
 *
 * The edits are the server's own record of what was typed into the room, and
 * of which connection each came through. Nothing a participant sends can add
 * one that did not happen or remove one that did, and text that arrives all at
 * once is in here as one edit whatever the browser that sent it says.
 *
 * Who somebody is, is another matter. There are no accounts: a name is what a
 * person typed on the way in, and two connections can give the same one. So
 * every event carries the connection it came from as well as the name, and
 * nothing is paired up by name alone.
 *
 * A paste and a page being left are different again: each is a message from
 * the participant's browser, taken at its word. A browser that has been
 * tampered with can leave them out. They are a reason to ask a question, not
 * an answer to one, and the page that shows them says so.
 *
 * ## Where it is kept, and for how long
 *
 * In this process's memory. It is a record of how one person behaved,
 * readable by one other, and nothing here writes it to a store, to a log or
 * to disk. So for an interview nobody keeps, a restart loses it. For one kept
 * on an account it is also written to the database, sealed the way the notes
 * are: `kept-recordings.js` does that, with `take` and `restore` below.
 *
 * It is dropped once nobody could read it: only the host can, and for an
 * interview nobody keeps, host status lapses for good after an hour without
 * use. It is also bounded, for each
 * interview and for the process, because how much is recorded is otherwise up
 * to whoever is typing. Every way it can come up short is said to whoever
 * reads it: that the code stopped fitting, that reports were left out, that
 * an earlier part was dropped to make room.
 *
 * What is dropped to make room is only ever the recording of a room nobody
 * is in. When the process is holding as much as it will and every recording
 * left is of a room with somebody in it, the one that asked for more is the
 * one that goes without: see `charge`.
 */

const crypto = require('crypto');
const interviews = require('./interviews');
const otRooms = require('./ot-rooms');

/** What one event is counted as costing, apart from any text it carries. */
const EVENT_COST = 96;

/**
 * How much of its code one interview may record: the text it started with and
 * every edit since, in characters and events together.
 *
 * Room for about thirty thousand keystrokes, which is more than an hour of
 * two people typing without a pause, and small enough to send in one reply.
 */
const MAX_COST = 3 * 1024 * 1024;

/** The same, for every interview this process is holding. Past it, the one least recently used goes. */
const MAX_TOTAL_COST = 64 * 1024 * 1024;

/**
 * How many events of one kind, that are not edits, one interview may record.
 *
 * Counted apart from the edits, and each kind apart from the others, so that
 * nothing can be crowded out by something else: a browser reporting pastes
 * all day cannot stop the code being recorded or use up the room for somebody
 * leaving the page, and a flood of edits cannot hide the paste at the end.
 */
const MAX_OF_A_KIND = 1000;

/** How many interviews are remembered as having had a recording dropped to make room. */
const MAX_DROPPED = 10000;

/** The least time between two readings of one recording: each is the whole of it. */
const READ_GAP_MS = 1000;

const SWEEP_EVERY_MS = 5 * 60 * 1000;

/**
 * @typedef {object} Entry
 * @property {number} startedAt
 * @property {string} base        the text the recording starts from
 * @property {object[]} events    in the order they happened
 * @property {number} revision    the room's revision after the last edit seen, or -1 if one was missed
 * @property {{revision: number, digest: string}|null} rested   the document when somebody last left
 * @property {Set<string>} starters   the texts the editor puts in by itself, which are nobody's paste
 * @property {number} cost        of the text and the edits, which is what MAX_COST limits
 * @property {Map<string, number>} counts   how many events of each other kind
 * @property {number} signals     how many of those there are in all
 * @property {boolean} full       an edit did not fit, so the code stops being recorded there
 * @property {boolean} capped     an event that is not an edit was left out
 * @property {boolean} restarted  an earlier recording of this interview was dropped to make room
 * @property {number} touchedAt
 * @property {number} readAt
 * @property {boolean} unsaved    something has been recorded since it was last handed to `take`
 */

/** @type {Map<string, Entry>} */
const held = new Map();
/** The interviews whose recording was dropped to make room for others, so they can be told. */
const dropped = new Set();
let total = 0;
let sweeping = null;
/**
 * Whether a recording is in use in a way this module cannot see: being
 * written somewhere. `kept-recordings.js` says. One that is dropped while it
 * is, is one whose host is told so, whatever had been put away of it.
 */
let inUse = () => false;

const digestOf = (text) => crypto.createHash('sha256').update(text).digest('base64');

function drop(roomId) {
  const entry = held.get(roomId);
  if (!entry) return;
  total -= entry.cost + entry.signals * EVENT_COST;
  held.delete(roomId);
}

/** Drop every recording whose interview no longer has a host to read it. */
function sweep(now = Date.now()) {
  for (const roomId of held.keys()) {
    if (!interviews.hostIsLive(roomId, now)) drop(roomId);
  }
  for (const roomId of dropped) {
    if (!interviews.hostIsLive(roomId, now)) dropped.delete(roomId);
  }
}

/** Remember that an interview's recording went to make room, so its host is told that and not that nothing was recorded. */
function rememberDropped(roomId) {
  dropped.add(roomId);
  if (dropped.size > MAX_DROPPED) dropped.delete(dropped.values().next().value);
}

/**
 * Make room in the process's budget by dropping the recordings used longest
 * ago: never `keeping`, and never one of a room somebody is in.
 *
 * It used to be whichever had gone longest untouched, and reading a
 * recording counts as touching it. Twenty-two interviews, filled and read
 * once a second, were always fresher than a real one whose two people had
 * stopped typing to talk, so the real one was what went: anybody could have
 * every recording on the site dropped, and a candidate could have their own
 * dropped a moment after pasting into it. A room with people in it is an
 * interview that is happening, and what has been recorded of it is not let
 * go of to make room for anything.
 */
function makeRoom(keeping) {
  while (total > MAX_TOTAL_COST) {
    let oldest = null;
    let oldestAt = Infinity;
    for (const [roomId, entry] of held) {
      if (entry !== keeping && entry.touchedAt < oldestAt && !otRooms.occupied(roomId)) {
        oldest = roomId;
        oldestAt = entry.touchedAt;
      }
    }
    if (oldest === null) return;
    // One that has been put away whole, and that nobody is adding to, is not
    // lost by being dropped here: see `take`.
    const lost = held.get(oldest).unsaved || inUse(oldest);
    drop(oldest);
    if (lost) rememberDropped(oldest);
  }
}

/**
 * Count `cost` more against the process's budget, for `entry`, making room
 * for it if room can be made.
 *
 * @returns {boolean} whether there was room. When there was not, nothing has
 *   been counted and nothing may be added: every recording that is left is of
 *   a room somebody is in, and the one asking is the one that stops growing.
 */
function charge(entry, cost, now) {
  entry.touchedAt = now;
  total += cost;
  makeRoom(entry);
  if (total <= MAX_TOTAL_COST) return true;
  total -= cost;
  return false;
}

/** Recordings are being held, so the ones nobody could read any more are looked for now and then. */
function keepSweeping() {
  if (sweeping) return;
  sweeping = setInterval(sweep, SWEEP_EVERY_MS);
  // Not a reason to keep the process alive.
  sweeping.unref?.();
}

/** Record a change to the text, unless the recording has no room left for one. */
function addEdit(entry, event, textLength, now) {
  const cost = EVENT_COST + textLength;
  // Once one edit has been left out, every later one is: the text can only
  // be rebuilt from an unbroken run of them. Left out because this interview
  // has recorded as much as one may, or because the process has and there is
  // nothing it may let go of.
  if (entry.full || entry.cost + cost > MAX_COST || !charge(entry, cost, now)) {
    if (!entry.full) entry.unsaved = true;
    entry.full = true;
    return;
  }
  entry.events.push(event);
  entry.cost += cost;
  entry.unsaved = true;
}

/**
 * A room was opened, or somebody else arrived in it.
 *
 * The first time, this starts the recording from the text the room holds.
 * After that it has work to do only when the recording has lost the thread:
 * the room was emptied and reopened with different text from the text it was
 * left with, which without a store is whenever anybody had typed, or an edit
 * went by unseen. The recording then carries on from what the room holds now.
 *
 * @param {string} roomId
 * @param {{document: string, revision: number}} state  the room as it stands
 */
function resume(roomId, { document, revision }, now = Date.now()) {
  // Nothing is recorded that nobody could watch. This is also what keeps the
  // rooms nobody created, which the test harnesses use, out of here.
  if (!interviews.hostIsLive(roomId, now)) return;

  const entry = held.get(roomId);
  if (!entry) {
    if (document.length > MAX_COST) return;
    const started = {
      startedAt: now,
      base: document,
      events: [],
      revision,
      rested: null,
      starters: new Set(),
      cost: document.length,
      counts: new Map(),
      signals: 0,
      full: false,
      capped: false,
      restarted: dropped.delete(roomId),
      touchedAt: now,
      readAt: 0,
      unsaved: true,
    };
    held.set(roomId, started);
    if (!charge(started, document.length, now)) {
      // No room for it, and none to be made. Said to its host the way a
      // recording dropped to make room is, because that is what it comes to:
      // there is none, and it starts when somebody next opens the room.
      held.delete(roomId);
      rememberDropped(roomId);
      return;
    }
    keepSweeping();
    return;
  }

  // The same revision is the same text while the room stays open, because
  // every edit is seen here. Only a room that emptied can have been reopened
  // with something else at the same revision, and then `rested` is that
  // revision and says what the text was.
  const unchanged =
    revision === entry.revision &&
    (entry.rested?.revision !== revision || entry.rested.digest === digestOf(document));
  if (unchanged) return;

  addEdit(entry, { at: now, kind: 'snapshot', text: document }, document.length, now);
  entry.revision = revision;
  entry.rested = null;
}

/**
 * The texts the editor puts in without anybody writing them: the starter for
 * each language, under the question the room has now.
 *
 * An insert that is exactly one of these is marked as a starter, so that
 * choosing a language is not shown as a block of text from nowhere. It is the
 * server that knows what the starters are. Nothing a browser says can mark
 * any other text this way.
 *
 * @param {string} roomId
 * @param {string[]} texts
 */
function expect(roomId, texts) {
  const entry = held.get(roomId);
  if (entry) entry.starters = new Set(texts);
}

/**
 * An edit the room accepted, as the server sends it to everybody else.
 *
 * @param {string} roomId
 * @param {{revision: number, op: {type: string, position: number, content: string, length: number}}} accepted
 * @param {{by?: string, who?: number}} from  the name of whoever made it, and their connection
 */
function edit(roomId, { revision, op }, from, now = Date.now()) {
  const entry = held.get(roomId);
  if (!entry) return;
  if (revision !== entry.revision + 1) {
    // An edit went by unseen, so the text can no longer be followed from
    // here. The next arrival starts it again from the room's own copy.
    entry.revision = -1;
    return;
  }
  entry.revision = revision;
  // An edit a concurrent delete cancelled out still takes a revision.
  if (op.length === 0) return;

  if (op.type === 'insert') {
    const event = { at: now, kind: 'insert', ...from, position: op.position, text: op.content };
    if (entry.starters.has(op.content)) event.starter = true;
    addEdit(entry, event, op.content.length, now);
  } else {
    addEdit(entry, { at: now, kind: 'delete', ...from, position: op.position, length: op.length }, 0, now);
  }
}

/**
 * Something that happened in the room and is not an edit: somebody joined or
 * left, pasted, left the page or came back, ran the code, changed the language
 * or the question.
 *
 * What is in `event` is the caller's to have checked. The time is not the
 * caller's to give: it is when the server heard.
 *
 * @param {string} roomId
 * @param {{kind: string, by?: string, who?: number}} event
 * @returns {boolean} whether it was kept: there is a recording, with room for it
 */
function note(roomId, event, now = Date.now()) {
  const entry = held.get(roomId);
  if (!entry) return false;
  const already = entry.counts.get(event.kind) ?? 0;
  if (already >= MAX_OF_A_KIND || !charge(entry, EVENT_COST, now)) {
    if (!entry.capped) entry.unsaved = true;
    entry.capped = true;
    return false;
  }
  entry.counts.set(event.kind, already + 1);
  entry.signals++;
  entry.events.push({ at: now, ...event });
  entry.unsaved = true;
  return true;
}

/**
 * Somebody left the room. Remembers the document as it was, so that if they
 * were the last and the room comes back, `resume` can tell whether it came
 * back the same.
 *
 * @param {string} roomId
 * @param {{document: string, revision: number}|null} state  null if the room is not open
 */
function rest(roomId, state) {
  const entry = held.get(roomId);
  if (!entry || !state) return;
  entry.rested = { revision: state.revision, digest: digestOf(state.document) };
  entry.unsaved = true;
}

/*
 * Putting a recording away and bringing it back, for an interview that is
 * kept on an account: see `kept-recordings.js`, which is what decides whose
 * are and where they go. What is handed over is everything `resume` and the
 * limits need to carry on as if the recording had never left, and not only
 * what `read` shows.
 */

/** Whether something has been recorded for this interview that `take` has not been given. */
const unsaved = (roomId) => held.get(roomId)?.unsaved === true;

/**
 * Everything about a recording, as it stands, or null if there is none. It
 * counts as saved from here: whoever took it and could not keep it says so
 * with `untake`.
 */
function take(roomId) {
  const entry = held.get(roomId);
  if (!entry) return null;
  entry.unsaved = false;
  return {
    startedAt: entry.startedAt,
    base: entry.base,
    events: entry.events.slice(),
    revision: entry.revision,
    rested: entry.rested,
    starters: [...entry.starters],
    cost: entry.cost,
    counts: [...entry.counts],
    signals: entry.signals,
    full: entry.full,
    capped: entry.capped,
    restarted: entry.restarted,
  };
}

function untake(roomId) {
  const entry = held.get(roomId);
  if (entry) entry.unsaved = true;
}

/**
 * Hold again a recording that `take` handed over. Does nothing if one is
 * held already: that one is newer. Nor if there is no room for it and none
 * to be made, which is remembered as a recording dropped to make room is.
 *
 * @returns {boolean} whether it was put back
 */
function restore(roomId, taken, now = Date.now()) {
  if (held.has(roomId) || !taken) return false;
  const entry = {
    ...taken,
    starters: new Set(taken.starters),
    counts: new Map(taken.counts),
    // Dropped with something in it that had not been taken: what comes back
    // is short of that, and says so.
    restarted: dropped.delete(roomId) || taken.restarted,
    touchedAt: now,
    readAt: 0,
    unsaved: false,
  };
  held.set(roomId, entry);
  if (!charge(entry, entry.cost + entry.signals * EVENT_COST, now)) {
    held.delete(roomId);
    rememberDropped(roomId);
    return false;
  }
  keepSweeping();
  return true;
}

/**
 * The recording, for the one person allowed it. Who that is, is the caller's
 * business.
 *
 * @returns {{recording: object|null, dropped?: boolean} | {tooSoon: true}}
 *   `recording` is null when there is none: nothing has been recorded, or,
 *   with `dropped`, what was recorded was dropped to make room
 */
function read(roomId, now = Date.now()) {
  const entry = held.get(roomId);
  if (!entry) return { recording: null, dropped: dropped.has(roomId) };
  if (now - entry.readAt < READ_GAP_MS) return { tooSoon: true };
  entry.readAt = now;
  entry.touchedAt = now;
  return {
    recording: {
      startedAt: entry.startedAt,
      until: now,
      base: entry.base,
      // A copy of the list, because this one goes on growing.
      events: entry.events.slice(),
      full: entry.full,
      capped: entry.capped,
      restarted: entry.restarted,
    },
  };
}

module.exports = {
  resume,
  forget: drop,
  has: (roomId) => held.has(roomId),
  /** Say how to tell that a recording is in use: see `inUse`. */
  inUseWhen: (predicate) => {
    inUse = predicate ?? (() => false);
  },
  /** Count a recording as used now, so that it is the last to be let go of. */
  touch: (roomId, now = Date.now()) => {
    const entry = held.get(roomId);
    if (entry) entry.touchedAt = now;
  },
  /** How long since this interview's recording was added to, read or brought back. Forever, if none is held. */
  idleFor: (roomId, now = Date.now()) => (held.has(roomId) ? now - held.get(roomId).touchedAt : Infinity),
  /** Every interview a recording is held for. */
  rooms: () => [...held.keys()],
  unsaved,
  take,
  untake,
  restore,
  expect,
  edit,
  note,
  rest,
  read,
  sweep,
  MAX_COST,
  MAX_TOTAL_COST,
  MAX_OF_A_KIND,
  READ_GAP_MS,
};
